import type { ImageContent, Message, TextContent, TranscriptContext, Usage } from "../../types.ts";
import { getSystemMessageText } from "../wire/text.ts";

export interface ContextUsageEstimate {
	/** Estimated total context tokens. */
	tokens: number;
	/** Tokens reported by the most recent applicable assistant usage block. */
	usageTokens: number;
	/** Estimated tokens after the most recent applicable assistant usage block. */
	trailingTokens: number;
	/** Index of the applicable message that provided usage, or null when none exists. */
	lastUsageIndex: number | null;
}

const CHARS_PER_TOKEN = 3.5;
const ESTIMATED_IMAGE_CHARS = 4800;

export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function safeJsonStringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "undefined";
	} catch {
		return "[unserializable]";
	}
}

function estimateTextAndImageContentChars(content: string | Array<TextContent | ImageContent>): number {
	if (typeof content === "string") return content.length;

	let chars = 0;
	for (const block of content) chars += block.type === "text" ? block.text.length : ESTIMATED_IMAGE_CHARS;
	return chars;
}

export function estimateTextTokens(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateTextAndImageContentTokens(content: string | Array<TextContent | ImageContent>): number {
	return Math.ceil(estimateTextAndImageContentChars(content) / CHARS_PER_TOKEN);
}

export function estimateMessageTokens(message: Message): number {
	let chars = 0;

	if (message.role === "system") {
		return (
			estimateTextTokens(getSystemMessageText(message)) +
			estimateToolsTokens(message.toolsAdded) +
			estimateToolsTokens(message.toolsRemoved)
		);
	}
	if (message.role === "user") return estimateTextAndImageContentTokens(message.content);
	if (message.role === "toolResult") return estimateTextAndImageContentTokens(message.content);

	for (const block of message.content) {
		if (block.type === "text") {
			chars += block.text.length;
		} else if (block.type === "thinking") {
			chars += block.thinking.length;
		} else {
			chars += block.name.length + safeJsonStringify(block.arguments).length;
		}
	}
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function estimateContextTokens(context: TranscriptContext | readonly Message[]): ContextUsageEstimate {
	const messages = "messages" in context ? context.messages : context;
	let lastUsageIndex: number | null = null;
	let usageTimestamp = 0;
	let usageTokens = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		// A newer prefix (e.g. an inserted summary) invalidates the candidate and every
		// reply we skipped behind it. In chronological order we only read one usage block.
		if (lastUsageIndex !== null) {
			if (message.timestamp <= usageTimestamp) continue;
			lastUsageIndex = null;
			usageTokens = 0;
		}
		if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") continue;
		const timestamp = Number(message.timestamp);
		if (Number.isNaN(timestamp) || !message.usage) continue;
		const tokens = calculateContextTokens(message.usage);
		if (tokens > 0) {
			lastUsageIndex = i;
			usageTimestamp = timestamp;
			usageTokens = tokens;
		}
	}

	let trailingTokens = 0;
	for (let i = (lastUsageIndex ?? -1) + 1; i < messages.length; i++) {
		trailingTokens += estimateMessageTokens(messages[i]);
	}
	return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex };
}

function estimateToolsTokens(tools: readonly unknown[] | undefined): number {
	if (!tools || tools.length === 0) return 0;
	return estimateTextTokens(safeJsonStringify(tools));
}
