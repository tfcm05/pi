/**
 * Recall: read back what a compaction brief only points at.
 *
 * A brief prints the position of every entry it indexed. This module turns such a
 * position back into text, and answers the two questions a brief cannot: "where did
 * we discuss X" and "which file did we touch". It reads the same array the brief
 * counted — `SessionManager.getEntries()` — so a position is a plain array index
 * and needs no index of its own. Entries are only appended, which keeps a position
 * valid for the session's lifetime, across compactions and abandoned branches.
 */

import type { AgentMessage } from "pi-agent-core";
import type { SessionEntry } from "../persistence/session-manager.ts";
import { clip, textOf } from "../shared/text-content.ts";
import { summarizeToolArgs } from "../shared/tool-args.ts";

/** Characters kept per line in a hit list. */
const HEADLINE_CHARS = 200;
/** Characters kept when a whole entry is read back. */
const BODY_CHARS = 4000;
/** Hits per page. */
export const HITS_PER_PAGE = 5;
/** Entries per page when reading a range. */
export const RANGE_PAGE_SIZE = 20;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const messageHeadline = (message: AgentMessage): string => {
	switch (message.role) {
		case "user":
			return oneLine(textOf(message.content));
		case "assistant": {
			const calls =
				typeof message.content === "string"
					? []
					: message.content
							.filter((block) => block.type === "toolCall")
							.map((block) => `${block.name}(${summarizeToolArgs(block.arguments)})`);
			return [oneLine(textOf(message.content)), ...calls].filter(Boolean).join(" | ");
		}
		case "toolResult":
			return `${message.toolName}: ${oneLine(textOf(message.content))}`;
		case "bashExecution":
			return `$ ${message.command} (exit ${message.exitCode ?? "?"})`;
		case "custom":
			return `[${message.customType}] ${oneLine(textOf(message.content))}`;
		case "branchSummary":
			return `[branch summary] ${oneLine(message.summary ?? "")}`;
		case "compactionSummary":
			return `[compaction summary] ${oneLine(message.summary ?? "")}`;
		default:
			return message.role;
	}
};

const messageBody = (message: AgentMessage): string => {
	switch (message.role) {
		case "assistant": {
			const calls =
				typeof message.content === "string"
					? []
					: message.content
							.filter((block) => block.type === "toolCall")
							.map((block) => `  → ${block.name}(${summarizeToolArgs(block.arguments)})`);
			return [textOf(message.content), ...calls].filter(Boolean).join("\n");
		}
		case "bashExecution":
			return `$ ${message.command}\n${message.output}`;
		case "custom":
			return textOf(message.content);
		case "branchSummary":
		case "compactionSummary":
			return message.summary ?? "";
		default:
			return textOf(message.content);
	}
};

/** One line naming an entry: what a hit list shows. */
export const entryHeadline = (entry: SessionEntry): string => {
	switch (entry.type) {
		case "message":
			return `${entry.message.role}: ${oneLine(messageHeadline(entry.message))}`;
		case "custom_message":
			return `custom:${entry.customType}: ${oneLine(textOf(entry.content))}`;
		case "branch_summary":
			return `branch summary: ${oneLine(entry.summary)}`;
		case "compaction":
			return `compaction summary: ${oneLine(entry.summary)}`;
		case "context_edit":
			return entry.replacement === null ? `context edit: #${entry.targetId} omitted` : `context edit: #${entry.targetId} replaced`;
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

/** The whole entry, for reading one back. */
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
				? `#${entry.targetId} omitted from context`
				: `#${entry.targetId} replaced from #${entry.id}`;
		default:
			return "";
	}
};

export interface RecallHit {
	index: number;
	headline: string;
}

/** Every term must appear; the entry with the most hits wins, newest first on a tie. */
export const searchEntries = (entries: readonly SessionEntry[], query: string, limit: number): RecallHit[] => {
	const needles = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (needles.length === 0) return [];
	const scored: { index: number; score: number; headline: string }[] = [];
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		const headline = entryHeadline(entry);
		const haystack = `${headline}\n${entryBody(entry)}`.toLowerCase();
		let score = 0;
		for (const needle of needles) {
			const at = haystack.indexOf(needle);
			if (at < 0) {
				score = 0;
				break;
			}
			score += 1;
			for (let next = haystack.indexOf(needle, at + needle.length); next >= 0; next = haystack.indexOf(needle, next + needle.length)) {
				score += 1;
			}
		}
		if (score > 0) scored.push({ index, score, headline: clip(headline, HEADLINE_CHARS) });
	}
	return scored
		.sort((a, b) => b.score - a.score || b.index - a.index)
		.slice(0, limit)
		.map(({ index, headline }) => ({ index, headline }));
};

const lines = (values: readonly string[]): string => values.join("\n");

/** Lines of the form `<position> | <headline>`. */
const hitLines = (hits: readonly RecallHit[]): string =>
	lines(hits.map((hit) => `#${hit.index} | ${hit.headline}`));

const pageOf = <T>(items: readonly T[], page: number, size: number): { slice: T[]; pages: number } => {
	const pages = Math.max(1, Math.ceil(items.length / size));
	const safe = Math.min(Math.max(1, page), pages);
	return { slice: items.slice((safe - 1) * size, safe * size), pages };
};

/** Search output, one page at a time, with the next action spelled out. */
export const formatSearch = (
	entries: readonly SessionEntry[],
	query: string,
	page: number,
): { text: string } => {
	const hits = searchEntries(entries, query, 200);
	if (hits.length === 0) {
		return { text: `No entry matches "${query}". Try fewer or shorter terms.` };
	}
	const paged = pageOf(hits, page, HITS_PER_PAGE);
	const header = `${hits.length} ${hits.length === 1 ? "entry matches" : "entries match"} "${query}" (page ${Math.min(Math.max(1, page), paged.pages)} of ${paged.pages}).`;
	const hints = [
		`Read one back: expand:[${paged.slice.map((hit) => hit.index).join(", ")}].`,
		paged.pages > 1 ? `Next page: page:${Math.min(Math.max(1, page), paged.pages) + 1}.` : "",
	].filter(Boolean);
	return { text: `${header}\n${hitLines(paged.slice)}\n\n${hints.join(" ")}` };
};

/** A run of entries in order. */
export const formatRange = (entries: readonly SessionEntry[], from: number, to: number): { text: string } => {
	const start = Math.max(0, Math.min(from, to));
	const end = Math.min(entries.length - 1, Math.max(from, to));
	if (start > end || entries.length === 0) {
		return { text: `Entries run from #0 to #${entries.length - 1}.` };
	}
	const slice = entries.slice(start, end + 1);
	const paged = pageOf(slice, 1, RANGE_PAGE_SIZE);
	const body = lines(
		paged.slice.map((entry, offset) => {
			const index = start + offset;
			const text = clip(oneLine(entryBody(entry)), HEADLINE_CHARS);
			return `#${index} | ${text || entryHeadline(entry)}`;
		}),
	);
	const more = slice.length > RANGE_PAGE_SIZE ? `\n\n${slice.length - RANGE_PAGE_SIZE} more entries follow; read from #${start + RANGE_PAGE_SIZE}.` : "";
	return { text: body + more };
};

/** Whole entries, for the "read one back" step. */
export const formatExpanded = (entries: readonly SessionEntry[], indices: readonly number[]): { text: string } => {
	const parts: string[] = [];
	for (const index of indices) {
		const entry = entries[index];
		if (!entry) {
			parts.push(`#${index} | no such entry (0..${entries.length - 1})`);
			continue;
		}
		parts.push(`#${index} | ${entryHeadline(entry)}\n${clip(entryBody(entry), BODY_CHARS) || "(no text)"}`);
	}
	return { text: parts.join("\n\n") };
};

/** Which files the session touched, newest entry first, with the entry that touched it. */
export const formatTouched = (entries: readonly SessionEntry[]): { text: string } => {
	const byPath = new Map<string, number[]>();
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		if (entry.type !== "message" || entry.message.role !== "assistant" || typeof entry.message.content === "string") continue;
		for (const block of entry.message.content) {
			if (block.type !== "toolCall") continue;
			const path = block.arguments?.path;
			if (typeof path !== "string") continue;
			const seen = byPath.get(path);
			if (seen) seen.push(index);
			else byPath.set(path, [index]);
		}
	}
	if (byPath.size === 0) return { text: "No file has been touched yet." };
	const rows = [...byPath.entries()]
		.map(([path, indices]) => ({ path, indices }))
		.sort((a, b) => b.indices[b.indices.length - 1] - a.indices[a.indices.length - 1]);
	return {
		text: lines(rows.map(({ path, indices }) => `${path} | ${indices.length}x | #${indices[indices.length - 1]}`)),
	};
};
