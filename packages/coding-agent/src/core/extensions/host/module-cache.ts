import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getCacheDir } from "../../../utils/storage/config.ts";
import { escapeRegex } from "../../../utils/render/text.ts";

/*
 * Extension module cache.
 *
 * npm extension packages ship TypeScript sources (pi-extmgr alone is 99 files).
 * Loading them through jiti costs ~0.9 s because jiti resolves every
 * extensionless import by probing candidate paths: one `pi` start performs
 * ~88k stat calls for ~11k unique paths.
 *
 * This module transpiles a package's module graph once into a plain ESM mirror
 * under the agent cache directory, so later loads are ordinary `import()` calls
 * Node resolves natively (~60 ms for the whole of pi-extmgr). Every unsupported
 * construct falls back to jiti, so a package either benefits from the cache or
 * keeps working exactly as before.
 *
 * Runtimes that embed the host modules (bundled CLI, compiled binary) hand pi
 * libraries to extensions through virtual modules instead of node_modules. The
 * cached mirror reproduces that with generated shims that re-export the very
 * same host objects, so an extension still sees one pi-tui / one pi-ai instance.
 */

const CACHE_FORMAT = 3;
const ENTRY_MARKER = ".ok";
const TRANSPILE_EXTENSIONS = new Set([".ts", ".mts"]);
const COPY_EXTENSIONS = new Set([".js", ".mjs"]);
const MODULE_EXTENSIONS = new Set([...TRANSPILE_EXTENSIONS, ...COPY_EXTENSIONS, ".tsx", ".cts", ".cjs"]);
const TRANSPILE_EXTENSION = /\.(ts|mts)$/i;
const STATIC_SPECIFIER = /(\bfrom\s*|\bimport\s*)(["'])([^"'\n]+)\2/g;
const DYNAMIC_SPECIFIER = /\bimport\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g;
const LOCATION_BINDINGS = new Set(["__piModuleUrl", "__piModuleDirname", "__piModuleFilename", "__piResolve"]);
const TEST_MODULE = /\.(?:test|spec)\.[cm]?[jt]s$/;
const DECLARATION = /\.d\.[cm]?ts$/;
const VIRTUAL_GLOBAL = "__PI_EXTENSION_VIRTUAL_MODULES__";
const VIRTUAL_DIR = "__pi_virtual__";
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const MAX_MODULES = 5000;
const STALE_CACHE_MS = 30 * 24 * 60 * 60 * 1000;
const TEMP_GRACE_MS = 60 * 60 * 1000;
const MAX_CACHED_VERSIONS = 2;
const virtualApiHashes = new WeakMap<Record<string, unknown>, string>();

export interface ExtensionModuleCacheOptions {
	aliases?: Record<string, string>;
	virtualModules?: Record<string, unknown>;
	cacheRoot?: string;
	onDiagnostic?: (message: string) => void;
}

/** Cached graph could not represent a package faithfully; the caller must fall back to jiti. */
class CacheUnsupported extends Error {}

/**
 * Load an extension package through the module cache.
 * Returns the module namespace, or undefined when the cache cannot represent it.
 */
export async function importExtensionModuleWithCache(
	entryPath: string,
	options: ExtensionModuleCacheOptions = {},
): Promise<unknown | undefined> {
	if (process.env.PI_EXTENSION_CACHE === "0") return undefined;
	if (!fs.existsSync(entryPath)) {
		options.onDiagnostic?.(`extension module cache skipped for ${entryPath}: entry does not exist`);
		return undefined;
	}

	try {
		const entryFile = fs.realpathSync(entryPath);
		const { root, standalone } = resolveCacheRoot(entryFile);
		const entryRel = toPosix(path.relative(root, entryFile));
		const host: HostModules = {
			aliases: options.aliases ?? {},
			virtualModules: options.virtualModules ?? {},
			shims: new Map(),
		};
		if (options.virtualModules) {
			// Generated shims read the host instances from here; object identity is
			// what keeps extensions sharing the runtime's single pi-tui / pi-ai.
			(globalThis as Record<string, unknown>)[VIRTUAL_GLOBAL] = host.virtualModules;
		}
		const cacheRoot = options.cacheRoot ?? path.join(getCacheDir(), "extensions");
		const { key, slug, origin, files, sources } = cacheKey(root, entryRel, host, standalone, cacheRoot);
		const cacheDir = path.join(cacheRoot, key);
		const cachedEntry = path.join(cacheDir, toCachedPath(entryRel));
		const marker = path.join(cacheDir, ENTRY_MARKER);
		let ready = fs.lstatSync(marker, { throwIfNoEntry: false });
		if (!ready) {
			buildCache({ root, host, cacheDir, files, reachable: sources ?? relativeClosure(root, entryRel) });
			ready = fs.lstatSync(marker);
		}
		if (ready.isDirectory()) {
			// A deferred import may run long after its entry was evaluated. Never recreate
			// the marker here: losing the race against rmdir means this mirror is retiring.
			fs.writeFileSync(path.join(marker, String(process.pid)), "", { flag: "a" });
			removeDeadReaders(marker);
		}
		pruneStaleCaches(cacheDir, slug, origin);
		return await import(pathToFileURL(cachedEntry).href);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		options.onDiagnostic?.(`extension module cache skipped for ${entryPath}: ${reason}`);
		return undefined;
	}
}

interface HostModules {
	aliases: Record<string, string>;
	virtualModules: Record<string, unknown>;
	shims: Map<string, string>;
}

interface CacheRequest {
	root: string;
	host: HostModules;
	cacheDir: string;
	files: string[];
	reachable: Map<string, string>;
}

/** Export names of a host module, or an empty list when the namespace cannot be read. */
function exportNames(namespace: unknown): string[] {
	if (namespace === null || typeof namespace !== "object") return [];
	try {
		return Object.keys(namespace).sort();
	} catch {
		return [];
	}
}

/**
 * Directory that scopes the module graph. A package scopes by its manifest; a
 * loose extension file has no manifest, so its own directory scopes it and the
 * import graph alone decides which files belong together.
 */
function resolveCacheRoot(file: string): { root: string; standalone: boolean } {
	const start = path.dirname(file);
	let dir = start;
	while (true) {
		if (fs.existsSync(path.join(dir, "package.json"))) return { root: dir, standalone: false };
		const parent = path.dirname(dir);
		if (parent === dir) return { root: start, standalone: true };
		dir = parent;
	}
}

function cacheKey(root: string, entryRel: string, host: HostModules, standalone: boolean, cacheRoot: string) {
	// Loose entries must be read to discover imports. Reuse those exact bytes on a miss.
	// For packages, do not read or parse the entire package on a disk hit.
	const sources = standalone ? relativeClosure(root, entryRel) : undefined;
	const files = sources
		? [...sources.keys()].sort()
		: listPackageModules(root, cacheRoot).filter((rel) => !isTestModule(rel) && !DECLARATION.test(rel));
	const fingerprints = files.map((rel) => {
		if (sources) return [rel, crypto.hash("sha256", sources.get(rel)!)];
		const stat = fs.statSync(path.join(root, rel), { bigint: true });
		return [rel, `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`];
	});
	const identity = readPackageIdentity(root, entryRel, standalone);
	let virtualApi = virtualApiHashes.get(host.virtualModules);
	if (!virtualApi) {
		const exports = Object.keys(host.virtualModules).sort().map((key) => [key, exportNames(host.virtualModules[key])]);
		virtualApi = crypto.hash("sha256", JSON.stringify(exports));
		if (Object.isFrozen(host.virtualModules)) virtualApiHashes.set(host.virtualModules, virtualApi);
	}
	const payload = JSON.stringify({
		format: CACHE_FORMAT,
		entry: entryRel,
		package: [identity.name, identity.version],
		node: process.versions.node.split(".")[0],
		aliases: host.aliases,
		virtualApi,
		files: fingerprints,
	});
	const digest = crypto.hash("sha256", payload).slice(0, 16);
	const origin = originHash(root, entryRel);
	return { key: `${identity.slug}-${origin}-${digest}`, slug: identity.slug, origin, files, sources };
}

/**
 * Files a package ships for its own tests, never for the host.
 */
function isTestModule(rel: string): boolean {
	const base = path.basename(rel);
	return rel
		.split("/")
		.slice(0, -1)
		.some((segment) => segment === "__tests__" || segment === "test" || segment === "tests") || TEST_MODULE.test(base);
}

/** Files reachable from the entry through literal relative specifiers. */
function relativeClosure(root: string, entryRel: string): Map<string, string> {
	const sources = new Map<string, string>();
	const pending = [entryRel];
	while (pending.length > 0) {
		const rel = pending.pop() as string;
		if (sources.has(rel)) continue;
		if (sources.size > MAX_MODULES) throw new CacheUnsupported(`${root} has too many modules to cache`);
		let source: string;
		try {
			source = fs.readFileSync(path.join(root, rel), "utf8");
		} catch {
			continue;
		}
		sources.set(rel, source);
		for (const specifier of localSpecifiers(source)) {
			const resolved = resolveModuleFile(path.dirname(path.join(root, rel)), specifier);
			if (!resolved) continue;
			const targetRel = toPosix(path.relative(root, resolved));
			if (targetRel.startsWith("..") || path.isAbsolute(targetRel)) continue;
			pending.push(targetRel);
		}
	}
	return sources;
}

/** Relative or absolute specifiers in static imports and dynamic import() calls. */
function localSpecifiers(source: string): string[] {
	const found: string[] = [];
	for (const match of source.matchAll(new RegExp(STATIC_SPECIFIER.source, "g"))) {
		const specifier = match[3];
		if (specifier.startsWith(".") || specifier.startsWith("/")) found.push(specifier);
	}
	for (const match of source.matchAll(new RegExp(DYNAMIC_SPECIFIER.source, "g"))) {
		const specifier = match[2];
		if (specifier.startsWith(".") || specifier.startsWith("/")) found.push(specifier);
	}
	return found;
}

/** Stable origin id so two packages or loose files that share a slug do not share a cache namespace. */
function originHash(root: string, entryRel: string): string {
	return crypto.createHash("sha256").update(`${root}\0${entryRel}`).digest("hex").slice(0, 16);
}

function readPackageIdentity(root: string, entryRel: string, standalone: boolean) {
	if (standalone) {
		// A loose extension file is its own identity; the entry name is the slug.
		const name = path.basename(entryRel, path.extname(entryRel));
		const slug = name.replace(/[^a-z0-9.-]+/gi, "_").replace(/^_+|_+$/g, "");
		return { slug: slug || "extension", name, version: "0" };
	}
	let name = path.basename(root);
	let version = "0";
	try {
		const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
			name?: string;
			version?: string;
		};
		name = manifest.name ?? name;
		version = manifest.version ?? version;
	} catch {
		// Even without metadata, the module fingerprints still invalidate the mirror.
	}
	const slug = name.replace(/[^a-z0-9.-]+/gi, "_").replace(/^_+|_+$/g, "");
	return { slug: slug || "extension", name, version };
}

function listPackageModules(root: string, cacheRoot: string): string[] {
	// The agent directory can itself have a package.json. Its output is not source.
	const output = fs.existsSync(cacheRoot) ? fs.realpathSync.native(cacheRoot) : path.resolve(cacheRoot);
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (full !== output) walk(full);
				continue;
			}
			if (entry.isSymbolicLink()) continue;
			if (!MODULE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
			out.push(toPosix(path.relative(root, full)));
			if (out.length > MAX_MODULES) throw new CacheUnsupported(`${root} has too many modules to cache`);
		}
	};
	walk(root);
	return out.sort();
}

/** Readers live as long as Node's ESM cache. Reap them on access, including after a crash. */
function removeDeadReaders(marker: string): void {
	for (const name of fs.readdirSync(marker)) {
		if (/^\d+$/.test(name) && !isProcessAlive(Number(name))) fs.rmSync(path.join(marker, name), { force: true });
	}
}

/** Drop cache entries for older versions of the same package so updates do not accumulate. */
function pruneStaleCaches(cacheDir: string, slug: string, origin: string): void {
	const parent = path.dirname(cacheDir);
	let entries: string[];
	try {
		entries = fs.readdirSync(parent);
	} catch {
		return;
	}
	const own = path.basename(cacheDir);
	const cutoff = Date.now() - STALE_CACHE_MS;
	const survivors: { name: string; mtimeMs: number }[] = [];
	// Only current-format dirs of this origin (`${slug}-${origin}-${contentHash}`).
	// Older `${slug}-${digest}` leftovers stay in place: that name cannot identify
	// an origin, and a prefix match would delete other extensions.
	const sameOrigin = new RegExp(`^${escapeRegex(slug)}-${origin}-[0-9a-f]{16}$`);
	for (const entry of entries) {
		if (entry === own) continue;
		const temp = /-[0-9a-f]{16}\.tmp-(\d+)-[a-z0-9]+$/i.exec(entry);
		if (!temp && !sameOrigin.test(entry)) continue;
		const candidate = path.join(parent, entry);
		try {
			const stat = fs.lstatSync(candidate);
			if (!stat.isDirectory()) continue;
			if (temp) {
				if (stat.mtimeMs < Date.now() - TEMP_GRACE_MS && !isProcessAlive(Number(temp[1]))) {
					fs.rmSync(candidate, { recursive: true, force: true });
				}
			} else {
				survivors.push({ name: entry, mtimeMs: stat.mtimeMs });
			}
		} catch {
			// Another process may be using it; skipping is always safe.
		}
	}
	// Keep this entry and the newest previous version, plus any still in use.
	survivors.sort((a, b) => b.mtimeMs - a.mtimeMs);
	for (const [index, stale] of survivors.entries()) {
		if (index < MAX_CACHED_VERSIONS - 1 && stale.mtimeMs >= cutoff) continue;
		const candidate = path.join(parent, stale.name);
		try {
			const marker = path.join(candidate, ENTRY_MARKER);
			if (fs.lstatSync(marker).isDirectory()) {
				removeDeadReaders(marker);
				// Atomic with reader creation: a nonempty directory cannot be removed.
				fs.rmdirSync(marker);
			}
			fs.rmSync(candidate, { recursive: true, force: true });
		} catch {
			// Live readers or another process pruning the same version.
		}
	}
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function buildCache(request: CacheRequest): void {
	const { host, cacheDir } = request;
	// The caller only builds on a miss; a concurrent process publishing the same entry
	// is handled by the rename below.
	// Transpile before touching the filesystem: an unsupported package must not
	// leave a half-built cache directory behind.
	const bareDependencies = new Map<string, string>();
	const modules = transpiledGraph(request, bareDependencies);
	fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
	const tempDir = fs.mkdtempSync(`${cacheDir}.tmp-${process.pid}-`);
	try {
		let deferred = false;
		for (const [rel, code] of modules) {
			deferred ||= /\bimport\s*[(\/]/.test(code);
			const target = path.join(tempDir, toCachedPath(rel));
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, code);
		}
		if (host.shims.size > 0) {
			fs.mkdirSync(path.join(tempDir, VIRTUAL_DIR), { recursive: true });
			for (const [specifier, rel] of host.shims) {
				fs.writeFileSync(path.join(tempDir, rel), shimSource(specifier, host.virtualModules[specifier]));
			}
		}
		fs.writeFileSync(path.join(tempDir, "package.json"), `${JSON.stringify({ type: "module" }, null, "\t")}\n`);
		linkDependencies(tempDir, bareDependencies);
		// Static graphs need no writes on a hit. Only graphs with possible import()
		// calls need a marker directory for their live readers.
		const marker = path.join(tempDir, ENTRY_MARKER);
		if (deferred) fs.mkdirSync(marker);
		else fs.writeFileSync(marker, "");
		try {
			fs.renameSync(tempDir, cacheDir);
		} catch (error) {
			// Only a successfully published competing mirror counts as a cache hit.
			if (!fs.existsSync(path.join(cacheDir, ENTRY_MARKER))) throw error;
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	} catch (error) {
		fs.rmSync(tempDir, { recursive: true, force: true });
		throw error;
	}
}

/** Record only modules referenced by the graph, including literal deferred imports. */
function virtualShimPath(specifier: string, host: HostModules): string | undefined {
	if (!Object.hasOwn(host.virtualModules, specifier)) return undefined;
	const existing = host.shims.get(specifier);
	if (existing) return existing;
	const rel = `${VIRTUAL_DIR}/${host.shims.size}-${specifier.replace(/[^a-z0-9]+/gi, "_")}.js`;
	host.shims.set(specifier, rel);
	return rel;
}

function shimSource(specifier: string, namespace: unknown): string {
	const lines = [`const host = globalThis.${VIRTUAL_GLOBAL}[${JSON.stringify(specifier)}];`];
	const exports = exportNames(namespace);
	const names = exports.filter((name) => name !== "default");
	const renamed: string[] = [];
	for (const [index, name] of names.entries()) {
		if (IDENTIFIER.test(name)) {
			lines.push(`export const ${name} = host[${JSON.stringify(name)}];`);
			continue;
		}
		lines.push(`const __export${index} = host[${JSON.stringify(name)}];`);
		renamed.push(`__export${index} as ${JSON.stringify(name)}`);
	}
	if (renamed.length > 0) lines.push(`export { ${renamed.join(", ")} };`);
	if (exports.includes("default")) lines.push("export default host.default;");
	lines.push("");
	return lines.join("\n");
}

/** Relative specifier from one cached module directory to another, POSIX separators. */
function relativeSpecifier(fromDir: string, target: string): string {
	const relative = toPosix(path.relative(fromDir, target));
	return relative.startsWith(".") ? relative : `./${relative}`;
}

/** Cached modules resolve bare specifiers through links to the packages they actually import. */
function linkDependencies(cacheDir: string, bareDependencies: Map<string, string>): void {
	if (bareDependencies.size === 0) return;
	const nodeModules = path.join(cacheDir, "node_modules");
	fs.mkdirSync(nodeModules, { recursive: true });
	for (const [name, directory] of bareDependencies) {
		const target = path.join(nodeModules, name);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		if (!fs.existsSync(target)) fs.symlinkSync(directory, target, "dir");
	}
}

/** Package name a bare specifier belongs to: "@scope/name" or "name". */
function packageNameOf(specifier: string): string | undefined {
	const parts = specifier.split("/");
	if (specifier.startsWith("@")) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined;
	return parts[0]?.length ? parts[0] : undefined;
}

/**
 * Resolve one bare specifier the way the installed package would (pnpm keeps most
 * dependencies in the shared store rather than in the package's own node_modules),
 * then link that directory into the cache so Node resolves it natively too.
 */
function locateBareDependency(importer: string, specifier: string): { name: string; directory: string } | undefined {
	const name = packageNameOf(specifier);
	if (!name || specifier.startsWith("node:")) return undefined;
	let resolved: string;
	try {
		resolved = createRequire(importer).resolve(specifier);
	} catch {
		// Builtins and unresolvable peers stay untouched; native linking then fails
		// and the caller falls back to jiti.
		return undefined;
	}
	let directory = path.dirname(resolved);
	while (true) {
		if (fs.existsSync(path.join(directory, "package.json"))) return { name, directory };
		const parent = path.dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}

/** Transpile every module reachable from the entry, rewriting specifiers to their cached targets. */
function transpiledGraph(request: CacheRequest, bareDependencies: Map<string, string>): Map<string, string> {
	const { root, host, files: pending, reachable } = request;
	const files = new Map<string, string>();
	// Only reachable files are mandatory; dev scripts can have unresolved dependencies.
	while (pending.length > 0) {
		const rel = pending.pop() as string;
		if (files.has(rel)) continue;
		if (files.size > MAX_MODULES) throw new CacheUnsupported(`${root} has too many modules to cache`);
		const source = reachable.get(rel) ?? fs.readFileSync(path.join(root, rel), "utf8");
		let module: RewrittenModule;
		try {
			module = rewriteModuleSource(root, rel, source, host);
		} catch (error) {
			if (reachable.has(rel)) throw error;
			continue;
		}
		for (const [name, directory] of module.bare) bareDependencies.set(name, directory);
		files.set(rel, module.code);
		for (const dependency of module.dependencies) {
			if (!files.has(dependency)) pending.push(dependency);
		}
	}
	return files;
}

interface RewrittenModule {
	code: string;
	dependencies: string[];
	bare: Map<string, string>;
}

function rewriteModuleSource(root: string, rel: string, source: string, host: HostModules): RewrittenModule {
	const extension = path.extname(rel).toLowerCase();
	if (!TRANSPILE_EXTENSIONS.has(extension) && !COPY_EXTENSIONS.has(extension)) {
		throw new CacheUnsupported(`unsupported module type ${rel}`);
	}
	const originalFile = path.join(root, rel);
	const originalDir = path.dirname(originalFile);
	const dependencies: string[] = [];
	const bare = new Map<string, string>();
	let code = TRANSPILE_EXTENSIONS.has(extension)
		? stripTypeScriptTypes(source, { mode: "transform" })
		: source;

	/* Rewrites one specifier to its cached target. Bare specifiers that are not
	 * aliased stay untouched: they resolve through the linked node_modules tree,
	 * exactly as they would from the installed package. */
	const rewriteSpecifier = (specifier: string): string | undefined => {
		const shim = virtualShimPath(specifier, host);
		if (shim) return relativeSpecifier(path.dirname(rel), shim);
		const aliased = resolveAlias(specifier, host.aliases);
		if (aliased) return pathToFileURL(aliased).href;
		if (!specifier.startsWith(".") && !specifier.startsWith("/")) {
			const dependency = locateBareDependency(originalFile, specifier);
			if (dependency) bare.set(dependency.name, dependency.directory);
			return undefined;
		}
		const resolved = resolveModuleFile(originalDir, specifier);
		if (!resolved) {
			throw new CacheUnsupported(`${rel} imports an unresolved specifier ${specifier}`);
		}
		const targetRel = toPosix(path.relative(root, resolved));
		if (targetRel.startsWith("..") || path.isAbsolute(targetRel)) {
			throw new CacheUnsupported(`${rel} imports ${targetRel} from outside its package`);
		}
		dependencies.push(targetRel);
		const cacheTarget = toCachedPath(targetRel);
		const relative = toPosix(path.relative(path.dirname(rel), cacheTarget));
		return relative.startsWith(".") ? relative : `./${relative}`;
	};

	code = code.replace(DYNAMIC_SPECIFIER, (match: string, quote: string, specifier: string) => {
		const rewritten = rewriteSpecifier(specifier);
		return rewritten === undefined ? match : `import(${quote}${rewritten}${quote})`;
	});
	code = code.replace(STATIC_SPECIFIER, (match: string, prefix: string, quote: string, specifier: string) => {
		const rewritten = rewriteSpecifier(specifier);
		return rewritten === undefined ? match : `${prefix}${quote}${rewritten}${quote}`;
	});

	const importMeta = rewriteImportMeta(code, originalFile);
	const rewritten = `${importMeta.preamble.join("\n")}${importMeta.preamble.length > 0 ? "\n" : ""}${importMeta.code}`;
	// A computed specifier is cacheable only when that import()'s argument is
	// rooted at this module's rewritten location bindings.
	if (hasUnsupportedComputedImport(rewritten)) {
		throw new CacheUnsupported(`${rel} imports a specifier computed at runtime`);
	}
	return {
		code: rewritten,
		dependencies,
		bare,
	};
}

/**
 * True when some computed import() argument is not a string literal and is not
 * rooted at this module's rewritten location bindings. `import` and `(` may be
 * separated by ECMAScript whitespace or comments. Import calls inside strings,
 * templates, and comments are ignored; calls inside template interpolations
 * are not.
 */
function hasUnsupportedComputedImport(code: string): boolean {
	return hasUnsupportedComputedImportIn(code, 0, code.length);
}

function hasUnsupportedComputedImportIn(code: string, start: number, end: number): boolean {
	let i = start;
	while (i < end) {
		const c = code[i];
		if (c === "'" || c === '"') {
			i = skipQuoted(code, i);
			continue;
		}
		if (c === "`") {
			if (hasUnsupportedComputedImportInTemplate(code, i, end)) return true;
			i = skipTemplate(code, i);
			continue;
		}
		if (c === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
			i = skipComment(code, i);
			continue;
		}
		if (isIdentifierStart(c)) {
			const identStart = i;
			i++;
			while (i < end && isIdentifierPart(code[i])) i++;
			if (code.slice(identStart, i) !== "import") continue;
			const open = skipTrivia(code, i, end);
			if (open >= end || code[open] !== "(") continue;
			const close = indexOfMatchingParen(code, open);
			if (close < 0 || close > end) return true;
			const argument = code.slice(open + 1, close);
			if (!isLiteralImportArgument(argument) && !argumentIsLocationRooted(argument)) return true;
			i = open + 1;
			continue;
		}
		i++;
	}
	return false;
}

function hasUnsupportedComputedImportInTemplate(code: string, start: number, end: number): boolean {
	let i = start + 1;
	while (i < end) {
		if (code[i] === "\\") {
			i += 2;
			continue;
		}
		if (code[i] === "`") return false;
		if (code[i] === "$" && code[i + 1] === "{") {
			const exprEnd = skipTemplateExpression(code, i + 2);
			if (hasUnsupportedComputedImportIn(code, i + 2, Math.min(exprEnd - 1, end))) return true;
			i = exprEnd;
			continue;
		}
		i++;
	}
	return false;
}

/** True when the argument is a single string literal, possibly surrounded by comments or whitespace. */
function isLiteralImportArgument(argument: string): boolean {
	let i = skipTrivia(argument, 0);
	if (argument[i] !== "'" && argument[i] !== '"') return false;
	i = skipQuoted(argument, i);
	i = skipTrivia(argument, i);
	return i === argument.length;
}

/**
 * True when the argument is a single expression rooted at a rewritten location
 * binding. A binding identifier, concatenation or a template that starts at
 * such a binding, `__piResolve(...)`, and `new URL(...)` with a location-rooted
 * argument (including `.href` / `.pathname` and `.toString()` / `.toJSON()` on
 * that URL) are rooted. Other property access and method calls are not.
 * Mentioning a binding elsewhere is not.
 */
function argumentIsLocationRooted(argument: string): boolean {
	const parsed = parseExpr(argument, 0, argument.length);
	if (!parsed) return false;
	return isLocationRooted(parsed.kind) && skipTrivia(argument, parsed.next) === argument.length;
}

/** Path or URL location, the `__piResolve` function, or a URL stringifier method. */
type LocationKind = "none" | "path" | "url" | "resolve" | "urlStringify";

interface ParsedExpr {
	next: number;
	kind: LocationKind;
}

/** URL instance members that themselves denote a location. */
const URL_LOCATION_PROPS = new Set(["href", "pathname"]);

/** URL instance methods whose call result denotes a location. */
const URL_LOCATION_METHODS = new Set(["toString", "toJSON"]);

function isLocationRooted(kind: LocationKind): boolean {
	return kind === "path" || kind === "url";
}

function kindOfBinding(name: string): LocationKind {
	if (name === "__piResolve") return "resolve";
	if (LOCATION_BINDINGS.has(name)) return "path";
	return "none";
}

function kindAfterProperty(kind: LocationKind, name: string): LocationKind {
	if (kind !== "url") return "none";
	if (URL_LOCATION_PROPS.has(name)) return "path";
	if (URL_LOCATION_METHODS.has(name)) return "urlStringify";
	return "none";
}

function kindAfterCall(kind: LocationKind): LocationKind {
	if (kind === "resolve" || kind === "urlStringify") return "path";
	return "none";
}

function parseExpr(code: string, start: number, end: number): ParsedExpr | undefined {
	return parseComma(code, start, end);
}

function parseComma(code: string, start: number, end: number): ParsedExpr | undefined {
	const first = parseCond(code, start, end);
	if (!first) return undefined;
	let next = first.next;
	let kind = first.kind;
	while (true) {
		const i = skipTrivia(code, next, end);
		if (i >= end || code[i] !== ",") break;
		const right = parseCond(code, i + 1, end);
		if (!right) return undefined;
		kind = "none";
		next = right.next;
	}
	return { next, kind };
}

function parseCond(code: string, start: number, end: number): ParsedExpr | undefined {
	const test = parseBin(code, start, end, 1);
	if (!test) return undefined;
	const i = skipTrivia(code, test.next, end);
	if (i >= end || code[i] !== "?" || code[i + 1] === "?" || code[i + 1] === ".") return test;
	const consequent = parseCond(code, i + 1, end);
	if (!consequent) return undefined;
	const colon = skipTrivia(code, consequent.next, end);
	if (colon >= end || code[colon] !== ":") return undefined;
	const alternate = parseCond(code, colon + 1, end);
	if (!alternate) return undefined;
	return { next: alternate.next, kind: "none" };
}

const BIN_OPS: Array<[string, number]> = [
	["??", 1],
	["||", 1],
	["&&", 2],
	["|", 3],
	["^", 4],
	["&", 5],
	["===", 6],
	["!==", 6],
	["==", 6],
	["!=", 6],
	["<<=", 8],
	[">>=", 8],
	["<=", 7],
	[">=", 7],
	["<<", 8],
	[">>>", 8],
	[">>", 8],
	["<", 7],
	[">", 7],
	["+", 9],
	["-", 9],
	["**", 11],
	["*", 10],
	["/", 10],
	["%", 10],
];

function peekBinOp(code: string, start: number, end: number): { op: string; next: number; prec: number } | undefined {
	const i = skipTrivia(code, start, end);
	if (i >= end) return undefined;
	if (isIdentifierStart(code[i])) {
		let j = i + 1;
		while (j < end && isIdentifierPart(code[j])) j++;
		const word = code.slice(i, j);
		if ((word === "in" || word === "instanceof") && (j >= end || !isIdentifierPart(code[j]))) {
			return { op: word, next: j, prec: 7 };
		}
		return undefined;
	}
	for (const [op, prec] of BIN_OPS) {
		if (i + op.length > end || !code.startsWith(op, i)) continue;
		const after = code[i + op.length];
		if (op === "+" || op === "-" || op === "*" || op === "/" || op === "%" || op === "&" || op === "|" || op === "^") {
			if (after === "=") return undefined;
			if (op.length === 1 && after === op) continue;
		}
		if (op === "**" && after === "=") return undefined;
		if ((op === "<<" || op === ">>" || op === ">>>") && after === "=") return undefined;
		return { op, next: i + op.length, prec };
	}
	return undefined;
}

function parseBin(code: string, start: number, end: number, minPrec: number): ParsedExpr | undefined {
	let left = parseUnary(code, start, end);
	if (!left) return undefined;
	while (true) {
		const op = peekBinOp(code, left.next, end);
		if (!op || op.prec < minPrec) break;
		const nextMin = op.op === "**" ? op.prec : op.prec + 1;
		const right = parseBin(code, op.next, end, nextMin);
		if (!right) return undefined;
		left = {
			next: right.next,
			kind: op.op === "+" && isLocationRooted(left.kind) ? "path" : "none",
		};
	}
	return left;
}

const UNARY_WORDS = new Set(["void", "typeof", "delete", "await"]);

function parseUnary(code: string, start: number, end: number): ParsedExpr | undefined {
	const i = skipTrivia(code, start, end);
	if (i >= end) return undefined;
	if (code.startsWith("++", i) || code.startsWith("--", i)) {
		const inner = parseUnary(code, i + 2, end);
		return inner ? { next: inner.next, kind: "none" } : undefined;
	}
	const ch = code[i];
	if (ch === "+" || ch === "-" || ch === "!" || ch === "~") {
		const inner = parseUnary(code, i + 1, end);
		return inner ? { next: inner.next, kind: "none" } : undefined;
	}
	if (isIdentifierStart(ch)) {
		let j = i + 1;
		while (j < end && isIdentifierPart(code[j])) j++;
		const word = code.slice(i, j);
		if (UNARY_WORDS.has(word) && (j >= end || !isIdentifierPart(code[j]))) {
			const inner = parseUnary(code, j, end);
			return inner ? { next: inner.next, kind: "none" } : undefined;
		}
	}
	return parsePostfix(code, i, end);
}

function parsePostfix(code: string, start: number, end: number): ParsedExpr | undefined {
	let expr = parsePrimary(code, start, end);
	if (!expr) return undefined;
	while (true) {
		const i = skipTrivia(code, expr.next, end);
		if (i >= end) return expr;
		if (code.startsWith("?.", i)) {
			const after = skipTrivia(code, i + 2, end);
			if (after < end && code[after] === "(") {
				const args = parseArgList(code, after + 1, end);
				if (!args) return undefined;
				expr = { next: args.next, kind: kindAfterCall(expr.kind) };
				continue;
			}
			if (after < end && code[after] === "[") {
				const index = parseExpr(code, after + 1, end);
				if (!index) return undefined;
				const close = skipTrivia(code, index.next, end);
				if (close >= end || code[close] !== "]") return undefined;
				expr = { next: close + 1, kind: "none" };
				continue;
			}
			const ident = readIdentifier(code, after, end);
			if (!ident) return undefined;
			expr = { next: ident.next, kind: kindAfterProperty(expr.kind, ident.name) };
			continue;
		}
		if (code[i] === "." && code[i + 1] !== ".") {
			const ident = readIdentifier(code, skipTrivia(code, i + 1, end), end);
			if (!ident) return undefined;
			expr = { next: ident.next, kind: kindAfterProperty(expr.kind, ident.name) };
			continue;
		}
		if (code[i] === "[") {
			const index = parseExpr(code, i + 1, end);
			if (!index) return undefined;
			const close = skipTrivia(code, index.next, end);
			if (close >= end || code[close] !== "]") return undefined;
			expr = { next: close + 1, kind: "none" };
			continue;
		}
		if (code[i] === "(") {
			const args = parseArgList(code, i + 1, end);
			if (!args) return undefined;
			expr = { next: args.next, kind: kindAfterCall(expr.kind) };
			continue;
		}
		if (code[i] === "`") {
			const tagged = skipTemplateUntil(code, i, end);
			if (tagged < 0) return undefined;
			expr = { next: tagged, kind: "none" };
			continue;
		}
		if (code.startsWith("++", i) || code.startsWith("--", i)) {
			expr = { next: i + 2, kind: "none" };
			continue;
		}
		return expr;
	}
}

function parsePrimary(code: string, start: number, end: number): ParsedExpr | undefined {
	const i = skipTrivia(code, start, end);
	if (i >= end) return undefined;
	const c = code[i];
	if (c === "'" || c === '"') {
		const next = skipQuotedUntil(code, i, end);
		return next < 0 ? undefined : { next, kind: "none" };
	}
	if (c === "`") return parseTemplate(code, i, end);
	if (c === "(") {
		const inner = parseExpr(code, i + 1, end);
		if (!inner) return undefined;
		const close = skipTrivia(code, inner.next, end);
		if (close >= end || code[close] !== ")") return undefined;
		return { next: close + 1, kind: inner.kind };
	}
	if (c === "[" || c === "{") {
		const next = skipBalancedUntil(code, i, end);
		return next < 0 ? undefined : { next, kind: "none" };
	}
	if (c === "/" && code[i + 1] !== "/" && code[i + 1] !== "*") {
		const next = skipRegexUntil(code, i, end);
		return next < 0 ? undefined : { next, kind: "none" };
	}
	if (c !== undefined && ((c >= "0" && c <= "9") || (c === "." && i + 1 < end && code[i + 1] >= "0" && code[i + 1] <= "9"))) {
		return { next: skipNumber(code, i, end), kind: "none" };
	}
	const ident = readIdentifier(code, i, end);
	if (!ident) return undefined;
	if (ident.name === "new") return parseNew(code, ident.next, end);
	return { next: ident.next, kind: kindOfBinding(ident.name) };
}

function parseNew(code: string, start: number, end: number): ParsedExpr | undefined {
	const ctorStart = skipTrivia(code, start, end);
	const ident = readIdentifier(code, ctorStart, end);
	if (ident?.name === "URL") {
		const open = skipTrivia(code, ident.next, end);
		if (open < end && code[open] === "(") {
			const args = parseArgList(code, open + 1, end);
			if (!args) return undefined;
			return { next: args.next, kind: args.hasLocation ? "url" : "none" };
		}
	}
	const ctor = parsePostfix(code, ctorStart, end);
	if (!ctor) return undefined;
	const after = skipTrivia(code, ctor.next, end);
	if (after < end && code[after] === "(") {
		const args = parseArgList(code, after + 1, end);
		if (!args) return undefined;
		return { next: args.next, kind: "none" };
	}
	return { next: ctor.next, kind: "none" };
}

function parseArgList(code: string, start: number, end: number): { next: number; hasLocation: boolean } | undefined {
	let i = skipTrivia(code, start, end);
	if (i < end && code[i] === ")") return { next: i + 1, hasLocation: false };
	let hasLocation = false;
	while (i < end) {
		const arg = parseCond(code, i, end);
		if (!arg) return undefined;
		if (isLocationRooted(arg.kind)) hasLocation = true;
		i = skipTrivia(code, arg.next, end);
		if (i < end && code[i] === ",") {
			i = skipTrivia(code, i + 1, end);
			if (i < end && code[i] === ")") return { next: i + 1, hasLocation };
			continue;
		}
		if (i < end && code[i] === ")") return { next: i + 1, hasLocation };
		return undefined;
	}
	return undefined;
}

function parseTemplate(code: string, start: number, end: number): ParsedExpr | undefined {
	if (start >= end || code[start] !== "`") return undefined;
	let i = start + 1;
	let first = true;
	let kind: LocationKind = "none";
	let prefixEmpty = true;
	while (i < end) {
		if (code[i] === "\\") {
			if (first) prefixEmpty = false;
			i += 2;
			continue;
		}
		if (code[i] === "`") {
			if (first) kind = "none";
			return { next: i + 1, kind };
		}
		if (code[i] === "$" && i + 1 < end && code[i + 1] === "{") {
			const interp = parseExpr(code, i + 2, end);
			if (!interp) return undefined;
			const close = skipTrivia(code, interp.next, end);
			if (close >= end || code[close] !== "}") return undefined;
			if (first) kind = prefixEmpty && isLocationRooted(interp.kind) ? "path" : "none";
			first = false;
			i = close + 1;
			continue;
		}
		if (first) prefixEmpty = false;
		i++;
	}
	return undefined;
}

function readIdentifier(code: string, start: number, end: number): { name: string; next: number } | undefined {
	const i = skipTrivia(code, start, end);
	if (i >= end || !isIdentifierStart(code[i])) return undefined;
	let j = i + 1;
	while (j < end && isIdentifierPart(code[j])) j++;
	return { name: code.slice(i, j), next: j };
}

function skipQuotedUntil(code: string, start: number, end: number): number {
	const next = skipQuoted(code, start);
	return next > end ? -1 : next;
}

function skipTemplateUntil(code: string, start: number, end: number): number {
	const next = skipTemplate(code, start);
	return next > end ? -1 : next;
}

function skipBalancedUntil(code: string, start: number, end: number): number {
	const open = code[start];
	const close = open === "[" ? "]" : open === "{" ? "}" : open === "(" ? ")" : undefined;
	if (!close) return -1;
	let depth = 0;
	let i = start;
	while (i < end) {
		const c = code[i];
		if (c === open) {
			depth++;
			i++;
			continue;
		}
		if (c === close) {
			depth--;
			i++;
			if (depth === 0) return i;
			continue;
		}
		if (c === "'" || c === '"') {
			i = skipQuoted(code, i);
			continue;
		}
		if (c === "`") {
			i = skipTemplate(code, i);
			continue;
		}
		if (c === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
			i = skipComment(code, i, end);
			continue;
		}
		if (open !== "(" && c === "(") {
			const next = skipBalancedUntil(code, i, end);
			if (next < 0) return -1;
			i = next;
			continue;
		}
		if (open !== "[" && c === "[") {
			const next = skipBalancedUntil(code, i, end);
			if (next < 0) return -1;
			i = next;
			continue;
		}
		if (open !== "{" && c === "{") {
			const next = skipBalancedUntil(code, i, end);
			if (next < 0) return -1;
			i = next;
			continue;
		}
		i++;
	}
	return -1;
}

function skipRegexUntil(code: string, start: number, end: number): number {
	let i = start + 1;
	let inClass = false;
	while (i < end) {
		const c = code[i];
		if (c === "\\") {
			i += 2;
			continue;
		}
		if (c === "[" && !inClass) {
			inClass = true;
			i++;
			continue;
		}
		if (c === "]" && inClass) {
			inClass = false;
			i++;
			continue;
		}
		if (c === "/" && !inClass) {
			i++;
			while (i < end && isIdentifierPart(code[i])) i++;
			return i;
		}
		if (isECMAScriptLineTerminator(c)) return -1;
		i++;
	}
	return -1;
}

function skipNumber(code: string, start: number, end: number): number {
	let i = start;
	if (code[i] === "0" && i + 1 < end) {
		const x = code[i + 1];
		if (x === "x" || x === "X" || x === "o" || x === "O" || x === "b" || x === "B") {
			i += 2;
			while (i < end && (isIdentifierPart(code[i]) || code[i] === "_")) i++;
			return i;
		}
	}
	while (i < end && ((code[i] >= "0" && code[i] <= "9") || code[i] === "_")) i++;
	if (i < end && code[i] === ".") {
		i++;
		while (i < end && ((code[i] >= "0" && code[i] <= "9") || code[i] === "_")) i++;
	}
	if (i < end && (code[i] === "e" || code[i] === "E")) {
		i++;
		if (i < end && (code[i] === "+" || code[i] === "-")) i++;
		while (i < end && ((code[i] >= "0" && code[i] <= "9") || code[i] === "_")) i++;
	}
	if (i < end && code[i] === "n") i++;
	return i;
}

function indexOfMatchingParen(code: string, open: number): number {
	let depth = 0;
	let i = open;
	while (i < code.length) {
		const c = code[i];
		if (c === "(") {
			depth++;
			i++;
			continue;
		}
		if (c === ")") {
			depth--;
			if (depth === 0) return i;
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			i = skipQuoted(code, i);
			continue;
		}
		if (c === "`") {
			i = skipTemplate(code, i);
			continue;
		}
		if (c === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
			i = skipComment(code, i);
			continue;
		}
		i++;
	}
	return -1;
}

function skipQuoted(code: string, start: number): number {
	const quote = code[start];
	let i = start + 1;
	while (i < code.length) {
		if (code[i] === "\\") {
			i += 2;
			continue;
		}
		if (code[i] === quote) return i + 1;
		i++;
	}
	return i;
}

function skipTemplate(code: string, start: number): number {
	let i = start + 1;
	while (i < code.length) {
		if (code[i] === "\\") {
			i += 2;
			continue;
		}
		if (code[i] === "`") return i + 1;
		if (code[i] === "$" && code[i + 1] === "{") {
			i = skipTemplateExpression(code, i + 2);
			continue;
		}
		i++;
	}
	return i;
}

function skipTemplateExpression(code: string, start: number): number {
	let depth = 1;
	let i = start;
	while (i < code.length && depth > 0) {
		const c = code[i];
		if (c === "'" || c === '"') {
			i = skipQuoted(code, i);
			continue;
		}
		if (c === "`") {
			i = skipTemplate(code, i);
			continue;
		}
		if (c === "{") {
			depth++;
			i++;
			continue;
		}
		if (c === "}") {
			depth--;
			i++;
			continue;
		}
		if (c === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
			i = skipComment(code, i);
			continue;
		}
		i++;
	}
	return i;
}

function skipComment(code: string, start: number, end = code.length): number {
	if (code[start] === "/" && start + 1 < end && code[start + 1] === "/") {
		let i = start + 2;
		while (i < end && !isECMAScriptLineTerminator(code[i])) i++;
		return i;
	}
	if (code[start] === "/" && start + 1 < end && code[start + 1] === "*") {
		const close = code.indexOf("*/", start + 2);
		if (close < 0 || close + 2 > end) return end;
		return close + 2;
	}
	return start;
}

/** Skips ECMAScript WhiteSpace, LineTerminator, and comments. */
function skipTrivia(code: string, start: number, end = code.length): number {
	let i = start;
	while (i < end) {
		if (isECMAScriptWhitespace(code[i])) {
			i++;
			continue;
		}
		if (code[i] === "/" && i + 1 < end && (code[i + 1] === "/" || code[i + 1] === "*")) {
			const next = skipComment(code, i, end);
			if (next === i) break;
			i = next;
			continue;
		}
		break;
	}
	return i;
}

/** ECMAScript WhiteSpace or LineTerminator. */
function isECMAScriptWhitespace(ch: string | undefined): boolean {
	if (ch === undefined) return false;
	const cp = ch.charCodeAt(0);
	switch (cp) {
		case 0x09:
		case 0x0a:
		case 0x0b:
		case 0x0c:
		case 0x0d:
		case 0x20:
		case 0xa0:
		case 0x1680:
		case 0x2028:
		case 0x2029:
		case 0x202f:
		case 0x205f:
		case 0x3000:
		case 0xfeff:
			return true;
		default:
			return cp >= 0x2000 && cp <= 0x200a;
	}
}

function isECMAScriptLineTerminator(ch: string | undefined): boolean {
	if (ch === undefined) return false;
	const cp = ch.charCodeAt(0);
	return cp === 0x0a || cp === 0x0d || cp === 0x2028 || cp === 0x2029;
}

function isIdentifierStart(ch: string | undefined): boolean {
	return ch !== undefined && ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_" || ch === "$");
}

function isIdentifierPart(ch: string | undefined): boolean {
	return isIdentifierStart(ch) || (ch !== undefined && ch >= "0" && ch <= "9");
}

/**
 * Extension modules locate assets next to their sources through `import.meta.url`
 * (helper scripts, sibling entry files). Cached copies live elsewhere, so those
 * expressions must keep pointing at the installed package.
 */
function rewriteImportMeta(code: string, originalFile: string): { code: string; preamble: string[] } {
	if (!code.includes("import.meta.")) return { code, preamble: [] };
	const preamble: string[] = [];
	let next = code.split("import.meta.filename").join("__piModuleFilename");
	next = next.split("import.meta.dirname").join("__piModuleDirname");
	next = next.split("import.meta.url").join("__piModuleUrl");
	if (next.includes("__piModuleFilename")) {
		preamble.push(`const __piModuleFilename = ${JSON.stringify(originalFile)};`);
	}
	if (next.includes("__piModuleDirname")) {
		preamble.push(`const __piModuleDirname = ${JSON.stringify(path.dirname(originalFile))};`);
	}
	if (next.includes("__piModuleUrl")) {
		preamble.push(`const __piModuleUrl = ${JSON.stringify(pathToFileURL(originalFile).href)};`);
	}
	if (next.includes("import.meta.resolve")) {
		// Resolve as the installed package would, not as the cache directory would.
		next = next.split("import.meta.resolve").join("__piResolve");
		if (!preamble.some((line) => line.startsWith("const __piModuleUrl"))) {
			preamble.push(`const __piModuleUrl = ${JSON.stringify(pathToFileURL(originalFile).href)};`);
		}
		preamble.push('import { createRequire as __piCreateRequire } from "node:module";');
		preamble.push('import { pathToFileURL as __piPathToFileURL } from "node:url";');
		preamble.push(
			`const __piResolve = (specifier, parent) => { const resolved = __piCreateRequire(parent ?? __piModuleUrl).resolve(specifier); return /^[a-z]+:/i.test(resolved) ? resolved : __piPathToFileURL(resolved).href; };`,
		);
	}
	return { code: next, preamble };
}

function resolveAlias(specifier: string, aliases: Record<string, string>): string | undefined {
	const parts = specifier.split("/");
	const prefixLength = specifier.startsWith("@") ? 2 : 1;
	for (let count = parts.length; count >= prefixLength; count--) {
		const head = parts.slice(0, count).join("/");
		const target = aliases[head];
		if (target) {
			const rest = parts.slice(count).join("/");
			return rest.length > 0 ? path.join(target, rest) : target;
		}
	}
	return undefined;
}

function resolveModuleFile(fromDir: string, specifier: string): string | undefined {
	const base = path.resolve(fromDir, specifier);
	const extension = path.extname(base).toLowerCase();
	const candidates = [base];
	if (extension === ".js") {
		const stem = base.slice(0, -3);
		candidates.push(`${stem}.ts`, `${stem}.mts`);
	}
	if (extension === "") {
		for (const suffix of [".ts", ".mts", ".js", ".mjs", "/index.ts", "/index.mts", "/index.js", "/index.mjs"]) {
			candidates.push(`${base}${suffix}`);
		}
	}
	for (const candidate of candidates) {
		try {
			if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
		} catch {
			// try the next candidate
		}
	}
	return undefined;
}

/** Mirrored path for one package-relative module: TypeScript becomes .js, JavaScript keeps its name. */
function toCachedPath(rel: string): string {
	return rel.replace(TRANSPILE_EXTENSION, ".js");
}

function toPosix(value: string): string {
	return value.split(path.sep).join("/");
}
