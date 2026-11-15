/**
 * Global Theme instance keys and accessors. Single source for the `Symbol.for` keys.
 * Must not import `theme.ts` in any form, including its type.
 */

import { LEGACY_PACKAGE_SCOPES } from "../../utils/storage/config.ts";
// Use globalThis to share theme across module loaders (node + jiti in dev mode).
// Published extensions may still read a scoped key from a peer copy. The unscoped
// key is the one this process writes. Retired scopes are absent from LEGACY_PACKAGE_SCOPES.
const THEME_SYMBOL = "pi-coding-agent:theme";
export const THEME_KEYS = [
	Symbol.for(THEME_SYMBOL),
	...LEGACY_PACKAGE_SCOPES.map((scope) => Symbol.for(`${scope}${THEME_SYMBOL}`)),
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
