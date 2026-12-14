import { lazyModule, loadSyntaxHighlight, needsEsmPreload } from "../../utils/lazy.ts";
import type * as ThemeSchema from "./theme-schema.ts";
import type * as Theme from "./theme.ts";

// The resource loader is synchronous. Bundle these in the same graph as the CLI and
// extensions so they share both the Theme class and the installed JSON validator.
const loadTheme = lazyModule<typeof Theme>("./theme.js", () => require("./theme.js"), import.meta.url);
const loadThemeSchema = lazyModule<typeof ThemeSchema>(
	"./theme-schema.js",
	() => require("./theme-schema.js"),
	import.meta.url,
);

let cliTheme: typeof Theme | undefined;

export function themeRuntime(): typeof Theme {
	return loadTheme();
}

/** The CLI installs validation; SDK callers may supply their own validator. */
export async function configureCliTheme(): Promise<void> {
	if (needsEsmPreload) {
		await Promise.all([
			loadTheme.preload("theme"),
			loadThemeSchema.preload("theme-schema"),
			loadSyntaxHighlight.preload("syntax-highlight"),
		]);
	}
	cliTheme = loadTheme();
	cliTheme.setThemeJsonValidator((label, json) => loadThemeSchema().validateThemeJson(label, json));
}

export function stopThemeWatcher(): void {
	cliTheme?.stopThemeWatcher();
}
