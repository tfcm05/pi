/**
 * Compaction value objects, shared below every layer that produces, carries, or serializes them.
 * The algorithms stay in `session/compaction/`.
 */

import type { AgentMessage } from "pi-agent-core";
import type { Usage } from "pi-ai";

/** Files touched by the conversation being summarized, used to seed the summary. */
export interface FileOperations {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

/** The resolved compaction knobs for one summarization pass (after model overrides and defaults). */
export interface ResolvedCompactionSettings {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
	/** Start compacting once usage passes this share of the model window, e.g. 90 for
	 *  90%. Set, it replaces `reserveTokens` (the two would otherwise disagree on a
	 *  window that changes size). */
	thresholdPercent?: number;
	/** `custom_message` customType values left out of the brief: per-turn boilerplate
	 *  injected by other extensions, which would otherwise fill the transcript. */
	skipCustomTypes: readonly string[];
	/** Command names recorded in the brief's `[Tracked Commands]` section. */
	trackCommands: readonly string[];
}

/**
 * What a `session_before_compact` handler is given to customize the summary with.
 */
export interface CompactionPreparation {
	/** UUID of first entry to keep */
	firstKeptEntryId: string;
	/** Messages the brief indexes; they leave the context after this pass */
	messagesToSummarize: AgentMessage[];
	/** Session entry id behind each message of `messagesToSummarize`, parallel to it */
	summarizedEntryIds: string[];
	/** Start of the turn the cut lands in: indexed too, but reported apart */
	turnPrefixMessages: AgentMessage[];
	/** Session entry id behind each message of `turnPrefixMessages`, parallel to it */
	turnPrefixEntryIds: string[];
	/** Whether the cut lands inside a turn instead of on its boundary */
	isSplitTurn: boolean;
	tokensBefore: number;
	/** Summary from the previous compaction, merged into the next brief */
	previousSummary?: string;
	/** File operations extracted from messagesToSummarize */
	fileOps: FileOperations;
	/** Compaction settings from settings.jsonl */
	settings: ResolvedCompactionSettings;
}

/** Result from compact() - SessionManager adds uuid/parentUuid when saving */
export interface CompactionResult<T = unknown> {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	estimatedTokensAfter?: number;
	/** Usage from the LLM call that produced this summary, when an extension supplied one */
	usage?: Usage;
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
}
