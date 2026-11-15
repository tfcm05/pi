/**
 * Global Theme instance keys and accessors. Single source for the `Symbol.for` keys.
 * Must not import `theme.ts` in any form, including its type.
 */


// Use globalThis to share theme across module loaders (node + jiti in dev mode).
// Keep every historical Symbol.for key in sync: native ESM from published
// extensions (e.g. pi-dynamic-workflows/dist/workflow.js) may resolve a peer
// copy that still reads the scoped key, while this fork's host writes the
// unscoped one after the package rename.
export const THEME_KEYS = [
	Symbol.for("pi-coding-agent:theme"),
	Symbol.for("@earendil-works/pi-coding-agent:theme"),
	Symbol.for("@mariozechner/pi-coding-agent:theme"),
] as const;

export function readGlobalTheme<T>(): T | undefined {
	const g = globalThis as Record<symbol, T | undefined>;
	for (const key of THEME_KEYS) {
		const t = g[key];
		if (t) return t;
	}
	return undefined;
}

export function setGlobalTheme(t: unknown): void {
	const g = globalThis as Record<symbol, unknown>;
	for (const key of THEME_KEYS) {
		g[key] = t;
	}
}
