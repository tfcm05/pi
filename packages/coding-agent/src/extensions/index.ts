import type { ExtensionFactory, InlineExtension } from "../core/extensions/contract/types.ts";
import codemodeExtension from "./codemode/index.ts";
import mcpExtension from "./mcp/index.ts";
import toolSearchExtension from "./tool-search/index.ts";

/**
 * rpc-entry.ts reaches this module, so a static import would pull extmgr onto the cold path.
 * The dynamic import keeps it off the static graph; the factory still loads it in every mode.
 */
function loadExtmgr(): Promise<{ default: ExtensionFactory }> {
	return import("./extmgr/index.ts");
}

/** Same deferral for `/tps`: two numbers do not belong on the cold path. */
function loadTps(): Promise<{ default: ExtensionFactory }> {
	return import("./tps/index.ts");
}

export const builtInExtensions: InlineExtension[] = [
	// Replaceable: an extension that registers `codemode`, `tool_search`, or `/mcp` (such as a third-party
	// MCP extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
	// Based on pi-extmgr(MIT). It registers `/extensions`
	// and the Ctrl+Alt+E shortcut, so an installed pi-extmgr package takes over instead.
	{
		name: "extmgr",
		factory: async (pi) => {
			const { default: extmgr } = await loadExtmgr();
			await extmgr(pi);
		},
		replaceable: true,
		builtin: true,
	},
	// TTFT/TPS readout on the footer status line. Replaceable so a user extension owning `/tps`
	// (like the older standalone tps footer) takes over instead of registering twice.
	{
		name: "tps",
		factory: async (pi) => {
			const { default: tps } = await loadTps();
			tps(pi);
		},
		replaceable: true,
		builtin: true,
	},
];
