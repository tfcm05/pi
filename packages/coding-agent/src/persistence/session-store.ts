import type { AgentMessage } from "pi-agent-core";
import type { AssistantMessage, Usage } from "pi-ai";
import { isAscii, isUtf8, transcode } from "node:buffer";
import {
	appendFileSync,
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	type Stats,
	unlinkSync,
	writeFileSync,
} from "fs";
import { normalizePath } from "../utils/storage/paths.ts";
import type { FileEntry, SessionEntry, SessionHeader } from "../shared/schema/session-entry.ts";
import { entriesForHydration, resolveSessionPath, stripColdEntry } from "./session-context-entries.ts";

export const CURRENT_SESSION_VERSION = 3;

const SESSION_READ_BUFFER_SIZE = 1024 * 1024;
const MAX_SESSION_READ_GAP = 512;
export const SESSION_HEADER_READ_BUFFER_SIZE = 4096;
/** Bound synchronous header discovery while allowing large cwd and custom metadata fields. */
const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;

export class SessionHeaderScanLimitError extends Error {
	constructor(filePath: string) {
		super(`Session header exceeds ${MAX_SESSION_HEADER_SCAN_BYTES}-byte scan limit: ${filePath}`);
		this.name = "SessionHeaderScanLimitError";
	}
}

/** One JSONL session line, or null for a blank or malformed one. */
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
	/** Kept outside the message so stripping its content never loses the count. */
	toolCalls?: number;
}

/** One parsed file entry plus its on-disk location (for on-demand hydrate). */
export interface IndexedFileEntry {
	entry: FileEntry;
	offset: number;
	length: number;
}

/** Speed up long multibyte rows on Node 22. Bound the temporary UTF-16 buffer and leave malformed input to Node. */
function decodeSessionText(buffer: Buffer, start = 0, end = buffer.length): string {
	if (end - start >= 1024 && end - start <= SESSION_READ_BUFFER_SIZE) {
		const bytes = buffer.subarray(start, end);
		if (!isAscii(bytes) && isUtf8(bytes)) return transcode(bytes, "utf8", "utf16le").toString("utf16le");
	}
	return buffer.toString("utf8", start, end);
}

/**
 * Consume one block at a time with `while (reader.next(block))`. Decode complete UTF-8
 * lines directly in the read buffer. Only spanning lines need copies; join them once.
 */
export class SessionLineReader {
	private readonly pending: Buffer[] = [];
	private cursor = 0;
	private source!: Buffer;
	private start = 0;
	length = 0;

	next(block: Buffer): boolean {
		const start = this.cursor;
		const end = block.indexOf(10, start);
		if (end < 0) {
			// Release a previous spanning row before buffering another one.
			this.source = block;
			if (start < block.length) this.pending.push(Buffer.from(block.subarray(start)));
			this.cursor = 0;
			return false;
		}
		this.cursor = end + 1;
		if (this.pending.length) {
			this.pending.push(block.subarray(start, end));
			this.source = Buffer.concat(this.pending);
			this.pending.length = 0;
			this.start = 0;
			this.length = this.source.length;
		} else {
			this.source = block;
			this.start = start;
			this.length = end - start;
		}
		return true;
	}

	text(): string {
		return decodeSessionText(this.source, this.start, this.start + this.length);
	}

	bytes(): Buffer {
		return this.source.subarray(this.start, this.start + this.length);
	}

	/** Final line without a newline, if any. */
	tail(): Buffer | undefined {
		return this.pending.length > 1 ? Buffer.concat(this.pending) : this.pending[0];
	}
}

/**
 * Scan a session JSONL file, recording byte offsets for each parsed line.
 * Same parse/repair rules as loadEntriesFromFile().
 */
export function loadIndexedEntriesFromFile(filePath: string): IndexedFileEntry[] {
	const resolvedFilePath = normalizePath(filePath);
	if (!existsSync(resolvedFilePath)) return [];

	const indexed: IndexedFileEntry[] = [];
	const line = new SessionLineReader();
	let offset = 0;
	const fd = openSync(resolvedFilePath, "r");
	try {
		const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);

		while (true) {
			const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;
			const block = buffer.subarray(0, bytesRead);
			while (line.next(block)) {
				const entry = parseSessionEntryLine(line.text());
				if (entry) indexed.push({ entry, offset, length: line.length });
				offset += line.length + 1;
			}
		}
	} finally {
		closeSync(fd);
	}

	const tail = line.tail();
	if (tail) {
		const entry = parseSessionEntryLine(decodeSessionText(tail));
		if (entry) indexed.push({ entry, offset, length: tail.length });
	}
	if (indexed.length === 0) return indexed;
	const header = indexed[0]!.entry;
	if (header.type !== "session" || typeof header.id !== "string") return [];
	// Only repair trailing newline on real session files (never mutate non-session JSONL).
	if (tail) appendFileSync(resolvedFilePath, "\n");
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

/** One fd per batch. Coalesce nearby ranges in file order, decoding only the requested rows. */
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
				const gap = row.offset - offset - size;
				// Bridge short metadata gaps, but never read more padding than requested data.
				if (gap < 1 || gap > MAX_SESSION_READ_GAP || gap > row.length) break;
				if (size + gap + row.length > SESSION_READ_BUFFER_SIZE) break;
				size += gap + row.length;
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
				rows.push(end <= bytes ? parseSessionEntryLine(decodeSessionText(buffer, start, end)) : null);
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
	/** Optional on older sidecars. Never store prompts, tool arguments or response bodies. */
	assistant?: [calls: number, time: number, provider: string, model: string, responseModel?: string];
}

interface SessionIndexFile {
	magic: string;
	version: number;
	jsonlSize: number;
	jsonlMtimeMs: number;
	entries: SessionIndexEntry[];
}

/** Only JSON emitted by this writer may be reused, never raw bytes from an untrusted sidecar. */
export interface SessionIndexPrefix {
	count: number;
	end: number;
	rows: Buffer;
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

export function countToolCalls(message: AssistantMessage): number {
	let count = 0;
	if (Array.isArray(message.content)) {
		for (const block of message.content) if (block?.type === "toolCall") count++;
	}
	return count;
}

export function entryLocation(entry: FileEntry, offset: number, length: number): EntryFileLocation {
	return entry.type === "message" && entry.message.role === "assistant"
		? { offset, length, toolCalls: countToolCalls(entry.message) }
		: { offset, length };
}

export function indexEntryFromFileEntry(
	entry: FileEntry,
	offset: number,
	length: number,
	toolCalls?: number,
): SessionIndexEntry {
	if (entry.type === "session") return { offset, length, type: "session", id: entry.id, timestamp: entry.timestamp };
	const rec: SessionIndexEntry = {
		offset,
		length,
		type: entry.type,
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
	};
	if (entry.type === "message") {
		const { message } = entry;
		rec.role = message.role;
		if ((message.role === "assistant" || message.role === "toolResult") && message.usage) rec.usage = message.usage;
		// A legacy index-only stub has no model. Don't turn its empty content into a known zero.
		if (message.role === "assistant" && "model" in message) {
			rec.assistant = [toolCalls ?? countToolCalls(message), message.timestamp, message.provider, message.model];
			if (message.responseModel !== undefined) rec.assistant.push(message.responseModel);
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
	sealSessionIndex(jsonlPath, records);
}

/** Serialize just the new metadata, but publish the complete index and seal atomically. */
export function sealSessionIndex(
	jsonlPath: string,
	records: SessionIndexEntry[],
	prefix?: SessionIndexPrefix,
): SessionIndexPrefix | undefined {
	const resolved = normalizePath(jsonlPath);
	const st = statSync(resolved);
	// A concurrent append after our last row must not be hidden behind a fresh size/mtime seal.
	const last = records.at(-1);
	if (!last || last.offset + last.length + 1 !== st.size) return;
	const seal: Omit<SessionIndexFile, "entries"> = {
		magic: SESSION_INDEX_MAGIC,
		version: SESSION_INDEX_VERSION,
		jsonlSize: st.size,
		jsonlMtimeMs: st.mtimeMs,
	};
	// Splice only the outer JSON delimiters. All values, including extension-supplied strings,
	// go through JSON.stringify. A failed rename must leave the previous prefix reusable.
	const head = Buffer.from(`${JSON.stringify(seal).slice(0, -1)},"entries":[`);
	const tail = Buffer.from((prefix ? "," : "") + JSON.stringify(records).slice(1, -1));
	const end = Buffer.from("]}\n");
	const payload = Buffer.concat(prefix ? [head, prefix.rows, tail, end] : [head, tail, end]);
	const idxPath = sessionIndexPath(resolved);
	const tmpPath = `${idxPath}.${process.pid}.tmp`;
	try {
		writeFileSync(tmpPath, payload);
		renameSync(tmpPath, idxPath);
	} catch (err) {
		try {
			unlinkSync(tmpPath);
		} catch {
			// ignore cleanup failure
		}
		throw err;
	}
	// Bound retained metadata even for exceptionally long sessions. Keep any smaller prefix.
	if (payload.length > 2 * 1024 * 1024) return prefix;
	return { count: (prefix?.count ?? 0) + records.length, end: st.size, rows: payload.subarray(head.length, -end.length) };
}

/** Check the file seal only. Callers must validate the rows they use against the JSONL. */
export function parseSessionIndex(json: string, stats: Stats): SessionIndexFile | null {
	const data = JSON.parse(json) as SessionIndexFile;
	if (data.magic !== SESSION_INDEX_MAGIC || data.version !== SESSION_INDEX_VERSION) return null;
	if (stats.size !== data.jsonlSize || stats.mtimeMs !== data.jsonlMtimeMs) return null;
	return Array.isArray(data.entries) && data.entries.length ? data : null;
}

function readSessionIndex(jsonlPath: string): SessionIndexFile | null {
	const resolved = normalizePath(jsonlPath);
	const idxPath = sessionIndexPath(resolved);
	if (!existsSync(idxPath)) return null;
	try {
		return parseSessionIndex(readFileSync(idxPath, "utf8"), statSync(resolved));
	} catch {
		return null;
	}
}

/** Index-only messages carry only the metadata needed for tree traversal and statistics. */
export type SessionMessageStub =
	| ({ role: "assistant"; content: []; usage: Usage } & Partial<
		Pick<AssistantMessage, "provider" | "model" | "responseModel" | "timestamp">
	>)
	| { role: "toolResult"; content: []; usage?: Usage }
	| { role: "bashExecution"; command: ""; output: ""; exitCode: undefined; cancelled: false; truncated: false; timestamp: 0 }
	| { role: "branchSummary"; summary: ""; fromId: null; timestamp: 0 }
	| { role: "compactionSummary"; summary: ""; tokensBefore: 0; timestamp: 0 }
	| { role: "system"; content: [] }
	| { role: "user"; content: []; timestamp: 0 }
	| { role: "custom"; content: [] };

/** Never invent missing tree metadata: fall back to a full scan instead. */
function messageStub({ role, usage, assistant, length }: SessionIndexEntry): SessionMessageStub | null {
	switch (role) {
		case "assistant": {
			if (!usage?.cost) return null;
			if (assistant === undefined) return { role, content: [], usage };
			if (!Array.isArray(assistant) || assistant.length > 5) return null;
			const [calls, timestamp, provider, model, responseModel] = assistant;
			if (
				!Number.isSafeInteger(calls) || calls < 0 || calls > length || !Number.isFinite(timestamp) ||
				typeof provider !== "string" || typeof model !== "string" ||
				(responseModel !== undefined && typeof responseModel !== "string")
			) return null;
			return responseModel === undefined
				? { role, content: [], usage, timestamp, provider, model }
				: { role, content: [], usage, timestamp, provider, model, responseModel };
		}
		case "toolResult":
			return usage ? { role, content: [], usage } : { role, content: [] };
		case "user":
			return { role, content: [], timestamp: 0 };
		case "system":
		case "custom":
			return { role, content: [] };
		case "bashExecution":
			return { role, command: "", output: "", exitCode: undefined, cancelled: false, truncated: false, timestamp: 0 };
		case "branchSummary":
			return { role, summary: "", fromId: null, timestamp: 0 };
		case "compactionSummary":
			return { role, summary: "", tokensBefore: 0, timestamp: 0 };
		default:
			return null;
	}
}

function stubFromIndexEntry(rec: SessionIndexEntry): SessionEntry | null {
	const { id, parentId, timestamp = "" } = rec;
	if (typeof id !== "string" || (parentId !== null && typeof parentId !== "string")) return null;
	if (rec.type === "message") {
		// Keep the common case monomorphic. Only this boundary treats a stub as a full message.
		const message = messageStub(rec);
		return message && { type: "message", id, parentId, timestamp, message: message as AgentMessage };
	}
	const base = { id, parentId, timestamp };
	switch (rec.type) {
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
	/** Present when an indexed open has already selected and stripped the working set. */
	coldIds?: Set<string>;
}

/** Validate the seal and row coverage before trusting the index to skip any JSONL bodies. */
function tryLoadWorkingSetFromIndex(filePath: string): WorkingSetLoadResult | null {
	const index = readSessionIndex(filePath);
	if (!index) return null;
	const records = index.entries;
	const locations = new Map<string, EntryFileLocation>();
	let linear = true;
	let compacted = false;
	let end = 0;
	let leafId: string | null = null;
	for (let i = 0; i < records.length; i++) {
		const rec = records[i];
		if (!rec || rec.offset !== end || !Number.isSafeInteger(rec.length) || rec.length <= 0) return null;
		end += rec.length + 1;
		if (typeof rec.id !== "string" || locations.has(rec.id) || (i === 0) !== (rec.type === "session")) return null;
		const { offset, length } = rec;
		locations.set(rec.id, rec.role === "assistant" ? { offset, length, toolCalls: rec.assistant?.[0] } : { offset, length });
		if (i === 0) continue;
		if (rec.parentId !== leafId || !rec.id) linear = false;
		if (rec.type === "compaction") compacted = true;
		leafId = rec.id;
	}
	if (end !== index.jsonlSize) return null;

	// A linear transcript without a cut needs every row. Don't build stubs just to overwrite them.
	let batch = records;
	const coldIds = new Set<string>();
	let stubs: SessionEntry[] | undefined;
	const slots: number[] = [];
	if (!linear || compacted) {
		stubs = [];
		const byId = linear ? undefined : new Map<string, SessionEntry>();
		for (let i = 1; i < records.length; i++) {
			const stub = stubFromIndexEntry(records[i]);
			if (!stub) return null;
			stubs.push(stub);
			byId?.set(stub.id, stub);
		}
		const path = byId ? resolveSessionPath(leafId, byId) : stubs;
		const { context, modelSource } = entriesForHydration(path);
		const required = new Set(context);
		// Keep file order so adjacent metadata and message rows share a read.
		batch = [records[0]];
		for (let i = 0; i < stubs.length; i++) {
			const stub = stubs[i];
			if (!isNeverStripType(stub.type) && !required.has(stub)) {
				coldIds.add(stub.id);
				// Verify every cut and the selected model against JSONL, even outside the prompt.
				if (stub.type !== "compaction" && stub !== modelSource) continue;
			}
			slots.push(i);
			batch.push(records[i + 1]);
		}
	}

	const rows = readEntriesAtLocations(filePath, batch);
	const header = rows[0];
	// Migration rewrites the entire file and must never receive stubs.
	if (header?.type !== "session" || header.id !== records[0].id || header.version !== CURRENT_SESSION_VERSION) return null;
	for (let i = 1; i < batch.length; i++) {
		const rec = batch[i];
		const entry = rows[i];
		if (!entry || entry.type === "session" || entry.type !== rec.type || entry.id !== rec.id) return null;
		if (entry.parentId !== rec.parentId) return null;
		if (entry.type === "message" && entry.message?.role !== rec.role) return null;
		if (entry.type === "compaction" && entry.firstKeptEntryId !== rec.firstKeptEntryId) return null;
		if (entry.type === "message" && entry.message.role === "assistant") {
			locations.get(entry.id)!.toolCalls = countToolCalls(entry.message);
		}
		if (stubs) stubs[slots[i - 1]] = coldIds.has(entry.id) ? stripColdEntry(entry) : entry;
	}
	const entries: FileEntry[] = stubs ?? (rows as FileEntry[]);
	if (stubs) entries.unshift(header);
	return { entries, locations, coldIds };
}

/** Scans return full bodies for migration; validated current-version indexes return a ready working set. */
export function loadWorkingSetFromFile(filePath: string): WorkingSetLoadResult {
	return tryLoadWorkingSetFromIndex(filePath) ?? rescanSessionFile(filePath);
}

/** Ignore the sidecar and rebuild byte ranges from the authoritative JSONL. */
export function rescanSessionFile(filePath: string): WorkingSetLoadResult {
	const indexed = loadIndexedEntriesFromFile(filePath);
	const locations = new Map<string, EntryFileLocation>();
	const entries: FileEntry[] = [];
	const indexRecords: SessionIndexEntry[] = [];
	for (const row of indexed) {
		entries.push(row.entry);
		const loc = entryLocation(row.entry, row.offset, row.length);
		locations.set(row.entry.id, loc);
		indexRecords.push(indexEntryFromFileEntry(row.entry, row.offset, row.length, loc.toolCalls));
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
	const entry = parseSessionEntryLine(line);
	if (!entry) return undefined;
	if (entry.type !== "session" || typeof entry.id !== "string") return null;
	return entry;
}

export function readSessionHeader(
	filePath: string,
	buffer: Buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE),
): SessionHeader | null {
	const fd = openSync(filePath, "r");
	try {
		const line = new SessionLineReader();
		let remaining = MAX_SESSION_HEADER_SCAN_BYTES;
		while (remaining > 0) {
			const n = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
			if (!n) break;
			remaining -= n;
			const block = buffer.subarray(0, n);
			while (line.next(block)) {
				const header = parseSessionHeaderCandidate(line.text());
				if (header !== undefined) return header;
			}
		}
		// A header ending exactly at the limit is valid only if it also ends the file.
		if (!remaining && readSync(fd, buffer, 0, 1, null)) throw new SessionHeaderScanLimitError(filePath);
		const tail = line.tail();
		return tail ? (parseSessionHeaderCandidate(tail.toString("utf8")) ?? null) : null;
	} finally {
		closeSync(fd);
	}
}

export function readSessionHeaderForDiscovery(filePath: string, buffer?: Buffer): SessionHeader | null {
	try {
		return readSessionHeader(filePath, buffer);
	} catch {
		// Discovery is best-effort: unreadable or oversized files are not sessions,
		// and one corrupt file must not prevent other sessions from being found.
		return null;
	}
}
