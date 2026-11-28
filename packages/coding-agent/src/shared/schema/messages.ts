/**
 * Custom message types and transformers for the coding agent.
 *
 * Extends the base AgentMessage type with coding-agent specific message types,
 * and provides a transformer to convert them to LLM-compatible messages.
 */

import type { AgentMessage } from "pi-agent-core";
import type { ImageContent, Message, TextContent } from "pi-ai";

export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;

export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;

export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;

export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

/**
 * Message type for bash executions via the ! command.
 */
export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
	/** Why the full output could not be saved, when it was truncated. */
	fullOutputError?: string;
	timestamp: number;
	/** If true, this message is excluded from LLM context (!! prefix) */
	excludeFromContext?: boolean;
}

/**
 * Message type for extension-injected messages via sendMessage().
 * These are custom messages that extensions can inject into the conversation.
 */
export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	timestamp: number;
}

export interface BranchSummaryMessage {
	role: "branchSummary";
	summary: string;
	fromId: string | null;
	timestamp: number;
}

export interface CompactionSummaryMessage {
	role: "compactionSummary";
	summary: string;
	tokensBefore: number;
	timestamp: number;
}

// Extend CustomAgentMessages via declaration merging
declare module "pi-agent-core" {
	interface CustomAgentMessages {
		bashExecution: BashExecutionMessage;
		custom: CustomMessage;
		branchSummary: BranchSummaryMessage;
		compactionSummary: CompactionSummaryMessage;
	}
}

/**
 * Convert a BashExecutionMessage to user message text for LLM context.
 */
export function bashExecutionToText(msg: BashExecutionMessage): string {
	let text = `Ran \`${msg.command}\`\n`;
	if (msg.output) {
		text += `\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nCommand exited with code ${msg.exitCode}`;
	}
	if (msg.truncated) {
		text += `\n\n[${bashTruncationNote(msg)}]`;
	}
	return text;
}

/** What a truncated bash execution says about its full output: where it is, or why it could not be saved. */
export function bashTruncationNote(msg: Pick<BashExecutionMessage, "fullOutputPath" | "fullOutputError">): string {
	if (msg.fullOutputPath) return `Output truncated. Full output: ${msg.fullOutputPath}`;
	if (msg.fullOutputError) return `Output truncated. Could not save the full output: ${msg.fullOutputError}`;
	return "Output truncated";
}

export function createBranchSummaryMessage(summary: string, fromId: string, timestamp: string): BranchSummaryMessage {
	return {
		role: "branchSummary",
		summary,
		fromId,
		timestamp: new Date(timestamp).getTime(),
	};
}

export function createCompactionSummaryMessage(
	summary: string,
	tokensBefore: number,
	timestamp: string,
): CompactionSummaryMessage {
	return {
		role: "compactionSummary",
		summary: summary,
		tokensBefore,
		timestamp: new Date(timestamp).getTime(),
	};
}

/** Convert CustomMessageEntry to AgentMessage format */
export function createCustomMessage(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: unknown | undefined,
	timestamp: string,
): CustomMessage {
	return {
		role: "custom",
		customType,
		content,
		display,
		details,
		timestamp: new Date(timestamp).getTime(),
	};
}

/**
 * Transform AgentMessages (including custom types) to LLM-compatible Messages.
 *
 * This is used by:
 * - Agent's transormToLlm option (for prompt calls and queued messages)
 * - Compaction brief compilation (prepareCompaction → compileCompactionSummary)
 * - Custom extensions and tools
 */

const PERF_PROBE_KEY = Symbol.for("@pi/coding-agent/perf-probe");

/** Cached LLM projection for custom agent messages; null means filtered out of context. */
const convertToLlmCache = new WeakMap<AgentMessage, Message | null>();

function bumpConvertToLlmProbe(messageCount: number): void {
	type Probe = {
		convertCalls: number;
		convertMessages: number;
		projectionRebuilds: number;
		convertCacheHits: number;
	};
	const g = globalThis as typeof globalThis & { [PERF_PROBE_KEY]?: Probe };
	const probe = (g[PERF_PROBE_KEY] ??= {
		convertCalls: 0,
		convertMessages: 0,
		projectionRebuilds: 0,
		convertCacheHits: 0,
	});
	probe.convertCalls++;
	probe.convertMessages += messageCount;
}

function bumpConvertCacheHit(): void {
	type Probe = {
		convertCalls: number;
		convertMessages: number;
		projectionRebuilds: number;
		convertCacheHits: number;
	};
	const g = globalThis as typeof globalThis & { [PERF_PROBE_KEY]?: Probe };
	const probe = (g[PERF_PROBE_KEY] ??= {
		convertCalls: 0,
		convertMessages: 0,
		projectionRebuilds: 0,
		convertCacheHits: 0,
	});
	probe.convertCacheHits++;
}

function isCustomConvertRole(role: AgentMessage["role"]): boolean {
	switch (role) {
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		default:
			return false;
	}
}

/** Drop cached LLM projection when an agent message object is mutated in place. */
export function invalidateConvertToLlmCacheForMessage(message: AgentMessage): void {
	convertToLlmCache.delete(message);
}

function convertAgentMessageToLlmUncached(m: AgentMessage): Message | undefined {
	switch (m.role) {
		case "bashExecution":
			if (m.excludeFromContext) {
				return undefined;
			}
			return {
				role: "user",
				content: [{ type: "text", text: bashExecutionToText(m) }],
				timestamp: m.timestamp,
			};
		case "custom": {
			const content = typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content;
			return {
				role: "user",
				content,
				timestamp: m.timestamp,
			};
		}
		case "branchSummary":
			return {
				role: "user",
				content: [{ type: "text" as const, text: BRANCH_SUMMARY_PREFIX + m.summary + BRANCH_SUMMARY_SUFFIX }],
				timestamp: m.timestamp,
			};
		case "compactionSummary":
			return {
				role: "user",
				content: [
					{ type: "text" as const, text: COMPACTION_SUMMARY_PREFIX + m.summary + COMPACTION_SUMMARY_SUFFIX },
				],
				timestamp: m.timestamp,
			};
		case "system":
		case "user":
		case "assistant":
		case "toolResult":
			return m;
		default: {
			const _exhaustiveCheck: never = m;
			return undefined;
		}
	}
}

function convertAgentMessageToLlm(m: AgentMessage): Message | undefined {
	if (isCustomConvertRole(m.role)) {
		if (convertToLlmCache.has(m)) {
			bumpConvertCacheHit();
			const cached = convertToLlmCache.get(m)!;
			return cached ?? undefined;
		}
		const converted = convertAgentMessageToLlmUncached(m);
		// Cached messages are shared across callers; treat as read-only.
		convertToLlmCache.set(m, converted ?? null);
		return converted;
	}
	return convertAgentMessageToLlmUncached(m);
}

export function convertToLlm(messages: AgentMessage[]): Message[] {
	bumpConvertToLlmProbe(messages.length);
	return messages
		.map((m): Message | undefined => convertAgentMessageToLlm(m))
		.filter((m) => m !== undefined);
}
