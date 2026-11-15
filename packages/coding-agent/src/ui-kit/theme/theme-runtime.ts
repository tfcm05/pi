/**
 * Sync lazy loader for the theme.ts implementation.
 *
 * Keeps the static import graph of print/rpc free of theme.ts until the first
 * theme is actually loaded, which is what check-cold-path-imports.mjs asserts.
 *
 * Under Node the implementation is a sibling file resolved through require():
 * the build emits a self-contained dist/ui-kit/theme/theme.js, and the bundler
 * emits a theme.js sidecar next to the chunk that carries this module (see
 * scripts/build-coding-agent-bundle.mjs). Any other layout throws a self-
 * explanatory error instead of a bare MODULE_NOT_FOUND.
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

type ThemeModule = typeof import("./theme.ts");

let cached: ThemeModule | undefined;

/** Load theme.ts on first use (sync). Source (.ts) under bun; dist (.js) under node. */
export function themeRuntime(): ThemeModule {
	if (!cached) {
		const self = fileURLToPath(import.meta.url);
		const spec = self.endsWith(".ts") ? "./theme.ts" : "./theme.js";
		try {
			cached = require(spec) as ThemeModule;
		} catch (error) {
			if ((error as { code?: string }).code !== "MODULE_NOT_FOUND") throw error;
			throw new Error(
				`Theme implementation not found at ${spec} (resolved against ${self}). ` +
					"The build must emit a theme.js sidecar beside the chunk that contains theme-runtime; " +
					"rerun the bundle build.",
				{ cause: error },
			);
		}
	}
	return cached;
}
