/** Layering: the sandbox itself lives in the standalone `pi-codemode` package
 * (QuickJS worker, tool-calling surface — reusable without coding-agent). This directory is the
 * coding-agent integration layer: it registers the `codemode` AgentTool, wires the sandbox to
 * extension tool namespaces / permission prompts / usage accounting, and imports the sandbox
 * from `pi-codemode` (`tool.ts`, `worker.ts`). No logic is duplicated between the two layers.
 *
 * The `codemode` tool as an extension. The CLI loads it as a built-in extension; SDK users
 * add `createCodemodeExtension()` to their extension factories.
 *
 * `codemode` is registered inactive. Activate it with `--tools`, the `defaultTools` setting, or
 * `setActiveTools()`; the MCP extension activates it when MCP tools are only reachable from scripts.
 */

import type { ExtensionAPI, ExtensionFactory, ToolNamespace } from "../../core/extensions/contract/types.ts";
import { SETTINGS_DEFAULTS } from "../../shared/settings/settings-defaults.ts";
import type { CodemodeMode } from "../../settings/settings-manager.ts";
import { createCodemodeToolDefinition } from "./tool.ts";

export interface CodemodeExtensionOptions {
	/** Overrides the `codemode.mode` setting. */
	mode?: CodemodeMode;
	/** Overrides the `codemode.inlineBudget` setting. */
	inlineBudget?: number;
	/** Expose the model catalog and classifiers to scripts as `models`. Default: `true`. */
	models?: boolean;
}

function readMode(pi: ExtensionAPI): CodemodeMode {
	return pi.getSettings().codemode?.mode === "only" ? "only" : SETTINGS_DEFAULTS.codemode.mode;
}

function readInlineBudget(pi: ExtensionAPI): number | undefined {
	const budget = pi.getSettings().codemode?.inlineBudget;
	return typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : undefined;
}

export function createCodemodeExtension(options: CodemodeExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		pi.registerTool({
			...createCodemodeToolDefinition({
				appendEntry: (customType, data) => pi.appendEntry(customType, data),
				models: options.models ?? true,
				getToolNamespaces: () => {
					const namespaces = new Map<string, ToolNamespace | undefined>();
					for (const tool of pi.getAllTools()) {
						if (!namespaces.has(tool.name)) namespaces.set(tool.name, tool.namespace);
					}
					return namespaces;
				},
				getToolGuidelines: () =>
					new Map(pi.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []] as const)),
				getMode: () => options.mode ?? readMode(pi),
				getInlineBudget: () => options.inlineBudget ?? readInlineBudget(pi),
			}),
			defaultActive: false,
		});
	};
}

export default createCodemodeExtension();
