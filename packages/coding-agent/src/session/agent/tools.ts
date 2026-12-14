/**
 * Tool registry / loadout helpers for AgentSession (single authority; no second registry).
 */

import type { Agent, AgentTool } from "pi-agent-core";
import {
	type ToolDefinition,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	wrapRegisteredTool,
	type ExtensionRunner,
} from "../../core/extensions/index.ts";
import { isMcpToolName } from "../../shared/view/mcp-servers.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo, type SourceInfo } from "../../shared/view/source-info.ts";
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
	return agent.state.tools.map((tool) => tool.name);
}

/**
 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
 */
export function sessionGetAllTools(access: SessionToolsAccess): ToolInfo[] {
	return Array.from(access._toolDefinitions.values(), ({ definition, sourceInfo }) => ({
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
	const callable: AgentTool[] = [];
	for (const tool of access._toolRegistry.values()) {
		const exposure = session_getToolExposure(access, tool.name);
		if (exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(tool.name))) {
			callable.push(tool);
		}
	}
	return callable;
}

/**
 * Set the agent's tools for the given active tool names and return them. The active tools are
 * the registered, non-hidden ones; they are declared to the model. Active tools with a
 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
 * requests (see {@link _installHiddenDeclarationsProjection}).
 */
export function session_applyToolLoadout(access: SessionToolsAccess, toolNames: string[]): AgentTool[] {
	const tools: AgentTool[] = [];
	const hooks: ToolDefinitionEntry[] = [];
	for (const name of new Set(toolNames)) {
		const tool = access._toolRegistry.get(name);
		if (!tool) continue;
		const entry = access._toolDefinitions.get(name);
		if (entry?.definition.exposure === "hidden" || !session_isActivatable(access, name)) continue;
		tools.push(tool);
		if (entry?.definition.prepareLoadout) hooks.push(entry);
	}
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
				for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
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

function session_normalizePromptGuidelines(guidelines: string[] | undefined): string[] | undefined {
	if (!guidelines?.length) return undefined;
	const unique = new Set<string>();
	for (const guideline of guidelines) {
		const normalized = guideline.trim();
		if (normalized) unique.add(normalized);
	}
	return unique.size ? Array.from(unique) : undefined;
}

export function session_refreshToolRegistry(
	access: SessionToolsAccess,
	options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean },
): void {
	const allowedTools = access._allowedTools;
	const nextActiveToolNames = (options?.activeToolNames ?? sessionGetActiveToolNames(access.agent)).filter((name) =>
		session_isAllowedTool(access, name),
	);
	// Only a live refresh needs to distinguish new registrations from previously disabled tools.
	const previousActivatedOnRegistration = new Set<string>();
	if (!allowedTools && !options?.includeAllExtensionTools && !options?.activeToolNames) {
		for (const name of access._toolRegistry.keys()) {
			if (session_isActivatedOnRegistration(access, name)) previousActivatedOnRegistration.add(name);
		}
	}

	const runner = access._extensionRunner;
	const definitions = new Map<string, ToolDefinitionEntry>();
	const registry = new Map<string, AgentTool>();
	const extensionNames: string[] = [];
	const register = (definition: ToolDefinition, sourceInfo: SourceInfo, baseKey?: string) => {
		// SDK base overrides can have a different record key and execution name.
		const { name } = definition;
		const key = baseKey ?? name;
		const allowed = session_isAllowedTool(access, key);
		const entry = { definition, sourceInfo };
		if (allowed) definitions.set(key, entry);
		if (key === name ? !allowed : !session_isAllowedTool(access, name)) return;
		registry.set(name, wrapRegisteredTool(entry, runner));
		if (baseKey === undefined && options?.includeAllExtensionTools) extensionNames.push(name);
	};
	for (const [name, definition] of access._baseToolDefinitions) {
		register(definition, createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }), name);
	}
	for (const { definition, sourceInfo } of runner.getAllRegisteredTools()) register(definition, sourceInfo);
	for (const definition of access._customTools) {
		register(definition, createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }));
	}

	// Normalize only the winning definitions, after extension and SDK overrides.
	const snippets = new Map<string, string>();
	const guidelines = new Map<string, string[]>();
	for (const { definition } of definitions.values()) {
		const snippet = definition.promptSnippet?.replace(/\s+/g, " ").trim();
		if (snippet) snippets.set(definition.name, snippet);
		const lines = session_normalizePromptGuidelines(definition.promptGuidelines);
		if (lines) guidelines.set(definition.name, lines);
	}
	access._toolDefinitions = definitions;
	access._toolPromptSnippets = snippets;
	access._toolPromptGuidelines = guidelines;
	access._toolRegistry = registry;

	if (allowedTools) {
		for (const toolName of access._toolRegistry.keys()) {
			if (allowedTools(toolName) && session_isDeclarable(access, toolName)) {
				nextActiveToolNames.push(toolName);
			}
		}
	} else if (options?.includeAllExtensionTools) {
		for (const name of extensionNames) {
			if (session_isActivatedOnRegistration(access, name)) nextActiveToolNames.push(name);
		}
	} else if (!options?.activeToolNames) {
		for (const toolName of access._toolRegistry.keys()) {
			if (!previousActivatedOnRegistration.has(toolName) && session_isActivatedOnRegistration(access, toolName)) {
				nextActiveToolNames.push(toolName);
			}
		}
	}
	nextActiveToolNames.push(...access._pendingToolNames);

	session_setActiveTools(access, nextActiveToolNames);
}

export function session_isDeclarable(access: SessionToolsAccess, name: string): boolean {
	const exposure = session_getToolExposure(access, name);
	return exposure === "direct" || exposure === "model-only";
}

export function session_isActivatedOnRegistration(access: SessionToolsAccess, name: string): boolean {
	return session_isDeclarable(access, name) && access._toolDefinitions.get(name)?.definition.defaultActive !== false;
}
