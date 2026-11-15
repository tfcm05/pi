import { type Static, Type } from "typebox";
import type { SessionEntry } from "../shared/schema/session-entry.ts";
import { buildCorpus } from "./recall-entries.ts";
import { normalizeToolParams, parseToolRequest, type RecallRequest } from "./recall-request.ts";
import { RECENT_COUNT, runRecall, SEARCH_PAGE_SIZE, type RecallContext, type RecallPagingHints } from "./recall-run.ts";
import type { ToolDefinition } from "./tool-protocol.ts";

const recallSchema = Type.Object({
	query: Type.Optional(
		Type.String({
			description:
				"What to recall, in plain words ('redis cache decision'). Words are ranked by relevance; a pattern also works. '#N:path' instead reads a file as an entry recorded it.",
		}),
	),
	expand: Type.Optional(
		Type.Array(Type.Number(), {
			description: "Positions to return in full, from a summary reference or a recall result.",
		}),
	),
	range: Type.Optional(
		Type.Array(Type.Number(), {
			minItems: 2,
			maxItems: 2,
			description: "[from, to]: every entry in that span, in order, 20 per page.",
		}),
	),
	page: Type.Optional(Type.Number({ description: "Page (from 1) of a query, range or touched result." })),
	scope: Type.Optional(
		Type.Union([Type.Literal("lineage"), Type.Literal("all")], {
			description:
				"Default 'lineage' reads the active conversation path. 'all' also reads branches an edit or a retry left behind.",
		}),
	),
	mode: Type.Optional(
		Type.Union([Type.Literal("hybrid"), Type.Literal("touched")], {
			description:
				"hybrid (default) searches; touched lists the files this session named, each with its entry. A file written by a script or a shell redirect is not listed.",
		}),
	),
});

export interface RecallToolOptions {
	/** Session entries in file order; a summary's references index into this array. */
	getEntries: () => readonly SessionEntry[];
	/** Re-read one cold stub so recall can search or expand its original body. */
	hydrateEntry?: (id: string) => SessionEntry | undefined;
	/** Re-read every cold stub in one pass, when a search must scan the whole session. */
	hydrateAll?: () => void;
	getCwd: () => string;
	/** Entry ids on the active path, when the session can tell. */
	getLineageIds?: () => readonly string[] | undefined;
	/** Positions of the turn in progress, which the model already has in context. */
	getCurrentTurnIndices?: () => readonly number[] | undefined;
}

const idAt = (entries: readonly SessionEntry[], index: number): string | undefined =>
	index >= 0 && index < entries.length ? entries[index]?.id : undefined;

/** Entry ids whose bodies this request will read. Stubs keep type and role, so the set can be chosen before hydrate. */
function idsToHydrateForRecall(
	entries: readonly SessionEntry[],
	request: RecallRequest,
	options: RecallToolOptions,
): string[] {
	const action = request.action;
	const scopedIds = (): string[] => {
		if (request.scope === "lineage") {
			const lineage = options.getLineageIds?.();
			if (lineage && lineage.length > 0) return [...lineage];
		}
		return entries.map((entry) => entry.id);
	};

	switch (action.kind) {
		case "expand": {
			const ids: string[] = [];
			for (const index of action.indices) {
				const id = idAt(entries, index);
				if (id) ids.push(id);
				for (let i = index + 1; i < entries.length; i++) {
					const entry = entries[i];
					if (entry?.type !== "message" || entry.message.role !== "toolResult") break;
					ids.push(entry.id);
				}
			}
			return ids;
		}
		case "range": {
			const ids: string[] = [];
			const start = Math.max(0, action.from);
			const end = Math.min(entries.length - 1, action.to);
			for (let i = start; i <= end; i++) {
				const id = entries[i]?.id;
				if (id) ids.push(id);
			}
			return ids;
		}
		case "drill": {
			const id = idAt(entries, action.target.index);
			return id ? [id] : [];
		}
		case "recent":
			return scopedIds().slice(-RECENT_COUNT);
		case "touched":
			return scopedIds();
		case "search":
			return entries.map((entry) => entry.id);
	}
}

function hydrateRecallEntries(
	options: RecallToolOptions,
	entries: readonly SessionEntry[],
	request: RecallRequest,
): void {
	if (!options.hydrateEntry && !options.hydrateAll) return;
	const ids = [...new Set(idsToHydrateForRecall(entries, request, options))];
	if (ids.length === 0) return;
	if (options.hydrateAll && ids.length >= entries.length) {
		options.hydrateAll();
		return;
	}
	if (options.hydrateEntry) {
		for (const id of ids) options.hydrateEntry(id);
		return;
	}
	options.hydrateAll?.();
}

const HINTS: RecallPagingHints = {
	outOfRange: (totalPages, truncated) =>
		truncated ? `Use a page from 1 to ${totalPages}.` : `Use a page from 1 to ${totalPages}, or narrow the query.`,
	nextPage: (page, scope) => `\n\n--- Next page: page:${page}${scope === "all" ? " scope:'all'" : ""} ---`,
	aroundHit: (index, scope) =>
		`\n\n--- Around a hit: range:[${Math.max(0, index - 3)}, ${index + 3}]; in full: expand:[${index}]${scope === "all" ? " scope:'all'" : ""} ---`,
};

const contextOf = (options: RecallToolOptions, entries: readonly SessionEntry[]): RecallContext => {
	const positionById = new Map(entries.map((entry, index) => [entry.id, index]));
	const lineageIds = options.getLineageIds?.();
	const lineage = lineageIds
		? new Set(lineageIds.flatMap((id) => (positionById.has(id) ? [positionById.get(id) as number] : [])))
		: undefined;
	const turn = options.getCurrentTurnIndices?.();
	return {
		entries,
		cwd: options.getCwd(),
		...(lineage && { lineage }),
		...(turn && turn.length > 0 && { currentTurn: new Set(turn) }),
	};
};

/**
 * Reads back what a compaction summary refers to. Summary and tool count the same
 * entry array, so there is no second index to keep in sync.
 */
export function createRecallToolDefinition(options: RecallToolOptions): ToolDefinition<typeof recallSchema, undefined> {
	return {
		name: "recall",
		label: "recall",
		description: [
			"Recall earlier parts of this session, including anything a compaction summary dropped.",
			"Use it before saying the context is gone.",
			"",
			"Pick one per call:",
			`- query: word search, ${SEARCH_PAGE_SIZE} results per page; a pattern also works.`,
			"- range: [from, to]: entries in order, 20 per page.",
			"- expand: [N, ...]: whole entries.",
			"- mode: 'touched': files this session named, with their entries.",
			"- query '#N:path': a file as entry N recorded it ('#N:path:full' for all of it, '#N:path:30' to page).",
			"",
			"Add to any of them:",
			"- page: next page of a query, a range or the touched list.",
			"- scope: 'lineage' (default) reads the active conversation path; 'all' also",
			"  reads branches an edit or a retry left behind.",
			"",
			"The numbers a summary prints and the numbers recall returns are positions in",
			"one array, so a reference always resolves. Only this session is searchable,",
			"and one result is capped at 50 KB.",
		].join("\n"),
		promptSnippet:
			"Recall earlier parts of this session before saying the context is gone. " +
			"One per call: query (search), range:[from, to], expand:[N], mode:'touched' (files), " +
			"or query:'#N:path' (a file as entry N recorded it).",
		parameters: recallSchema,
		// Repair argument mistakes before validation, so a recoverable slip never fails the call.
		prepareArguments: (args: unknown) => normalizeToolParams(args) as Static<typeof recallSchema>,
		async execute(_toolCallId, params) {
			// prepareArguments may have recorded what it had to remove; the request reads that back.
			const request = parseToolRequest(params as Parameters<typeof parseToolRequest>[0]);
			hydrateRecallEntries(options, options.getEntries(), request);
			const entries = options.getEntries();
			const text = runRecall(request, contextOf(options, entries), buildCorpus(entries), HINTS);
			return { content: [{ type: "text", text }], details: undefined };
		},
	};
}
