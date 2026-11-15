/**
 * How recall sees a session entry: a role, a one-line summary, the files its
 * tool calls named, and the full text search runs over.
 *
 * The index is the entry's position in `SessionManager.getEntries()`, the same
 * number a compaction summary prints. Entries are only appended, so a position
 * stays valid for the life of the session, across compactions and branches.
 */

import type { AgentMessage } from "pi-agent-core";
import type { SessionEntry } from "../persistence/session-manager.ts";
import { clip, extractToolCallArgsText, isContentBearing, textOf } from "../shared/text-content.ts";
import { extractPath, extractPaths, summarizeToolArgs } from "../shared/tool-args.ts";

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

/** One entry as recall shows and searches it. */
export interface RecallEntry {
	/** Position in the entry array: the number a summary prints and recall returns. */
	index: number;
	role: string;
	summary: string;
	/** Text search reads: the entry plus its tool call arguments, clipped. */
	text: string;
	files?: string[];
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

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
			return oneLine(textOf(message.content));
		case "assistant": {
			const calls = callText(message);
			return [oneLine(textOf(message.content)), calls].filter(Boolean).join(" | ");
		}
		case "toolResult":
			return `${message.toolName}: ${oneLine(textOf(message.content))}`;
		case "bashExecution":
			return `$ ${message.command} (exit ${message.exitCode ?? "?"})`;
		case "custom":
			return `[${message.customType}] ${oneLine(textOf(message.content))}`;
		case "branchSummary":
		case "compactionSummary":
			return oneLine(message.summary ?? "");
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
const entryRole = (entry: SessionEntry): string => (entry.type === "message" ? entry.message.role : entry.type);

/** One line naming an entry. */
export const entryHeadline = (entry: SessionEntry): string => {
	switch (entry.type) {
		case "message":
			return messageHeadline(entry.message);
		case "custom_message":
			return `${entry.customType}: ${oneLine(textOf(entry.content))}`;
		case "branch_summary":
		case "compaction":
			return oneLine(entry.summary);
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
const entryFiles = (entry: SessionEntry): string[] => {
	if (entry.type !== "message") return [];
	const paths: string[] = [];
	for (const block of assistantCalls(entry.message)) {
		for (const path of extractPaths(block.arguments)) if (!paths.includes(path)) paths.push(path);
	}
	return paths;
};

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
	return args ? `${text}\n${clip(args, TOOL_ARGS_CHARS)}` : text;
};

/** A run of base64 characters this long may be encoded data (an image, a file). */
const BASE64_RUN = /[A-Za-z0-9+/=]{1000,}/g;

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
const searchText = (entry: SessionEntry): string =>
	clip(entrySearchText(entry), SEARCH_TEXT_CHARS).replace(BASE64_RUN, (run) => (looksEncoded(run) ? "…" : run));

/** Every entry as recall shows and searches it, in entry order. */
export interface RecallCorpus {
	entries: readonly SessionEntry[];
	rendered: RecallEntry[];
}

export const buildCorpus = (entries: readonly SessionEntry[]): RecallCorpus => {
	const rendered: RecallEntry[] = [];
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		const files = entryFiles(entry);
		rendered.push({
			index,
			role: entryRole(entry),
			// One line, so a hit list stays a list: a command or a file body would otherwise run on.
			summary: clip(oneLine(entryHeadline(entry)), HEADLINE_CHARS) || "(empty)",
			text: searchText(entry),
			...(files.length > 0 && { files }),
		});
	}
	return { entries, rendered };
};

/** A file a tool call named, the tool that named it, and whether its arguments
 *  carry content to read back. */
export interface NamedFile {
	path: string;
	toolName: string;
	drillable: boolean;
}

export const namedFiles = (entry: SessionEntry): NamedFile[] => {
	if (entry.type !== "message") return [];
	const out: NamedFile[] = [];
	for (const block of assistantCalls(entry.message)) {
		const path = extractPath(block.arguments);
		if (!path) continue;
		out.push({ path, toolName: block.name ?? "call", drillable: isContentBearing(block.arguments) });
	}
	return out;
};
