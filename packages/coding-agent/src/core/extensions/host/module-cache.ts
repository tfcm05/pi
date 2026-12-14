import { isUtf8 } from "node:buffer";
import { createHash, hash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getCacheDir } from "../../../utils/storage/config.ts";
import { extensionHostState } from "./registrations.ts";

export interface ExtensionModuleCacheOptions {
	aliases?: Record<string, string>;
	virtualModules?: Record<string, unknown>;
	cacheRoot?: string;
	loadDeferred?: (file: string, source: string, onRead: (file: string, source: string) => void) => unknown;
	onDiagnostic?: (message: string) => void;
}

// Only a known format mismatch is repeatable. Missing modules and other link errors may resolve later.
class RequiresJiti extends Error {}

// Only transformed text is shared on disk. ESM instances belong to one entry and
// one revision; two entries with identical source can have different dependencies.
interface Graph {
	entry: string;
	revision: number;
	namespace?: object;
	evaluation?: "started" | "ready";
	failure?: "retry" | RequiresJiti;
	commonJS?: Set<string>;
	tag: string;
	root: string;
	objects: string;
	aliases?: Record<string, string>;
	virtualModules?: Record<string, unknown>;
	loadDeferred?: ExtensionModuleCacheOptions["loadDeferred"];
	files: Map<string, string>;
	resolutions: Map<string, string>;
	deferred: Map<string, string>;
	previous?: Graph;
}

const current = new Map<string, Graph>();
const owners = new Map<string, Graph>();
const hostUrls = new WeakMap<object, string>();
const hosts = new Map<string, object>();
const MODULE = /\.(?:m?[jt]s|cjs)$/i;
const LOCAL_MODULE = /\.(?:m?[jt]s|cjs|json)$/i;
const requireParents = new Map<string, Graph>();
const { cache: requireCache } = createRequire(import.meta.url);
const JITI_ONLY = /\.(?:cts|[jt]sx)$/i;
const LOADER_ID = hash("sha256", import.meta.url).slice(0, 16);
const HOST_KEY = `pi:extensions:${LOADER_ID}`;
const HOST_ACCESS = `globalThis[Symbol.for(${JSON.stringify(HOST_KEY)})]`;
const transformHash = createHash("sha256").update(`pi-extension:1:${process.versions.node}:transform\0`);
const DAY = 86_400_000;
const swept = new Map<string, number>();
let installed = false;

// Hash bytes directly on revalidation while keeping the existing UTF-8 transform keys.
function sourceDigest(source: string | Buffer): string {
	if (typeof source !== "string" && !isUtf8(source)) source = source.toString("utf8");
	return transformHash.copy().update(source).digest("hex");
}

/** Check only observed inputs, not every file distributed with the package. */
function unchanged(graph: Graph): boolean {
	try {
		for (const [file, digest] of graph.files) {
			if (sourceDigest(fs.readFileSync(file)) !== digest) return false;
		}
		// A new helper.js can shadow the previously selected helper.ts.
		for (const [base, file] of graph.resolutions) {
			if (base !== file && resolveModuleFile(base, graph.files) !== file) return false;
		}
		return true;
	} catch {
		return false;
	}
}

/** Load a canonical entry path, or return undefined for the jiti compatibility loader. */
export async function importExtensionModuleWithCache(
	entryPath: string,
	options: ExtensionModuleCacheOptions = {},
): Promise<unknown | undefined> {
	if (process.env.PI_EXTENSION_CACHE === "0" || !MODULE.test(entryPath)) return undefined;
	let graph: Graph | undefined;
	try {
		const objects = path.resolve(options.cacheRoot ?? path.join(getCacheDir(), "extensions"), "objects");
		const previous = current.get(entryPath);
		if (
			previous &&
			previous.failure !== "retry" &&
			previous.objects === objects &&
			previous.aliases === options.aliases &&
			previous.virtualModules === options.virtualModules &&
			unchanged(previous)
		) {
			// Reuse the loader decision, not jiti's exports. Another failed ESM job would retire the worker.
			if (previous.failure) throw previous.failure;
			if (previous.evaluation === "ready" && previous.namespace) return previous.namespace;
			graph = previous;
		} else {
			// Node cannot unload an old ESM graph. The daemon should retire after
			// serving this revision, not accumulate versions on every source edit.
			if (previous) {
				extensionHostState.retireAfterRequest = true;
				// A .cjs parent can retain the result of require("./child.json").
				// Drop only this graph's local require chain, never npm dependencies.
				for (const name of previous.commonJS ?? []) delete requireCache[name];
			}
			const files = new Map<string, string>();
			let root = path.dirname(entryPath);
			for (;;) {
				const manifest = path.join(root, "package.json");
				if (fs.existsSync(manifest)) {
					files.set(manifest, sourceDigest(fs.readFileSync(manifest)));
					break;
				}
				const parent = path.dirname(root);
				if (parent === root) {
					root = path.dirname(entryPath);
					break;
				}
				root = parent;
			}
			// Stable on a fresh process so Node's compile cache is reusable. A new
			// revision must also bypass failed module jobs retained by Node.
			const revision = (previous?.revision ?? 0) + 1;
			const tag = `#pi-${LOADER_ID}-${hash("sha256", entryPath).slice(0, 16)}-${revision}`;
			graph = {
				entry: pathToFileURL(entryPath).href + tag,
				revision,
				tag,
				root,
				objects,
				aliases: options.aliases,
				virtualModules: options.virtualModules,
				loadDeferred: options.loadDeferred,
				files,
				resolutions: new Map(),
				deferred: new Map(),
				previous,
			};
			if (!installed) installHooks();
			owners.set(graph.entry, graph);
			current.set(entryPath, graph);
		}
		const result: unknown = await import(graph.entry);
		// Concurrent callers must wait for evaluation, including top-level await.
		graph.evaluation = "ready";
		return result;
	} catch (error) {
		if (graph) {
			graph.failure = !graph.evaluation && error instanceof RequiresJiti ? error : "retry";
			graph.deferred.clear();
			for (const [url, owner] of owners) if (owner === graph) owners.delete(url);
			for (const [url, owner] of requireParents) if (owner === graph) requireParents.delete(url);
			// Once evaluation has begun, retrying even a link error (e.g. from
			// top-level await import(...)) could replay user side effects.
			if (graph.evaluation) throw error;
		}
		const reason = error instanceof Error ? error.message : String(error);
		options.onDiagnostic?.(`extension module cache skipped for ${entryPath}: ${reason}`);
		return undefined;
	} finally {
		if (graph) graph.previous = undefined;
	}
}

// Node keys CommonJS by filename, not URL. An older revision can perform its
// first lazy import after a newer one, even when only a child has changed.
function trackCommonJS(graph: Graph, file: string): void {
	const url = pathToFileURL(file).href;
	const prior = requireParents.get(url);
	if (prior && prior !== graph) delete requireCache[file];
	requireParents.set(url, graph);
	(graph.commonJS ??= new Set()).add(file);
}

// Only tagged parents can redirect imports. createRequire(import.meta.url) uses
// the original URL, so observe its local dependency chain without changing it.
function installHooks(): void {
	Object.defineProperty(globalThis, Symbol.for(HOST_KEY), {
		value(id: string, original?: NodeJS.Require, namespace?: object) {
			const graph = owners.get(id);
			if (graph && !graph.evaluation) {
				graph.evaluation = "started";
				// Reuse only the entry's live bindings. An exported then() can make
				// import() resolve to a different module on each call.
				if (namespace && !("then" in namespace)) graph.namespace = namespace;
			}
			if (original && graph) {
				// Keep Node's revision-aware ESM adapter for local imports. Bare
				// names must reach our alias hook before Node resolves them.
				const tagged = createRequire(id);
				const scoped = (name: string) => (name.startsWith(".") || path.isAbsolute(name) ? original(name) : tagged(name));
				return Object.assign(scoped, tagged);
			}
			return hosts.get(id);
		},
	});
	registerHooks({
		resolve(specifier, context, next) {
			if (owners.has(specifier)) return { url: specifier, shortCircuit: true };
			const graph = context.parentURL && owners.get(context.parentURL);
			if (!graph || !context.parentURL) {
				const resolved = next(specifier, context);
				const parent = context.parentURL && requireParents.get(context.parentURL);
				if (parent && resolved.url.startsWith("file:") && (specifier.startsWith(".") || path.isAbsolute(specifier))) {
					const file = localFile(parent, fileURLToPath(resolved.url));
					if (file) {
						trackCommonJS(parent, file);
						if (!parent.files.has(file)) {
							parent.files.set(file, sourceDigest(fs.readFileSync(file)));
						}
					}
				}
				return resolved;
			}
			if (graph.virtualModules && Object.hasOwn(graph.virtualModules, specifier)) {
				const namespace = graph.virtualModules[specifier] as object;
				let url = hostUrls.get(namespace);
				if (!url) {
					url = `pi-host:${LOADER_ID}/${hosts.size}`;
					hostUrls.set(namespace, url);
					hosts.set(url, namespace);
				}
				return { url, shortCircuit: true };
			}
			if (graph.aliases && !specifier.startsWith(".")) {
				// Prefer exact aliases, then the longest matching package subpath.
				let name = specifier;
				while (name) {
					if (Object.hasOwn(graph.aliases, name)) {
						const target = path.join(graph.aliases[name], specifier.slice(name.length));
						return next(pathToFileURL(target).href, context);
					}
					const slash = name.lastIndexOf("/");
					if (slash < 0) break;
					name = name.slice(0, slash);
				}
			}
			const relative = /^(?:\.{1,2}\/|\/|file:)/.test(specifier);
			if (!relative && !specifier.startsWith("#")) return next(specifier, context);
			const resolved = relative ? undefined : next(specifier, context);
			if (resolved && !resolved.url.startsWith("file:")) return resolved;
			const target = new URL(resolved?.url ?? specifier, context.parentURL);
			const base = fileURLToPath(target);
			const file = JITI_ONLY.test(base) ? base : localFile(graph, base, specifier.startsWith("."));
			if (file) {
				const conditions = context.conditions;
				const required = conditions instanceof Set ? conditions.has("require") : conditions.includes("require");
				if (required || graph.commonJS?.has(fileURLToPath(context.parentURL))) trackCommonJS(graph, file);
				const url = pathToFileURL(file).href + target.search + target.hash + graph.tag;
				owners.set(url, graph);
				return { url, shortCircuit: true };
			}
			return resolved ?? next(specifier, context);
		},
		load(url, context, next) {
			const host = hosts.get(url);
			if (host) return { format: "module", source: shimSource(url, host), shortCircuit: true };
			const graph = owners.get(url);
			if (!graph) return next(url, context);
			if (url.startsWith("pi-start:")) {
				owners.delete(url);
				const entry = JSON.stringify(graph.entry);
				const source = `import * as ns from ${entry}; ${HOST_ACCESS}(${entry}, undefined, ns);`;
				return { format: "module", source, shortCircuit: true };
			}
			const file = fileURLToPath(url);
			const raw = graph.deferred.get(file) ?? fs.readFileSync(file, "utf8");
			graph.deferred.delete(file);
			const digest = sourceDigest(raw);
			graph.files.set(file, digest);
			if (/\.json$/i.test(file)) return { format: "json", source: raw, shortCircuit: true };
			const commonExports = /(?:^|[;{}])\s*(?:module\s*\.\s*exports\b|exports\s*[.\[])/m.test(raw);
			if (file.endsWith(".cjs") || (commonExports && file.endsWith(".js") && !/\b(?:import|export)\s/.test(raw))) {
				trackCommonJS(graph, file);
				// Keep the directive prologue and Node's CommonJS arguments intact.
				const source = `(function (exports, require, module, __filename, __dirname) {\n${raw.replace(/^#!/, "//")}\n` +
					`}).call(this, exports, ${HOST_ACCESS}(${JSON.stringify(url)}, require), module, __filename, __dirname);`;
				return { format: "commonjs", source, shortCircuit: true };
			}
			// Choose the compatibility path while linking, before top-level effects run.
			const needsModule = /(?<![\w$./"'`])module\s*[.\[]/.test(raw) &&
				!/\b(?:const|let|var|import)\s+(?:\*\s+as\s+)?module\b/.test(raw);
			if (JITI_ONLY.test(file) || commonExports || needsModule) {
				if (!graph.evaluation || !graph.loadDeferred) throw new RequiresJiti(`unsupported extension dependency ${file}`);
				const value = graph.loadDeferred(file, raw, (dependency, source) => {
					graph.files.set(dependency, sourceDigest(source));
				});
				const namespace = { default: value, ...(value && typeof value === "object" ? value : {}) };
				hosts.set(url, namespace);
				return { format: "module", source: shimSource(url, namespace), shortCircuit: true };
			}
			let source = /\.m?ts$/i.test(file) ? transform(raw, graph.objects, digest) : raw;
			if (source.includes("createRequire")) requireParents.set(pathToFileURL(file).href, graph);
			pinDeferredImports(graph, file, source);
			let prefix = "";
			if (url === graph.entry) {
				// The first static dependency runs after the entire graph links, but
				// before any user module. Never infer that boundary from a stack trace.
				const start = `pi-start:${graph.tag}`;
				owners.set(start, graph);
				prefix = `import "${start}";\n`;
			}
			prefix += commonJSBindings(source);
			if (source.includes("meta")) {
				// Hide only our private fragment. Node supplies the original filename,
				// dirname and resolver. Never replace text inside the user's program.
				const tag = JSON.stringify(graph.tag);
				prefix += `((meta, resolve, tag) => {
					meta.url = meta.url.slice(0, -tag.length);
					meta.resolve = (...args) => {
						const url = resolve(...args);
						return url.endsWith(tag) ? url.slice(0, -tag.length) : url;
					};
				})(import.meta, import.meta.resolve, ${tag});\n`;
			}
			if (prefix) source = prefix + source.replace(/^#!/, "//");
			return { format: "module", source, shortCircuit: true };
		},
	});
	installed = true;
}

/** One in-memory ESM bridge per host namespace, including all its aliases. */
function shimSource(url: string, host: object): string {
	const lines = [`const host = ${HOST_ACCESS}(${JSON.stringify(url)});`];
	for (const [index, name] of Object.keys(host).entries()) {
		const quoted = JSON.stringify(name);
		lines.push(`const e${index} = host[${quoted}]; export { e${index} as ${quoted} };`);
	}
	return lines.join("\n");
}

// Mixed ESM files may use CommonJS globals, including inside a factory. Provide
// missing bindings before user code, without retrying the file through jiti.
function commonJSBindings(source: string): string {
	let bindings = "";
	if (/\b__dirname\b/.test(source) && !/\b(?:const|let|var)\s+__dirname\b/.test(source)) {
		bindings += "const __dirname = import.meta.dirname;\n";
	}
	if (/\b__filename\b/.test(source) && !/\b(?:const|let|var)\s+__filename\b/.test(source)) {
		bindings += "const __filename = import.meta.filename;\n";
	}
	if (/(?<![\w$./"'`])require\b/.test(source) && !/\b(?:const|let|var|function)\s+require\b/.test(source)) {
		// Capture the tagged URL before hiding it from the extension.
		bindings += 'import { createRequire as __piCreateRequire } from "node:module";\n';
		bindings += "const require = __piCreateRequire(import.meta.url);\n";
	}
	return bindings;
}

function resolveModuleFile(base: string, verified?: ReadonlyMap<string, string>): string | undefined {
	const ext = path.extname(base);
	const candidates = [base];
	if (ext === ".js") candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.mts`);
	if (ext === ".mjs") candidates.push(`${base.slice(0, -4)}.mts`);
	if (!ext) {
		for (const suffix of [".ts", ".mts", ".js", ".mjs", "/index.ts", "/index.mts", "/index.js", "/index.mjs"]) {
			candidates.push(base + suffix);
		}
	}
	return candidates.find((file) => verified?.has(file) || fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}

function localFile(graph: Graph, base: string, explicitRelative = false): string | undefined {
	const known = graph.resolutions.get(base);
	if (known) return known;
	const rel = path.relative(graph.root, base);
	// Actual relative imports can reach a sibling shared by loose extensions.
	// Never speculate about files outside the package when pinning lazy imports.
	if (!explicitRelative && (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))) return undefined;
	if (rel.split(path.sep).includes("node_modules")) return undefined;
	if (path.extname(base) && !LOCAL_MODULE.test(base)) return undefined;
	const file = resolveModuleFile(base);
	if (!file || !LOCAL_MODULE.test(file)) return undefined;
	graph.resolutions.set(base, file);
	return file;
}

// Node does not resolve a dynamic import until it runs. Pin the bytes of literal
// local targets (and their relative dependencies) before an upgrade can remove
// them. These are hints, not a parser: all real imports are resolved by the hook.
function pinDeferredImports(graph: Graph, file: string, source: string): void {
	if (!/\bimport\s*\(/.test(source)) return;
	const pending: [string, string][] = [[file, source]];
	while (pending.length) {
		const [parent, code] = pending.pop()!;
		// If a literal dependency needs jiti, yield the whole entry before its
		// factory runs. It is too late to switch loaders at the first lazy call.
		const literals = parent === file
			? /\bimport\s*\(\s*["'](\.{1,2}\/[^"'\n]+)["']\s*[,)]/g
			: /\b(?:from|import\s*\(?|require\s*\()\s*["'](\.{1,2}\/[^"'\n]+)["']/g;
		for (const [, name] of code.matchAll(literals)) {
			if (JITI_ONLY.test(name)) {
				throw new RequiresJiti(`unsupported deferred dependency ${name}`);
			}
			try {
				const base = fileURLToPath(new URL(name, pathToFileURL(parent)));
				const target = localFile(graph, base);
				if (!target || graph.files.has(target) || graph.files.size >= 5000) continue;
				const raw = fs.readFileSync(target, "utf8");
				const digest = sourceDigest(raw);
				graph.files.set(target, digest);
				// Share immutable bytes, not a map whose entries are consumed at first import.
				const shared = graph.previous?.files.get(target) === digest ? graph.previous.deferred.get(target) : undefined;
				graph.deferred.set(target, shared ?? raw);
				if (!target.endsWith(".json")) pending.push([target, raw]);
			} catch {
				// Optional imports, strings and comments must not prevent loading.
			}
		}
	}
}

/** A lost race, read-only cache or corrupted object must not break a valid extension. */
function transform(raw: string, objects: string, digest: string): string {
	const target = path.join(objects, digest);
	try {
		const data = fs.readFileSync(target, "utf8");
		const code = data.slice(64);
		if (data.slice(0, 64) === hash("sha256", digest + code)) return code;
	} catch {
		// Missing, unreadable or removed by a concurrent cleanup.
	}
	const code = stripTypeScriptTypes(raw, { mode: "transform" });
	const temp = `${target}.tmp-${randomUUID()}`;
	try {
		fs.mkdirSync(objects, { recursive: true });
		fs.writeFileSync(temp, hash("sha256", digest + code) + code, { flag: "wx", mode: 0o600 });
		fs.renameSync(temp, target);
		pruneObjects(objects);
	} catch {
		try {
			fs.unlinkSync(temp);
		} catch {
			// Nothing was written.
		}
	}
	return code;
}

// Objects are dispensable even while a process is running. Never touch a legacy
// mirror: an older CLI may still be executing deferred imports from that tree.
function pruneObjects(objects: string): void {
	const now = Date.now();
	if (now - (swept.get(objects) ?? 0) < DAY) return;
	swept.set(objects, now);
	for (const name of fs.readdirSync(objects)) {
		if (!/^[a-f0-9]{64}(?:\.tmp-[a-f0-9-]{36})?$/.test(name)) continue;
		const file = path.join(objects, name);
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		if (stat?.isFile() && now - stat.mtimeMs > (name.length === 64 ? 30 * DAY : DAY)) fs.unlinkSync(file);
	}
}
