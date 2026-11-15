/**
 * Context compaction for long sessions.
 *
 * Where to cut is a token-budget decision; what replaces the cut is a compiled
 * brief, not a generated one — no model call, no retry, and the same entries
 * always produce the same text. The session manager handles I/O, and after
 * compaction the session is reloaded.
 */

import type { AgentMessage } from "pi-agent-core";
import { getCurrentSystemMessage, type AssistantMessage, type Message, type Usage } from "pi-ai";
import {
	calculateContextTokens,
	estimateMessageTokens,
	type ContextUsageEstimate,
	estimateContextTokens as estimateContextTokensAi,
} from "pi-ai/utils/catalog/estimate";
import type {
	CompactionPreparation,
	CompactionResult,
	ResolvedCompactionSettings,
} from "../../shared/schema/compaction-types.ts";
import { convertToLlm } from "../../shared/schema/messages.ts";
import { SETTINGS_DEFAULTS } from "../../shared/settings/settings-defaults.ts";
import { selectContextEntries } from "../../persistence/session-context-entries.ts";
import type { CompactionEntry, SessionEntry } from "../../shared/schema/session-entry.ts";
import {
	buildSessionProjection,
	type ProjectedSessionEntry,
	type SessionProjection,
	sessionEntryToContextMessages,
} from "../../persistence/session-projection.ts";
import { computeFileLists, createFileOps, extractFileOpsFromMessage, type FileOperations } from "./utils.ts";
import { toBriefInput } from "./brief/adapter.ts";
import { compileRanked } from "./brief/summarize.ts";
import type { FileOps } from "./brief/types.ts";

// ============================================================================
// File Operation Tracking
// ============================================================================

/** Details stored in CompactionEntry.details for file tracking */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
}

/**
 * Extract file operations from messages and previous compaction entries.
 */
function extractFileOperations(
	messages: AgentMessage[],
	entries: SessionEntry[],
	prevCompactionIndex: number,
): FileOperations {
	const fileOps = createFileOps();

	// Collect from previous compaction's details (if pi-generated)
	if (prevCompactionIndex >= 0) {
		const prevCompaction = entries[prevCompactionIndex] as CompactionEntry;
		if (!prevCompaction.fromHook && prevCompaction.details) {
			// fromHook field kept for session file compatibility
			const details = prevCompaction.details as CompactionDetails;
			if (Array.isArray(details.readFiles)) {
				for (const f of details.readFiles) fileOps.read.add(f);
			}
			if (Array.isArray(details.modifiedFiles)) {
				for (const f of details.modifiedFiles) fileOps.edited.add(f);
			}
		}
	}

	// Extract from tool calls in messages
	for (const msg of messages) {
		extractFileOpsFromMessage(msg, fileOps);
	}

	return fileOps;
}

// ============================================================================
// Message Extraction
// ============================================================================

/**
 * Extract AgentMessage from an entry if it produces one.
 * Returns undefined for entries that don't contribute to LLM context.
 */
function getMessagesFromProjectedEntryForCompaction(entry: ProjectedSessionEntry): AgentMessage[] {
	if (entry.sourceEntry.type === "compaction") return [];
	// System messages are prompt state, not conversation; the compaction entry carries their replay.
	return entry.messages.filter((message) => message.role !== "system");
}

/** For callers with no settings manager at hand; the values live in the settings schema. */
export const DEFAULT_COMPACTION_SETTINGS: ResolvedCompactionSettings = { ...SETTINGS_DEFAULTS.compaction };

// ============================================================================
// Token calculation
// ============================================================================

/** Total context tokens from usage: prefer totalTokens, else input+output+cacheRead+cacheWrite (pi-ai). */
export { calculateContextTokens };
export type { ContextUsageEstimate };

/**
 * Get usage from an assistant message if available.
 * Skips aborted, error, and all-zero usage messages as they don't have valid usage data.
 */
function getAssistantUsage(msg: AgentMessage): Usage | undefined {
	if (msg.role === "assistant" && "usage" in msg) {
		const assistantMsg = msg as AssistantMessage;
		if (
			assistantMsg.stopReason !== "aborted" &&
			assistantMsg.stopReason !== "error" &&
			assistantMsg.usage &&
			calculateContextTokens(assistantMsg.usage) > 0
		) {
			return assistantMsg.usage;
		}
	}
	return undefined;
}

/**
 * Find the last valid assistant message usage from session entries.
 */
export function getLastAssistantUsage(entries: SessionEntry[]): Usage | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message") {
			const usage = getAssistantUsage(entry.message);
			if (usage) return usage;
		}
	}
	return undefined;
}

/** Map one AgentMessage to an LLM Message for pi-ai estimation; skipped roles become empty user. */
function toEstimateMessage(message: AgentMessage): Message {
	const [converted] = convertToLlm([message]);
	if (converted) return converted;
	const timestamp = "timestamp" in message && typeof message.timestamp === "number" ? message.timestamp : 0;
	return { role: "user", content: "", timestamp };
}

/** Estimate tokens for one AgentMessage via AgentMessage→Message then pi-ai. */
export function estimateTokens(message: AgentMessage): number {
	return estimateMessageTokens(toEstimateMessage(message));
}

/**
 * Estimate context tokens using pi-ai (3.5 chars/token + prefix-timestamp invalidation).
 * Adapts Agent-only roles 1:1 so lastUsageIndex stays aligned with the input array.
 */
export function estimateContextTokens(messages: AgentMessage[]): ContextUsageEstimate {
	return estimateContextTokensAi(messages.map(toEstimateMessage));
}

/** Estimate projected context without trusting usage captured before a later edit or compaction. */
export function estimateProjectedContextTokens(
	projection: SessionProjection,
	branchEntries: SessionEntry[],
): ContextUsageEstimate {
	const estimate = estimateContextTokens(projection.messages);
	if (estimate.lastUsageIndex !== null) {
		let projectedMessageIndex = 0;
		let usageEntryId: string | undefined;
		for (const entry of projection.entries) {
			const nextMessageIndex = projectedMessageIndex + entry.messages.length;
			if (estimate.lastUsageIndex < nextMessageIndex) {
				usageEntryId = entry.sourceEntry.id;
				break;
			}
			projectedMessageIndex = nextMessageIndex;
		}

		const usageEntryIndex = usageEntryId ? branchEntries.findIndex((entry) => entry.id === usageEntryId) : -1;
		let latestInvalidatingEntryIndex = -1;
		for (let i = branchEntries.length - 1; i >= 0; i--) {
			const entry = branchEntries[i];
			if (entry.type === "context_edit" || entry.type === "compaction") {
				latestInvalidatingEntryIndex = i;
				break;
			}
		}
		if (usageEntryIndex > latestInvalidatingEntryIndex) return estimate;
	}

	const currentSystem = getCurrentSystemMessage(projection.messages);
	let tokens = currentSystem ? estimateTokens(currentSystem) : 0;
	for (const message of projection.messages) {
		if (message.role !== "system") tokens += estimateTokens(message);
	}
	return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
}

/**
 * Check if compaction should trigger based on context usage.
 *
 * `thresholdPercent` is the size-independent form: it follows the window when the
 * window changes, where a fixed `reserveTokens` means a different share of a 200k
 * and a 1M window. When both are set the percent wins, so a session cannot carry a
 * threshold that means two things.
 */
export function shouldCompact(contextTokens: number, contextWindow: number, settings: ResolvedCompactionSettings): boolean {
	if (!settings.enabled) return false;
	const { thresholdPercent } = settings;
	if (thresholdPercent !== undefined) return contextTokens > (contextWindow * thresholdPercent) / 100;
	return contextTokens > contextWindow - settings.reserveTokens;
}

// ============================================================================
// Cut point detection
// ============================================================================

function isCutPointMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "assistant":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "toolResult":
			return false;
	}
	return false;
}

function isTurnStartMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "assistant":
		case "toolResult":
			return false;
	}
	return false;
}

/**
 * The cut point of `entries` between `startIndex` and `endIndex`, keeping about
 * `keepRecentTokens` of the newest messages. Part of the package's public surface:
 * the cut selection itself lives in `findProjectedCutIndex`, the one implementation
 * the compaction path runs, so this reads that and reports it in the older shape.
 */
export function findCutPoint(
	entries: SessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	const path = entries.slice(0, endIndex);
	const pathById = new Map(path.map((entry) => [entry.id, entry]));
	const projected = buildSessionProjection(path.at(-1)?.id ?? null, pathById).entries;
	const firstKeptEntryIndex = findProjectedCutIndex(projected, startIndex, endIndex, keepRecentTokens);
	const startsTurn = isProjectedTurnStart(projected[firstKeptEntryIndex]);
	const turnStartIndex = startsTurn ? -1 : findProjectedTurnStartIndex(projected, firstKeptEntryIndex, startIndex);
	return { firstKeptEntryIndex, turnStartIndex, isSplitTurn: !startsTurn && turnStartIndex !== -1 };
}

/**
 * Index of the message that starts the turn containing `entryIndex`, or -1.
 * Public: reported alongside a cut point. Reads the projection, so a context edit
 * cannot make an omitted message look like a turn boundary; the projection holds one
 * entry per path entry, so positions are the caller's positions.
 */
export function findTurnStartIndex(entries: SessionEntry[], entryIndex: number, startIndex: number): number {
	const path = entries.slice(0, entryIndex + 1);
	const projected = buildSessionProjection(path.at(-1)?.id ?? null, new Map(path.map((entry) => [entry.id, entry]))).entries;
	return findProjectedTurnStartIndex(projected, entryIndex, startIndex);
}

export interface CutPointResult {
	/** Index of first entry to keep */
	firstKeptEntryIndex: number;
	/** Index of user message that starts the turn being split, or -1 if not splitting */
	turnStartIndex: number;
	/** Whether this cut splits a turn (cut point is not a user message) */
	isSplitTurn: boolean;
}

// ============================================================================
// Brief compilation
// ============================================================================

/** Pi's tool-call ledger, in the shape the brief's file section reads. */
function toBriefFileOps(fileOps: FileOperations): FileOps {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	return {
		readFiles: [...fileOps.read].filter((path) => !modified.has(path)).sort(),
		modifiedFiles: [...modified].sort(),
	};
}

/**
 * Compile the deterministic brief for a prepared compaction. No model call and no
 * retry: the same input always produces the same text, so the result is testable
 * and works offline.
 *
 * `indexById` maps an entry id to its position in the session's entry array; that
 * position is what the brief prints and what the recall tool reads back.
 */
export function compileCompactionSummary(
	preparation: CompactionPreparation,
	indexById: ReadonlyMap<string, number>,
): string {
	// Chronological: the summarized history, then the part of the split turn above the cut.
	const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
	const entryIds = [...preparation.summarizedEntryIds, ...preparation.turnPrefixEntryIds];
	const { messages: llmMessages, sourceIndices } = toBriefInput(messages, entryIds.map((id) => indexById.get(id)));
	return compileRanked({
		messages: llmMessages,
		previousSummary: preparation.previousSummary,
		fileOps: toBriefFileOps(preparation.fileOps),
		sourceIndices,
		trackCommands: preparation.settings.trackCommands,
	});
}

function isProjectedTurnStart(entry: ProjectedSessionEntry): boolean {
	if (entry.sourceEntry.type === "compaction") return false;
	return entry.messages.some(isTurnStartMessage);
}

function findProjectedTurnStartIndex(entries: ProjectedSessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isProjectedTurnStart(entries[i])) return i;
	}
	return -1;
}

function findProjectedCutIndex(
	entries: ProjectedSessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): number {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		if (entry.sourceEntry.type !== "compaction" && entry.messages.some(isCutPointMessage)) cutPoints.push(i);
	}
	if (cutPoints.length === 0) {
		return startIndex;
	}

	let accumulatedTokens = 0;
	let exceededBudget = false;
	let cutIndex = cutPoints[0];
	for (let i = endIndex - 1; i >= startIndex; i--) {
		const messageTokens = entries[i].messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= keepRecentTokens) {
			exceededBudget = true;
			cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
			break;
		}
	}

	// A recovery attempt and its omission edits are context-invisible after the last
	// visible input. Advance only for a closed suffix containing an omitted assistant
	// attempt; arbitrary metadata must not move the cut past unsent input.
	const suffix = entries.slice(cutIndex + 1, endIndex);
	const isIntrinsicallyVisible = (entry: ProjectedSessionEntry): boolean =>
		entry.sourceEntry.type !== "context_edit" && sessionEntryToContextMessages(entry.sourceEntry).length > 0;
	const isOmitted = (entry: ProjectedSessionEntry): boolean =>
		isIntrinsicallyVisible(entry) && entry.messages.length === 0;
	const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
	const hasExternalReplacement = suffix.some(
		(entry) =>
			entry.sourceEntry.type === "context_edit" &&
			entry.sourceEntry.replacement !== null &&
			!omittedSuffixIds.has(entry.sourceEntry.targetId),
	);
	const isRecoveryOmissionSuffix =
		exceededBudget &&
		!hasExternalReplacement &&
		suffix.some(
			(entry) =>
				entry.sourceEntry.type === "message" && entry.sourceEntry.message.role === "assistant" && isOmitted(entry),
		) &&
		suffix.every(
			(entry) => entry.sourceEntry.type !== "compaction" && (!isIntrinsicallyVisible(entry) || isOmitted(entry)),
		);
	if (isRecoveryOmissionSuffix) cutIndex++;

	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1];
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
		cutIndex--;
	}
	return cutIndex;
}


/** True when `projection` is the current view of `pathEntries` and its messages array was not mutated. */
function isReusableSessionProjection(projection: SessionProjection, pathEntries: SessionEntry[]): boolean {
	const selected = selectContextEntries(pathEntries);
	if (projection.entries.length !== selected.length) return false;
	const projectedMessageCount = projection.entries.reduce((sum, entry) => sum + entry.messages.length, 0);
	if (projection.messages.length !== projectedMessageCount) return false;
	for (let i = 0; i < selected.length; i++) {
		if (projection.entries[i].sourceEntry !== selected[i]) return false;
	}
	// tokensBefore reads the flat array; cut/brief read entry.messages. Require
	// the same objects in the same order, not just the same length.
	let offset = 0;
	for (const entry of projection.entries) {
		for (let i = 0; i < entry.messages.length; i++) {
			if (projection.messages[offset + i] !== entry.messages[i]) return false;
		}
		offset += entry.messages.length;
	}
	return true;
}

/**
 * Prepare a compaction cut and brief inputs for `pathEntries`.
 * `existingProjection` is used only when it is already the projection of this
 * exact path (same source entries after context selection, and an unmutated
 * messages array). Otherwise the path is projected here, as when the argument
 * is omitted.
 */
export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: ResolvedCompactionSettings,
	existingProjection?: SessionProjection,
): CompactionPreparation | undefined {
	if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1].type === "compaction") {
		return undefined;
	}

	const projection =
		existingProjection && isReusableSessionProjection(existingProjection, pathEntries)
			? existingProjection
			: buildSessionProjection(
					pathEntries.at(-1)?.id ?? null,
					new Map(pathEntries.map((entry) => [entry.id, entry])),
				);
	const projectedEntries = projection.entries;
	const sourceEntries = projectedEntries.map((entry) => entry.sourceEntry);
	// The newest compaction is projected first. Older compaction entries can still
	// occur in its retained raw range, but their projected contribution is empty.
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);

	let previousSummary: string | undefined;
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		previousSummary = (projectedEntries[prevCompactionIndex].sourceEntry as CompactionEntry).summary;
		// The canonical projection has already selected the previous compaction's retained tail.
		boundaryStart = prevCompactionIndex + 1;
	}
	const boundaryEnd = projectedEntries.length;
	const tokensBefore = estimateProjectedContextTokens(projection, pathEntries).tokens;
	const cutIndex = findProjectedCutIndex(projectedEntries, boundaryStart, boundaryEnd, settings.keepRecentTokens);

	const firstKeptEntry = projectedEntries[cutIndex]?.sourceEntry;
	if (!firstKeptEntry?.id) return undefined;
	const firstKeptEntryId = firstKeptEntry.id;

	// A cut can land inside a turn. The part of that turn above the cut is reported
	// separately (`turnPrefixMessages`) so a consumer can tell the two apart; the brief
	// indexes both, in chronological order.
	const cutStartsTurn = isProjectedTurnStart(projectedEntries[cutIndex]);
	const turnStartIndex = cutStartsTurn ? -1 : findProjectedTurnStartIndex(projectedEntries, cutIndex, boundaryStart);
	const isSplitTurn = !cutStartsTurn && turnStartIndex !== -1;
	const historyEnd = isSplitTurn ? turnStartIndex : cutIndex;

	const collect = (from: number, to: number): { messages: AgentMessage[]; ids: string[] } => {
		const messages: AgentMessage[] = [];
		const ids: string[] = [];
		for (const entry of projectedEntries.slice(from, to)) {
			// Boilerplate another extension injects every turn is left out of the brief.
			// It is decided here, so cut selection and the token estimate keep counting it.
			const source = entry.sourceEntry;
			if (source.type === "custom_message" && settings.skipCustomTypes.includes(source.customType)) continue;
			const entryMessages = getMessagesFromProjectedEntryForCompaction(entry);
			messages.push(...entryMessages);
			for (let i = 0; i < entryMessages.length; i++) ids.push(entry.sourceEntry.id);
		}
		return { messages, ids };
	};

	const history = collect(boundaryStart, historyEnd);
	const turnPrefix = isSplitTurn ? collect(turnStartIndex, cutIndex) : { messages: [], ids: [] };
	if (history.messages.length === 0 && turnPrefix.messages.length === 0) return undefined;

	// Extract file operations from edited model-visible messages and the previous compaction.
	const fileOps = extractFileOperations(history.messages, sourceEntries, prevCompactionIndex);
	for (const message of turnPrefix.messages) extractFileOpsFromMessage(message, fileOps);

	return {
		firstKeptEntryId,
		messagesToSummarize: history.messages,
		summarizedEntryIds: history.ids,
		turnPrefixMessages: turnPrefix.messages,
		turnPrefixEntryIds: turnPrefix.ids,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
		settings,
	};
}

// ============================================================================
// Main compaction function
// ============================================================================

/**
 * Build the compaction entry from prepared data.
 * Returns CompactionResult - SessionManager adds uuid/parentUuid when saving.
 *
 * @param preparation - Pre-calculated preparation from prepareCompaction()
 * @param indexById - Entry id to entry-array position; a message whose entry is missing
 *   from it is printed without a reference.
 */
export function compact(
	preparation: CompactionPreparation,
	indexById: ReadonlyMap<string, number>,
): CompactionResult {
	const { firstKeptEntryId, tokensBefore, fileOps } = preparation;
	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no UUID - session may need migration");
	}

	return {
		summary: compileCompactionSummary(preparation, indexById),
		firstKeptEntryId,
		tokensBefore,
		details: computeFileLists(fileOps) as CompactionDetails,
	};
}
export type { CompactionPreparation, CompactionResult, ResolvedCompactionSettings };
