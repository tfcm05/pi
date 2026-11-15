/**
 * Tool registry / loadout helpers for AgentSession (single authority; no second registry).
 */

import type { Agent, AgentTool } from "pi-agent-core";
import {
	type ToolDefinition,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	wrapRegisteredTools,
	type ExtensionRunner,
} from "../../core/extensions/index.ts";
import { isMcpToolName } from "../../shared/view/mcp-servers.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo } from "../../shared/view/source-info.ts";
import type { ToolDefinitionEntry } from "./types.ts";

export type SessionToolsAccess = {
	agent: Agent;
	_toolRegistry: Map<string, AgentTool>;
	_toolDefinitions: Map<string, ToolDefinitionEntry>;
	_toolPromptSnippets: Map<string, string>;
	_toolPromptGuidelines: Map<string, string[]>;
	_baseToolDefinitions: Map<string, ToolDefinition>;
	_customTools: ToolDefinition[];
	_extensionRunner: ExtensionRunner;
	_allowedTools?: (name: string) => boolean;
	_allowlistFiltersMcp: boolean;
	_excludedTools?: (name: string) => boolean;
	_pendingToolNames: Set<string>;
	_rebuildSystemPrompt: (toolNames: string[]) => void;
	_setHiddenDeclarations: (hidden: ReadonlySet<string>) => void;
};

/**
 * Get the names of currently active tools, which are the tools declared to the model.
 * Tools with `codemode` or `deferred` exposure are callable from other tools without being active.
 */
export function sessionGetActiveToolNames(agent: Agent): string[] {
	return agent.state.tools.map((t: any) => t.name);
}

export function sessionGetCallableToolNames(access: SessionToolsAccess): string[] {
	return session_getCallableTools(access).map((t) => t.name);
}

/**
 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
 */
export function sessionGetAllTools(access: SessionToolsAccess): ToolInfo[] {
	return Array.from(access._toolDefinitions.values() as Iterable<any>).map(({ definition, sourceInfo }: any) => ({
		name: definition.name,
		description: definition.description,
		parameters: definition.parameters,
		promptGuidelines: definition.promptGuidelines,
		exposure: session_getToolExposure(access, definition.name),
		...(definition.namespace ? { namespace: definition.namespace } : {}),
		...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
		...(definition.reachesTools ? { reachesTools: definition.reachesTools } : {}),
		sourceInfo,
	}));
}

export function sessionGetToolDefinition(
	access: SessionToolsAccess,
	name: string,
): ToolDefinition | undefined {
	return access._toolDefinitions.get(name)?.definition;
}

/**
 * Set active tools by name.
 * Only tools in the registry can be enabled. Unknown and hidden tool names are ignored.
 * Also rebuilds the system prompt to reflect the new tool set.
 * Changes take effect on the next agent turn.
 */
export function sessionSetActiveToolsByName(access: SessionToolsAccess, toolNames: string[]): void {
	const previous = sessionGetActiveToolNames(access.agent);
	session_setActiveTools(access, toolNames);
	const active = new Set(sessionGetActiveToolNames(access.agent));
	if (previous.some((name) => !active.has(name))) access._pendingToolNames.clear();
}

export function session_setActiveTools(access: SessionToolsAccess, toolNames: string[]): void {
	const tools = session_applyToolLoadout(access, toolNames);
	for (const tool of tools) access._pendingToolNames.delete(tool.name);
	access._rebuildSystemPrompt(tools.map((tool) => tool.name));
}

/**
 * Whether `--tools` and `--exclude-tools` keep the tool registered. MCP tools stay registered
 * unless the allowlist filters them (see `_allowlistFiltersMcp`).
 */
export function session_isAllowedTool(access: SessionToolsAccess, name: string): boolean {
	if (access._excludedTools?.(name)) return false;
	if (!access._allowedTools || access._allowedTools(name)) return true;
	return !access._allowlistFiltersMcp && isMcpToolName(name);
}

/**
 * Whether the tool may be active, which declares it to the model. MCP tools the allowlist keeps
 * without matching them are only for codemode and tool_search: they may be declared only when
 * tool_search can load them (non-`direct` exposure and tool_search registered). This also applies
 * to tools restored from the transcript or set by extensions.
 */
export function session_isActivatable(access: SessionToolsAccess, name: string): boolean {
	if (!access._allowedTools || access._allowedTools(name) || !isMcpToolName(name)) return true;
	return session_getToolExposure(access, name) !== "direct" && access._toolRegistry.has("tool_search");
}

export function session_getToolExposure(access: SessionToolsAccess, name: string): ToolExposure {
	return access._toolDefinitions.get(name)?.definition.exposure ?? "direct";
}

/**
 * Tools callable through `ctx.executeTool()`: the active `direct` tools and every registered
 * `codemode` or `deferred` tool.
 */
export function session_getCallableTools(
	access: SessionToolsAccess,
	active: ReadonlySet<string> = new Set(sessionGetActiveToolNames(access.agent)),
): AgentTool[] {
	return [...access._toolRegistry.values()].filter((tool) => {
		const exposure = session_getToolExposure(access, tool.name);
		return exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(tool.name));
	});
}

/**
 * Set the agent's tools for the given active tool names and return them. The active tools are
 * the registered, non-hidden ones; they are declared to the model. Active tools with a
 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
 * requests (see {@link _installHiddenDeclarationsProjection}).
 */
export function session_applyToolLoadout(access: SessionToolsAccess, toolNames: string[]): AgentTool[] {
	const tools = [...new Set(toolNames)].flatMap((name) => {
		const tool = access._toolRegistry.get(name);
		return tool && session_getToolExposure(access, name) !== "hidden" && session_isActivatable(access, name)
			? [tool]
			: [];
	});
	const hooks = tools.flatMap((tool) => {
		const entry = access._toolDefinitions.get(tool.name);
		return entry?.definition.prepareLoadout ? [entry] : [];
	});
	const hidden = new Set<string>();
	let declared = tools;
	if (hooks.length > 0) {
		const loadout: ToolLoadout = {
			declared: tools,
			callable: session_getCallableTools(access, new Set(tools.map((tool) => tool.name))),
			registered: [...access._toolRegistry.values()],
			getExposure: (name) => session_getToolExposure(access, name),
			getNamespace: (name) => access._toolDefinitions.get(name)?.definition.namespace,
			getPromptGuidelines: (name) => access._toolPromptGuidelines.get(name) ?? [],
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
				access._extensionRunner.emitError({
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
	access._setHiddenDeclarations(hidden);
	access.agent.state.tools = declared;
	return declared;
}

export function session_normalizePromptSnippet(_access: SessionToolsAccess, text: string | undefined): string | undefined {
	if (!text) return undefined;
	const oneLine = text
		.replace(/[\r\n]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return oneLine.length > 0 ? oneLine : undefined;
}

export function session_normalizePromptGuidelines(_access: SessionToolsAccess, guidelines: string[] | undefined): string[] {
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

export function session_refreshToolRegistry(
	access: SessionToolsAccess,
	options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean },
): void {
	const previousActivatedOnRegistration = new Set(
		[...access._toolRegistry.keys()].filter((name) => session_isActivatedOnRegistration(access, name)),
	);
	const previousActiveToolNames = sessionGetActiveToolNames(access.agent);
	const allowedTools = access._allowedTools;

	const registeredTools = access._extensionRunner.getAllRegisteredTools();
	const allCustomTools = [
		...registeredTools,
		...access._customTools.map((definition: any) => ({
			definition,
			sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
		})),
	].filter((tool) => session_isAllowedTool(access, tool.definition.name));
	const definitionRegistry = new Map<string, ToolDefinitionEntry>(
		Array.from(access._baseToolDefinitions.entries() as Iterable<[any, any]>)
			.filter(([name]) => session_isAllowedTool(access, name))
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
	access._toolDefinitions = definitionRegistry;
	access._toolPromptSnippets = new Map(
		Array.from(definitionRegistry.values())
			.map(({ definition }) => {
				const snippet = session_normalizePromptSnippet(access, definition.promptSnippet);
				return snippet ? ([definition.name, snippet] as const) : undefined;
			})
			.filter((entry): entry is readonly [string, string] => entry !== undefined),
	);
	access._toolPromptGuidelines = new Map(
		Array.from(definitionRegistry.values())
			.map(({ definition }) => {
				const guidelines = session_normalizePromptGuidelines(access, definition.promptGuidelines);
				return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
			})
			.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
	);
	const runner = access._extensionRunner;
	const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
	const wrappedBuiltInTools = wrapRegisteredTools(
		Array.from(access._baseToolDefinitions.values() as unknown as any[])
			.filter((definition: any) => session_isAllowedTool(access, definition.name))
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
	access._toolRegistry = toolRegistry;

	const nextActiveToolNames = (
		options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
	).filter((name) => session_isAllowedTool(access, name));

	if (allowedTools) {
		for (const toolName of access._toolRegistry.keys()) {
			if (allowedTools(toolName) && session_isDeclarable(access, toolName)) {
				nextActiveToolNames.push(toolName);
			}
		}
	} else if (options?.includeAllExtensionTools) {
		for (const tool of wrappedExtensionTools) {
			if (session_isActivatedOnRegistration(access, tool.name)) nextActiveToolNames.push(tool.name);
		}
	} else if (!options?.activeToolNames) {
		for (const toolName of access._toolRegistry.keys()) {
			if (!previousActivatedOnRegistration.has(toolName) && session_isActivatedOnRegistration(access, toolName)) {
				nextActiveToolNames.push(toolName);
			}
		}
	}
	nextActiveToolNames.push(...access._pendingToolNames);

	session_setActiveTools(access, [...new Set(nextActiveToolNames)]);
}

export function session_isDeclarable(access: SessionToolsAccess, name: string): boolean {
	const exposure = session_getToolExposure(access, name);
	return exposure === "direct" || exposure === "model-only";
}

export function session_isActivatedOnRegistration(access: SessionToolsAccess, name: string): boolean {
	return session_isDeclarable(access, name) && access._toolDefinitions.get(name)?.definition.defaultActive !== false;
}
