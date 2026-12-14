import type { AgentMessage } from "pi-agent-core";
import { type Usage } from "pi-ai";
import {
	appendFileSync,
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "fs";
import { StringDecoder } from "string_decoder";
import { normalizePath } from "../utils/storage/paths.ts";
import type { FileEntry, SessionEntry, SessionHeader } from "../shared/schema/session-entry.ts";
import { entriesForHydration } from "./session-context-entries.ts";

export const CURRENT_SESSION_VERSION = 3;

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

/** One JSONL session line, or undefined for a blank or malformed one. */
export function parseSessionEntryLine(line: string): FileEntry | null {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line) as FileEntry;
	} catch {
		// Skip malformed lines
		return null;
	}
}

/** Every parseable entry in a session file's contents, in file order. */
export function parseSessionEntries(content: string): FileEntry[] {
	const entries: FileEntry[] = [];
	for (const line of content.split("\n")) {
		const entry = parseSessionEntryLine(line);
		if (entry) entries.push(entry);
	}
	return entries;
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
	// pending bytes live in a chunk list; a line is materialized once when its
	// newline arrives. `pending = Buffer.concat([pending, chunk])` re-copied the whole
	// partial line per read — O(file²) on multi-MB single-line entries.
	const pendingChunks: Buffer[] = [];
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
			for (let i = chunk.indexOf(0x0a); i !== -1; i = chunk.indexOf(0x0a, lineStart)) {
				const length = pendingBytes + i - lineStart;
				let line: string;
				if (pendingBytes) {
					pendingChunks.push(chunk.subarray(lineStart, i));
					line = Buffer.concat(pendingChunks, length).toString("utf8");
					pendingChunks.length = 0;
					pendingBytes = 0;
				} else {
					line = chunk.toString("utf8", lineStart, i);
				}
				const entry = parseSessionEntryLine(line);
				if (entry) indexed.push({ entry, offset: pendingFileOffset, length });
				pendingFileOffset += length + 1;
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
	return location.length > 0 ? readEntriesAtLocations(filePath, [location])[0] : null;
}

/** One fd per batch. Read adjacent JSONL rows together without crossing gaps or reordering them. */
export function readEntriesAtLocations(
	filePath: string,
	locations: readonly EntryFileLocation[],
): Array<FileEntry | null> {
	if (locations.length === 0) return [];
	const resolvedFilePath = normalizePath(filePath);
	if (!existsSync(resolvedFilePath)) return locations.map(() => null);
	const fd = openSync(resolvedFilePath, "r");
	try {
		let buffer: Buffer | undefined;
		const rows: Array<FileEntry | null> = [];
		for (let i = 0; i < locations.length; ) {
			const { offset, length } = locations[i];
			if (length <= 0) {
				rows.push(null);
				i++;
				continue;
			}
			// Each range excludes its trailing LF. Larger individual entries still read in full.
			let size = length;
			let next = i + 1;
			for (; next < locations.length; next++) {
				const row = locations[next];
				if (row.offset !== offset + size + 1 || row.length <= 0) break;
				if (size + 1 + row.length > SESSION_READ_BUFFER_SIZE) break;
				size += 1 + row.length;
			}
			if (!buffer || buffer.length < size) buffer = Buffer.allocUnsafe(size);
			let bytes = 0;
			while (bytes < size) {
				const n = readSync(fd, buffer, bytes, size - bytes, offset + bytes);
				if (!n) break;
				bytes += n;
			}
			for (; i < next; i++) {
				const row = locations[i];
				const start = row.offset - offset;
				const end = start + row.length;
				rows.push(end <= bytes ? parseSessionEntryLine(buffer.toString("utf8", start, end)) : null);
			}
		}
		return rows;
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
export function isNeverStripType(type: string): boolean {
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
	// temp + rename so a crash cannot leave a truncated idx that still passes a partial parse.
	// Sealing rewrites this whole file, not each append. The idx is metadata-only (tens of KB even
	// for large transcripts) and the size+mtime seal must update atomically with `entries`; an
	// append-only / NDJSON layout would still need a header rewrite plus a format version bump.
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

/** Index-only messages carry a role and footer usage. Hydrate before reading any other field. */
export type SessionMessageStub =
	| { role: "assistant"; content: []; stopReason?: never; usage?: Usage }
	| { role: "toolResult"; content: []; usage?: Usage }
	| { role: "bashExecution"; command: ""; output: ""; exitCode: undefined; cancelled: false; truncated: false; timestamp: 0 }
	| { role: "branchSummary"; summary: ""; fromId: null; timestamp: 0 }
	| { role: "compactionSummary"; summary: ""; tokensBefore: 0; timestamp: 0 }
	| { role: "system"; content: [] }
	| { role: "user"; content: []; timestamp: 0 }
	| { role: "custom"; content: [] };

/** Never invent missing tree metadata: fall back to a full scan instead. */
function stubFromIndexEntry(rec: SessionIndexEntry): SessionEntry | null {
	const { id, parentId, timestamp = "" } = rec;
	if (typeof id !== "string" || (parentId !== null && typeof parentId !== "string")) return null;
	const base = { id, parentId, timestamp };
	switch (rec.type) {
		case "message": {
			// Required: role. Defaulting to "user" would shrink/skew the working set.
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
			// Only this boundary represents a partial message as a session entry.
			return { type: "message", ...base, message: message as AgentMessage };
		}
		case "compaction":
			// Required: firstKeptEntryId. Defaulting to self under-hydrates kept messages.
			if (typeof rec.firstKeptEntryId !== "string" || rec.firstKeptEntryId.length === 0) return null;
			return {
				type: "compaction",
				...base,
				summary: "",
				firstKeptEntryId: rec.firstKeptEntryId,
				tokensBefore: rec.tokensBefore ?? 0,
				...(rec.usage ? { usage: rec.usage } : {}),
			};
		case "custom_message":
			return { type: "custom_message", ...base, customType: "", content: "", display: false };
		case "branch_summary":
			return { type: "branch_summary", ...base, fromId: "", summary: "", ...(rec.usage ? { usage: rec.usage } : {}) };
		case "custom":
			return { type: "custom", ...base, customType: "" };
		case "label":
			return { type: "label", ...base, targetId: "", label: undefined };
		case "session_info":
			return { type: "session_info", ...base };
		case "model_change":
			return { type: "model_change", ...base, provider: "", modelId: "" };
		case "thinking_level_change":
			return { type: "thinking_level_change", ...base, thinkingLevel: "off" };
		case "usage":
			return { type: "usage", ...base, kind: "", provider: "", model: "", usage: {} as Usage };
		case "context_edit":
			return { type: "context_edit", ...base, targetId: "", replacement: null };
		default:
			return null;
	}
}

/** A transcript with optional cold stubs and the offsets needed to restore them. */
export interface WorkingSetLoadResult {
	entries: FileEntry[];
	/** On-disk locations keyed by entry id (includes session header). */
	locations: Map<string, EntryFileLocation>;
}

/** Any disagreement with JSONL invalidates the entire index. Map insertion order is file order. */
function tryLoadWorkingSetFromIndex(filePath: string): WorkingSetLoadResult | null {
	const index = readSessionIndex(filePath);
	if (!index) return null;
	const locations = new Map<string, EntryFileLocation>();
	const byId = new Map<string, SessionEntry>();
	const required = new Set<string>();
	let headerLocation: EntryFileLocation | undefined;
	let leafId: string | null = null;
	for (const rec of index.entries) {
		if (!rec || !Number.isSafeInteger(rec.offset) || !Number.isSafeInteger(rec.length)) return null;
		const { offset, length } = rec;
		if (offset < 0 || length <= 0 || offset + length > index.jsonlSize) return null;
		if (rec.type === "session") {
			if (headerLocation || byId.size) return null;
			headerLocation = { offset, length };
			continue;
		}
		const stub = stubFromIndexEntry(rec);
		if (!stub || byId.has(stub.id)) return null;
		byId.set(stub.id, stub);
		locations.set(stub.id, { offset, length });
		if (stub.type === "compaction" || isNeverStripType(stub.type)) required.add(stub.id);
		leafId = stub.id;
	}
	if (!headerLocation || leafId === null) return null;

	// Selection uses only tree metadata. Validate all selection fields as bodies replace
	// stubs, so a successful batch cannot change the path or require another traversal.
	for (const entry of entriesForHydration(leafId, byId)) required.add(entry.id);
	const batch = [headerLocation];
	for (const id of required) batch.push(locations.get(id)!);
	const rows = readEntriesAtLocations(filePath, batch);
	const header = rows[0];
	if (header?.type !== "session" || typeof header.id !== "string" || byId.has(header.id)) return null;
	// Migration rewrites the whole file before cold IDs are installed. It must see every body.
	if (header.version !== CURRENT_SESSION_VERSION) return null;
	locations.set(header.id, headerLocation);
	let i = 1;
	for (const id of required) {
		const stub = byId.get(id)!;
		const entry = rows[i++];
		if (!entry || entry.type !== stub.type || entry.id !== id || entry.parentId !== stub.parentId) return null;
		if (entry.type === "message" && stub.type === "message" && entry.message?.role !== stub.message.role) return null;
		if (entry.type === "compaction" && stub.type === "compaction" && entry.firstKeptEntryId !== stub.firstKeptEntryId) {
			return null;
		}
		byId.set(id, entry);
	}
	const entries: FileEntry[] = [header, ...byId.values()];
	return { entries, locations };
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
