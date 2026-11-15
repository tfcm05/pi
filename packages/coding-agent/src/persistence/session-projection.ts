import type { AgentMessage } from "pi-agent-core";
import {
	type AssistantMessage,
	getCurrentSystemMessage,
	type ImageContent,
	type Message,
	type SystemMessage,
	type TextContent,
	type ToolResultMessage,
	type Usage,
	type UserMessage,
	uuidv7,
} from "pi-ai";
import { randomUUID } from "crypto";
import { join } from "path";
import { APP_NAME, getAgentDir as getDefaultAgentDir, getSessionsDir } from "../utils/storage/config.ts";
import { normalizePath, resolvePath } from "../utils/storage/paths.ts";
import { buildContextEntries, resolveSessionPath, selectContextEntries } from "./session-context-entries.ts";
import { getDefaultSessionDirPath } from "./session-paths.ts";
import {
	type BashExecutionMessage,
	type CustomMessage,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
} from "../shared/schema/messages.ts";
import type {
	BranchSummaryEntry,
	CompactionEntry,
	ContextEditEntry,
	ContextEditableContent,
	CustomEntry,
	CustomMessageEntry,
	FileEntry,
	LabelEntry,
	ModelChangeEntry,
	SessionEntry,
	SessionEntryBase,
	SessionHeader,
	SessionInfoEntry,
	SessionMessageEntry,
	ThinkingLevelChangeEntry,
	UsageEntry,
} from "../shared/schema/session-entry.ts";
export const CURRENT_SESSION_VERSION = 3;

/** Session entry types and in-memory projection helpers (disk IO lives in session-store / session-discovery). */



export interface NewSessionOptions {
	id?: string;
	parentSession?: string;
}

export type {
	BranchSummaryEntry,
	CompactionEntry,
	ContextEditEntry,
	ContextEditableContent,
	CustomEntry,
	CustomMessageEntry,
	FileEntry,
	LabelEntry,
	ModelChangeEntry,
	SessionEntry,
	SessionEntryBase,
	SessionHeader,
	SessionInfoEntry,
	SessionMessageEntry,
	ThinkingLevelChangeEntry,
	UsageEntry,
} from "../shared/schema/session-entry.ts";

/** Tree node for getTree() - defensive copy of session structure */
export interface SessionTreeNode {
	entry: SessionEntry;
	children: SessionTreeNode[];
	/** Resolved label for this entry, if any */
	label?: string;
	/** Timestamp of the latest label change for this entry, if any */
	labelTimestamp?: string;
}

export interface ProjectedSessionEntry {
	/** Raw append-only entry that owns this projected contribution. */
	sourceEntry: SessionEntry;
	/** Model-visible messages after context edits. Empty for state-only entries and omissions. */
	messages: AgentMessage[];
}

export interface SessionProjection {
	entries: ProjectedSessionEntry[];
	messages: AgentMessage[];
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
}

/**
 * Live message object → the id of the persisted entry that owns it.
 *
 * A pure view of the projection: projected messages are the same object references the
 * entries hold (`sessionEntryToContextMessages` returns `entry.message` as-is), and the
 * synthesized messages (compaction summary, branch summary, custom, context-edit copies)
 * map to their `sourceEntry.id`. Computed once per projection and memoized alongside it —
 * it can never go stale or leak, which is what lets the old `_entryIdsByMessage`
 * WeakMap side channel stay deleted.
 */
export function buildEntryIdsByMessage(projection: SessionProjection): Map<object, string> {
	const ids = new Map<object, string>();
	for (const entry of projection.entries) {
		for (const message of entry.messages) ids.set(message, entry.sourceEntry.id);
	}
	return ids;
}

export interface SessionContext {
	messages: AgentMessage[];
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
}


export function createSessionId(): string {
	return uuidv7();
}

export function assertValidSessionId(id: string): void {
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) {
		throw new Error(
			"Session id must be non-empty, contain only alphanumeric characters, '-', '_', and '.', and start and end with an alphanumeric character",
		);
	}
}

/** Generate a unique short ID (8 hex chars, collision-checked) */
export function generateId(byId: { has(id: string): boolean }): string {
	for (let i = 0; i < 100; i++) {
		const id = randomUUID().slice(0, 8);
		if (!byId.has(id)) return id;
	}
	// Fallback to full UUID if somehow we have collisions
	return randomUUID();
}

/** Migrate v1 → v2: add id/parentId tree structure. Mutates in place. */
function migrateV1ToV2(entries: FileEntry[]): void {
	const ids = new Set<string>();
	let prevId: string | null = null;

	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 2;
			continue;
		}

		entry.id = generateId(ids);
		entry.parentId = prevId;
		prevId = entry.id;

		// Convert firstKeptEntryIndex to firstKeptEntryId for compaction
		if (entry.type === "compaction") {
			const comp = entry as CompactionEntry & { firstKeptEntryIndex?: number };
			if (typeof comp.firstKeptEntryIndex === "number") {
				const targetEntry = entries[comp.firstKeptEntryIndex];
				if (targetEntry && targetEntry.type !== "session") {
					comp.firstKeptEntryId = targetEntry.id;
				}
				delete comp.firstKeptEntryIndex;
			}
		}
	}
}

/** Migrate v2 → v3: rename hookMessage role to custom. Mutates in place. */
function migrateV2ToV3(entries: FileEntry[]): void {
	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 3;
			continue;
		}

		// Update message entries with hookMessage role
		if (entry.type === "message") {
			const msgEntry = entry as SessionMessageEntry;
			if (msgEntry.message && (msgEntry.message as { role: string }).role === "hookMessage") {
				(msgEntry.message as { role: string }).role = "custom";
			}
		}
	}
}

/**
 * Run all necessary migrations to bring entries to current version.
 * Mutates entries in place. Returns true if any migration was applied.
 */
export function migrateToCurrentVersion(entries: FileEntry[]): boolean {
	const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;
	const version = header?.version ?? 1;

	if (version >= CURRENT_SESSION_VERSION) return false;

	if (version < 2) migrateV1ToV2(entries);
	if (version < 3) migrateV2ToV3(entries);

	return true;
}

/** Exported for testing */
export function migrateSessionEntries(entries: FileEntry[]): void {
	migrateToCurrentVersion(entries);
}

export function getLatestCompactionEntry(entries: SessionEntry[]): CompactionEntry | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			return entries[i] as CompactionEntry;
		}
	}
	return null;
}
function getSessionContextSettings(path: SessionEntry[]): Pick<SessionContext, "thinkingLevel" | "model"> {

	let thinkingLevel = "off";
	let model: { provider: string; modelId: string } | null = null;

	for (const entry of path) {
		if (entry.type === "thinking_level_change") {
			thinkingLevel = entry.thinkingLevel;
		} else if (entry.type === "model_change") {
			model = { provider: entry.provider, modelId: entry.modelId };
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			model = { provider: entry.message.provider, modelId: entry.message.model };
		}
	}

	return { thinkingLevel, model };
}

/**
 * Project one selected session entry into LLM/runtime messages.
 * Plain custom entries are display/state entries and do not participate in context.
 */
export function sessionEntryToContextMessages(entry: SessionEntry): AgentMessage[] {
	if (entry.type === "message") {
		const message = entry.message;
		// Session files are parsed without validation; old versions, forks, or
		// hand-edited files can contain messages with null/missing content.
		if (message.role === "system" && message.content == null) return [{ ...message, content: "" }];
		if (
			(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
			message.content == null
		) {
			return [{ ...message, content: [] }];
		}
		return [message];
	}
	if (entry.type === "custom_message") {
		return [
			createCustomMessage(entry.customType, entry.content ?? [], entry.display, entry.details, entry.timestamp),
		];
	}
	if (entry.type === "branch_summary" && entry.summary) {
		return [createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp)];
	}
	if (entry.type === "compaction") {
		const summary = createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp);
		return entry.systemMessage ? [entry.systemMessage, summary] : [summary];
	}
	return [];
}



/**
 * Build the session context from entries using tree traversal.
 * If leafId is provided, walks from that entry to root.
 * Handles compaction and branch summaries along the path.
 */
export function projectContextEntry(entry: SessionEntry, edit: ContextEditEntry | undefined): AgentMessage[] {
	const messages = sessionEntryToContextMessages(entry);
	if (!edit) return messages;
	const replacement = edit.replacement;
	if (replacement === null) return [];

	return messages.map((message) => {
		if (
			message.role !== "user" &&
			message.role !== "assistant" &&
			message.role !== "toolResult" &&
			message.role !== "custom"
		) {
			return message;
		}
		const content =
			(message.role === "assistant" || message.role === "toolResult") && typeof replacement.content === "string"
				? [{ type: "text" as const, text: replacement.content }]
				: replacement.content;
		return { ...message, content } as AgentMessage;
	});
}

/** Build provenance-preserving, compaction-aware model context. */
export function buildSessionProjection(leafId: string | null, byId: Map<string, SessionEntry>): SessionProjection {
	const path = resolveSessionPath(leafId, byId);
	const { thinkingLevel, model } = getSessionContextSettings(path);
	// Reuse the path already walked above; buildContextEntries() would walk it a second time.
	const contextEntries = selectContextEntries(path);
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of contextEntries) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}
	const projectedEntries = contextEntries.map(
		(sourceEntry, index): ProjectedSessionEntry => ({
			sourceEntry,
			// buildContextEntries() may retain an older compaction entry because its
			// raw ID lies inside the newest retained range. Only the newest compaction
			// at index zero contributes a checkpoint and summary.
			messages:
				sourceEntry.type === "compaction" && index > 0
					? []
					: projectContextEntry(sourceEntry, edits.get(sourceEntry.id)),
		}),
	);
	return {
		entries: projectedEntries,
		messages: projectedEntries.flatMap((entry) => entry.messages),
		thinkingLevel,
		model,
	};
}

/** Build the finalized model context from the canonical session projection. */
export function buildSessionContext(leafId: string | null, byId: Map<string, SessionEntry>): SessionContext {
	const { messages, thinkingLevel, model } = buildSessionProjection(leafId, byId);
	return { messages, thinkingLevel, model };
}

/**
 * Drop heavy payloads from an entry that sits outside the compaction working set.
 * Keeps tree metadata (id/parentId/type/timestamp) and usage fields used by the footer.
 * Note: never-strip types (incl. `custom`) are owned by {@link isNeverStripType} /
 * `applyWorkingSetHydrate` — do not fork a second allowlist.
 */
export function stripColdEntry(entry: SessionEntry): SessionEntry {
	switch (entry.type) {
		case "message": {
			const message = entry.message;
			if (message.role === "assistant") {
				return {
					...entry,
					message: { ...message, content: [] },
				};
			}
			if (message.role === "toolResult") {
				return {
					...entry,
					message: { ...message, content: [] },
				};
			}
			if (message.role === "user" || message.role === "system" || message.role === "custom") {
				return {
					...entry,
					message: { ...message, content: [] as never },
				};
			}
			if (message.role === "bashExecution") {
				return {
					...entry,
					message: { ...message, output: "" },
				};
			}
			if (message.role === "branchSummary" || message.role === "compactionSummary") {
				return {
					...entry,
					message: { ...message, summary: "" },
				};
			}
			return entry;
		}
		case "custom":
			return { ...entry, data: undefined };
		case "custom_message":
			return {
				...entry,
				content: typeof entry.content === "string" ? "" : [],
				details: undefined,
			};
		case "branch_summary":
			return { ...entry, summary: "", details: undefined };
		case "compaction":
			return {
				...entry,
				summary: "",
				details: undefined,
				systemMessage: undefined,
			};
		default:
			return entry;
	}
}
/**
 * After open + migration + index build: keep compaction working set heavy,
 * strip older entries to light stubs (offsets remain for on-demand hydrate).
 * Returns the set of cold (stripped) entry ids.
 */
export function applyWorkingSetHydrate(
	fileEntries: FileEntry[],
	byId: Map<string, SessionEntry>,
	leafId: string | null,
	options?: { shouldStrip?: (id: string) => boolean },
): Set<string> {
	const workingSet = buildContextEntries(leafId, byId);
	const workingIds = new Set(workingSet.map((e) => e.id));
	const coldIds = new Set<string>();

	for (let i = 0; i < fileEntries.length; i++) {
		const entry = fileEntries[i]!;
		if (entry.type === "session") continue;
		if (workingIds.has(entry.id)) continue;
		if (options?.shouldStrip && !options.shouldStrip(entry.id)) continue;
		// Single source with isNeverStripType (incl. custom — extension store / codemode).
		if (isNeverStripType(entry.type)) continue;
		const stripped = stripColdEntry(entry);
		fileEntries[i] = stripped;
		byId.set(stripped.id, stripped);
		coldIds.add(stripped.id);
	}
	return coldIds;
}
// Re-exported so existing importers of this barrel keep working. Leaf modules: the
// persistence triangle (projection/store/discovery) must import the leaves directly.
export { buildContextEntries, resolveSessionPath, selectContextEntries } from "./session-context-entries.ts";
export { getDefaultSessionDirPath } from "./session-paths.ts";

export {
	sessionIndexPath,
	writeSessionIndex,
	loadIndexedEntriesFromFile,
	loadEntriesFromFile,
	readEntryAtLocation,
	readEntriesAtLocations,
	loadWorkingSetFromFile,
	readSessionHeader,
	readSessionHeaderForDiscovery,
	indexEntryFromFileEntry,
	isNeverStripType,
	SessionHeaderScanLimitError,
	type EntryFileLocation,
	type IndexedFileEntry,
	type SessionIndexEntry,
	type WorkingSetLoadResult,
} from "./session-store.ts";

import { isNeverStripType, parseSessionEntries } from "./session-store.ts";

export { parseSessionEntries };

export {
	getDefaultSessionDir,
	getSessionHeaderCwd,
	sessionCwdMatches,
	findMostRecentSession,
	listSessionsFromDir,
	mapWithConcurrency,
	sortSessionInfos,
	buildSessionInfosWithConcurrency,
	MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
	ALL_SESSION_LIST_PUBLISH_INTERVAL,
	type SessionInfo,
	type SessionListProgress,
	type SessionFileCandidate,
} from "./session-discovery.ts";

/**
 * What a branched session keeps from its parent: the path to the chosen leaf, minus its label entries
 * (labels are recreated for the new session), plus the label entries themselves.
 */

/**
 * Drop label entries from a path and re-chain what remains.
 *
 * Labels are real tree entries, so later entries can be children of a label. Removing them means
 * re-parenting to the last kept entry, and a compaction's `firstKeptEntryId` has to follow a removed
 * label to whatever now occupies its place.
 */
export function rechainPathWithoutLabels(path: readonly SessionEntry[]): SessionEntry[] {
	const kept: SessionEntry[] = [];
	const replacementByLabelId = new Map<string, string>();
	const pendingLabelIds: string[] = [];
	let parentId: string | null = null;

	for (const entry of path) {
		if (entry.type === "label") {
			pendingLabelIds.push(entry.id);
			continue;
		}
		for (const labelId of pendingLabelIds) replacementByLabelId.set(labelId, entry.id);
		pendingLabelIds.length = 0;
		kept.push(
			entry.type === "compaction"
				? {
						...entry,
						parentId,
						firstKeptEntryId:
							entry.firstKeptEntryId === entry.id
								? entry.id
								: (replacementByLabelId.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId),
					}
				: { ...entry, parentId },
		);
		parentId = entry.id;
	}

	return kept;
}

export interface LabelToWrite {
	targetId: string;
	label: string;
	timestamp: string;
}

/**
 * Recreate label entries after a kept path, each parented to the previous one. `takenIds` is mutated with
 * the new ids so later allocations cannot collide with them.
 */
export function buildLabelEntries(
	labels: readonly LabelToWrite[],
	takenIds: { has(id: string): boolean; add(id: string): unknown },
	startParentId: string | null,
): LabelEntry[] {
	const entries: LabelEntry[] = [];
	let parentId = startParentId;
	for (const { targetId, label, timestamp } of labels) {
		const entry: LabelEntry = {
			type: "label",
			id: generateId(takenIds),
			parentId,
			timestamp,
			targetId,
			label,
		};
		takenIds.add(entry.id);
		entries.push(entry);
		parentId = entry.id;
	}
	return entries;
}
