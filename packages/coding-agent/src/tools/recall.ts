import { type Static, Type } from "typebox";
import type { SessionEntry } from "../persistence/session-manager.ts";
import { formatExpanded, formatRange, formatSearch, formatTouched } from "./recall-entries.ts";
import type { ToolDefinition } from "./tool-protocol.ts";

const recallSchema = Type.Object({
	query: Type.Optional(
		Type.String({
			description:
				"Search terms. Every term must appear in the entry; the entry with the most hits comes first. Plain text, not a regex.",
		}),
	),
	expand: Type.Optional(
		Type.Array(Type.Number(), {
			description: "Read these entries in full, by the #N a summary or a search hit printed.",
		}),
	),
	range: Type.Optional(
		Type.Array(Type.Number(), {
			description: "Read entries #from..#to in order (at most 20 per call).",
			minItems: 2,
			maxItems: 2,
		}),
	),
	mode: Type.Optional(
		Type.Literal("touched", {
			description: "List the files this session read or edited, newest first, with the entry that touched each.",
		}),
	),
	page: Type.Optional(Type.Number({ description: "Next page of a search, starting at 1." })),
});

export type RecallToolInput = Static<typeof recallSchema>;

export interface RecallToolOptions {
	/** Session entries in file order; the numbers a summary prints index into this array. */
	getEntries: () => readonly SessionEntry[];
}

/**
 * Reads back what a compaction summary refers to. Summary and tool count the same
 * entry array, so there is no second index to keep in sync.
 */
export function createRecallToolDefinition(options: RecallToolOptions): ToolDefinition<typeof recallSchema, undefined> {
	return {
		name: "recall",
		label: "recall",
		description: [
			"Read back earlier parts of this session, including anything a compaction summary dropped.",
			"Use it before saying the context is gone.",
			"",
			"Pick one action per call:",
			"- query: plain-text terms; every term must match, most hits first.",
			"- expand: [N, ...] whole entries by the #N a summary printed.",
			"- range: [from, to] entries in order.",
			"- mode: 'touched' files this session read or edited.",
			"",
			"Add page: N to a query for more results. #N is a position in the session's entry list.",
		].join("\n"),
		promptSnippet:
			"Read back earlier parts of this session, including what a compaction summary only points at. Every (#N) in a summary is an entry: recall expand:[N].",
		parameters: recallSchema,
		async execute(_toolCallId, input) {
			const entries = options.getEntries();
			const text = (() => {
				if (input.query !== undefined) return formatSearch(entries, input.query, input.page ?? 1).text;
				if (input.expand && input.expand.length > 0) return formatExpanded(entries, input.expand).text;
				if (input.range && input.range.length === 2) return formatRange(entries, input.range[0], input.range[1]).text;
				if (input.mode === "touched") return formatTouched(entries).text;
				return "Pick one: query, expand, range, or mode:'touched'.";
			})();
			return { content: [{ type: "text", text }], details: undefined };
		},
	};
}
