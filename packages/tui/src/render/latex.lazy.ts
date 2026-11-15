/** Loads latex.ts on first use so Markdown / barrel imports do not pay for the symbol tables up front. */

import type { RenderLatexOptions } from "./latex.ts";

type LatexModule = typeof import("./latex.ts");

let cached: LatexModule | undefined;
let loading: Promise<LatexModule> | undefined;

export type { RenderLatexOptions };

/** Sync accessor after a successful load; undefined until ensureLatexLoaded finishes. */
export function getRenderLatex(): LatexModule["renderLatex"] | undefined {
	return cached?.renderLatex;
}

/** Kick off (or reuse) the latex chunk load. Calls onReady once the module is available. */
export function ensureLatexLoaded(onReady?: () => void): Promise<LatexModule> {
	if (cached) {
		onReady?.();
		return Promise.resolve(cached);
	}
	loading ??= import("./latex.ts").then((mod) => {
		cached = mod;
		return mod;
	});
	if (onReady) {
		void loading.then(() => onReady());
	}
	return loading;
}

/** Sync render when loaded; otherwise undefined (caller should show raw / retry after ensureLatexLoaded). */
export function renderLatex(source: string, options?: RenderLatexOptions): string | undefined {
	return cached?.renderLatex(source, options);
}
