/**
 * Cold-path-safe global Theme instance keys and accessors.
 *
 * Shared by theme.ts and theme-access.ts so Symbol.for keys stay single-source.
 * Must not value-import theme implementation / chalk / highlight.
 */

import type { Theme } from "./theme.ts";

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

export function readGlobalTheme(): Theme | undefined {
	const g = globalThis as Record<symbol, Theme | undefined>;
	for (const key of THEME_KEYS) {
		const t = g[key];
		if (t) return t;
	}
	return undefined;
}

export function setGlobalTheme(t: Theme): void {
	const g = globalThis as Record<symbol, Theme>;
	for (const key of THEME_KEYS) {
		g[key] = t;
	}
}
