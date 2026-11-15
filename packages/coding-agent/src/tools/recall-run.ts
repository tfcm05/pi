/**
 * One recall call, start to finish: pick the entries the scope allows, run the
 * one action that was asked for, page it, and say what to ask for next.
 *
 * Nothing here reads the session file: the entries a session keeps in memory are
 * the same array compaction counts, so a position in a summary resolves without
 * loading anything again.
 */

import type { SessionEntry } from "../shared/schema/session-entry.ts";
import { entryBody, type RecallCorpus } from "./recall-entries.ts";
import { formatEntry, formatHits, formatTouched, TOUCHED_PAGE_SIZE } from "./recall-format.ts";
import { expandEntryFile } from "./recall-drill.ts";
import { getTouchedFiles, searchEntries, type SearchHit } from "./recall-search.ts";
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

/** The entries a scope allows, keeping each one's position in the whole session. */
const withinScope = (corpus: RecallCorpus, scope: RecallScope, lineage?: ReadonlySet<number>): RecallCorpus => {
	if (scope === "all" || !lineage) return corpus;
	return { entries: corpus.entries, rendered: corpus.rendered.filter((entry) => lineage.has(entry.index)) };
};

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

/** One entry by its position. The whole-session corpus holds one entry per
 *  position in order, so the position is the array index; a scoped corpus only
 *  narrows which entries are reachable, never where they sit. */
const entryAt = (all: RecallCorpus, index: number): SearchHit | undefined => all.rendered[index];

/** Tool result messages that answer the tool calls of the entry at `index`. */
const pairedResults = (all: RecallCorpus, index: number, skip: ReadonlySet<number>): SearchHit[] => {
	const entry = all.entries[index];
	if (entry.type !== "message" || entry.message.role !== "assistant" || typeof entry.message.content === "string") return [];
	const ids = new Set(
		entry.message.content.flatMap((block) => (block.type === "toolCall" && typeof block.id === "string" ? [block.id] : [])),
	);
	if (ids.size === 0) return [];

	const out: SearchHit[] = [];
	for (let next = index + 1; next < all.entries.length && ids.size > 0; next++) {
		const candidate = all.entries[next];
		if (candidate.type !== "message") continue;
		// Results come before the next assistant message; past it, a reused id belongs to a later call.
		if (candidate.message.role === "assistant") break;
		if (candidate.message.role !== "toolResult" || !ids.has(candidate.message.toolCallId)) continue;
		ids.delete(candidate.message.toolCallId);
		if (skip.has(next)) continue;
		const body = entryBody(candidate);
		out.push({
			...all.rendered[next],
			summary:
				body.length > PAIRED_RESULT_CHARS
					? `${body.slice(0, PAIRED_RESULT_CHARS)}\n...[clipped; expand:[${next}] for all of it]`
					: body,
		});
	}
	return out;
};

const runSearch = (
	request: RecallRequest & { action: { kind: "search" } },
	corpus: RecallCorpus,
	all: RecallCorpus,
	hints: RecallPagingHints,
	turn: ReadonlySet<number> | undefined,
): string => {
	const skip = (candidate: RecallCorpus): RecallCorpus => {
		if (!turn || turn.size === 0) return candidate;
		return { entries: candidate.entries, rendered: candidate.rendered.filter((entry) => !turn.has(entry.index)) };
	};

	const visible = skip(corpus);
	let result = searchEntries(visible, request.action.query);

	if (result.hits.length === 0 && request.scope === "lineage") {
		const wide = searchEntries(skip(all), request.action.query);
		if (wide.hits.length > 0) {
			corpus = all;
			result = wide;
			return OFF_PATH + renderSearchPage(result, request, corpus, hints);
		}
	}

	if (result.hits.length === 0 && turn && turn.size > 0) {
		const inTurn = searchEntries(corpus, request.action.query).hits.filter((hit) => turn.has(hit.index)).length;
		if (inTurn > 0) {
			return `No earlier match for "${request.action.query}"; its ${inTurn} match${inTurn === 1 ? " is" : "es are"} in the current turn, which is already in your context.`;
		}
	}

	return renderSearchPage(result, request, corpus, hints);
};

const renderSearchPage = (
	result: { hits: SearchHit[]; totalBeforeCap: number; truncated: boolean },
	request: RecallRequest & { action: { kind: "search" } },
	corpus: RecallCorpus,
	hints: RecallPagingHints,
): string => {
	const { hits, totalBeforeCap, truncated } = result;
	const totalPages = Math.ceil(hits.length / SEARCH_PAGE_SIZE);
	const truncationNote = truncated ? `, first ${hits.length} of ${totalBeforeCap} — narrow the query for the rest` : "";
	const suffix = scopeSuffix(request.scope);

	if (hits.length > 0 && request.action.page > totalPages) {
		return (
			`Page ${request.action.page} is outside 1-${totalPages} (${hits.length} matches${suffix}${truncationNote}). ` +
			hints.outOfRange(totalPages, truncated)
		);
	}

	const start = (request.action.page - 1) * SEARCH_PAGE_SIZE;
	const pageHits = hits.slice(start, start + SEARCH_PAGE_SIZE);
	const header =
		totalPages > 1
			? `Page ${request.action.page}/${totalPages} (${hits.length} matches${suffix}${truncationNote})`
			: suffix || truncationNote
				? `${hits.length} ${hits.length === 1 ? "match" : "matches"}${suffix}${truncationNote}`
				: undefined;
	const around = pageHits.length > 0 && hints.aroundHit ? hints.aroundHit(pageHits[0].index, request.scope) : "";
	const footer = request.action.page < totalPages ? hints.nextPage(request.action.page + 1, request.scope) : "";
	return formatHits(pageHits, request.action.query, header) + around + footer;
};

const runRange = (
	request: RecallRequest & { action: { kind: "range" } },
	corpus: RecallCorpus,
	all: RecallCorpus,
): string => {
	const { from, to, page } = request.action;
	const visible = corpus.rendered.filter((entry) => entry.index >= from && entry.index <= to);

	if (visible.length === 0) {
		if (request.scope === "lineage" && all.rendered.some((entry) => entry.index >= from && entry.index <= to)) {
			return OFF_PATH + runRange({ ...request, scope: "all" }, all, all);
		}
		const last = all.rendered[all.rendered.length - 1];
		return `No entries from #${from} to #${to}${last ? ` (the session ends at #${last.index})` : ""}.`;
	}

	const lastIndex = all.rendered[all.rendered.length - 1].index;
	const clamped = to > lastIndex;
	const highest = clamped ? lastIndex : to;
	const totalPages = Math.ceil(visible.length / RANGE_PAGE_SIZE);
	const counts = `${visible.length} entries${scopeSuffix(request.scope)}${clamped ? `, the last is #${highest}` : ""}`;

	if (page > totalPages) {
		return `Page ${page} is outside 1-${totalPages} (#${from}..#${highest}: ${counts}). Use a page from 1 to ${totalPages}.`;
	}

	const start = (page - 1) * RANGE_PAGE_SIZE;
	const header = totalPages > 1 ? `Range #${from}..#${highest}, page ${page}/${totalPages} (${counts})` : `Range #${from}..#${highest} (${counts})`;
	const hits = visible.slice(start, start + RANGE_PAGE_SIZE).map((entry) => ({ ...entry }));
	const footer =
		page < totalPages ? `\n\n--- Next ${RANGE_PAGE_SIZE}: range:[${from}, ${highest}] page:${page + 1} ---` : "";
	return formatHits(hits, undefined, header) + footer;
};

const runExpand = (request: RecallRequest & { action: { kind: "expand" } }, corpus: RecallCorpus, all: RecallCorpus): string => {
	const requested = new Set(request.action.indices);
	const parts: string[] = [];
	const offPath: number[] = [];
	const missing: number[] = [];

	for (const index of request.action.indices) {
		const hit = entryAt(all, index);
		if (!hit) {
			missing.push(index);
			continue;
		}
		if (!corpus.rendered.some((entry) => entry.index === index)) offPath.push(index);
		parts.push(formatEntry(hit, entryBody(all.entries[index])));

		for (const result of pairedResults(all, index, requested)) parts.push(formatEntry(result, result.summary));
	}

	const missingNote = missing.length > 0 ? `No entry at ${missing.join(", ")} (the session ends at #${all.rendered.length - 1}).\n\n` : "";
	if (parts.length === 0) return missingNote.trimEnd();

	const note =
		offPath.length > 0
			? `#${offPath.join(", #")} ${offPath.length === 1 ? "is" : "are"} not on this conversation path (edited or retried branch).\n\n`
			: "";
	return (request.scope === "all" ? "Scope: all\n\n" : "") + missingNote + note + parts.join("\n\n");
};

const runTouched = (request: RecallRequest & { action: { kind: "touched" } }, corpus: RecallCorpus, cwd: string): string => {
	const touched = getTouchedFiles(corpus);
	const text = formatTouched(touched, request.action.page, cwd);
	const start = (request.action.page - 1) * TOUCHED_PAGE_SIZE;
	const written = touched
		.slice(start, start + TOUCHED_PAGE_SIZE)
		.flatMap((file) => [...file.entries].reverse().filter((entry) => entry.drillable !== false))
		.find((entry) => /write|edit|patch/i.test(entry.toolName));
	if (!written) return text;
	const file = touched.find((candidate) => candidate.entries.some((entry) => entry.index === written.index));
	const name = file?.path.replace(/\\/g, "/").split("/").pop();
	return name ? `${text}\n\n--- Read that file at its entry: query:'#${written.index}:${name}' ---` : text;
};

const runRecent = (request: RecallRequest, corpus: RecallCorpus): string =>
	(request.scope === "all" ? "Scope: all\n\n" : "") + formatHits(corpus.rendered.slice(-RECENT_COUNT), undefined);

/** Run the one action the call asked for. */
export const runRecall = (
	request: RecallRequest,
	context: RecallContext,
	all: RecallCorpus,
	hints: RecallPagingHints,
): string => {
	const corpus = withinScope(all, request.scope, context.lineage);
	const action = request.action;
	const body = (() => {
		switch (action.kind) {
			case "drill": {
				const onPath = request.scope === "all" || corpus.rendered.some((entry) => entry.index === action.target.index);
				return (onPath ? "" : OFF_PATH) + expandEntryFile(context.entries, action.target);
			}
			case "touched":
				return runTouched({ ...request, action }, corpus, context.cwd);
			case "expand":
				return runExpand({ ...request, action }, corpus, all);
			case "range":
				return runRange({ ...request, action }, corpus, all);
			case "search":
				return runSearch({ ...request, action }, corpus, all, hints, context.currentTurn);
			case "recent":
				return runRecent(request, corpus);
		}
	})();
	return capOutput(ignoredNote(request) + body);
};

/** What the current-turn rule needs from a session. */
interface BranchSource {
	getBranch(): readonly SessionEntry[];
	getEntries(): readonly SessionEntry[];
}

/**
 * Positions of the turn in progress: its last user message and everything after
 * it on the active path. Empty when nothing follows that message, and when a
 * compaction sits between it and the newest entry — the start of the turn may
 * then have left the context, so skipping it would hide nothing.
 */
export const currentTurnPositions = (session: BranchSource): number[] => {
	const branch = session.getBranch();
	let start = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "compaction") return [];
		if (entry.type === "message" && entry.message.role === "user") {
			start = i;
			break;
		}
	}
	if (start === -1 || start === branch.length - 1) return [];

	const positionById = new Map(session.getEntries().map((entry, index) => [entry.id, index]));
	return branch.slice(start).flatMap((entry) => {
		const position = positionById.get(entry.id);
		return position === undefined ? [] : [position];
	});
};
