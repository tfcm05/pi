/**
 * Context compaction for long sessions.
 *
 * Where to cut is a token-budget decision; what replaces the cut is a compiled
 * brief, not a generated one — no model call, no retry, and the same entries
 * always produce the same text. The session manager handles I/O, and after
 * compaction the session is reloaded.
 */

import type { AgentMessage } from "pi-agent-core";
import { getCurrentSystemMessage, type Message, type Usage } from "pi-ai";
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
import { convertAgentMessageToLlm } from "../../shared/schema/messages.ts";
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

/** Carry forward only the file ledger from pi-generated summaries. */
function extractFileOperations(previous: CompactionEntry | undefined): FileOperations {
	const fileOps = createFileOps();
	if (previous?.details && !previous.fromHook) {
		const { readFiles, modifiedFiles } = previous.details as CompactionDetails;
		if (Array.isArray(readFiles)) for (const file of readFiles) fileOps.read.add(file);
		if (Array.isArray(modifiedFiles)) for (const file of modifiedFiles) fileOps.edited.add(file);
	}
	return fileOps;
}

/** `!!` shell history is kept for the UI, not the model. */
function isExcludedBash(message: AgentMessage): boolean {
	return message.role === "bashExecution" && message.excludeFromContext === true;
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
	if (msg.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error") return undefined;
	return msg.usage && calculateContextTokens(msg.usage) > 0 ? msg.usage : undefined;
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

// Preserve the input index without counting an omitted message as a newer prefix.
const omittedMessage: Message = { role: "user", content: "", timestamp: Number.NEGATIVE_INFINITY };

function toEstimateMessage(message: AgentMessage): Message {
	return convertAgentMessageToLlm(message) ?? omittedMessage;
}

/** Estimate tokens for one AgentMessage via AgentMessage→Message then pi-ai. */
export function estimateTokens(message: AgentMessage): number {
	return estimateMessageTokens(toEstimateMessage(message));
}

function isLlmTranscript(messages: AgentMessage[]): messages is Message[] {
	for (const { role } of messages) {
		if (role !== "user" && role !== "assistant" && role !== "toolResult" && role !== "system") return false;
	}
	return true;
}

/**
 * Estimate context tokens using pi-ai (3.5 chars/token + prefix-timestamp invalidation).
 * Adapts Agent-only roles 1:1 so lastUsageIndex stays aligned with the input array.
 */
export function estimateContextTokens(messages: AgentMessage[]): ContextUsageEstimate {
	if (isLlmTranscript(messages)) return estimateContextTokensAi(messages);

	// Check timestamps in place, accounting for omitted commands. With a chronological
	// prefix only the suffix starting at the latest valid reply needs a conversion array.
	let last = messages.length - 1;
	while (last > 0 && !getAssistantUsage(messages[last])) last--;
	if (last > 0) {
		const timestamp = Number(messages[last].timestamp);
		let i = 0;
		while (i < last && toEstimateMessage(messages[i]).timestamp <= timestamp) i++;
		if (i === last) {
			const estimate = estimateContextTokensAi(messages.slice(last).map(toEstimateMessage));
			return { ...estimate, lastUsageIndex: last };
		}
	}
	// Let pi-ai handle missing usage or reordered timestamps across the full transcript.
	return estimateContextTokensAi(messages.map(toEstimateMessage));
}

/** After a cut the footer stays unknown until a visible reply reports nonzero usage. */
export function estimateDisplayedContextTokens(
	projection: SessionProjection,
	branch: SessionEntry[],
	messageCount?: number,
): number | null {
	if (projection.entries[0]?.sourceEntry.type === "compaction") {
		// The post-cut suffix is one-to-one with the branch, including metadata and omitted messages.
		let index = projection.entries.length;
		for (let i = branch.length - 1; i >= 0; i--) {
			if (branch[i].type === "compaction") return null;
			if (projection.entries[--index].messages.some(getAssistantUsage)) break;
		}
	}
	return estimateProjectedContextTokens(projection, branch, messageCount).tokens;
}

/**
 * The footer knows the persisted message count, so it can search from the nearer end.
 * Other callers may have a streaming tail of unknown length; count from the root then.
 */
function findUsageEntryId(entries: ProjectedSessionEntry[], index: number, messageCount?: number): string | undefined {
	const reverse = messageCount !== undefined && index >= messageCount / 2;
	let offset = reverse ? messageCount - 1 - index : index;
	if (offset < 0) return undefined; // Usage belongs to an unpersisted reply.
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[reverse ? entries.length - 1 - i : i];
		offset -= entry.messages.length;
		if (offset < 0) return entry.sourceEntry.id;
	}
	return undefined;
}

/** Estimate projected context without trusting usage captured before a later edit or compaction. */
export function estimateProjectedContextTokens(
	projection: SessionProjection,
	branchEntries: SessionEntry[],
	messageCount?: number,
): ContextUsageEstimate {
	const estimate = estimateContextTokens(projection.messages);
	if (estimate.lastUsageIndex !== null) {
		const usageEntryId = findUsageEntryId(projection.entries, estimate.lastUsageIndex, messageCount);
		// Usage is valid only if we reach its source before a later structural edit.
		for (let i = branchEntries.length - 1; usageEntryId !== undefined && i >= 0; i--) {
			const entry = branchEntries[i];
			if (entry.type === "context_edit" || entry.type === "compaction") break;
			if (entry.id === usageEntryId) return estimate;
		}
	} else {
		// pi-ai already summed the entire transcript. Only system patches need replay.
		const { messages } = projection;
		let i = 0;
		while (i < messages.length && messages[i].role !== "system") i++;
		if (i === messages.length) return estimate;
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
	return message.role === "assistant" || isTurnStartMessage(message);
}

function isTurnStartMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "bashExecution":
			return !isExcludedBash(message);
		default:
			return false;
	}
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
	// Track the nearest legal boundary while counting backwards. If the tail itself
	// exceeds the budget, continue to the last boundary before it.
	let cutIndex = -1;
	let accumulatedTokens = 0;
	let exceededBudget = false;
	for (let i = endIndex - 1; i >= startIndex; i--) {
		const entry = entries[i];
		if (entry.sourceEntry.type !== "compaction" && entry.messages.some(isCutPointMessage)) cutIndex = i;
		if (!exceededBudget) {
			for (const message of entry.messages) accumulatedTokens += estimateTokens(message);
			exceededBudget = accumulatedTokens > 0 && accumulatedTokens >= keepRecentTokens;
		}
		if (exceededBudget && cutIndex !== -1) break;
	}
	if (cutIndex === -1) return startIndex;

	// A recovery attempt and its omission edits are context-invisible after the last
	// visible input. Advance only for a closed suffix containing an omitted assistant
	// attempt; arbitrary metadata must not move the cut past unsent input.
	if (exceededBudget && isRecoveryOmissionSuffix(entries, cutIndex + 1, endIndex)) cutIndex++;

	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1];
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
		cutIndex--;
	}
	return cutIndex;
}

function isRecoveryOmissionSuffix(entries: ProjectedSessionEntry[], start: number, end: number): boolean {
	const omitted = new Set<string>();
	let hasAssistant = false;
	for (let i = start; i < end; i++) {
		const { sourceEntry, messages } = entries[i];
		if (messages.length || sourceEntry.type === "compaction") return false;
		if (sessionEntryToContextMessages(sourceEntry).length === 0) continue;
		omitted.add(sourceEntry.id);
		if (sourceEntry.type === "message" && sourceEntry.message.role === "assistant") hasAssistant = true;
	}
	if (!hasAssistant) return false;
	for (let i = start; i < end; i++) {
		const { sourceEntry } = entries[i];
		if (sourceEntry.type === "context_edit" && sourceEntry.replacement !== null && !omitted.has(sourceEntry.targetId)) {
			return false;
		}
	}
	return true;
}

/** Require the same source entries and the same flattened messages, in order. */
function isReusableSessionProjection(projection: SessionProjection, pathEntries: SessionEntry[]): boolean {
	const selected = selectContextEntries(pathEntries);
	if (projection.entries.length !== selected.length) return false;
	let offset = 0;
	for (let i = 0; i < selected.length; i++) {
		const entry = projection.entries[i];
		if (entry.sourceEntry !== selected[i]) return false;
		for (const message of entry.messages) {
			if (projection.messages[offset++] !== message) return false;
		}
	}
	return offset === projection.messages.length;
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
	// Only the latest compaction contributes a checkpoint, always at index zero.
	const first = projectedEntries[0];
	const previous = first?.sourceEntry.type === "compaction" && first.messages.length ? first.sourceEntry : undefined;
	const boundaryStart = previous ? 1 : 0;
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
	const fileOps = extractFileOperations(previous);

	const collect = (from: number, to: number): { messages: AgentMessage[]; ids: string[] } => {
		const messages: AgentMessage[] = [];
		const ids: string[] = [];
		for (let i = from; i < to; i++) {
			const { sourceEntry, messages: projected } = projectedEntries[i];
			// System state is replayed separately; skipped extension boilerplate still counts toward the cut.
			if (sourceEntry.type === "compaction") continue;
			if (sourceEntry.type === "custom_message" && settings.skipCustomTypes.includes(sourceEntry.customType)) continue;
			for (const message of projected) {
				if (message.role === "system" || isExcludedBash(message)) continue;
				messages.push(message);
				ids.push(sourceEntry.id);
				extractFileOpsFromMessage(message, fileOps);
			}
		}
		return { messages, ids };
	};

	const history = collect(boundaryStart, historyEnd);
	const turnPrefix = isSplitTurn ? collect(turnStartIndex, cutIndex) : { messages: [], ids: [] };
	if (history.messages.length === 0 && turnPrefix.messages.length === 0) return undefined;

	return {
		firstKeptEntryId,
		messagesToSummarize: history.messages,
		summarizedEntryIds: history.ids,
		turnPrefixMessages: turnPrefix.messages,
		turnPrefixEntryIds: turnPrefix.ids,
		isSplitTurn,
		tokensBefore,
		previousSummary: previous?.summary,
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
