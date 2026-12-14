import { createRequire } from "node:module";
import type * as Diff from "diff";
import type * as SyntaxHighlight from "./render/syntax-highlight.ts";
import { isBunBinary, isBundledNode } from "./storage/config.ts";

/**
 * Synchronous APIs cannot await a dynamic import. Node ESM needs a module-local
 * require, while esbuild and Bun must see a literal require to embed the target.
 * Resolve only on first use and cache successful loads, not failures.
 */
export function lazyModule<T>(id: string, bundled: () => T, from = import.meta.url): () => T {
	let cached: T | undefined;
	return () => {
		if (cached !== undefined) return cached;
		if (isBundledNode || isBunBinary) return (cached = bundled());
		const specifier = id.startsWith(".") && from.endsWith(".ts") ? id.replace(/\.js$/, ".ts") : id;
		return (cached = createRequire(from)(specifier) as T);
	};
}

export const loadDiff = /* @__PURE__ */ lazyModule<typeof Diff>("diff", () => require("diff"));
export const loadSyntaxHighlight = /* @__PURE__ */ lazyModule<typeof SyntaxHighlight>(
	"./render/syntax-highlight.js",
	() => require("./render/syntax-highlight.js"),
);
