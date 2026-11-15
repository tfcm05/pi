/**
 * Cold-path-safe access to the active Theme instance.
 *
 * Reads the same globalThis keys as theme.ts without statically importing the
 * Theme implementation (chalk / highlight / system theme). Callers that only
 * need `theme.fg(...)` etc. should import from here.
 */
import type { Theme } from "./theme.ts";
import { readGlobalTheme } from "./theme-global.ts";

/** Proxy matching theme.ts `theme` — requires initTheme() (or setThemeInstance) first. */
export const theme: Theme = new Proxy({} as Theme, {
	get(_target, prop) {
		const t = readGlobalTheme<Theme>();
		if (!t) throw new Error("Theme not initialized. Call initTheme() first.");
		return (t as unknown as Record<string | symbol, unknown>)[prop];
	},
});

export type { Theme };
