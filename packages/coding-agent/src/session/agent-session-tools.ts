/**
 * Tool registry / loadout helpers for AgentSession (single authority; no second registry).
 */

import type { AgentTool } from "pi-agent-core";
import {
	type ToolDefinition,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	wrapRegisteredTools,
} from "../core/extensions/index.ts";
import { isMcpToolName } from "../shared/mcp-servers.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo } from "../shared/source-info.ts";
import type { ToolDefinitionEntry } from "./agent-session-types.ts";

import type { AgentSessionToolsHost } from "./agent-session-host.ts";


/**
 * Get the names of currently active tools, which are the tools declared to the model.
 * Tools with `codemode` or `deferred` exposure are callable from other tools without being active.
 */
export function sessionGetActiveToolNames(session: AgentSessionToolsHost): string[] {
	return session.agent.state.tools.map((t: any) => t.name);
}

export function sessionGetCallableToolNames(session: AgentSessionToolsHost): string[] {
	return session_getCallableTools(session).map((t) => t.name);
}

/**
 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
 */
export function sessionGetAllTools(session: AgentSessionToolsHost): ToolInfo[] {
	return Array.from(session._toolDefinitions.values() as Iterable<any>).map(({ definition, sourceInfo }: any) => ({
		name: definition.name,
		description: definition.description,
		parameters: definition.parameters,
		promptGuidelines: definition.promptGuidelines,
		exposure: session_getToolExposure(session, definition.name),
		...(definition.namespace ? { namespace: definition.namespace } : {}),
		...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
		...(definition.reachesTools ? { reachesTools: definition.reachesTools } : {}),
		sourceInfo,
	}));
}

export function sessionGetToolDefinition(session: AgentSessionToolsHost, name: string): ToolDefinition | undefined {
	return session._toolDefinitions.get(name)?.definition;
}

/**
 * Set active tools by name.
 * Only tools in the registry can be enabled. Unknown and hidden tool names are ignored.
 * Also rebuilds the system prompt to reflect the new tool set.
 * Changes take effect on the next agent turn.
 */
export function sessionSetActiveToolsByName(session: AgentSessionToolsHost, toolNames: string[]): void {
	const previous = sessionGetActiveToolNames(session);
	session_setActiveTools(session, toolNames);
	// A loadout that deactivates a tool replaces the restored one, whose pending tools are dropped.
	// One that only adds tools, like activating tool_search, keeps them.
	const active = new Set(sessionGetActiveToolNames(session));
	if (previous.some((name) => !active.has(name))) session._pendingToolNames.clear();
}

export function session_setActiveTools(session: AgentSessionToolsHost, toolNames: string[]): void {
	const tools = session_applyToolLoadout(session, toolNames);
	for (const tool of tools) session._pendingToolNames.delete(tool.name);
	session._rebuildSystemPrompt(tools.map((tool) => tool.name));
}

/**
 * Whether `--tools` and `--exclude-tools` keep the tool registered. MCP tools stay registered
 * unless the allowlist filters them (see `_allowlistFiltersMcp`).
 */
export function session_isAllowedTool(session: AgentSessionToolsHost, name: string): boolean {
	if (session._excludedTools?.(name)) return false;
	if (!session._allowedTools || session._allowedTools(name)) return true;
	return !session._allowlistFiltersMcp && isMcpToolName(name);
}

/**
 * Whether the tool may be active, which declares it to the model. MCP tools the allowlist keeps
 * without matching them are only for codemode and tool_search: they may be declared only when
 * tool_search can load them (non-`direct` exposure and tool_search registered). This also applies
 * to tools restored from the transcript or set by extensions.
 */
export function session_isActivatable(session: AgentSessionToolsHost, name: string): boolean {
	if (!session._allowedTools || session._allowedTools(name) || !isMcpToolName(name)) return true;
	return session_getToolExposure(session, name) !== "direct" && session._toolRegistry.has("tool_search");
}

export function session_getToolExposure(session: AgentSessionToolsHost, name: string): ToolExposure {
	return session._toolDefinitions.get(name)?.definition.exposure ?? "direct";
}

/**
 * Tools callable through `ctx.executeTool()`: the active `direct` tools and every registered
 * `codemode` or `deferred` tool.
 */
export function session_getCallableTools(session: AgentSessionToolsHost, active: ReadonlySet<string> = new Set(sessionGetActiveToolNames(session))): AgentTool[] {
	return [...session._toolRegistry.values()].filter((tool) => {
		const exposure = session_getToolExposure(session, tool.name);
		return exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(tool.name));
	});
}

/**
 * Set the agent's tools for the given active tool names and return them. The active tools are
 * the registered, non-hidden ones; they are declared to the model. Active tools with a
 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
 * requests (see {@link _installHiddenDeclarationsProjection}).
 */
export function session_applyToolLoadout(session: AgentSessionToolsHost, toolNames: string[]): AgentTool[] {
	const tools = [...new Set(toolNames)].flatMap((name) => {
		const tool = session._toolRegistry.get(name);
		return tool && session_getToolExposure(session, name) !== "hidden" && session_isActivatable(session, name) ? [tool] : [];
	});
	const hooks = tools.flatMap((tool) => {
		const entry = session._toolDefinitions.get(tool.name);
		return entry?.definition.prepareLoadout ? [entry] : [];
	});
	const hidden = new Set<string>();
	let declared = tools;
	if (hooks.length > 0) {
		const loadout: ToolLoadout = {
			declared: tools,
			callable: session_getCallableTools(session, new Set(tools.map((tool) => tool.name))),
			registered: [...session._toolRegistry.values()],
			getExposure: (name) => session_getToolExposure(session, name),
			getNamespace: (name) => session._toolDefinitions.get(name)?.definition.namespace,
			getPromptGuidelines: (name) => session._toolPromptGuidelines.get(name) ?? [],
		};
		const descriptions = new Map<string, string>();
		for (const { definition, sourceInfo } of hooks) {
			try {
				const changes = definition.prepareLoadout?.(loadout);
				for (const [name, description] of Object.entries(changes?.descriptions ?? {}) as [string, any][]) {
					descriptions.set(name, description);
				}
				for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
			} catch (error) {
				session._extensionRunner.emitError({
					extensionPath: sourceInfo.path,
					event: "prepare_loadout",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
		declared = tools.map((tool) => {
			const description = descriptions.get(tool.name);
			return description === undefined ? tool : { ...tool, description };
		});
	}
	session._hiddenDeclarations = hidden;
	session.agent.state.tools = declared;
	return declared;
}

export function session_normalizePromptSnippet(session: AgentSessionToolsHost, text: string | undefined): string | undefined {
	if (!text) return undefined;
	const oneLine = text
		.replace(/[\r\n]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return oneLine.length > 0 ? oneLine : undefined;
}

export function session_normalizePromptGuidelines(session: AgentSessionToolsHost, guidelines: string[] | undefined): string[] {
	if (!guidelines || guidelines.length === 0) {
		return [];
	}

	const unique = new Set<string>();
	for (const guideline of guidelines) {
		const normalized = guideline.trim();
		if (normalized.length > 0) {
			unique.add(normalized);
		}
	}
	return Array.from(unique);
}

export function session_refreshToolRegistry(session: AgentSessionToolsHost, options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
	// Tools that were already activated on registration. A tool whose exposure changes to
	// `direct` or `model-only` (for example from `hidden`) is activated like a new tool.
	const previousActivatedOnRegistration = new Set(
		[...session._toolRegistry.keys()].filter((name) => session_isActivatedOnRegistration(session, name)),
	);
	const previousActiveToolNames = sessionGetActiveToolNames(session);
	const allowedTools = session._allowedTools;

	const registeredTools = session._extensionRunner.getAllRegisteredTools();
	const allCustomTools = [
		...registeredTools,
		...session._customTools.map((definition: any) => ({
			definition,
			sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
		})),
	].filter((tool) => session_isAllowedTool(session, tool.definition.name));
	const definitionRegistry = new Map<string, ToolDefinitionEntry>(
		Array.from(session._baseToolDefinitions.entries() as Iterable<[any, any]>)
			.filter(([name]) => session_isAllowedTool(session, name))
			.map(([name, definition]) => [
				name,
				{
					definition,
					sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
				},
			]),
	);
	for (const tool of allCustomTools) {
		definitionRegistry.set(tool.definition.name, {
			definition: tool.definition,
			sourceInfo: tool.sourceInfo,
		});
	}
	session._toolDefinitions = definitionRegistry;
	session._toolPromptSnippets = new Map(
		Array.from(definitionRegistry.values()).map(({ definition }) => {
				const snippet = session_normalizePromptSnippet(session, definition.promptSnippet);
				return snippet ? ([definition.name, snippet] as const) : undefined;
			})
			.filter((entry): entry is readonly [string, string] => entry !== undefined),
	);
	session._toolPromptGuidelines = new Map(
		Array.from(definitionRegistry.values()).map(({ definition }) => {
				const guidelines = session_normalizePromptGuidelines(session, definition.promptGuidelines);
				return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
			})
			.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
	);
	const runner = session._extensionRunner;
	const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
	const wrappedBuiltInTools = wrapRegisteredTools(
		Array.from(session._baseToolDefinitions.values() as unknown as any[])
				.filter((definition: any) => session_isAllowedTool(session, definition.name))
				.map((definition: any) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${definition.name}`, {
					source: "builtin",
				}),
			})),
		runner,
	);

	const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
	for (const tool of wrappedExtensionTools as AgentTool[]) {
		toolRegistry.set(tool.name, tool);
	}
	session._toolRegistry = toolRegistry;

	const nextActiveToolNames = (
		options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
	).filter((name) => session_isAllowedTool(session, name));

	if (allowedTools) {
		for (const toolName of session._toolRegistry.keys()) {
			// Naming or matching a tool activates it even when it is not active by default. MCP tools
			// kept registered without being named stay inactive.
			if (allowedTools(toolName) && session_isDeclarable(session, toolName)) {
				nextActiveToolNames.push(toolName);
			}
		}
	} else if (options?.includeAllExtensionTools) {
		for (const tool of wrappedExtensionTools) {
			if (session_isActivatedOnRegistration(session, tool.name)) nextActiveToolNames.push(tool.name);
		}
	} else if (!options?.activeToolNames) {
		for (const toolName of session._toolRegistry.keys()) {
			if (!previousActivatedOnRegistration.has(toolName) && session_isActivatedOnRegistration(session, toolName)) {
				nextActiveToolNames.push(toolName);
			}
		}
	}
	// Pending tools that are registered now become active.
	nextActiveToolNames.push(...session._pendingToolNames);

	session_setActiveTools(session, [...new Set(nextActiveToolNames)]);
}

export function session_isDeclarable(session: AgentSessionToolsHost, name: string): boolean {
	const exposure = session_getToolExposure(session, name);
	return exposure === "direct" || exposure === "model-only";
}

export function session_isActivatedOnRegistration(session: AgentSessionToolsHost, name: string): boolean {
	return session_isDeclarable(session, name) && session._toolDefinitions.get(name)?.definition.defaultActive !== false;
}
