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
import {
	appendFileSync,
	closeSync,
	createReadStream,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	readSync,
	renameSync,
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
} from "fs";
import { readdir, stat } from "fs/promises";
import { basename, join, resolve } from "path";
import { createInterface } from "readline";
import { StringDecoder } from "string_decoder";
import { APP_NAME, getAgentDir as getDefaultAgentDir, getSessionsDir } from "../utils/config.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import {
	type BashExecutionMessage,
	type CustomMessage,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
} from "../shared/messages.ts";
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
} from "../shared/session-entry.ts";

export const CURRENT_SESSION_VERSION = 3;

/** Session entry types, projection, working-set, and discovery free functions. */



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
} from "../shared/session-entry.ts";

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

export interface SessionInfo {
	path: string;
	id: string;
	/** Working directory where the session was started. Empty string for old sessions. */
	cwd: string;
	/** User-defined display name from session_info entries. */
	name?: string;
	/** Path to the parent session (if this session was forked). */
	parentSessionPath?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
	allMessagesText: string;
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

/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	const entries: FileEntry[] = [];
	const lines = content.trim().split("\n");

	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as FileEntry;
			entries.push(entry);
		} catch {
			// Skip malformed lines
		}
	}

	return entries;
}

export function getLatestCompactionEntry(entries: SessionEntry[]): CompactionEntry | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			return entries[i] as CompactionEntry;
		}
	}
	return null;
}

function buildEntryIndex(entries: SessionEntry[], byId?: Map<string, SessionEntry>): Map<string, SessionEntry> {
	if (byId) return byId;
	const index = new Map<string, SessionEntry>();
	for (const entry of entries) {
		index.set(entry.id, entry);
	}
	return index;
}

function buildSessionPath(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	const index = buildEntryIndex(entries, byId);
	let leaf: SessionEntry | undefined;
	if (leafId === null) {
		return [];
	}
	if (leafId) {
		leaf = index.get(leafId);
	}
	leaf ??= entries[entries.length - 1];
	if (!leaf) {
		return [];
	}

	const path: SessionEntry[] = [];
	const seen = new Set<string>();
	let current: SessionEntry | undefined = leaf;
	while (current) {
		// Corrupt idx / bad parentId can introduce cycles; never hang the open path.
		if (seen.has(current.id)) break;
		seen.add(current.id);
		path.push(current);
		current = current.parentId ? index.get(current.parentId) : undefined;
	}
	path.reverse();
	return path;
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
 * Build the active, compaction-aware session entry list.
 *
 * This follows the current leaf path. If the path contains compaction entries,
 * the latest compaction is represented by the compaction entry itself, followed
 * by the kept entries starting at firstKeptEntryId and all entries after the
 * compaction entry. Older summarized entries are omitted.
 */
export function buildContextEntries(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	return selectContextEntries(buildSessionPath(entries, leafId, byId));
}

/**
 * Compaction-aware selection over an already-resolved leaf path.
 *
 * Split out from buildContextEntries() so a single path walk can serve both the
 * context entries and the projection settings (thinkingLevel/model).
 */
function selectContextEntries(path: SessionEntry[]): SessionEntry[] {
	let compaction: CompactionEntry | null = null;

	for (const entry of path) {
		if (entry.type === "compaction") {
			compaction = entry;
		}
	}

	if (!compaction) {
		return path;
	}

	const compactionIdx = path.findIndex((entry) => entry.id === compaction.id);
	if (compactionIdx < 0) {
		return path;
	}

	const contextEntries: SessionEntry[] = [compaction];
	let foundFirstKept = false;
	for (let i = 0; i < compactionIdx; i++) {
		const entry = path[i];
		if (entry.id === compaction.firstKeptEntryId) {
			foundFirstKept = true;
		}
		if (foundFirstKept && !(entry.type === "message" && entry.message.role === "system")) {
			contextEntries.push(entry);
		}
	}
	contextEntries.push(...path.slice(compactionIdx + 1));
	return contextEntries;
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
export function buildSessionProjection(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionProjection {
	const path = buildSessionPath(entries, leafId, byId);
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
export function buildSessionContext(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionContext {
	const { messages, thinkingLevel, model } = buildSessionProjection(entries, leafId, byId);
	return { messages, thinkingLevel, model };
}

/**
 * Compute the default session directory for a cwd.
 * Encodes cwd into a safe directory name under ~/.pi/agent/sessions/.
 */
export function getDefaultSessionDirPath(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(resolvedAgentDir, "sessions", safePath);
}

export function getDefaultSessionDir(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const sessionDir = getDefaultSessionDirPath(cwd, agentDir);
	if (!existsSync(sessionDir)) {
		mkdirSync(sessionDir, { recursive: true });
	}
	return sessionDir;
}

const SESSION_READ_BUFFER_SIZE = 1024 * 1024;
const SESSION_HEADER_READ_BUFFER_SIZE = 4096;
/** Bound synchronous header discovery while allowing large cwd and custom metadata fields. */
const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;

export class SessionHeaderScanLimitError extends Error {
	constructor(filePath: string) {
		super(`Session header exceeds ${MAX_SESSION_HEADER_SCAN_BYTES}-byte scan limit: ${filePath}`);
		this.name = "SessionHeaderScanLimitError";
	}
}

function parseSessionEntryLine(line: string): FileEntry | null {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line) as FileEntry;
	} catch {
		// Skip malformed lines
		return null;
	}
}

/** Byte range of one JSONL line in a session file (excludes trailing newline). */
export interface EntryFileLocation {
	offset: number;
	length: number;
}

/** One parsed file entry plus its on-disk location (for on-demand hydrate). */
export interface IndexedFileEntry {
	entry: FileEntry;
	offset: number;
	length: number;
}

/**
 * Scan a session JSONL file, recording byte offsets for each parsed line.
 * Same parse/repair rules as loadEntriesFromFile().
 */
export function loadIndexedEntriesFromFile(filePath: string): IndexedFileEntry[] {
	const resolvedFilePath = normalizePath(filePath);
	if (!existsSync(resolvedFilePath)) return [];

	const indexed: IndexedFileEntry[] = [];
	// L1: pending bytes live in a chunk list; a line is materialized once when its
	// newline arrives. `pending = Buffer.concat([pending, chunk])` re-copied the whole
	// partial line per read — O(file²) on multi-MB single-line entries.
	let pendingChunks: Buffer[] = [];
	let pendingBytes = 0;
	let pendingFileOffset = 0;
	let pendingNeedsNewline = false;
	const fd = openSync(resolvedFilePath, "r");
	try {
		const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);

		while (true) {
			const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;

			const chunk = buffer.subarray(0, bytesRead);
			let lineStart = 0;
			for (let i = 0; i < chunk.length; i++) {
				if (chunk[i] !== 0x0a) continue;
				// Assemble the line: copied partial-prefix chunks (if any) plus this
				// chunk's segment. Each byte is copied at most once here.
				const lineBuf =
					pendingChunks.length === 0
						? chunk.subarray(lineStart, i)
						: Buffer.concat([...pendingChunks, chunk.subarray(lineStart, i)], pendingBytes + i - lineStart);
				const entry = parseSessionEntryLine(lineBuf.toString("utf8"));
				if (entry) {
					indexed.push({
						entry,
						offset: pendingFileOffset,
						length: lineBuf.length,
					});
				}
				pendingFileOffset += lineBuf.length + 1;
				pendingChunks = [];
				pendingBytes = 0;
				lineStart = i + 1;
			}
			if (lineStart < chunk.length) {
				// Copy the tail: `buffer` is reused by the next readSync.
				const tail = Buffer.from(chunk.subarray(lineStart));
				pendingChunks.push(tail);
				pendingBytes += tail.length;
			}
		}

		if (pendingBytes > 0) {
			const pending = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks, pendingBytes);
			const entry = parseSessionEntryLine(pending.toString("utf8"));
			if (entry) {
				indexed.push({
					entry,
					offset: pendingFileOffset,
					length: pending.length,
				});
			}
			pendingNeedsNewline = true;
		}
	} finally {
		closeSync(fd);
	}

	if (indexed.length === 0) return indexed;
	const header = indexed[0]!.entry;
	if (header.type !== "session" || typeof (header as { id?: unknown }).id !== "string") {
		return [];
	}
	// Only repair trailing newline on real session files (never mutate non-session JSONL).
	if (pendingNeedsNewline) {
		appendFileSync(resolvedFilePath, "\n");
	}
	return indexed;
}

/** Exported for testing */
export function loadEntriesFromFile(filePath: string): FileEntry[] {
	return loadIndexedEntriesFromFile(filePath).map((row) => row.entry);
}

/** Read and parse one JSONL entry at a known byte range. */
export function readEntryAtLocation(filePath: string, location: EntryFileLocation): FileEntry | null {
	const resolvedFilePath = normalizePath(filePath);
	if (!existsSync(resolvedFilePath) || location.length <= 0) return null;
	const fd = openSync(resolvedFilePath, "r");
	try {
		const buffer = Buffer.allocUnsafe(location.length);
		const bytesRead = readSync(fd, buffer, 0, location.length, location.offset);
		if (bytesRead !== location.length) return null;
		return parseSessionEntryLine(buffer.toString("utf8"));
	} finally {
		closeSync(fd);
	}
}

/** Batch variant of readEntryAtLocation: one fd for many known byte ranges. */
export function readEntriesAtLocations(
	filePath: string,
	locations: readonly EntryFileLocation[],
): Array<FileEntry | null> {
	const resolvedFilePath = normalizePath(filePath);
	if (!existsSync(resolvedFilePath)) return locations.map(() => null);
	const fd = openSync(resolvedFilePath, "r");
	try {
		return locations.map((location) => {
			if (location.length <= 0) return null;
			const buffer = Buffer.allocUnsafe(location.length);
			const bytesRead = readSync(fd, buffer, 0, location.length, location.offset);
			if (bytesRead !== location.length) return null;
			return parseSessionEntryLine(buffer.toString("utf8"));
		});
	} finally {
		closeSync(fd);
	}
}

/** Sidecar index path next to a session JSONL file. */
export function sessionIndexPath(jsonlPath: string): string {
	return `${normalizePath(jsonlPath)}.idx`;
}

const SESSION_INDEX_MAGIC = "pi-session-idx";
const SESSION_INDEX_VERSION = 1;

/** One row in the session sidecar index (metadata + byte range; body stays in JSONL). */
export interface SessionIndexEntry {
	offset: number;
	length: number;
	type: string;
	id?: string;
	parentId?: string | null;
	timestamp?: string;
	/** Present for message entries — needed to build the working set without parsing bodies. */
	role?: string;
	/** Present for compaction entries. */
	firstKeptEntryId?: string;
	/** Kept on cold stubs so the footer can sum usage without hydrate. */
	tokensBefore?: number;
	usage?: Usage;
}

interface SessionIndexFile {
	magic: string;
	version: number;
	jsonlSize: number;
	jsonlMtimeMs: number;
	entries: SessionIndexEntry[];
}

/** Types that stay fully resident outside the compaction working set (single allowlist for open + strip). */
function isNeverStripType(type: string): boolean {
	return (
		type === "label" ||
		type === "session_info" ||
		type === "model_change" ||
		type === "thinking_level_change" ||
		type === "usage" ||
		type === "context_edit" ||
		type === "custom"
	);
}

export function indexEntryFromFileEntry(entry: FileEntry, offset: number, length: number): SessionIndexEntry {
	if (entry.type === "session") {
		return {
			offset,
			length,
			type: "session",
			id: entry.id,
			timestamp: entry.timestamp,
		};
	}
	const rec: SessionIndexEntry = {
		offset,
		length,
		type: entry.type,
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
	};
	if (entry.type === "message") {
		rec.role = entry.message.role;
		if (entry.message.role === "assistant" || entry.message.role === "toolResult") {
			const usage = entry.message.usage;
			if (usage) rec.usage = usage;
		}
	} else if (entry.type === "compaction") {
		rec.firstKeptEntryId = entry.firstKeptEntryId;
		rec.tokensBefore = entry.tokensBefore;
		if (entry.usage) rec.usage = entry.usage;
	} else if (entry.type === "branch_summary") {
		if (entry.usage) rec.usage = entry.usage;
	}
	return rec;
}

export function writeSessionIndex(jsonlPath: string, records: SessionIndexEntry[]): void {
	const resolved = normalizePath(jsonlPath);
	const st = statSync(resolved);
	const payload: SessionIndexFile = {
		magic: SESSION_INDEX_MAGIC,
		version: SESSION_INDEX_VERSION,
		jsonlSize: st.size,
		jsonlMtimeMs: st.mtimeMs,
		entries: records,
	};
	// N3: temp + rename so a crash cannot leave a truncated idx that still passes a partial parse.
	// N4: each append rewrites this whole file. The idx is metadata-only (tens of KB even for large
	// transcripts) and the size+mtime seal must update atomically with `entries`; an append-only /
	// NDJSON layout would still need a header rewrite plus a format version bump for little gain.
	const idxPath = sessionIndexPath(resolved);
	const tmpPath = `${idxPath}.${process.pid}.tmp`;
	try {
		writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`);
		renameSync(tmpPath, idxPath);
	} catch (err) {
		try {
			unlinkSync(tmpPath);
		} catch {
			// ignore cleanup failure
		}
		throw err;
	}
}

function readSessionIndex(jsonlPath: string): SessionIndexFile | null {
	const resolved = normalizePath(jsonlPath);
	const idxPath = sessionIndexPath(resolved);
	if (!existsSync(resolved) || !existsSync(idxPath)) return null;
	try {
		const data = JSON.parse(readFileSync(idxPath, "utf8")) as SessionIndexFile;
		if (data.magic !== SESSION_INDEX_MAGIC || data.version !== SESSION_INDEX_VERSION) return null;
		if (!Array.isArray(data.entries) || data.entries.length === 0) return null;
		const st = statSync(resolved);
		if (st.size !== data.jsonlSize || st.mtimeMs !== data.jsonlMtimeMs) return null;
		return data;
	} catch {
		return null;
	}
}

/**
 * A deliberately hollow message produced by the working-set index path (§四 cleanup).
 *
 * Cold stubs only participate in tree walk / working-set selection — never in model context,
 * which hydrates them from JSONL first (`parseFull` / `applyWorkingSetHydrate`). Each variant
 * carries only the fields that selection logic reads (role discriminator + footer usage),
 * typed honestly instead of cast through `as unknown as AgentMessage`. Any code that consumes
 * a stub message beyond `role`/`usage` must hydrate first.
 */
export type SessionMessageStub =
	| { role: "assistant"; content: []; stopReason?: never; usage?: Usage }
	| { role: "toolResult"; content: []; usage?: Usage }
	| { role: "bashExecution"; command: ""; output: ""; exitCode: undefined; cancelled: false; truncated: false; timestamp: 0 }
	| { role: "branchSummary"; summary: ""; fromId: null; timestamp: 0 }
	| { role: "compactionSummary"; summary: ""; tokensBefore: 0; timestamp: 0 }
	| { role: "system"; content: [] }
	| { role: "user"; content: []; timestamp: 0 }
	| { role: "custom"; content: [] };

/**
 * A stub message is an `AgentMessage` only in the structural sense needed by `SessionEntry`:
 * it carries a `role` discriminator. This is the single, documented narrowing point —
 * the five former `as unknown as AgentMessage` casts collapsed into one auditable helper.
 */
function stubMessageAsAgentMessage(stub: SessionMessageStub): AgentMessage {
	return stub as AgentMessage;
}
/** Build a light stub sufficient for tree walk / working-set selection (not for model context).
 * Missing tree-authority fields fail closed (return null) — never invent role / firstKept / parentId.
 */
function stubFromIndexEntry(rec: SessionIndexEntry): SessionEntry | null {
	if (rec.type === "session" || typeof rec.id !== "string") return null;
	if (!("parentId" in rec)) return null;
	const id = rec.id;
	const parentId = rec.parentId ?? null;
	const timestamp = rec.timestamp ?? "";
	switch (rec.type) {
		case "message": {
			// Required: role. Defaulting to "user" would shrink/skew the working set (MF1).
			if (typeof rec.role !== "string" || rec.role.length === 0) return null;
			const role = rec.role;
			// Intentionally incomplete: tree walk / working-set only — typed as SessionMessageStub.
			// Shape stubs by role so bashExecution etc. are not given a fake `content`.
			let message: SessionMessageStub;
			if (role === "assistant" || role === "toolResult") {
				message = {
					role,
					content: [],
					...(rec.usage ? { usage: rec.usage } : {}),
				};
			} else if (role === "bashExecution") {
				message = {
					role,
					command: "",
					output: "",
					exitCode: undefined,
					cancelled: false,
					truncated: false,
					timestamp: 0,
				};
			} else if (role === "branchSummary") {
				message = { role, summary: "", fromId: null, timestamp: 0 };
			} else if (role === "compactionSummary") {
				message = { role, summary: "", tokensBefore: 0, timestamp: 0 };
			} else if (role === "user") {
				message = { role, content: [], timestamp: 0 };
			} else if (role === "system" || role === "custom") {
				message = { role, content: [] };
			} else {
				// Unknown role in the index: fail closed rather than invent a shape.
				return null;
			}
			return {
				type: "message",
				id,
				parentId,
				timestamp,
				message: stubMessageAsAgentMessage(message),
			};
		}
		case "compaction":
			// Required: firstKeptEntryId. Defaulting to self under-hydrates kept messages (MF1).
			if (typeof rec.firstKeptEntryId !== "string" || rec.firstKeptEntryId.length === 0) return null;
			return {
				type: "compaction",
				id,
				parentId,
				timestamp,
				summary: "",
				firstKeptEntryId: rec.firstKeptEntryId,
				tokensBefore: rec.tokensBefore ?? 0,
				...(rec.usage ? { usage: rec.usage } : {}),
			};
		case "custom_message":
			return {
				type: "custom_message",
				id,
				parentId,
				timestamp,
				customType: "",
				content: "",
				display: false,
			};
		case "branch_summary":
			return {
				type: "branch_summary",
				id,
				parentId,
				timestamp,
				fromId: "",
				summary: "",
				...(rec.usage ? { usage: rec.usage } : {}),
			};
		case "custom":
			return { type: "custom", id, parentId, timestamp, customType: "" };
		case "label":
			return { type: "label", id, parentId, timestamp, targetId: "", label: undefined };
		case "session_info":
			return { type: "session_info", id, parentId, timestamp };
		case "model_change":
			return { type: "model_change", id, parentId, timestamp, provider: "", modelId: "" };
		case "thinking_level_change":
			return { type: "thinking_level_change", id, parentId, timestamp, thinkingLevel: "off" };
		case "usage":
			return {
				type: "usage",
				id,
				parentId,
				timestamp,
				kind: "",
				provider: "",
				model: "",
				usage: {} as Usage,
			};
		case "context_edit":
			return { type: "context_edit", id, parentId, timestamp, targetId: "", replacement: null };
		default:
			return null;
	}
}

/**
 * Open via sidecar index: parse only the working set + never-strip types.
 * Returns null when the index is missing, corrupt, or out of date (caller falls back).
 */
export interface WorkingSetLoadResult {
	entries: FileEntry[];
	/** On-disk locations keyed by entry id (includes session header). */
	locations: Map<string, EntryFileLocation>;
}

function tryLoadWorkingSetFromIndex(filePath: string): WorkingSetLoadResult | null {
	const resolved = normalizePath(filePath);
	const index = readSessionIndex(resolved);
	if (!index) return null;

	const locations = new Map<string, EntryFileLocation>();
	const stubById = new Map<string, SessionEntry>();
	const order: string[] = [];
	let sessionHeader: FileEntry | null = null;
	let sessionRecLocation: EntryFileLocation | null = null;

	for (const rec of index.entries) {
		if (typeof rec.offset !== "number" || typeof rec.length !== "number" || rec.length <= 0) return null;
		if (rec.offset < 0 || rec.offset + rec.length > index.jsonlSize) return null;
		if (rec.type === "session") {
			sessionRecLocation = { offset: rec.offset, length: rec.length };
			continue;
		}
		if (typeof rec.id !== "string") return null;
		const stub = stubFromIndexEntry(rec);
		if (!stub) return null;
		stubById.set(stub.id, stub);
		locations.set(stub.id, { offset: rec.offset, length: rec.length });
		order.push(stub.id);
	}

	if (!sessionRecLocation || order.length === 0) return null;

	// L2: header + compaction/never-strip entries read through one fd; working-set
	// ids follow in batches inside hydrateWorkingSet. Per-entry open/read/close
	// used to cost one fd per parsed entry.
	const preloaded = new Map<string, FileEntry | null>();
	{
		const structural = order.filter((id) => {
			const stub = stubById.get(id)!;
			return stub.type === "compaction" || isNeverStripType(stub.type);
		});
		const batchRows = readEntriesAtLocations(resolved, [
			sessionRecLocation,
			...structural.map((id) => locations.get(id)!),
		]);
		const header = batchRows[0] ?? null;
		if (!header || header.type !== "session" || typeof header.id !== "string") return null;
		sessionHeader = header;
		locations.set(header.id, sessionRecLocation);
		for (let i = 0; i < structural.length; i++) {
			preloaded.set(structural[i]!, batchRows[i + 1] ?? null);
		}
	}

	const fullyParsed = new Map<string, SessionEntry>();
	const parseFull = (id: string): SessionEntry | null => {
		const cached = fullyParsed.get(id);
		if (cached) return cached;
		let full: FileEntry | null;
		if (preloaded.has(id)) {
			full = preloaded.get(id) ?? null;
		} else {
			const loc = locations.get(id);
			if (!loc) return null;
			full = readEntryAtLocation(resolved, loc);
		}
		// Offset/length must yield this id — dirty idx ranges fail closed (MF2 at open).
		if (!full || full.type === "session" || full.id !== id) return null;
		const entry = full as SessionEntry;
		const stub = stubById.get(id);
		if (!stub) return null;
		// Idx tree metadata must match JSONL; otherwise fail closed (MF1).
		if ((stub.parentId ?? null) !== (entry.parentId ?? null)) return null;
		if (stub.type === "message" && entry.type === "message" && stub.message.role !== entry.message.role) {
			return null;
		}
		if (
			stub.type === "compaction" &&
			entry.type === "compaction" &&
			stub.firstKeptEntryId !== entry.firstKeptEntryId
		) {
			return null;
		}
		fullyParsed.set(id, entry);
		return entry;
	};

	const byId = new Map<string, SessionEntry>();
	for (const id of order) {
		byId.set(id, stubById.get(id)!);
	}
	const sessionEntriesFrom = (): SessionEntry[] => order.map((id) => byId.get(id)!);
	const leafId = order[order.length - 1]!;

	// JSONL is authority for compaction firstKept / never-strip / selected working set (MF1).
	for (const id of order) {
		const stub = stubById.get(id)!;
		if (stub.type === "compaction" || isNeverStripType(stub.type)) {
			const full = parseFull(id);
			if (!full) return null;
			byId.set(id, full);
		}
	}

	const hydrateWorkingSet = (ids: Set<string>): boolean => {
		// Batch-read ids not already loaded through one fd.
		const readable: string[] = [];
		const missingLocations: EntryFileLocation[] = [];
		for (const id of ids) {
			if (fullyParsed.has(id) || preloaded.has(id)) continue;
			const loc = locations.get(id);
			if (loc) {
				readable.push(id);
				missingLocations.push(loc);
			}
		}
		const rows = readEntriesAtLocations(resolved, missingLocations);
		for (let i = 0; i < readable.length; i++) {
			preloaded.set(readable[i]!, rows[i] ?? null);
		}
		for (const id of ids) {
			const full = parseFull(id);
			if (!full) return false;
			byId.set(id, full);
		}
		return true;
	};

	let workingIds = new Set(buildContextEntries(sessionEntriesFrom(), leafId, byId).map((e) => e.id));
	if (!hydrateWorkingSet(workingIds)) return null;

	// Recompute after disk repair of firstKept/parentId on hydrated rows, then fill gaps.
	workingIds = new Set(buildContextEntries(sessionEntriesFrom(), leafId, byId).map((e) => e.id));
	if (!hydrateWorkingSet(workingIds)) return null;

	workingIds = new Set(buildContextEntries(sessionEntriesFrom(), leafId, byId).map((e) => e.id));
	for (const id of workingIds) {
		if (!fullyParsed.has(id)) return null;
	}

	const entries: FileEntry[] = [sessionHeader];
	for (const id of order) {
		entries.push(fullyParsed.get(id) ?? stubById.get(id)!);
	}
	return { entries, locations };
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
 * Load a session file with per-entry byte offsets.
 * Caller runs migration, then {@link applyWorkingSetHydrate} to strip cold payloads.
 */
export function loadWorkingSetFromFile(filePath: string): WorkingSetLoadResult {
	const fromIndex = tryLoadWorkingSetFromIndex(filePath);
	if (fromIndex) return fromIndex;

	const indexed = loadIndexedEntriesFromFile(filePath);
	const locations = new Map<string, EntryFileLocation>();
	const entries: FileEntry[] = [];
	const indexRecords: SessionIndexEntry[] = [];
	for (const row of indexed) {
		entries.push(row.entry);
		locations.set(row.entry.id, { offset: row.offset, length: row.length });
		indexRecords.push(indexEntryFromFileEntry(row.entry, row.offset, row.length));
	}
	if (indexRecords.length > 0) {
		try {
			writeSessionIndex(filePath, indexRecords);
		} catch {
			// Index is best-effort; JSONL remains authoritative.
		}
	}
	return { entries, locations };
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
	const sessionEntries: SessionEntry[] = [];
	for (const entry of fileEntries) {
		if (entry.type !== "session") sessionEntries.push(entry);
	}
	const workingSet = buildContextEntries(sessionEntries, leafId, byId);
	const workingIds = new Set(workingSet.map((e) => e.id));
	const coldIds = new Set<string>();

	for (let i = 0; i < fileEntries.length; i++) {
		const entry = fileEntries[i]!;
		if (entry.type === "session") continue;
		if (workingIds.has(entry.id)) continue;
		if (options?.shouldStrip && !options.shouldStrip(entry.id)) continue;
		// Single source with isNeverStripType (incl. custom MF4 — extension store / codemode).
		if (isNeverStripType(entry.type)) continue;
		const stripped = stripColdEntry(entry);
		fileEntries[i] = stripped;
		byId.set(stripped.id, stripped);
		coldIds.add(stripped.id);
	}
	return coldIds;
}

/**
 * Inspect a physical line while searching for the first parsed session entry.
 * Blank and malformed lines are skipped to match loadEntriesFromFile().
 * Returns undefined to keep scanning, null for a parsed non-header entry, or the header.
 */
function parseSessionHeaderCandidate(line: string): SessionHeader | null | undefined {
	if (!line.trim()) return undefined;
	const entry = parseSessionEntryLine(line);
	if (!entry) return undefined;
	if (entry.type !== "session" || typeof (entry as { id?: unknown }).id !== "string") return null;
	return entry;
}

export function readSessionHeader(filePath: string): SessionHeader | null {
	const fd = openSync(filePath, "r");
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE);
		const lineChunks: string[] = [];
		let scannedBytes = 0;

		while (scannedBytes < MAX_SESSION_HEADER_SCAN_BYTES) {
			const readLength = Math.min(buffer.length, MAX_SESSION_HEADER_SCAN_BYTES - scannedBytes);
			const bytesRead = readSync(fd, buffer, 0, readLength, null);
			if (bytesRead === 0) {
				lineChunks.push(decoder.end());
				return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
			}
			scannedBytes += bytesRead;

			const chunk = decoder.write(buffer.subarray(0, bytesRead));
			let lineStart = 0;
			let newlineIndex = chunk.indexOf("\n", lineStart);
			while (newlineIndex !== -1) {
				lineChunks.push(chunk.slice(lineStart, newlineIndex));
				const header = parseSessionHeaderCandidate(lineChunks.join(""));
				if (header !== undefined) return header;
				lineChunks.length = 0;
				lineStart = newlineIndex + 1;
				newlineIndex = chunk.indexOf("\n", lineStart);
			}
			lineChunks.push(chunk.slice(lineStart));
		}

		// Probe for EOF so a final header without a newline is allowed when it ends
		// exactly at the scan limit. Any additional byte exceeds the bounded scan.
		const probe = Buffer.allocUnsafe(1);
		if (readSync(fd, probe, 0, probe.length, null) === 0) {
			lineChunks.push(decoder.end());
			return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
		}
		throw new SessionHeaderScanLimitError(filePath);
	} finally {
		closeSync(fd);
	}
}

export function readSessionHeaderForDiscovery(filePath: string): SessionHeader | null {
	try {
		return readSessionHeader(filePath);
	} catch {
		// Discovery is best-effort: unreadable or oversized files are not sessions,
		// and one corrupt file must not prevent other sessions from being found.
		return null;
	}
}

export function getSessionHeaderCwd(header: SessionHeader): string | undefined {
	const cwd = (header as { cwd?: unknown }).cwd;
	return typeof cwd === "string" ? cwd : undefined;
}

export function sessionCwdMatches(cwd: string | undefined, resolvedCwd: string): boolean {
	return cwd !== undefined && cwd !== "" && resolvePath(cwd) === resolvedCwd;
}

/** Exported for testing */
export function findMostRecentSession(sessionDir: string, cwd?: string): string | null {
	const resolvedSessionDir = normalizePath(sessionDir);
	const resolvedCwd = cwd ? resolvePath(cwd) : undefined;
	try {
		const files = readdirSync(resolvedSessionDir)
			.filter((file) => file.endsWith(".jsonl"))
			.map((file) => join(resolvedSessionDir, file))
			.map((path) => ({ path, mtime: statSync(path).mtimeMs }))
			.sort((a, b) => b.mtime - a.mtime);

		for (const { path } of files) {
			const header = readSessionHeaderForDiscovery(path);
			if (header && (!resolvedCwd || sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd))) return path;
		}
		return null;
	} catch {
		// Directory access and stat races make recent-session discovery unavailable.
		return null;
	}
}

function isMessageWithContent(message: AgentMessage): message is Message {
	return typeof (message as Message).role === "string" && "content" in message;
}

function extractTextContent(message: Message): string {
	const content = message.content;
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

function getMessageActivityTime(entry: SessionMessageEntry): number | undefined {
	const message = entry.message;
	if (!isMessageWithContent(message)) return undefined;
	if (message.role !== "user" && message.role !== "assistant") return undefined;

	const msgTimestamp = (message as { timestamp?: number }).timestamp;
	if (typeof msgTimestamp === "number") {
		return msgTimestamp;
	}

	const t = new Date(entry.timestamp).getTime();
	return Number.isNaN(t) ? undefined : t;
}

async function buildSessionInfo(
	filePath: string,
	signal?: AbortSignal,
	fileStats?: Stats,
): Promise<SessionInfo | null> {
	try {
		const stats = fileStats ?? (await stat(filePath));
		let header: SessionHeader | null = null;
		let messageCount = 0;
		let firstMessage = "";
		const allMessages: string[] = [];
		let name: string | undefined;
		let lastActivityTime: number | undefined;

		const rl = createInterface({
			input: createReadStream(filePath, { encoding: "utf8", signal }),
			crlfDelay: Infinity,
		});

		for await (const line of rl) {
			const entry = parseSessionEntryLine(line);
			if (!entry) continue;

			if (!header) {
				if (entry.type !== "session") return null;
				header = entry;
				continue;
			}

			// Extract session name (use latest, including explicit clears)
			if (entry.type === "session_info") {
				name = entry.name?.trim() || undefined;
			}

			if (entry.type !== "message") continue;
			messageCount++;

			const activityTime = getMessageActivityTime(entry);
			if (typeof activityTime === "number") {
				lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
			}

			const message = entry.message;
			if (!isMessageWithContent(message)) continue;
			if (message.role !== "user" && message.role !== "assistant") continue;

			const textContent = extractTextContent(message);
			if (!textContent) continue;

			allMessages.push(textContent);
			if (!firstMessage && message.role === "user") {
				firstMessage = textContent;
			}
		}

		if (!header) return null;

		const cwd = typeof header.cwd === "string" ? header.cwd : "";
		const parentSessionPath = header.parentSession;
		const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
		const modified =
			typeof lastActivityTime === "number" && lastActivityTime > 0
				? new Date(lastActivityTime)
				: !Number.isNaN(headerTime)
					? new Date(headerTime)
					: stats.mtime;

		return {
			path: filePath,
			id: header.id,
			cwd,
			name,
			parentSessionPath,
			created: new Date(header.timestamp),
			modified,
			messageCount,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: allMessages.join(" "),
		};
	} catch {
		signal?.throwIfAborted();
		return null;
	}
}

export type SessionListProgress = (
	loaded: number,
	total: number,
	/** Sessions loaded so far, sorted by activity. Present on periodic updates. */
	partialSessions?: readonly SessionInfo[],
) => void;

const MAX_CONCURRENT_SESSION_INFO_LOADS = 10;
export const MAX_CONCURRENT_SESSION_DISCOVERY_LOADS = 64;
const CURRENT_SESSION_LIST_PUBLISH_INTERVAL = 10;
export const ALL_SESSION_LIST_PUBLISH_INTERVAL = 100;

export interface SessionFileCandidate {
	path: string;
	stats?: Stats;
}

export async function mapWithConcurrency<T, R>(
	items: T[],
	limit: number,
	map: (item: T, index: number) => Promise<R>,
	signal?: AbortSignal,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const worker = async (): Promise<void> => {
		while (nextIndex < items.length) {
			signal?.throwIfAborted();
			const index = nextIndex++;
			results[index] = await map(items[index]!, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
	return results;
}

export function sortSessionInfos(sessions: SessionInfo[]): SessionInfo[] {
	return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

export function buildSessionInfosWithConcurrency(
	files: SessionFileCandidate[],
	onLoaded: (info: SessionInfo | null, index: number) => void,
	signal?: AbortSignal,
): Promise<(SessionInfo | null)[]> {
	return mapWithConcurrency(
		files,
		MAX_CONCURRENT_SESSION_INFO_LOADS,
		async (file, index) => {
			const info = await buildSessionInfo(file.path, signal, file.stats);
			onLoaded(info, index);
			return info;
		},
		signal,
	);
}

export async function listSessionsFromDir(
	dir: string,
	onProgress?: SessionListProgress,
	signal?: AbortSignal,
): Promise<SessionInfo[]> {
	signal?.throwIfAborted();
	if (!existsSync(dir)) return [];

	try {
		const dirEntries = await readdir(dir);
		const files = dirEntries
			.filter((file) => file.endsWith(".jsonl"))
			.sort((a, b) => b.localeCompare(a))
			.map((file) => ({ path: join(dir, file) }));
		const total = files.length;
		const partialSessions: SessionInfo[] = [];
		let loaded = 0;
		const results = await buildSessionInfosWithConcurrency(
			files,
			(info) => {
				loaded++;
				if (info) partialSessions.push(info);
				const publishPartial =
					loaded === 1 || loaded % CURRENT_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === files.length;
				onProgress?.(loaded, total, publishPartial ? sortSessionInfos([...partialSessions]) : undefined);
			},
			signal,
		);
		return results.filter((info): info is SessionInfo => info !== null);
	} catch {
		signal?.throwIfAborted();
		return [];
	}
}

/**
 * Manages conversation sessions as append-only trees stored in JSONL files.
 *
 * Each session entry has an id and parentId forming a tree structure. The "leaf"
 * pointer tracks the current position. Appending creates a child of the current leaf.
 * Branching moves the leaf to an earlier entry, allowing new branches without
 * modifying history.
 *
 * Use buildSessionContext() to get the resolved message list for the LLM, which
 * handles compaction summaries and follows the path from root to current leaf.
 */
