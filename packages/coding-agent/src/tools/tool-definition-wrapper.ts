import type { AgentTool } from "pi-agent-core";
import type { ToolDefinition, ToolExecutionContext } from "./tool-protocol.ts";

/**
 * Creates the context for one tool call. The return type is the protocol's narrow
 * `ToolExecutionContext`; the host's context is a structural superset and is passed through
 * unchanged.
 */
export type ToolContextFactory = (
	toolCallId: string,
	signal: AbortSignal | undefined,
) => ToolExecutionContext;

/** Wrap a ToolDefinition into an AgentTool for the core runtime. */
export function wrapToolDefinition<TDetails = unknown>(
	definition: ToolDefinition<any, TDetails, any, any>,
	ctxFactory?: ToolContextFactory,
): AgentTool<any, TDetails> {
	const tool: AgentTool<any, TDetails> = {
		name: definition.name,
		label: definition.label,
		description: definition.description,
		parameters: definition.parameters,
		outputSchema: definition.outputSchema,
		constrainedSampling: definition.constrainedSampling,
		prepareArguments: definition.prepareArguments,
		executionMode: definition.executionMode,
		execute: (toolCallId, params, signal, onUpdate, ctx?: ToolExecutionContext) =>
			definition.execute(toolCallId, params, signal, onUpdate, ctx ?? ctxFactory?.(toolCallId, signal)),
	};
	// promptSnippet / promptGuidelines live on ToolDefinition; copy them so public
	// AgentTool wrappers (createCodingTools, createBashTool) keep the same metadata.
	if (definition.promptSnippet !== undefined || definition.promptGuidelines !== undefined) {
		Object.assign(tool, {
			...(definition.promptSnippet !== undefined ? { promptSnippet: definition.promptSnippet } : {}),
			...(definition.promptGuidelines !== undefined ? { promptGuidelines: definition.promptGuidelines } : {}),
		});
	}
	return tool;
}


/**
 * Synthesize a minimal ToolDefinition from an AgentTool.
 *
 * This keeps AgentSession's internal registry definition-first even when a caller
 * provides plain AgentTool overrides that do not include prompt metadata or renderers.
 */
export function createToolDefinitionFromAgentTool(tool: AgentTool<any>): ToolDefinition<any, unknown> {
	return {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters as any,
		outputSchema: tool.outputSchema,
		constrainedSampling: tool.constrainedSampling,
		prepareArguments: tool.prepareArguments,
		executionMode: tool.executionMode,
		execute: async (toolCallId, params, signal, onUpdate) => tool.execute(toolCallId, params, signal, onUpdate),
	};
}
