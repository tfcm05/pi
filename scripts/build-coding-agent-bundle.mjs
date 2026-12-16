#!/usr/bin/env node

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const codingAgentDir = join(repoRoot, "packages", "coding-agent");
const aiDistDir = join(repoRoot, "packages", "ai", "dist");
const codingAgentDistDir = join(codingAgentDir, "dist");
const bundleDir = join(codingAgentDistDir, "bundle");
const hostEntry = join(codingAgentDistDir, "api", "extension-entry.js");
const banner = {
	js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);',
};
const allowedExternalPackages = new Set(["@silvia-odwyer/photon-node", "jiti"]);

// Leave the host's deferred lookup of its own namespace to Node. esbuild otherwise
// emits a call to a missing require_extension_entry when no CLI registered the host.
function isHostSelfImport(importer, kind, path) {
	return kind === "dynamic-import" && path === "./extension-entry.js" && resolve(repoRoot, importer) === hostEntry;
}

// A literal require(ESM) makes esbuild wrap the whole transitive graph in __esm
// initializers, even for shared imports like TypeBox. Give synchronous lazy loads
// their own entries in the same split graph and let Node evaluate them on demand.
const syncEntries = {
	"extmgr-commands": join(codingAgentDistDir, "extensions/extmgr/commands/registry.js"),
	"syntax-highlight": join(codingAgentDistDir, "utils/render/syntax-highlight.js"),
	theme: join(codingAgentDistDir, "ui-kit/theme/theme.js"),
	"theme-schema": join(codingAgentDistDir, "ui-kit/theme/theme-schema.js"),
	"typebox-api": join(codingAgentDistDir, "core/extensions/host/typebox-api.js"),
	"typebox-tools": join(codingAgentDistDir, "core/extensions/host/typebox-tools.js"),
	"tui-entry": join(repoRoot, "packages/tui/dist/index.js"),
};
const agentRequire = createRequire(join(codingAgentDir, "package.json"));
const cjsEntries = {
	diff: agentRequire.resolve("diff"),
	"hosted-git-info": agentRequire.resolve("hosted-git-info"),
	ignore: agentRequire.resolve("ignore"),
	minimatch: agentRequire.resolve("minimatch"),
	semver: agentRequire.resolve("semver"),
	undici: join(codingAgentDir, "scripts/undici-fetch.cjs"),
	yaml: agentRequire.resolve("yaml"),
};
const syncPaths = new Map([
	...Object.entries(syncEntries).map(([name, file]) => [name === "tui-entry" ? "pi-tui" : file, `../${name}.js`]),
	...Object.keys(cjsEntries).map((name) => [name, `../${name}.cjs`]),
]);
const syncImports = new Set(syncPaths.values());
const syncEntryPlugin = {
	name: "sync-entries",
	setup(build) {
		const tui = syncEntries["tui-entry"];
		build.onResolve({ filter: /^(?:\.\/.*\.js|[\w-]+)$/ }, ({ kind, path, resolveDir, importer }) => {
			if (isHostSelfImport(importer, kind, path)) return { path, external: true };
			// Only split the barrel so internal imports can drop the public Marked re-export.
			// Components and the parser itself still share their bindings with extensions.
			if (path === "pi-tui" && kind === "import-statement") return { path: tui, suffix: "?internal" };
			if (path === "marked" && resolveDir === dirname(tui)) {
				return { path: createRequire(tui).resolve(path), sideEffects: false };
			}
			if (kind !== "require-call" || !resolveDir.startsWith(codingAgentDistDir)) return;
			const entry = syncPaths.get(path.startsWith(".") ? resolve(resolveDir, path) : path);
			if (entry) return { path: entry, external: true };
		});
	},
};

// esbuild splits whole modules. Sharing the public Type namespace with built-in schemas
// otherwise pulls the entire script parser and type engine into the CLI and SDK.
const typeboxPlugin = {
	name: "typebox-schemas",
	setup(build) {
		const root = agentRequire.resolve("typebox");
		const types = dirname(agentRequire.resolve("typebox/type")) + sep;
		const api = syncEntries["typebox-api"];
		// Only isolate stateless constructors. Share settings, memory and guards with the public API.
		// The lazy theme schema needs Type.Record, which already requires the full engine.
		build.onResolve({ filter: /^typebox$/, namespace: "file" }, ({ importer, kind }) => {
			if (kind !== "import-statement" || importer === api || importer === syncEntries["theme-schema"]) return;
			if (!importer.startsWith(codingAgentDistDir + sep) && !importer.startsWith(aiDistDir + sep)) return;
			return { path: root, namespace: "schema", sideEffects: false };
		});
		build.onLoad({ filter: /.*/, namespace: "schema" }, ({ path }) => ({
			contents: readFileSync(path, "utf8"),
			resolveDir: dirname(path),
		}));
		build.onResolve({ filter: /^\./, namespace: "schema" }, ({ path, resolveDir }) => {
			const file = resolve(resolveDir, path);
			if (dirname(file) === dirname(root) || file.startsWith(types)) {
				return { path: file, namespace: "schema", sideEffects: false };
			}
		});
		// Extensions must see the same Type object via pi-ai, pi-ai/compat and typebox.
		build.onResolve({ filter: /^pi-ai\/compat$/ }, ({ importer, path }) => {
			if (importer === api) return { path, namespace: "extension-ai" };
		});
		build.onLoad({ filter: /.*/, namespace: "extension-ai" }, () => ({
			contents: 'export * from "pi-ai/compat"; export { Type } from "typebox";',
			resolveDir: codingAgentDistDir,
		}));
	},
};

// Resolve aliases and embedded languages from the installed grammars at build time.
// Registration is lazy, but V8 still has to read the entire containing file. Keep common
// fences (including the XML/JS cycle) together and put the long tail in one CJS entry.
const commonGrammars = new Set([
	"bash", "c", "cpp", "css", "diff", "go", "handlebars", "java", "javascript", "json",
	"markdown", "plaintext", "python", "ruby", "rust", "sql", "typescript", "xml", "yaml",
]);
const highlightPlugin = {
	name: "highlight-languages",
	setup(build) {
		build.onLoad({ filter: /[/\\]highlight\.js[/\\]lib[/\\]index\.js$/ }, ({ path }) => {
			const hljs = agentRequire(path);
			const names = hljs.listLanguages();
			const extra = build.initialOptions.format === "cjs";
			const factories = names
				.filter((name) => commonGrammars.has(name) !== extra)
				.map((name) => `${JSON.stringify(name)}: () => require(${JSON.stringify(`./languages/${name}.js`)})`)
				.join(",");
			if (extra) return { resolveDir: dirname(path), contents: `module.exports = {${factories}};` };

			const aliases = new Map();
			const dependencies = names.map((name) => {
				const grammar = hljs.getLanguage(name);
				for (const alias of [name, ...(grammar.aliases ?? [])]) {
					if (hljs.getLanguage(alias) === grammar) aliases.set(alias.toLowerCase(), name);
				}
				const embedded = new Set();
				const seen = new Set();
				function visit(mode) {
					if (!mode || typeof mode !== "object" || seen.has(mode)) return;
					seen.add(mode);
					// An empty list (HTTP bodies) means auto-detect against the whole registry.
					const sub = mode.subLanguage;
					if (typeof sub === "string") embedded.add(sub);
					else if (Array.isArray(sub)) for (const id of sub.length ? sub : names) embedded.add(id);
					for (const child of Object.values(mode)) visit(child);
				}
				visit(grammar);
				return [name, [...embedded]];
			});
			// esbuild's shared require helper lives in chunks/, not next to syntax-highlight.js.
			// Resolve the one literal sidecar relative to this entry, never to a fence's language.
			return {
				resolveDir: dirname(path),
				contents: `import core from "./core.js";
					import { createRequire } from "node:module";
					const aliases = new Map(${JSON.stringify([...aliases])});
					const pending = new Map(${JSON.stringify(dependencies)});
					const common = {${factories}};
					let extra;
					// Only the private bundle consumes this core. Keep the pinned v10 token tree
					// but skip its unused HTML pass, including for embedded languages. An empty
					// language subset gets the default emitter without loading any grammar.
					const TreeEmitter = core.highlightAuto("", []).emitter.constructor;
					core.configure({
						languages: [...pending.keys()],
						__emitter: class extends TreeEmitter { toHTML() { return ""; } },
					});
					function register(id) {
						const deps = pending.get(id);
						if (!deps) return;
						pending.delete(id);
						for (const child of deps) register(child);
						const load = common[id] ?? (extra ??= createRequire(import.meta.url)("./highlight-extra.cjs"))[id];
						core.registerLanguage(id, load());
					}
					export default {
						getLanguage(name) {
							const id = aliases.get(name.toLowerCase());
							if (!id) return;
							register(id);
							return core.getLanguage(id);
						},
						highlight(code, options) {
							const language = aliases.get(options.language.toLowerCase());
							return core.highlight(code, { ...options, language });
						}
					};`,
			};
		});
	},
};

function commonBuildOptions() {
	return {
		absWorkingDir: repoRoot,
		banner,
		bundle: true,
		charset: "utf8",
		define: { PI_BUNDLED_NODE: "true" },
		// Only standalone binaries embed Babel. Don't duplicate jiti in a Node chunk.
		alias: { "jiti/static": "jiti" },
		external: [...allowedExternalPackages],
		format: "esm",
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		minifySyntax: true,
		minifyWhitespace: true,
		platform: "node",
		sourcemap: false,
		target: "node22.19",
		// Do not apply the monorepo's source-oriented path aliases while bundling
		// compiled output. Release builds must resolve the same package entries as
		// an installed npm package.
		tsconfigRaw: { compilerOptions: {} },
	};
}

function validateExternalImports(metafiles) {
	const unexpected = new Set();
	for (const metafile of metafiles) {
		for (const [file, input] of Object.entries(metafile.inputs)) {
			for (const imported of input.imports) {
				if (!imported.external || isBuiltin(imported.path) || allowedExternalPackages.has(imported.path)) {
					continue;
				}
				if (imported.kind === "require-call" && syncImports.has(imported.path)) continue;
				if (isHostSelfImport(file, imported.kind, imported.path)) continue;
				unexpected.add(imported.path);
			}
		}
	}
	if (unexpected.size > 0) {
		throw new Error(`Bundle left unexpected external imports: ${Array.from(unexpected).sort().join(", ")}`);
	}
}

function findContainingOutput(metafile, inputSuffix) {
	const normalizedSuffix = inputSuffix.replaceAll("\\", "/");
	for (const [outputPath, output] of Object.entries(metafile.outputs)) {
		if (Object.keys(output.inputs).some((inputPath) => inputPath.replaceAll("\\", "/").endsWith(normalizedSuffix))) {
			return resolve(repoRoot, outputPath);
		}
	}
	throw new Error(`Could not locate bundled output containing ${inputSuffix}`);
}

for (const entry of [
	join(codingAgentDistDir, "cli.js"),
	join(codingAgentDistDir, "index.js"),
	join(codingAgentDistDir, "rpc-entry.js"),
	join(codingAgentDistDir, "utils", "image", "image-resize-worker.js"),
	join(codingAgentDistDir, "extensions", "codemode", "worker.js"),
	join(aiDistDir, "auth", "oauth", "anthropic.js"),
]) {
	if (!existsSync(entry)) {
		throw new Error(`Bundle input is missing: ${relative(repoRoot, entry)}. Build the workspace packages first.`);
	}
}

rmSync(bundleDir, { force: true, recursive: true });
mkdirSync(bundleDir, { recursive: true });

// A bundled require defers execution, not loading the containing chunk. Keep each optional
// package in its own file and use its require entry even on Node without require(ESM).
const cjsResult = await build({
	...commonBuildOptions(),
	banner: undefined,
	format: "cjs",
	entryPoints: { ...cjsEntries, "highlight-extra": agentRequire.resolve("highlight.js/lib/index.js") },
	plugins: [highlightPlugin],
	outExtension: { ".js": ".cjs" },
	outdir: bundleDir,
});
const mainResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: {
		...syncEntries,
		cli: join(codingAgentDistDir, "cli.js"),
		index: join(codingAgentDistDir, "index.js"),
		"rpc-entry": join(codingAgentDistDir, "rpc-entry.js"),
		// Give the synchronous extension resolver a stable filename. Build it in this
		// split graph, not as a standalone sidecar: classes must be shared with main.
		"extension-entry": hostEntry,
	},
	plugins: [syncEntryPlugin, typeboxPlugin, highlightPlugin],
	// .mjs lets Node identify ESM without looking up the package scope for each chunk edge.
	outExtension: { ".js": ".mjs" },
	outdir: bundleDir,
	chunkNames: "chunks/[name]-[hash]",
	splitting: true,
});

// Keep the existing .js paths for the stub, package exports and synchronous loaders.
// Entries also referenced by esbuild (theme and extension host) must keep their
// .mjs URL as well. Re-export instead of evaluating a second copy of the module.
const outputs = mainResult.metafile.outputs;
const referenced = new Set(Object.values(outputs).flatMap((out) => out.imports.map((i) => i.path)));
for (const [file, output] of Object.entries(outputs)) {
	const path = resolve(repoRoot, file);
	if (dirname(path) !== bundleDir) continue;
	const entry = path.replace(/\.mjs$/, ".js");
	if (referenced.has(file)) {
		if (output.exports.includes("default")) throw new Error(`Cannot forward default export: ${file}`);
		writeFileSync(entry, `export * from "./${relative(bundleDir, path)}";\n`);
	} else {
		renameSync(path, entry);
	}
}

// Native requires resolve from chunks/, not from the original source file. Catch
// a moved caller or a missed split before shipping a broken lazy path.
const missingSyncImports = new Set(syncImports);
for (const [file, output] of Object.entries(mainResult.metafile.outputs)) {
	// A single named Type import would bundle a second copy of the entire namespace.
	if (Object.keys(output.inputs).some((id) => id.startsWith("schema:") && id.endsWith("typebox.mjs"))) {
		throw new Error('Built-in schemas must import individual constructors or use import * as Type from "typebox"');
	}
	for (const imported of output.imports) {
		if (!imported.external || !syncImports.has(imported.path)) continue;
		const target = resolve(repoRoot, dirname(file), imported.path);
		if (dirname(target) !== bundleDir || !existsSync(target)) {
			throw new Error(`Broken synchronous bundle import: ${file} -> ${imported.path}`);
		}
		missingSyncImports.delete(imported.path);
	}
}
if (missingSyncImports.size) throw new Error(`Unused synchronous bundle entries: ${[...missingSyncImports].join(", ")}`);

// Bedrock / AWS lazy API was removed from this fork; anchor lazy sidecars on the
// OAuth loader chunk that still ships with the main split bundle.
const oauthLoaderOutput = findContainingOutput(mainResult.metafile, "packages/ai/dist/auth/oauth/load.js");
const imageResizeOutput = findContainingOutput(mainResult.metafile, "packages/coding-agent/dist/utils/image/image-resize.js");
const configOutput = findContainingOutput(mainResult.metafile, "packages/coding-agent/dist/utils/storage/config.js");
const lazyOutDir = dirname(oauthLoaderOutput);

// These implementations are reached through variable-specifier imports or a
// worker URL, so the main bundle cannot follow them. Emit one self-contained
// file per implementation beside the code that resolves it.
const lazyEntryPoints = {
	anthropic: join(aiDistDir, "auth", "oauth", "anthropic.js"),
	"image-resize-worker": join(codingAgentDistDir, "utils", "image", "image-resize-worker.js"),
	"openai-chatgpt": join(aiDistDir, "auth", "oauth", "openai-chatgpt.js"),
};

// Every OAuth flow loaded through importOAuthModule() must have a lazy entry,
// otherwise the flow fails at runtime with a missing module error.
const oauthLoadSource = readFileSync(join(repoRoot, "packages", "ai", "src", "auth", "oauth", "load.ts"), "utf8");
for (const match of oauthLoadSource.matchAll(/importOAuthModule\("\.\/([^"]+)\.ts"\)/g)) {
	if (!(match[1] in lazyEntryPoints)) {
		throw new Error(`OAuth flow "${match[1]}" is lazily imported but has no lazy bundle entry`);
	}
}

const lazyResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: lazyEntryPoints,
	outdir: lazyOutDir,
	splitting: false,
});

// getCodemodeWorkerSpecifier() in config.ts spawns the codemode worker from an in-memory data: URL
// so codemode survives an update that replaces or deletes the install. A data: URL module
// has no file location, so the worker must not use the createRequire(import.meta.url) banner,
// require(), or imports other than Node builtins.
const codemodeWorkerResult = await build({
	...commonBuildOptions(),
	banner: undefined,
	entryNames: "[name]",
	entryPoints: { "codemode-worker": join(codingAgentDistDir, "extensions", "codemode", "worker.js") },
	outdir: lazyOutDir,
	splitting: false,
});
for (const [outputPath, output] of Object.entries(codemodeWorkerResult.metafile.outputs)) {
	const invalid = output.imports.filter((imported) => imported.kind !== "import-statement" || !isBuiltin(imported.path));
	if (invalid.length > 0) {
		throw new Error(
			`Codemode worker must only import Node builtins: ${invalid.map((imported) => imported.path).join(", ")}`,
		);
	}
	if (readFileSync(resolve(repoRoot, outputPath), "utf8").includes("import.meta")) {
		throw new Error("Codemode worker must not use import.meta");
	}
}

const imageResizeWorkerOutput = resolve(lazyOutDir, "image-resize-worker.js");
if (dirname(imageResizeOutput) !== dirname(imageResizeWorkerOutput)) {
	throw new Error("Image resize implementation and worker were emitted into different directories");
}
// getCodemodeWorkerUrl() in config.ts resolves the worker next to its own chunk.
if (dirname(configOutput) !== lazyOutDir) {
	throw new Error("config.ts and the codemode worker were emitted into different directories");
}
// getExtensionHostPath() resolves the shared host one level above the config chunk.
if (dirname(dirname(configOutput)) !== bundleDir || !existsSync(join(bundleDir, "extension-entry.js"))) {
	throw new Error("The extension host entry must be emitted one level above the config chunk");
}

const metafiles = [mainResult.metafile, cjsResult.metafile, lazyResult.metafile, codemodeWorkerResult.metafile];
validateExternalImports(metafiles);
chmodSync(join(bundleDir, "cli.js"), 0o755);
chmodSync(join(bundleDir, "rpc-entry.js"), 0o755);

const files = readdirSync(bundleDir, { recursive: true }).filter((name) => /\.[cm]?js$/.test(name));
const mib = files.reduce((sum, file) => sum + statSync(join(bundleDir, file)).size, 0) / (1024 * 1024);
console.log(`Built ${relative(repoRoot, bundleDir)} (${files.length} files, ${mib.toFixed(1)} MiB)`);
