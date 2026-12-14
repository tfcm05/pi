import * as Type from "typebox";
import {
	deferSessionHistory,
	getResidentBranch,
	getResidentEntries,
	hydrateSessionEntries,
	hydrateSessionMessages,
	type SessionManager,
} from "../persistence/session-manager.ts";
import type { SessionEntry } from "../shared/schema/session-entry.ts";
import { normalizeToolParams, parseToolRequest, type RecallRequest } from "./recall-request.ts";
import { type RecallContext, type RecallPagingHints, runRecall, SEARCH_PAGE_SIZE } from "./recall-run.ts";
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

const HINTS: RecallPagingHints = {
	outOfRange: (totalPages, truncated) =>
		truncated ? `Use a page from 1 to ${totalPages}.` : `Use a page from 1 to ${totalPages}, or narrow the query.`,
	nextPage: (page, scope) => `\n\n--- Next page: page:${page}${scope === "all" ? " scope:'all'" : ""} ---`,
	aroundHit: (index, scope) =>
		`\n\n--- Around a hit: range:[${Math.max(0, index - 3)}, ${index + 3}]; in full: expand:[${index}]${scope === "all" ? " scope:'all'" : ""} ---`,
};

function contextOf(manager: SessionManager, { action, scope }: RecallRequest): RecallContext {
	const cold = !manager.isFullyHydrated();
	if (cold && action.kind === "touched") {
		// Include calls visible from earlier restores and recall selections, but not their results.
		const path = scope === "all" ? getResidentEntries(manager) : getResidentBranch(manager);
		hydrateSessionMessages(manager, "assistant", path);
	}
	const entries = getResidentEntries(manager);
	const context: RecallContext = { entries, cwd: manager.getCwd() };
	if (action.kind === "touched") return context;
	if (cold) {
		// Public history still covers the original span (even for a missing page) or the whole search file.
		if (action.kind === "range") deferSessionHistory(manager, entries, action.from, action.to + 1);
		if (action.kind === "search") deferSessionHistory(manager, entries);
		context.read = (indices) => {
			if (indices) hydrateSessionEntries(manager, Array.from(indices, (index) => entries[index]).filter(Boolean));
			else manager.hydrateAll("recall");
			return getResidentEntries(manager);
		};
	}
	if (scope === "all" && action.kind !== "search") return context;
	const branch = getResidentBranch(manager);
	// Both views hold the same rows. A short live turn only needs a scan of the tail, not a file-wide id map.
	const positions = (path: SessionEntry[]) => {
		const selected = new Set(path);
		const indices = new Set<number>();
		for (let i = entries.length - 1; i >= 0 && indices.size < selected.size; i--) {
			if (selected.has(entries[i])) indices.add(i);
		}
		return indices;
	};
	if (scope === "lineage" && branch.length !== entries.length) context.lineage = positions(branch);
	if (action.kind === "search") {
		const start = branch.findLastIndex((e) => e.type === "compaction" || (e.type === "message" && e.message.role === "user"));
		if (start >= 0 && start < branch.length - 1 && branch[start].type === "message") {
			context.currentTurn = positions(branch.slice(start));
		}
	}
	return context;
}

/**
 * Reads back what a compaction summary refers to. Summary and tool count the same
 * entry array, so there is no second index to keep in sync.
 */
export function createRecallToolDefinition(manager: SessionManager): ToolDefinition<typeof recallSchema, undefined> {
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
		prepareArguments: (args: unknown) => normalizeToolParams(args) as Type.Static<typeof recallSchema>,
		async execute(_toolCallId, params) {
			// prepareArguments may have recorded what it had to remove; the request reads that back.
			const request = parseToolRequest(params as Parameters<typeof parseToolRequest>[0]);
			const text = runRecall(request, contextOf(manager, request), HINTS);
			return { content: [{ type: "text", text }], details: undefined };
		},
	};
}
