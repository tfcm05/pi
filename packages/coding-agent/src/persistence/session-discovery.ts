import { existsSync, mkdirSync, readdirSync, statSync, type Stats } from "fs";
import { open, readdir, readFile, stat, type FileHandle } from "fs/promises";
import { basename, join } from "path";
import type { SessionHeader } from "../shared/schema/session-entry.ts";
import { getAgentDir as getDefaultAgentDir, getSessionsDir } from "../utils/storage/config.ts";
import { normalizePath, resolvePath } from "../utils/storage/paths.ts";
import { getDefaultSessionDirPath } from "./session-paths.ts";
import {
	SESSION_HEADER_READ_BUFFER_SIZE,
	SessionLineReader,
	parseSessionEntryLine,
	parseSessionIndex,
	readSessionHeaderForDiscovery,
	sessionIndexPath,
	type SessionIndexEntry,
} from "./session-store.ts";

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

export type SessionListProgress = (
	loaded: number,
	total: number,
	/** Sessions loaded so far, sorted by activity. Present on periodic updates. */
	partialSessions?: readonly SessionInfo[],
) => void;

const MAX_CONCURRENT_SESSION_INFO_LOADS = 10;
const DISCOVERY_BUFFER_SIZE = 64 * 1024;
const LARGE_ROW_BYTES = 4096;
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
	signal?.throwIfAborted();
	return results;
}

export function getDefaultSessionDir(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const sessionDir = getDefaultSessionDirPath(cwd, agentDir);
	if (!existsSync(sessionDir)) mkdirSync(sessionDir, { recursive: true });
	return sessionDir;
}

/** A custom directory may contain sessions from several working directories. */
export function getProjectSessionScope(cwd: string, sessionDir?: string) {
	const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
	const shared = sessionDir !== undefined && dir !== getDefaultSessionDirPath(cwd);
	return { dir, resolvedCwd: shared ? resolvePath(cwd) : undefined };
}

export function getSessionHeaderCwd(header: SessionHeader): string | undefined {
	return typeof header.cwd === "string" ? header.cwd : undefined;
}

export function sessionCwdMatches(cwd: string | undefined, resolvedCwd: string): boolean {
	try {
		return cwd !== undefined && cwd !== "" && resolvePath(cwd) === resolvedCwd;
	} catch {
		// A malformed file URL in one header must not hide its siblings.
		return false;
	}
}

/** Exact local IDs win in directory order. Keep possible prefix matches only for CLI lookups. */
export function findExactSession(
	{ dir, resolvedCwd }: ReturnType<typeof getProjectSessionScope>,
	id: string,
	candidates?: { local: SessionFileCandidate[]; other: SessionFileCandidate[] },
): string | undefined {
	try {
		const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE);
		for (const file of readdirSync(dir)) {
			if (!file.endsWith(".jsonl")) continue;
			const path = join(dir, file);
			const header = readSessionHeaderForDiscovery(path, buffer);
			if (!header) {
				// Only the list reader handles bare CR and headers beyond the synchronous scan limit.
				candidates?.local.push({ path });
				if (resolvedCwd) candidates?.other.push({ path });
				continue;
			}
			if (header.id !== id && (!candidates || !header.id.startsWith(id))) continue;
			if (resolvedCwd && !sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd)) {
				candidates?.other.push({ path });
			} else if (header.id === id) {
				return path;
			} else {
				candidates?.local.push({ path });
			}
		}
	} catch {
		// Directory access is best-effort, as for list().
	}
	return undefined;
}

/** Exported for testing */
export function findMostRecentSession(sessionDir: string, cwd?: string): string | null {
	const resolvedSessionDir = normalizePath(sessionDir);
	const resolvedCwd = cwd ? resolvePath(cwd) : undefined;
	try {
		const files: { path: string; mtime: number }[] = [];
		for (const name of readdirSync(resolvedSessionDir)) {
			if (!name.endsWith(".jsonl")) continue;
			const path = join(resolvedSessionDir, name);
			try {
				const stats = statSync(path);
				if (stats.isFile()) files.push({ path, mtime: stats.mtimeMs });
			} catch {
				// A removed file or broken symlink must not hide its siblings.
			}
		}
		files.sort((a, b) => b.mtime - a.mtime);
		const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE);

		for (const { path } of files) {
			const header = readSessionHeaderForDiscovery(path, buffer);
			if (header && (!resolvedCwd || sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd))) return path;
		}
		return null;
	} catch {
		// Directory access is best-effort.
		return null;
	}
}

/** Only pay for a sidecar after encountering a large row. Dense indexes rarely save work. */
async function readDiscoveryIndex(path: string, file: FileHandle, signal?: AbortSignal): Promise<SessionIndexEntry[]> {
	try {
		const index = sessionIndexPath(path);
		const st = await stat(index);
		if (!st.isFile() || st.size > 2 * 1024 * 1024) return [];
		// The candidate's size and mtime may predate an append. Check the open file itself.
		const stats = await file.stat();
		if (st.size > stats.size / 4) return [];
		const json = await readFile(index, { encoding: "utf8", signal });
		return parseSessionIndex(json, stats)?.entries ?? [];
	} catch {
		signal?.throwIfAborted();
		return [];
	}
}

/**
 * Never seek based on a sidecar. Check actual line boundaries and the writer's exact
 * message envelope before omitting a tool body. Other formats take the ordinary JSON path.
 */
function isIndexedToolOutput(line: Buffer, offset: number, row: SessionIndexEntry | undefined): boolean {
	if (!row || row.offset !== offset || row.length !== line.length) return false;
	const { type, id, parentId, timestamp, role } = row;
	if (type !== "message" || (role !== "toolResult" && role !== "bashExecution")) return false;
	if (typeof id !== "string" || typeof timestamp !== "string") return false;
	if (parentId !== null && typeof parentId !== "string") return false;
	const prefix = JSON.stringify({ type, id, parentId, timestamp, message: { role } }).slice(0, -2) + ",";
	return line.toString("utf8", 0, prefix.length) === prefix && line.toString("latin1", line.length - 2) === "}}";
}

async function buildSessionInfo(
	{ path, stats }: SessionFileCandidate,
	{ signal, resolvedCwd, idPrefix }: { signal?: AbortSignal; resolvedCwd?: string; idPrefix?: string },
): Promise<SessionInfo | null> {
	let file: FileHandle | undefined;
	try {
		stats ??= await stat(path);
		if (!stats.isFile()) return null;
		signal?.throwIfAborted();
		file = await open(path, "r");
		let header: SessionHeader | undefined;
		let name: string | undefined;
		let messageCount = 0;
		let firstMessage = "";
		let lastActivity = 0;
		const messages: string[] = [];
		let index: SessionIndexEntry[] | undefined;
		let row = 0;

		// The file can grow after discovery. Leave room for a short read on small files
		// and add an in-memory LF at EOF for a final unterminated record.
		const size = Math.min(DISCOVERY_BUFFER_SIZE, Math.max(SESSION_HEADER_READ_BUFFER_SIZE, stats.size + 1));
		// Most global ID candidates are rejected on the first line. Grow only for a second read.
		let buffer = Buffer.allocUnsafe(idPrefix ? SESSION_HEADER_READ_BUFFER_SIZE : size);
		const line = new SessionLineReader();
		let offset = 0;
		let bytes = 0;
		while (true) {
			signal?.throwIfAborted();
			const { bytesRead } = await file.read(buffer);
			signal?.throwIfAborted();
			bytes += bytesRead;
			const eof = !bytesRead || (bytesRead < buffer.length && bytes >= stats.size);
			if (eof) buffer[bytesRead] = 10;
			const chunk = buffer.subarray(0, bytesRead + (eof ? 1 : 0));
			// Preserve readline's handling of bare CR as well as LF and CRLF.
			for (let cr = chunk.indexOf(13); cr >= 0; cr = chunk.indexOf(13, cr + 1)) chunk[cr] = 10;
			while (line.next(chunk)) {
				const start = offset;
				offset += line.length + 1;
				if (!line.length) continue;
				const slot = row++;
				if (header && line.length >= LARGE_ROW_BYTES && stats.size >= DISCOVERY_BUFFER_SIZE) {
					index ??= await readDiscoveryIndex(path, file, signal);
					if (isIndexedToolOutput(line.bytes(), start, index[slot])) {
						messageCount++;
						continue;
					}
				}
				const entry = parseSessionEntryLine(line.text());
				if (!entry) continue;
				if (!header) {
					if (entry.type !== "session") return null;
					if (idPrefix && (typeof entry.id !== "string" || !entry.id.startsWith(idPrefix))) return null;
					if (resolvedCwd && !sessionCwdMatches(getSessionHeaderCwd(entry), resolvedCwd)) return null;
					header = entry;
					continue;
				}
				if (entry.type === "session_info") name = entry.name?.trim() || undefined;
				if (entry.type !== "message") continue;
				messageCount++;
				const { message } = entry;
				if ((message.role !== "user" && message.role !== "assistant") || !("content" in message)) continue;
				const time = typeof message.timestamp === "number" ? message.timestamp : new Date(entry.timestamp).getTime();
				if (time > lastActivity) lastActivity = time;
				const { content } = message;
				const text =
					typeof content === "string"
						? content
						: content.filter((block) => block.type === "text").map((block) => block.text).join(" ");
				// ID resolution needs the same validation and activity timestamps, but no search corpus.
				if (!text || idPrefix) continue;
				messages.push(text);
				if (!firstMessage && message.role === "user") firstMessage = text;
			}
			if (eof) break;
			if (buffer.length < size) buffer = Buffer.allocUnsafe(size);
		}
		if (!header) return null;
		const created = new Date(header.timestamp);
		const hasCreationTime = typeof header.timestamp === "string" && !Number.isNaN(created.getTime());
		return {
			path,
			id: header.id,
			cwd: getSessionHeaderCwd(header) ?? "",
			name,
			parentSessionPath: header.parentSession,
			created,
			modified: lastActivity ? new Date(lastActivity) : hasCreationTime ? new Date(created) : stats.mtime,
			messageCount,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: messages.join(" "),
		};
	} catch {
		signal?.throwIfAborted();
		return null;
	} finally {
		await file?.close();
	}
}

export function sortSessionInfos(sessions: SessionInfo[]): SessionInfo[] {
	return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

export function buildSessionInfosWithConcurrency(
	files: SessionFileCandidate[],
	onLoaded: (info: SessionInfo | null, index: number) => void,
	signal?: AbortSignal,
	resolvedCwd?: string,
): Promise<(SessionInfo | null)[]> {
	return mapWithConcurrency(
		files,
		MAX_CONCURRENT_SESSION_INFO_LOADS,
		async (file, index) => {
			const info = await buildSessionInfo(file, { signal, resolvedCwd });
			signal?.throwIfAborted();
			onLoaded(info, index);
			return info;
		},
		signal,
	);
}

function byName(a: SessionFileCandidate, b: SessionFileCandidate): number {
	return basename(b.path).localeCompare(basename(a.path));
}

async function discoverSessionFiles(
	dir: string | undefined,
	signal?: AbortSignal,
	excludeDir?: string,
): Promise<SessionFileCandidate[]> {
	if (dir !== undefined) {
		return (await readdir(dir))
			.filter((file) => file.endsWith(".jsonl"))
			.sort((a, b) => b.localeCompare(a))
			.map((file) => ({ path: join(dir, file) }));
	}

	const root = getSessionsDir();
	const dirs = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory() || d.isSymbolicLink());
	const limit = MAX_CONCURRENT_SESSION_DISCOVERY_LOADS;
	const groups = await mapWithConcurrency(
		dirs,
		limit,
		async ({ name }) => {
			const path = join(root, name);
			if (excludeDir && resolvePath(path) === excludeDir) return [];
			const files = await readdir(path).catch(() => []);
			return files.filter((file) => file.endsWith(".jsonl")).map((file) => join(path, file));
		},
		signal,
	);
	const files = await mapWithConcurrency(
		groups.flat(),
		limit,
		async (path) => ({ path, stats: await stat(path).catch(() => undefined) }),
		signal,
	);
	return files.sort(
		(a, b) => (b.stats?.mtimeMs ?? -Infinity) - (a.stats?.mtimeMs ?? -Infinity) || byName(a, b),
	);
}

/** Preserve list() activity ordering for prefixes and listAll()'s exact-before-prefix fallback. */
export async function resolveSessionId(
	cwd: string,
	id: string,
	sessionDir?: string,
): Promise<{ path: string; otherCwd?: string } | undefined> {
	const scope = getProjectSessionScope(cwd, sessionDir);
	const local: SessionFileCandidate[] = [];
	const foreign: SessionFileCandidate[] = [];
	const exact = findExactSession(scope, id, { local, other: foreign });
	if (exact) return { path: exact };

	const matching = async (files: SessionFileCandidate[], resolvedCwd?: string) => {
		const results = await mapWithConcurrency(files, MAX_CONCURRENT_SESSION_INFO_LOADS, (file) =>
			buildSessionInfo(file, { idPrefix: id, resolvedCwd }),
		);
		return sortSessionInfos(results.filter((info) => info !== null));
	};
	const [match] = await matching(local.sort(byName), scope.resolvedCwd);
	if (match) return { path: match.path };

	// Shared roots already include other projects. Otherwise skip the directory just scanned.
	const files = sessionDir
		? foreign.sort(byName)
		: await discoverSessionFiles(undefined, undefined, scope.dir).catch(() => []);
	const all = await matching(files);
	const other = all.find((info) => info.id === id) ?? all[0];
	return other && { path: other.path, otherCwd: other.cwd };
}

/** A single directory (including custom roots), or all project directories when omitted. */
export async function listSessionsFromDir(
	dir: string | undefined,
	onProgress?: SessionListProgress,
	signal?: AbortSignal,
	resolvedCwd?: string,
): Promise<SessionInfo[]> {
	signal?.throwIfAborted();
	try {
		const files = await discoverSessionFiles(dir, signal);
		const all = dir === undefined;
		const interval = all ? ALL_SESSION_LIST_PUBLISH_INTERVAL : CURRENT_SESSION_LIST_PUBLISH_INTERVAL;
		const partial: SessionInfo[] = [];
		let firstLoaded = false;
		let loaded = 0;
		const results = await buildSessionInfosWithConcurrency(
			files,
			(info, index) => {
				if (!onProgress) return;
				if (info) partial.push(info);
				loaded++;
				// In global scope, wait for the newest candidate before changing the selection.
				const first = all ? index === 0 : loaded === 1;
				firstLoaded ||= first;
				const publish = first || (firstLoaded && (loaded % interval === 0 || loaded === files.length));
				onProgress(loaded, files.length, publish ? sortSessionInfos(partial).slice() : undefined);
			},
			signal,
			resolvedCwd,
		);
		return results.filter((info) => info !== null);
	} catch {
		signal?.throwIfAborted();
		return [];
	}
}

