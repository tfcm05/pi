/**
 * One recall call, start to finish: pick the entries the scope allows, run the
 * one action that was asked for, page it, and say what to ask for next.
 *
 * Select against file-order metadata first. Cold sessions supply a batch reader;
 * it replaces stubs without changing the positions printed by compaction.
 */

import type { SessionEntry } from "../shared/schema/session-entry.ts";
import { entryBody } from "./recall-entries.ts";
import { formatEntry, formatHits, formatTouched } from "./recall-format.ts";
import { expandEntryFile } from "./recall-drill.ts";
import { searchEntries } from "./recall-search.ts";
import { ignoredNote, type RecallRequest, type RecallScope } from "./recall-request.ts";

/** Hits per page of a search. */
export const SEARCH_PAGE_SIZE = 5;
/** Entries per page of a range. */
export const RANGE_PAGE_SIZE = 20;
/** Entries returned when no action is asked for. */
export const RECENT_COUNT = 25;
/** Output of a full entry read, and of the tool result shown next to a tool call
 *  it belongs to. */
export const PAIRED_RESULT_CHARS = 4000;
/** Ceiling for one recall result, the same 50 KB a file read may return: one
 *  long entry must not flood the context. */
export const RECALL_OUTPUT_CHARS = 50 * 1024;

/** What the session looks like to one call. */
export interface RecallContext {
	entries: readonly SessionEntry[];
	cwd: string;
	/** Return a fresh file-order view with the selected positions loaded. Omit positions to widen to all. */
	read?(indices?: Iterable<number>): readonly SessionEntry[];
	/** Positions on the active conversation path, when the session knows its leaf. */
	lineage?: ReadonlySet<number>;
	/** Positions from the last user message onwards, minus those already compacted. */
	currentTurn?: ReadonlySet<number>;
}

/** Wording that differs between surfaces; the tool names its own arguments. */
export interface RecallPagingHints {
	outOfRange(totalPages: number, truncated: boolean): string;
	nextPage(page: number, scope: RecallScope): string;
	/** Next step after a search page, pointing at its first hit. */
	aroundHit?(index: number, scope: RecallScope): string;
}

const scopeSuffix = (scope: RecallScope): string => (scope === "all" ? " (scope: all)" : "");

const capOutput = (text: string): string => {
	if (text.length <= RECALL_OUTPUT_CHARS) return text;
	// Never split a surrogate pair.
	const end = /[\uD800-\uDBFF]/.test(text[RECALL_OUTPUT_CHARS - 1]) ? RECALL_OUTPUT_CHARS - 1 : RECALL_OUTPUT_CHARS;
	return (
		`Warning: output clipped at ${end} of ${text.length} characters (one recall result is capped at 50 KB). ` +
		`Ask for less at once: fewer expand positions, a narrower query, or a line range for a file ('#N:path:offset:limit').\n\n` +
		`${text.slice(0, end)}\n...[clipped]`
	);
};

/** Nothing on the active path; the rest of the session is where the answer is. */
const OFF_PATH = "Nothing on this conversation path; showing the rest of the session (scope:'all').\n\n";

/** Metadata can separate calls and results. A later assistant may reuse the same call ID. */
function* followingToolResults(entries: readonly SessionEntry[], index: number) {
	for (let next = index + 1; next < entries.length; next++) {
		const entry = entries[next];
		if (entry.type !== "message") continue;
		if (entry.message.role === "assistant") break;
		if (entry.message.role === "toolResult") yield { next, entry, id: entry.message.toolCallId };
	}
}

/** Tool result messages that answer the tool calls of the entry at `index`. */
const pairedResults = (entries: readonly SessionEntry[], index: number, skip: ReadonlySet<number>): string[] => {
	const entry = entries[index];
	if (entry.type !== "message" || entry.message.role !== "assistant" || typeof entry.message.content === "string") return [];
	const ids = new Set(
		entry.message.content.flatMap((block) => (block.type === "toolCall" && typeof block.id === "string" ? [block.id] : [])),
	);
	if (ids.size === 0) return [];

	const out: string[] = [];
	for (const { next, entry: candidate, id } of followingToolResults(entries, index)) {
		if (!ids.size) break;
		if (!ids.delete(id) || skip.has(next)) continue;
		const body = entryBody(candidate);
		const excerpt = body.length > PAIRED_RESULT_CHARS
			? `${body.slice(0, PAIRED_RESULT_CHARS)}\n...[clipped; expand:[${next}] for all of it]`
			: body;
		out.push(formatEntry(candidate, next, excerpt));
	}
	return out;
};

const runSearch = (
	request: RecallRequest & { action: { kind: "search" } },
	context: RecallContext,
	lineage: ReadonlySet<number> | undefined,
	hints: RecallPagingHints,
): string => {
	const { query, page } = request.action;
	const turn = context.currentTurn;
	let entries = context.read?.(lineage) ?? context.entries;
	let result = searchEntries(entries, query, lineage, turn);
	let prefix = "";
	if (!result.indices.length && lineage) {
		entries = context.read?.() ?? entries;
		result = searchEntries(entries, query, undefined, turn, (i) => lineage.has(i));
		if (result.indices.length) prefix = OFF_PATH;
	}
	if (!result.indices.length && turn?.size) {
		// Only the original path counts towards the current turn's ranking.
		const inTurn = searchEntries(entries, query, lineage, undefined, (i) => !turn.has(i)).indices.length;
		if (inTurn) {
			const matches = inTurn === 1 ? "1 match is" : `${inTurn} matches are`;
			return `No earlier match for "${query}"; its ${matches} in the current turn, which is already in your context.`;
		}
	}

	const { indices, totalBeforeCap, pattern } = result;
	const count = indices.length;
	const truncated = count < totalBeforeCap;
	const totalPages = Math.ceil(count / SEARCH_PAGE_SIZE);
	const truncationNote = truncated ? `, first ${count} of ${totalBeforeCap} — narrow the query for the rest` : "";
	const suffix = scopeSuffix(request.scope);

	if (count && page > totalPages) {
		return (
			`${prefix}Page ${page} is outside 1-${totalPages} (${count} matches${suffix}${truncationNote}). ` +
			hints.outOfRange(totalPages, truncated)
		);
	}

	const start = (page - 1) * SEARCH_PAGE_SIZE;
	const hits = indices.slice(start, start + SEARCH_PAGE_SIZE);
	const header =
		totalPages > 1
			? `Page ${page}/${totalPages} (${count} matches${suffix}${truncationNote})`
			: suffix || truncationNote
				? `${count} ${count === 1 ? "match" : "matches"}${suffix}${truncationNote}`
				: undefined;
	const around = hits.length > 0 && hints.aroundHit ? hints.aroundHit(hits[0], request.scope) : "";
	const footer = page < totalPages ? hints.nextPage(page + 1, request.scope) : "";
	return prefix + formatHits(entries, hits, header, { query, pattern }) + around + footer;
};

const runRange = (
	request: RecallRequest & { action: { kind: "range" } },
	context: RecallContext,
	lineage?: ReadonlySet<number>,
): string => {
	const { from, to, page } = request.action;
	const lastIndex = context.entries.length - 1;
	const highest = Math.min(to, lastIndex);
	const first = Math.max(0, Math.ceil(from));
	if (first > highest) {
		return `No entries from #${from} to #${to}${lastIndex >= 0 ? ` (the session ends at #${lastIndex})` : ""}.`;
	}

	const start = Math.trunc((page - 1) * RANGE_PAGE_SIZE);
	const indices: number[] = [];
	let count = 0;
	if (lineage) {
		for (let index = first; index <= highest; index++) {
			if (!lineage.has(index)) continue;
			if (count >= start && indices.length < RANGE_PAGE_SIZE) indices.push(index);
			count++;
		}
		if (!count) return OFF_PATH + runRange({ ...request, scope: "all" }, context);
	} else {
		count = Math.floor(highest) - first + 1;
		for (let i = start; i < count && indices.length < RANGE_PAGE_SIZE; i++) indices.push(first + i);
	}

	const totalPages = Math.ceil(count / RANGE_PAGE_SIZE);
	const counts = `${count} entries${scopeSuffix(request.scope)}${to > lastIndex ? `, the last is #${highest}` : ""}`;
	if (page > totalPages) {
		return `Page ${page} is outside 1-${totalPages} (#${from}..#${highest}: ${counts}). Use a page from 1 to ${totalPages}.`;
	}
	const pageLabel = totalPages > 1 ? `, page ${page}/${totalPages}` : "";
	const header = `Range #${from}..#${highest}${pageLabel} (${counts})`;
	const footer =
		page < totalPages ? `\n\n--- Next ${RANGE_PAGE_SIZE}: range:[${from}, ${highest}] page:${page + 1} ---` : "";
	return formatHits(context.read?.(indices) ?? context.entries, indices, header) + footer;
};

const runExpand = (
	request: RecallRequest & { action: { kind: "expand" } },
	context: RecallContext,
	lineage?: ReadonlySet<number>,
): string => {
	const requested = new Set(request.action.indices);
	let entries = context.entries;
	if (context.read) {
		const selected = new Set(requested);
		for (const index of requested) {
			const entry = entries[index];
			if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
			for (const { next } of followingToolResults(entries, index)) selected.add(next);
		}
		entries = context.read(selected);
	}
	const parts: string[] = [];
	const offPath: number[] = [];
	const missing: number[] = [];

	for (const index of request.action.indices) {
		const entry = entries[index];
		if (!entry) {
			missing.push(index);
			continue;
		}
		if (lineage && !lineage.has(index)) offPath.push(index);
		parts.push(formatEntry(entry, index));
		for (const result of pairedResults(entries, index, requested)) parts.push(result);
	}

	const missingNote = missing.length
		? `No entry at ${missing.join(", ")} (the session ends at #${entries.length - 1}).\n\n`
		: "";
	if (parts.length === 0) return missingNote.trimEnd();

	const note =
		offPath.length > 0
			? `#${offPath.join(", #")} ${offPath.length === 1 ? "is" : "are"} not on this conversation path (edited or retried branch).\n\n`
			: "";
	return (request.scope === "all" ? "Scope: all\n\n" : "") + missingNote + note + parts.join("\n\n");
};

/** Only searches need an index. Every other operation reads positions directly in file order. */
export const runRecall = (request: RecallRequest, context: RecallContext, hints: RecallPagingHints): string => {
	const { action, scope } = request;
	const { entries } = context;
	const lineage = scope === "lineage" ? context.lineage : undefined;
	const body = (() => {
		switch (action.kind) {
			case "drill": {
				const { index } = action.target;
				const onPath = scope === "all" || (entries[index] && (!lineage || lineage.has(index)));
				return (onPath ? "" : OFF_PATH) + expandEntryFile(context.read?.([index]) ?? entries, action.target);
			}
			case "touched":
				return formatTouched(entries, action.page, context.cwd);
			case "expand":
				return runExpand({ ...request, action }, context, lineage);
			case "range":
				return runRange({ ...request, action }, context, lineage);
			case "search":
				return runSearch({ ...request, action }, context, lineage, hints);
			case "recent": {
				const indices: number[] = [];
				for (let index = entries.length - 1; index >= 0 && indices.length < RECENT_COUNT; index--) {
					if (!lineage || lineage.has(index)) indices.push(index);
				}
				const recent = context.read?.(indices) ?? entries;
				return (scope === "all" ? "Scope: all\n\n" : "") + formatHits(recent, indices.reverse());
			}
		}
	})();
	return capOutput(ignoredNote(request) + body);
};
