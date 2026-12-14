import { createRequire } from "node:module";
import type * as Diff from "diff";
import type { createJiti, Jiti } from "jiti";
import type * as Glob from "minimatch";
import type * as SyntaxHighlight from "./render/syntax-highlight.ts";
import { getBundleEntryUrl, isBunBinary, isBundledNode } from "./storage/config.ts";

export const needsEsmPreload = !isBunBinary && !process.features.require_module;
let fallback: Jiti | undefined;

/**
 * Synchronous APIs cannot await a dynamic import. Node ESM needs a module-local
 * require, while esbuild and Bun must see a literal require to embed the target.
 * Resolve only on first use and cache successful loads, not failures.
 */
export function lazyModule<T>(id: string, bundled: () => T, from = import.meta.url) {
	let cached: T | undefined;
	const specifier = id.startsWith(".") && from.endsWith(".ts") ? id.replace(/\.js$/, ".ts") : id;
	function load(): T {
		if (cached !== undefined) return cached;
		return (cached = isBundledNode || isBunBinary ? bundled() : (createRequire(from)(specifier) as T));
	}
	// With --no-experimental-require-module, populate the same cache before synchronous callers run.
	load.preload = async (entry: string): Promise<void> => {
		if (cached !== undefined) return;
		if (!fallback) {
			const jiti = createRequire(import.meta.url)("jiti") as { createJiti: typeof createJiti };
			fallback = jiti.createJiti(import.meta.url, { interopDefault: false, tryNative: true });
		}
		const url = isBundledNode
			? getBundleEntryUrl(entry)
			: specifier.startsWith(".") ? new URL(specifier, from).href : import.meta.resolve(specifier);
		cached = await fallback.import<T>(url);
	};
	return load;
}

const loadMinimatch = /* @__PURE__ */ lazyModule<typeof Glob>("minimatch", () => require("minimatch"));

/** Load glob support only for patterns, then reuse the matcher across candidates. */
export function compileGlob(pattern: string, options?: Glob.MinimatchOptions): Glob.Minimatch {
	const { Minimatch } = loadMinimatch();
	return new Minimatch(pattern, options);
}

export const loadDiff = /* @__PURE__ */ lazyModule<typeof Diff>("diff", () => require("diff"));
export const loadSyntaxHighlight = /* @__PURE__ */ lazyModule<typeof SyntaxHighlight>(
	"./render/syntax-highlight.js",
	() => require("./render/syntax-highlight.js"),
);
