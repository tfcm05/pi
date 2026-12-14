/**
 * How recall sees a session entry: a role, a one-line summary, the files its
 * tool calls named, and the full text search runs over.
 *
 * The index is the entry's position in `SessionManager.getEntries()`, the same
 * number a compaction summary prints. Entries are only appended, so a position
 * stays valid for the life of the session, across compactions and branches.
 */

import type { AgentMessage } from "pi-agent-core";
import type { ToolCall } from "pi-ai";
import type { SessionEntry } from "../shared/schema/session-entry.ts";
import { clip, extractToolCallArgsText, textOf } from "../shared/text-content.ts";
import { extractPath, extractPaths, summarizeToolArgs } from "../shared/tool-args.ts";
import { retainedSlice } from "./truncate.ts";

/** Name of this tool. Its own calls and results are kept out of the search text
 *  so a repeated query cannot match the answer the previous one printed. */
export const RECALL_TOOL_NAME = "recall";

/** Characters kept per line in a summary. */
const HEADLINE_CHARS = 200;
/** Aggregate characters of tool call arguments indexed per entry. Past this,
 *  one huge argument would decide what the entry scores for on its own. */
const TOOL_ARGS_CHARS = 2000;
/** Characters of entry text search reads. A tool output can be megabytes; past
 *  this the entry would weigh on every document-length average, and the text
 *  itself stays readable through expand or a file read. */
const SEARCH_TEXT_CHARS = 8000;

/** Tool calls of an assistant message; empty for every other role. */
const assistantCalls = (message: AgentMessage) => {
	if (message.role !== "assistant" || typeof message.content === "string") return [];
	return message.content.filter((block) => block.type === "toolCall");
};

const callText = (message: AgentMessage): string => {
	return assistantCalls(message)
		.filter((block) => block.name?.toLowerCase() !== RECALL_TOOL_NAME)
		.map((block) => summarizeToolArgs(block.arguments))
		.join(" | ");
};

const messageHeadline = (message: AgentMessage): string => {
	switch (message.role) {
		case "user":
			return textOf(message.content);
		case "assistant": {
			const calls = callText(message);
			return [textOf(message.content).trim(), calls].filter(Boolean).join(" | ");
		}
		case "toolResult":
			return `${message.toolName}: ${textOf(message.content)}`;
		case "bashExecution":
			return `$ ${message.command} (exit ${message.exitCode ?? "?"})`;
		case "custom":
			return `[${message.customType}] ${textOf(message.content)}`;
		case "branchSummary":
		case "compactionSummary":
			return message.summary ?? "";
		default:
			return message.role;
	}
};

const messageBody = (message: AgentMessage): string => {
	switch (message.role) {
		case "assistant": {
			const calls = assistantCalls(message).map((block) => `  → ${block.name}(${summarizeToolArgs(block.arguments)})`);
			return [textOf(message.content), ...calls].filter(Boolean).join("\n");
		}
		case "bashExecution":
			return `$ ${message.command}\n${message.output}`;
		case "branchSummary":
		case "compactionSummary":
			return message.summary ?? "";
		default:
			return textOf(message.content);
	}
};

/** The entry's role, as shown next to its number. */
export const entryRole = (entry: SessionEntry): string => (entry.type === "message" ? entry.message.role : entry.type);

const entryHeadline = (entry: SessionEntry): string => {
	switch (entry.type) {
		case "message":
			return messageHeadline(entry.message);
		case "custom_message":
			return `${entry.customType}: ${textOf(entry.content)}`;
		case "branch_summary":
		case "compaction":
			return entry.summary;
		case "context_edit":
			return entry.replacement === null ? `omitted ${entry.targetId}` : `replaced from ${entry.id}`;
		case "model_change":
			return `model: ${entry.provider}/${entry.modelId}`;
		case "thinking_level_change":
			return `thinking level: ${entry.thinkingLevel}`;
		case "label":
			return `label: ${entry.label ?? ""}`;
		case "session_info":
			return `session name: ${entry.name ?? ""}`;
		case "usage":
			return `usage: ${entry.kind} ${entry.provider}/${entry.model}`;
		case "custom":
			return `custom: ${entry.customType}`;
	}
};

/** Collapse whitespace only up to the visible headline. One more word lets clip find the same boundary. */
export const entrySummary = (entry: SessionEntry): string => {
	const text = entryHeadline(entry);
	const words = /\S+/g;
	let line = "";
	for (let word = words.exec(text); word; word = words.exec(text)) {
		line += (line ? " " : "") + word[0];
		if (line.length > HEADLINE_CHARS) break;
	}
	return clip(line, HEADLINE_CHARS) || "(empty)";
};

/** Everything the entry holds, for reading one back. */
export const entryBody = (entry: SessionEntry): string => {
	switch (entry.type) {
		case "message":
			return messageBody(entry.message);
		case "custom_message":
			return textOf(entry.content);
		case "branch_summary":
		case "compaction":
			return entry.summary;
		case "context_edit":
			return entry.replacement === null
				? `${entry.targetId} omitted from context`
				: `${entry.targetId} replaced from ${entry.id}`;
		default:
			return "";
	}
};

/** Paths the entry's tool calls named. */
export const entryFiles = (entry: SessionEntry): string[] => {
	if (entry.type !== "message" || entry.message.role !== "assistant") return [];
	const paths: string[] = [];
	for (const block of assistantCalls(entry.message)) {
		for (const path of extractPaths(block.arguments)) if (!paths.includes(path)) paths.push(path);
	}
	return paths;
};

/** Detach a cached prefix from large joined buffers. clip needs one extra unit to detect overflow. */
const clipForSearch = (text: string, limit: number): string => clip(retainedSlice(text, 0, limit + 1), limit);

/**
 * Text search runs over: what the entry says plus the arguments of its tool
 * calls (a command, a written file), so a fact that exists only inside a tool
 * call is still findable. The recall tool's own output is excluded: it repeats
 * the query it was asked, and matching itself would inflate every retry.
 */
const entrySearchText = (entry: SessionEntry): string => {
	const own = entry.type === "message" ? entry.message : undefined;
	if (own?.role === "toolResult" && own.toolName?.toLowerCase() === RECALL_TOOL_NAME) return "";
	const text = entryBody(entry);
	const calls = own ? assistantCalls(own) : [];
	if (calls.length === 0) return text;
	const args = calls
		.filter((block) => block.name?.toLowerCase() !== RECALL_TOOL_NAME)
		.map((block) => extractToolCallArgsText(block.arguments))
		.filter(Boolean)
		.join("\n");
	return args ? `${text}\n${clipForSearch(args, TOOL_ARGS_CHARS)}` : text;
};

/** A run of base64 characters this long may be encoded data (an image, a file). */
const MIN_ENCODED_RUN = 1000;
const BASE64_RUN = /[A-Za-z0-9+/=]+/g;

/** Encoded data mixes digits and both cases; joined identifiers, hex and rules do not. */
const looksEncoded = (run: string): boolean => {
	let digits = 0;
	let upper = 0;
	let lower = 0;
	for (let i = 0; i < run.length; i++) {
		const c = run.charCodeAt(i);
		if (c >= 48 && c <= 57) digits++;
		else if (c >= 65 && c <= 90) upper++;
		else if (c >= 97 && c <= 122) lower++;
	}
	return digits >= run.length * 0.05 && upper >= run.length * 0.15 && lower >= run.length * 0.15;
};

/**
 * Text search reads, prepared once per entry: clipped, and with encoded runs
 * replaced. Terms match as substrings, so a short term would otherwise hit
 * hundreds of times inside one image and the whole run would count as one word.
 */
export const searchText = (entry: SessionEntry): string => {
	const text = clipForSearch(entrySearchText(entry), SEARCH_TEXT_CHARS);
	// A run of 1000 characters must cover at least one whole aligned 500-character block.
	// Ordinary prose and logs can skip the replacement pass entirely.
	const step = MIN_ENCODED_RUN / 2;
	for (let i = step; i + step <= text.length; i += step) {
		if (/\s/.test(text.slice(i, i + step))) continue;
		return text.replace(BASE64_RUN, (run) => (run.length >= MIN_ENCODED_RUN && looksEncoded(run) ? "…" : run));
	}
	return text;
};

/** Every tool call that named one path, in session-file order. */
export const getTouchedFiles = (entries: readonly SessionEntry[]) => {
	const files = new Map<string, { index: number; call: ToolCall }[]>();
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		if (entry.type !== "message" || entry.message.role !== "assistant" || typeof entry.message.content === "string") continue;
		for (const call of entry.message.content) {
			if (call.type !== "toolCall") continue;
			const path = extractPath(call.arguments);
			if (!path) continue;
			const calls = files.get(path);
			if (calls) calls.push({ index, call });
			else files.set(path, [{ index, call }]);
		}
	}
	return [...files];
};
