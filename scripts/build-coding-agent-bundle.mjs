#!/usr/bin/env node

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const codingAgentDir = join(repoRoot, "packages", "coding-agent");
const aiDistDir = join(repoRoot, "packages", "ai", "dist");
const codingAgentDistDir = join(codingAgentDir, "dist");
const bundleDir = join(codingAgentDistDir, "bundle");
const banner = {
	js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);',
};
const allowedExternalPackages = new Set(["@silvia-odwyer/photon-node", "jiti"]);

// A literal require(ESM) makes esbuild wrap the whole transitive graph in __esm
// initializers, even for shared imports like TypeBox. Give synchronous lazy loads
// their own entries in the same split graph and let Node evaluate them on demand.
const syncEntries = {
	"extmgr-commands": join(codingAgentDistDir, "extensions/extmgr/commands/registry.js"),
	"syntax-highlight": join(codingAgentDistDir, "utils/render/syntax-highlight.js"),
	theme: join(codingAgentDistDir, "ui-kit/theme/theme.js"),
	"theme-schema": join(codingAgentDistDir, "ui-kit/theme/theme-schema.js"),
	"typebox-tools": join(codingAgentDistDir, "core/extensions/host/typebox-tools.js"),
	"tui-entry": join(repoRoot, "packages/tui/dist/index.js"),
};
const syncPaths = new Map(Object.entries(syncEntries).map(([name, file]) => [file, `../${name}.js`]));
const undiciImport = "../undici.cjs";
const syncImports = new Set([...syncPaths.values(), undiciImport]);
const syncEntryPlugin = {
	name: "sync-entries",
	setup(build) {
		build.onResolve({ filter: /^(?:\.\/.*\.js|pi-tui|undici)$/ }, ({ kind, path, resolveDir }) => {
			if (kind !== "require-call") return;
			if (path === "undici") return { path: undiciImport, external: true };
			const target = path === "pi-tui" ? syncEntries["tui-entry"] : resolve(resolveDir, path);
			const entry = syncPaths.get(target);
			if (entry) return { path: entry, external: true };
		});
	},
};

const lazyJitiPlugin = {
	name: "lazy-jiti-transform",
	setup(build) {
		build.onResolve({ filter: /^jiti\/static$/ }, () => ({
			namespace: "lazy-jiti",
			path: "jiti/static",
		}));
		build.onLoad({ filter: /.*/, namespace: "lazy-jiti" }, () => ({
			contents: `
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let createJitiImpl;

export function createJiti(...args) {
	createJitiImpl ??= require("jiti").createJiti;
	return createJitiImpl(...args);
}
`,
			loader: "js",
		}));
	},
};

function commonBuildOptions() {
	return {
		absWorkingDir: repoRoot,
		banner,
		bundle: true,
		define: { PI_BUNDLED_NODE: "true" },
		external: ["@silvia-odwyer/photon-node"],
		format: "esm",
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		minifySyntax: true,
		minifyWhitespace: true,
		platform: "node",
		// The source uses jiti/static so Bun embeds its Babel transform. The Node
		// package replaces it with a synchronous lazy require so jiti loads only
		// when importing an extension; Babel remains deferred until a cache miss
		// needs transformation.
		plugins: [lazyJitiPlugin],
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
		for (const input of Object.values(metafile.inputs)) {
			for (const imported of input.imports) {
				if (!imported.external || isBuiltin(imported.path) || allowedExternalPackages.has(imported.path)) {
					continue;
				}
				if (imported.kind === "require-call" && syncImports.has(imported.path)) continue;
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

function outputBytes(metafiles) {
	return metafiles.reduce(
		(total, metafile) => total + Object.values(metafile.outputs).reduce((subtotal, output) => subtotal + output.bytes, 0),
		0,
	);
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

// Keep the CommonJS dependency out of the settings chunk, including on Node without require(ESM).
const undiciResult = await build({
	...commonBuildOptions(),
	banner: undefined,
	format: "cjs",
	entryPoints: [createRequire(join(codingAgentDir, "package.json")).resolve("undici")],
	outfile: join(bundleDir, "undici.cjs"),
});
const mainResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: {
		...syncEntries,
		"cli-runtime": join(codingAgentDistDir, "cli.js"),
		index: join(codingAgentDistDir, "index.js"),
		"rpc-entry": join(codingAgentDistDir, "rpc-entry.js"),
		// Give the synchronous extension resolver a stable filename. Build it in this
		// split graph, not as a standalone sidecar: classes must be shared with main.
		"extension-entry": join(codingAgentDistDir, "api", "extension-entry.js"),
	},
	plugins: [lazyJitiPlugin, syncEntryPlugin],
	outdir: bundleDir,
	chunkNames: "chunks/[name]-[hash]",
	splitting: true,
});

// Native requires resolve from chunks/, not from the original source file. Catch
// a moved caller or a missed split before shipping a broken lazy path.
const missingSyncImports = new Set(syncImports);
for (const [file, output] of Object.entries(mainResult.metafile.outputs)) {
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

const metafiles = [mainResult.metafile, undiciResult.metafile, lazyResult.metafile, codemodeWorkerResult.metafile];
validateExternalImports(metafiles);
const cliLauncher = `#!/usr/bin/env node
import { createRequire, enableCompileCache } from "node:module";

enableCompileCache();
const require = createRequire(import.meta.url);
require("./cli-runtime.js");
`;
writeFileSync(join(bundleDir, "cli.js"), cliLauncher);
chmodSync(join(bundleDir, "cli.js"), 0o755);
chmodSync(join(bundleDir, "rpc-entry.js"), 0o755);

const files = new Set(metafiles.flatMap((metafile) => Object.keys(metafile.outputs))).size + 1;
const mib = (outputBytes(metafiles) + cliLauncher.length) / (1024 * 1024);
console.log(`Built ${relative(repoRoot, bundleDir)} (${files} files, ${mib.toFixed(1)} MiB)`);
