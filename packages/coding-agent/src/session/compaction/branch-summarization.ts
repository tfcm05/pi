/**
 * Branch summarization for tree navigation.
 *
 * When navigating to a different point in the session tree, the branch being left
 * is compiled into a brief so context isn't lost. It uses the same compiler as
 * compaction: no model call, and the references it prints point at entries the
 * recall tool reads back — including entries on the branch that was abandoned,
 * because a reference is a position in the whole entry array rather than in the
 * current path.
 */

import type { AgentMessage } from "pi-agent-core";
import {
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
} from "../../shared/schema/messages.ts";
import type { ReadonlySessionManager } from "../../persistence/session-manager.ts";
import type { SessionEntry } from "../../shared/schema/session-entry.ts";
import { toBriefInput } from "./brief/adapter.ts";
import { compileRanked } from "./brief/summarize.ts";
import { type FileOperations, createFileOps, extractFileOpsFromMessage } from "./utils.ts";

// ============================================================================
// Types
// ============================================================================

export interface BranchSummaryResult {
	summary: string;
	readFiles: string[];
	modifiedFiles: string[];
}

export type { FileOperations } from "./utils.ts";

export interface BranchPreparation {
	/** Messages extracted for summarization, in chronological order */
	messages: AgentMessage[];
	/** Session entry id behind each message, parallel to `messages` */
	entryIds: string[];
	/** File operations extracted from tool calls */
	fileOps: FileOperations;
}

export interface CollectEntriesResult {
	/** Entries to summarize, in chronological order */
	entries: SessionEntry[];
	/** Common ancestor between old and new position, if any */
	commonAncestorId: string | null;
}

// ============================================================================
// Entry Collection
// ============================================================================

/**
 * Collect entries that should be summarized when navigating from one position to another.
 *
 * Walks from oldLeafId back to the common ancestor with targetId, collecting entries
 * along the way. Does NOT stop at compaction boundaries - those are included and their
 * summaries become context.
 *
 * @param session - Session manager (read-only access)
 * @param oldLeafId - Current position (where we're navigating from)
 * @param targetId - Target position (where we're navigating to)
 * @returns Entries to summarize and the common ancestor
 */
export function collectEntriesForBranchSummary(
	session: ReadonlySessionManager,
	oldLeafId: string | null,
	targetId: string,
): CollectEntriesResult {
	// If no old position, nothing to summarize
	if (!oldLeafId) {
		return { entries: [], commonAncestorId: null };
	}

	// Find common ancestor (deepest node that's on both paths)
	const oldPath = new Set(session.getBranch(oldLeafId).map((e) => e.id));
	const targetPath = session.getBranch(targetId);

	// targetPath is root-first, so iterate backwards to find deepest common ancestor
	let commonAncestorId: string | null = null;
	for (let i = targetPath.length - 1; i >= 0; i--) {
		if (oldPath.has(targetPath[i].id)) {
			commonAncestorId = targetPath[i].id;
			break;
		}
	}

	// Collect entries from old leaf back to common ancestor
	const entries: SessionEntry[] = [];
	let current: string | null = oldLeafId;

	while (current && current !== commonAncestorId) {
		const entry = session.getEntry(current);
		if (!entry) break;
		entries.push(entry);
		current = entry.parentId;
	}

	// Reverse to get chronological order
	entries.reverse();

	return { entries, commonAncestorId };
}

// ============================================================================
// Entry to Message Conversion
// ============================================================================

/**
 * Extract AgentMessage from a session entry.
 * Similar to getMessageFromEntry in compaction.ts but also handles compaction entries.
 */
function getMessageFromEntry(entry: SessionEntry): AgentMessage | undefined {
	switch (entry.type) {
		case "message":
			// Skip tool results - context is in assistant's tool call
			if (entry.message.role === "toolResult") return undefined;
			return entry.message;

		case "custom_message":
			return createCustomMessage(entry.customType, entry.content, entry.display, entry.details, entry.timestamp);

		case "branch_summary":
			return createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp);

		case "compaction":
			return createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp);

		// These don't contribute to conversation content
		case "thinking_level_change":
		case "model_change":
		case "custom":
		case "label":
		case "session_info":
			return undefined;
	}
}

/**
 * Prepare entries for summarization: every message the abandoned branch carries,
 * plus the file operations recorded by its tool calls. The compiler caps the output
 * on its own, so no token budget is applied here.
 */
export function prepareBranchEntries(entries: SessionEntry[]): BranchPreparation {
	const messages: AgentMessage[] = [];
	const entryIds: string[] = [];
	const fileOps = createFileOps();

	// First pass: collect file ops from ALL entries, including nested branch summaries
	for (const entry of entries) {
		if (entry.type === "branch_summary" && !entry.fromHook && entry.details) {
			const details = entry.details as { readFiles?: unknown; modifiedFiles?: unknown };
			if (Array.isArray(details.readFiles)) {
				for (const f of details.readFiles) fileOps.read.add(f);
			}
			if (Array.isArray(details.modifiedFiles)) {
				for (const f of details.modifiedFiles) fileOps.edited.add(f);
			}
		}
	}

	// Second pass: every message in chronological order
	for (const entry of entries) {
		const message = getMessageFromEntry(entry);
		if (!message) continue;
		extractFileOpsFromMessage(message, fileOps);
		messages.push(message);
		entryIds.push(entry.id);
	}

	return { messages, entryIds, fileOps };
}

// ============================================================================
// Summary Generation
// ============================================================================

const BRANCH_BRIEF_MAX_LINES = 60;

/**
 * Compile the brief for an abandoned branch. Same compiler, tighter line budget:
 * this text stays in context on every later turn until the next compaction, so it
 * carries references to entries instead of detail the model can read back on demand.
 */
export function generateBranchSummary(
	entries: SessionEntry[],
	indexById: ReadonlyMap<string, number>,
): BranchSummaryResult {
	const { messages, entryIds, fileOps } = prepareBranchEntries(entries);
	const readFiles = [...fileOps.read];
	const modifiedFiles = [...fileOps.edited, ...fileOps.written];

	const input = toBriefInput(
		messages,
		entryIds.map((id) => indexById.get(id)),
	);
	return {
		summary: compileRanked({ ...input, maxLines: BRANCH_BRIEF_MAX_LINES }),
		readFiles,
		modifiedFiles,
	};
}
