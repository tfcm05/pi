import {
	type AssistantMessage,
	getCurrentSystemMessage,
	type ImageContent,
	type Message,
	type SystemMessage,
	type TextContent,
	type Usage,
} from "pi-ai";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, statSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { perfProbe } from "../utils/process/perf-probe.ts";
import { APP_NAME } from "../utils/storage/config.ts";
import { normalizePath, resolvePath } from "../utils/storage/paths.ts";
import {
	advanceCacheScanPrev,
	collectCacheMisses,
	detectCacheMissFromPrev,
	type CacheMiss,
	type CacheScanPrev,
	type ModelPriceSource,
} from "../models/observability/cache-stats.ts";
import { addUsageToTotals, createUsageTotals, type UsageTotals } from "../shared/view/usage-totals.ts";
import type { BashExecutionMessage, CustomMessage } from "../shared/schema/messages.ts";
import {
	CURRENT_SESSION_VERSION,
	applySessionSetting,
	assertValidSessionId,
	buildEntryIdsByMessage,
	buildLabelEntries,
	createSessionId,
	generateId,
	migrateToCurrentVersion,
	projectContextEntry,
	projectSessionPath,
	rechainPathWithoutLabels,
	stripColdEntry,
	stripOutsideContext,
	type BranchSummaryEntry,
	type CompactionEntry,
	type ContextEditEntry,
	type CustomEntry,
	type CustomMessageEntry,
	type FileEntry,
	type LabelEntry,
	type ModelChangeEntry,
	type NewSessionOptions,
	type ProjectedSessionEntry,
	type SessionContext,
	type SessionEntry,
	type SessionHeader,
	type SessionInfoEntry,
	type SessionMessageEntry,
	type SessionProjection,
	type SessionTreeNode,
	type ThinkingLevelChangeEntry,
	type UsageEntry,
} from "./session-projection.ts";
import {
	countToolCalls,
	entryLocation,
	indexEntryFromFileEntry,
	loadEntriesFromFile,
	loadWorkingSetFromFile,
	readEntriesAtLocations,
	rescanSessionFile,
	sealSessionIndex,
	type EntryFileLocation,
	type SessionIndexEntry,
	type SessionIndexPrefix,
	type WorkingSetLoadResult,
} from "./session-store.ts";
import {
	findExactSession,
	findMostRecentSession,
	getDefaultSessionDir,
	getProjectSessionScope,
	getSessionHeaderCwd,
	listSessionsFromDir,
	sortSessionInfos,
	type SessionInfo,
	type SessionListProgress,
} from "./session-discovery.ts";
import { getDefaultSessionDirPath } from "./session-paths.ts";
import { entriesForHydration, resolveSessionPath, selectContextEntries } from "./session-context-entries.ts";

// Stable public surface: re-export projection/persistence free functions and types.
export {
	applyWorkingSetHydrate,
	assertValidSessionId,
	buildContextEntries,
	buildSessionContext,
	buildSessionProjection,
	CURRENT_SESSION_VERSION,
	findMostRecentSession,
	getDefaultSessionDir,
	getLatestCompactionEntry,
	loadEntriesFromFile,
	loadIndexedEntriesFromFile,
	loadWorkingSetFromFile,
	migrateSessionEntries,
	parseSessionEntries,
	readEntryAtLocation,
	sessionEntryToContextMessages,
	sessionIndexPath,
	stripColdEntry,
	type BranchSummaryEntry,
	type CompactionEntry,
	type ContextEditEntry,
	type ContextEditableContent,
	type CustomEntry,
	type CustomMessageEntry,
	type EntryFileLocation,
	type FileEntry,
	type IndexedFileEntry,
	type LabelEntry,
	type ModelChangeEntry,
	type NewSessionOptions,
	type ProjectedSessionEntry,
	type SessionContext,
	type SessionEntry,
	type SessionEntryBase,
	type SessionHeader,
	type SessionIndexEntry,
	type SessionInfo,
	type SessionInfoEntry,
	type SessionListProgress,
	type SessionMessageEntry,
	type SessionProjection,
	type SessionTreeNode,
	type ThinkingLevelChangeEntry,
	type UsageEntry,
	type WorkingSetLoadResult,
} from "./session-projection.ts";

export type ReadonlySessionManager = Pick<
	SessionManager,
	| "getCwd"
	| "getSessionDir"
	| "getSessionId"
	| "getSessionFile"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "getLabel"
	| "getBranch"
	| "buildContextEntries"
	| "buildSessionProjection"
	| "getHeader"
	| "getEntries"
	| "getTree"
	| "getSessionName"
>;

/** Once exposed to a caller, arrays must be copied before the next append. */
interface CachedView<T> {
	leafId: string | null;
	byIdSize: number;
	value: T;
	shared: boolean;
}

interface ProjectionCache extends CachedView<SessionProjection> {
	messageCount: number;
	hasEdits?: boolean;
	/** Undefined until inspected; null until a reply reports usage after a cut. */
	contextTokens?: number | null;
}

/** Whole-file totals, independent of the selected branch. */
interface DerivedStats {
	footer: { usageTotals: UsageTotals; latestCacheHitRate: number | undefined };
	cacheScanPrev: CacheScanPrev;
	cacheScanEntryId?: string;
	counts: { userMessages: number; assistantMessages: number; toolCalls: number; toolResults: number; totalMessages: number };
	/** Older index rows have usage but lack call counts and request identity. */
	legacyAssistants?: Set<string>;
}

/** Setup alone stays in memory. Persist the first prompt even if the assistant never replies. */
function startsConversation(entry: SessionEntry): boolean {
	return entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant");
}

/** Internal structural reads. A borrowed path may contain cold stubs; never expose it to extensions. */
export let getResidentBranch: (manager: Pick<ReadonlySessionManager, "getBranch">, fromId?: string) => SessionEntry[];
export let getResidentEntries: (manager: SessionManager) => SessionEntry[];
export let getSessionCompactionCount: (manager: SessionManager) => number;
export let restoreBranchSystems: (manager: SessionManager) => SystemMessage[] | undefined;
/** Keep a selection visible to history readers without opening its bodies now. */
export let deferSessionHistory: (manager: SessionManager, entries: SessionEntry[], from?: number, end?: number) => void;
export let hydrateSessionEntries: (manager: SessionManager, entries: SessionEntry[]) => SessionEntry[];
export let hydrateSessionMessages: (
	manager: SessionManager,
	role: "user" | "assistant",
	restoredPath?: SessionEntry[],
) => void;
/** Internal query, not a new field on the projection exposed to extensions. */
export let hasProjectedContextEdits: (manager: SessionManager, projection: SessionProjection) => boolean;
export let getProjectedContextTokens: (
	manager: SessionManager,
	estimate: (projection: SessionProjection, branch: SessionEntry[], messageCount: number) => number | null,
) => number | null;
export let getSessionMessageCounts: (manager: SessionManager) => Readonly<DerivedStats["counts"]>;

export class SessionManager {
	private sessionId: string = "";
	private sessionFile: string | undefined;
	private sessionDir: string;
	private cwd: string;
	private persist: boolean;
	/** JSONL has appends that are not in the sidecar seal yet. */
	private sessionIndexDirty = false;
	private sessionIndexPrefix: SessionIndexPrefix | undefined;
	private fileEntries: FileEntry[] = [];
	/** Latest session_info display name. Empty means the title is cleared. */
	private sessionName: string | undefined;
	private byId: Map<string, SessionEntry> = new Map();
	private labelsById: Map<string, string> = new Map();
	private labelTimestampsById: Map<string, string> = new Map();
	private leafId: string | null = null;
	/** Byte ranges including the header. Null for in-memory sessions and before the first write. */
	private entryLocations: Map<string, EntryFileLocation> | null = null;
	/** Entry ids currently held as cold stubs (heavy payloads stripped). */
	private coldIds: Set<string> = new Set();
	/** History visible to extensions after tool restoration or recall, not yet read from disk. */
	private deferredHistory?: Set<string>;
	/** After another cut, public reads see stripped JSONL metadata rather than index placeholders. */
	private deferredMetadata?: Set<string>;
	private compactionCount = 0;
	/** After a cold hydrate miss we rebuild locations from JSONL at most once per open. */
	private entryLocationsRepaired = false;
	private projectionCache: ProjectionCache | null = null;
	/** Live message → entry id, memoized alongside the projection (see buildEntryIdsByMessage). */
	private entryIdsByMessageCache: Map<object, string> | null = null;
	/** Memoized root→leaf path for the current leaf (see getBranch). */
	private branchCache: CachedView<SessionEntry[]> | null = null;

	/** Cold stubs and their file locations retain the statistics needed by the footer and /session. */
	private derivedStats: DerivedStats | null = null;
	/** Prompt-cache misses, rebuilt on demand; dropped with the derived stats. */
	private cacheMissSnapshot: ReturnType<typeof collectCacheMisses> | null = null;

	/** Drop the memoized projection. Safe to call unconditionally. */
	private invalidateProjection(): void {
		this.projectionCache = null;
		this.entryIdsByMessageCache = null;
		this.branchCache = null;
	}

	/** Entry set or usage changed: footer/cache-scan stats and cache misses rebuild on next read. */
	private invalidateDerivedStats(): void {
		this.derivedStats = null;
		this.cacheMissSnapshot = null;
	}

	private addToDerivedStats(stats: DerivedStats, entry: SessionEntry): void {
		const { counts, footer } = stats;
		const prev = advanceCacheScanPrev(stats.cacheScanPrev, entry);
		if (prev !== stats.cacheScanPrev) {
			stats.cacheScanPrev = prev;
			stats.cacheScanEntryId = prev ? entry.id : undefined;
		}
		if (entry.type === "message") {
			counts.totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				counts.userMessages++;
			} else if (message.role === "toolResult") {
				counts.toolResults++;
				if (message.usage) addUsageToTotals(footer.usageTotals, message.usage);
			} else if (message.role === "assistant") {
				counts.assistantMessages++;
				if (!("model" in message) && this.coldIds.has(entry.id)) (stats.legacyAssistants ??= new Set()).add(entry.id);
				else counts.toolCalls += this.entryLocations?.get(entry.id)?.toolCalls ?? countToolCalls(message);
				const { usage } = message;
				addUsageToTotals(footer.usageTotals, usage);
				const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
				footer.latestCacheHitRate = prompt > 0 ? (usage.cacheRead / prompt) * 100 : undefined;
			}
		} else if ((entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			addUsageToTotals(footer.usageTotals, entry.usage);
		}
	}

	private computeDerivedStats(): DerivedStats {
		const stats: DerivedStats = {
			footer: { usageTotals: createUsageTotals(), latestCacheHitRate: undefined },
			cacheScanPrev: undefined,
			counts: { userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0 },
		};
		for (const entry of this.fileEntries) {
			if (entry.type !== "session") this.addToDerivedStats(stats, entry);
		}
		return stats;
	}

	private currentDerivedStats(complete = false): DerivedStats {
		const stats = (this.derivedStats ??= this.computeDerivedStats());
		if (complete && stats.legacyAssistants?.size) this.hydrateColdEntries(stats.legacyAssistants);
		return stats;
	}

	/** Structural edits invalidate both views. Ordinary appends advance whichever views are cached. */
	private noteAppend(entry: SessionEntry, previousLeafId: string | null): void {
		if (entry.type === "context_edit" || entry.type === "compaction") {
			this.invalidateProjection();
			this.invalidateDerivedStats();
			return;
		}

		if (this.derivedStats) this.addToDerivedStats(this.derivedStats, entry);
		// Only a new reply can add a miss. Other entries only affect the next request's baseline.
		if (entry.type === "message" && entry.message.role === "assistant") this.cacheMissSnapshot = null;
		if (entry.parentId !== previousLeafId) {
			this.invalidateProjection();
			return;
		}
		this.extendProjectionAppend(entry, previousLeafId);
		this.noteBranchCacheAppend(entry, previousLeafId);
	}

	private extendProjectionAppend(entry: SessionEntry, previousLeafId: string | null): void {
		const cache = this.projectionCache;
		if (!cache) return;
		const previous = cache.value;
		// Callers can append a streaming tail to the handed-out messages. Never persist it in the cache.
		if (
			cache.leafId !== previousLeafId ||
			cache.byIdSize !== this.byId.size - 1 ||
			previous.messages.length !== cache.messageCount
		) {
			this.invalidateProjection();
			return;
		}

		perfProbe.projectionNoteAppends++;
		const messages = projectContextEntry(entry, undefined);
		const projected: ProjectedSessionEntry = { sourceEntry: entry, messages };
		if (cache.shared) {
			cache.value = {
				...previous,
				entries: previous.entries.concat(projected),
				messages: previous.messages.concat(messages),
			};
			cache.shared = false;
		} else {
			previous.entries.push(projected);
			for (const message of messages) previous.messages.push(message);
		}
		applySessionSetting(cache.value, entry);
		if (messages.length) cache.contextTokens = undefined;
		cache.messageCount = cache.value.messages.length;
		cache.leafId = this.leafId;
		cache.byIdSize = this.byId.size;
		for (const message of messages) this.entryIdsByMessageCache?.set(message, entry.id);
	}

	private noteBranchCacheAppend(entry: SessionEntry, previousLeafId: string | null): void {
		const cache = this.branchCache;
		if (!cache || cache.leafId !== previousLeafId || cache.byIdSize !== this.byId.size - 1) {
			this.branchCache = null;
			return;
		}
		if (cache.shared) cache.value = cache.value.concat(entry);
		else cache.value.push(entry);
		cache.shared = false;
		cache.leafId = this.leafId;
		cache.byIdSize = this.byId.size;
	}

	private constructor(cwd: string, sessionDir: string, persist: boolean) {
		this.cwd = resolvePath(cwd);
		this.sessionDir = normalizePath(sessionDir);
		this.persist = persist;
		if (persist && this.sessionDir && !existsSync(this.sessionDir)) mkdirSync(this.sessionDir, { recursive: true });
	}

	/** Switch to a different session file (used for resume and branching). */
	setSessionFile(sessionFile: string): void {
		this.flushSessionIndex();
		const path = resolvePath(sessionFile);
		this._setSessionFile(path, loadWorkingSetFromFile(path));
	}

	private _setSessionFile(path: string, loaded: WorkingSetLoadResult): void {
		// Validate before redirecting future appends. An explicit missing path stays lazy.
		if (!loaded.entries.length) {
			const file = statSync(path, { throwIfNoEntry: false });
			if (file?.size) throw new Error(`Session file is not a valid ${APP_NAME} session: ${path}`);
			this.newSession();
			this.sessionFile = path;
			if (file) this._rewriteFile("w");
			return;
		}
		this.sessionFile = path;
		this._loadEntries(loaded);
	}

	newSession(options?: NewSessionOptions): string | undefined {
		this.flushSessionIndex();
		if (options?.id !== undefined) {
			assertValidSessionId(options.id);
		}
		this.sessionId = options?.id ?? createSessionId();
		const timestamp = new Date().toISOString();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: options?.parentSession,
		};
		this.fileEntries = [header];
		this._buildIndex();

		if (this.persist) {
			const fileTimestamp = timestamp.replace(/[:.]/g, "-");
			this.sessionFile = join(this.getSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);
		}
		return this.sessionFile;
	}

	private _loadEntries(source: WorkingSetLoadResult | FileEntry[], options?: NewSessionOptions): void {
		const entries = Array.isArray(source) ? source : source.entries;
		const header = entries.find((entry) => entry.type === "session");
		if (!header) {
			this.newSession(options);
			this.fileEntries = this.fileEntries.concat(entries);
			this._buildIndex();
			return;
		}

		this.fileEntries = entries;
		this.sessionId = header.id;
		const migrated = migrateToCurrentVersion(entries);
		this._buildIndex();
		if (migrated) {
			// Migration needs full bodies; the old byte offsets are no longer valid.
			this._rewriteFile("w");
		} else if (!Array.isArray(source)) {
			this.entryLocations = source.locations;
			if (source.coldIds) this.coldIds = source.coldIds;
			else this._releaseOutsideWorkingSet();
		}
	}

	private _buildIndex(): void {
		this.invalidateProjection();
		this.invalidateDerivedStats();
		this.entryLocations = null;
		this.sessionIndexDirty = false;
		this.sessionIndexPrefix = undefined;
		this.entryLocationsRepaired = false;
		this.coldIds.clear();
		this.deferredHistory = undefined;
		this.deferredMetadata = undefined;
		this.compactionCount = 0;
		this.sessionName = undefined;
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.leafId = null;
		let linear = true;
		for (const entry of this.fileEntries) {
			if (entry.type === "session") continue;
			if (entry.parentId !== this.leafId || !entry.id) linear = false;
			this.indexEntry(entry);
		}
		// File order is already root to leaf. Avoid a second map walk and cycle set on open.
		if (linear && this.byId.size && this.byId.size === this.fileEntries.length - 1) {
			this.branchCache = {
				leafId: this.leafId,
				byIdSize: this.byId.size,
				value: getResidentEntries(this),
				shared: false,
			};
		}
	}

	private indexEntry(entry: SessionEntry): void {
		this.byId.set(entry.id, entry);
		this.leafId = entry.id;
		if (entry.type === "session_info") {
			this.sessionName = entry.name?.trim() || undefined;
		} else if (entry.type === "compaction") {
			this.compactionCount++;
		} else if (entry.type === "label") {
			if (entry.label) {
				this.labelsById.set(entry.targetId, entry.label);
				this.labelTimestampsById.set(entry.targetId, entry.timestamp);
			} else {
				this.labelsById.delete(entry.targetId);
				this.labelTimestampsById.delete(entry.targetId);
			}
		}
	}

	/** First write, branch, fork or migration. Never buffer the entire transcript as a string. */
	private _rewriteFile(flag: "w" | "wx" = "wx"): void {
		if (!this.persist || !this.sessionFile) return;
		if (this.coldIds.size) throw new Error("Cannot write a session with missing entry bodies");
		const locations = new Map<string, EntryFileLocation>();
		let offset = 0;
		let batch = "";
		let fd: number | undefined;
		try {
			for (const entry of this.fileEntries) {
				const json = JSON.stringify(entry);
				const length = Buffer.byteLength(json, "utf8");
				locations.set(entry.id, entryLocation(entry, offset, length));
				offset += length + 1;
				batch += `${json}\n`;
				if (batch.length >= 64 * 1024) {
					fd ??= openSync(this.sessionFile, flag);
					writeFileSync(fd, batch);
					batch = "";
				}
			}
			if (batch) writeFileSync(fd ?? this.sessionFile, batch, { flag });
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
		this.entryLocations = locations;
		this.sessionIndexDirty = true;
		this.flushSessionIndex();
	}

	/** Best effort: JSONL is authoritative, even when another writer has appended to it. */
	flushSessionIndex(): void {
		if (!this.sessionIndexDirty || !this.sessionFile || !this.entryLocations) return;
		const records: SessionIndexEntry[] = [];
		const prefix = this.sessionIndexPrefix;
		let offset = prefix?.end ?? 0;
		for (let i = prefix?.count ?? 0; i < this.fileEntries.length; i++) {
			const entry = this.fileEntries[i];
			const loc = this.entryLocations.get(entry.id);
			if (!loc || loc.offset !== offset) {
				this._repairEntryLocationsFromJsonl();
				return;
			}
			records.push(indexEntryFromFileEntry(entry, offset, loc.length, loc.toolCalls));
			offset += loc.length + 1;
		}
		try {
			this.sessionIndexPrefix = sealSessionIndex(this.sessionFile, records, prefix);
			this.sessionIndexDirty = false;
		} catch {
			// Retry on the next flush. An old seal cannot validate a grown JSONL.
		}
	}

	isPersisted(): boolean {
		return this.persist;
	}

	getCwd(): string {
		return this.cwd;
	}

	getSessionDir(): string {
		return this.sessionDir;
	}

	usesDefaultSessionDir(): boolean {
		return this.sessionDir === getDefaultSessionDirPath(this.cwd);
	}

	getSessionId(): string {
		return this.sessionId;
	}

	getSessionFile(): string | undefined {
		return this.sessionFile;
	}

	_persist(entry: SessionEntry): void {
		if (!this.persist || !this.sessionFile) return;
		if (!this.entryLocations) {
			if (startsConversation(entry)) this._rewriteFile();
			return;
		}

		const json = JSON.stringify(entry);
		// A second manager can append between turns. Do not infer the offset from our last entry.
		const offset = statSync(this.sessionFile).size;
		appendFileSync(this.sessionFile, `${json}\n`);
		this.entryLocations.set(entry.id, entryLocation(entry, offset, Buffer.byteLength(json)));
		this.sessionIndexDirty = true;
	}

	private _appendEntry(entry: SessionEntry): void {
		this.fileEntries.push(entry);
		try {
			this._persist(entry);
		} catch (error) {
			this.fileEntries.pop();
			throw error;
		}
		const previousLeafId = this.leafId;
		this.indexEntry(entry);
		this.noteAppend(entry, previousLeafId);
	}

	/** Append a message as child of current leaf, then advance leaf. Returns entry id.
	 * Does not allow writing CompactionSummaryMessage and BranchSummaryMessage directly.
	 * Reason: we want these to be top-level entries in the session, not message session entries,
	 * so it is easier to find them.
	 * These need to be appended via appendCompaction() and appendBranchSummary() methods.
	 */
	appendMessage(message: Message | CustomMessage | BashExecutionMessage): string {
		const entry: SessionMessageEntry = {
			type: "message",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			message,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
	appendThinkingLevelChange(thinkingLevel: string): string {
		const entry: ThinkingLevelChangeEntry = {
			type: "thinking_level_change",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			thinkingLevel,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a model change as child of current leaf, then advance leaf. Returns entry id. */
	appendModelChange(provider: string, modelId: string): string {
		const entry: ModelChangeEntry = {
			type: "model_change",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			provider,
			modelId,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append model-attributed usage that does not participate in LLM context. Returns the appended entry. */
	appendUsage(kind: string, provider: string, model: string, usage: Usage, note?: string): UsageEntry {
		const entry: UsageEntry = {
			type: "usage",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			kind,
			provider,
			model,
			usage,
			...(note ? { note } : {}),
		};
		this._appendEntry(entry);
		return entry;
	}

	/** Append a compaction summary as child of current leaf, then advance leaf. Returns entry id. */
	appendCompaction<T = unknown>(
		summary: string,
		firstKeptEntryId: string | null,
		tokensBefore: number,
		details?: T,
		fromHook?: boolean,
		usage?: Usage,
	): string {
		const timestamp = new Date().toISOString();
		const systemMessage = getCurrentSystemMessage(this.buildSessionProjection().messages);
		const id = generateId(this.byId);
		const entry: CompactionEntry<T> = {
			type: "compaction",
			id,
			parentId: this.leafId,
			timestamp,
			summary,
			firstKeptEntryId: firstKeptEntryId ?? id,
			tokensBefore,
			details,
			usage,
			fromHook,
			...(systemMessage ? { systemMessage: { ...systemMessage, timestamp: new Date(timestamp).getTime() } } : {}),
		};
		this._appendEntry(entry);
		this._releaseOutsideWorkingSet();
		return entry.id;
	}

	/** Append a custom entry (for extensions) as child of current leaf, then advance leaf. Returns entry id. */
	appendCustomEntry(customType: string, data?: unknown): string {
		const entry: CustomEntry = {
			type: "custom",
			customType,
			data,
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a session info entry (e.g., display name). Returns entry id. */
	appendSessionInfo(name: string): string {
		const sanitizedName = name.replace(/[\r\n]+/g, " ").trim();
		const entry: SessionInfoEntry = {
			type: "session_info",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			name: sanitizedName,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Get the current session name from the latest session_info entry, if any. */
	getSessionName(): string | undefined {
		return this.sessionName;
	}

	/**
	 * Append a custom message entry (for extensions) that participates in LLM context.
	 * @param customType Extension identifier for filtering on reload
	 * @param content Message content (string or TextContent/ImageContent array)
	 * @param display Whether to show in TUI (true = styled display, false = hidden)
	 * @param details Optional extension-specific metadata (not sent to LLM)
	 * @returns Entry id
	 */
	appendCustomMessageEntry<T = unknown>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: T,
	): string {
		const entry: CustomMessageEntry<T> = {
			type: "custom_message",
			customType,
			content,
			display,
			details,
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a branch-local edit to an earlier model-visible entry. */
	appendContextEdit(targetId: string, replacement: ContextEditEntry["replacement"]): string {
		if (
			replacement !== null &&
			(typeof replacement !== "object" ||
				!("content" in replacement) ||
				(typeof replacement.content !== "string" && !Array.isArray(replacement.content)))
		) {
			throw new Error("Context edit replacement must be null or contain string/array content");
		}
		const target = this.byId.get(targetId);
		if (!target) throw new Error(`Entry ${targetId} not found`);
		if (!this.currentBranch().value.some((entry) => entry.id === targetId)) {
			throw new Error(`Entry ${targetId} is not on the active branch`);
		}
		const editable =
			target.type === "custom_message" ||
			(target.type === "message" &&
				(target.message.role === "user" ||
					target.message.role === "assistant" ||
					target.message.role === "toolResult"));
		if (!editable) throw new Error(`Entry ${targetId} does not contribute editable model content`);
		const targetRole = target.type === "message" ? target.message.role : "custom";
		const normalizedReplacement =
			replacement !== null &&
			(targetRole === "assistant" || targetRole === "toolResult") &&
			typeof replacement.content === "string"
				? { content: [{ type: "text" as const, text: replacement.content }] }
				: replacement;
		const entry: ContextEditEntry = {
			type: "context_edit",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			replacement: normalizedReplacement,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	// =========================================================================
	// Working Set Hydrate
	// =========================================================================

	/** True when every entry is fully resident in memory (no cold stubs). */
	isFullyHydrated(): boolean {
		return this.coldIds.size === 0;
	}

	/** Ids currently held as cold stubs (testing / diagnostics). */
	getColdEntryIds(): ReadonlySet<string> {
		return this.coldIds;
	}

	/**
	 * Re-read one cold stub from disk into a full entry.
	 * No-op when already hydrated or no session file.
	 */
	hydrateEntry(id: string): SessionEntry | undefined {
		if (this.coldIds.has(id)) this.hydrateColdEntries(new Set([id]));
		return this.byId.get(id);
	}

	/** Recover missing or stale locations from the authoritative JSONL and reseal the index. */
	private _repairEntryLocationsFromJsonl(): boolean {
		if (!this.sessionFile || !this.persist) return false;
		try {
			this.sessionIndexPrefix = undefined;
			const { locations } = rescanSessionFile(this.sessionFile);
			if (!locations.size) return false;
			this.entryLocations = locations;
			this.sessionIndexDirty = false;
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Ensure the full transcript is resident (fork, tree, export, rewrite).
	 * Model context does not need this — buildContextEntries already uses the working set.
	 */
	hydrateAll(_reason?: string): void {
		this.hydrateColdEntries(this.coldIds);
	}

	static {
		getSessionMessageCounts = (manager) => manager.currentDerivedStats(true).counts;
		getProjectedContextTokens = (manager, estimate) => {
			const cache = manager.currentProjection();
			// A temporary streaming tail is not part of the persisted projection.
			const finalized = cache.value.messages.length === cache.messageCount;
			if (finalized && cache.contextTokens !== undefined) return cache.contextTokens;
			const tokens = estimate(cache.value, manager.currentBranch().value, cache.messageCount);
			if (finalized) cache.contextTokens = tokens;
			return tokens;
		};
		// Ordinary appends carry the flag forward. Edits, compaction and branch moves drop the entire view.
		hasProjectedContextEdits = (manager, projection) => {
			const cache = manager.projectionCache;
			if (cache?.value === projection && cache.hasEdits !== undefined) return cache.hasEdits;
			const hasEdits = projection.entries.some((entry) => entry.sourceEntry.type === "context_edit");
			if (cache?.value === projection) cache.hasEdits = hasEdits;
			return hasEdits;
		};
		getSessionCompactionCount = (manager) => manager.compactionCount;
		getResidentBranch = (manager, fromId) => {
			if (!(manager instanceof SessionManager)) return manager.getBranch(fromId);
			return fromId === undefined ? manager.currentBranch().value : resolveSessionPath(fromId, manager.byId);
		};
		getResidentEntries = (manager) => {
			const entries = manager.fileEntries;
			// One leading header and one unique id per entry: copy the suffix without filtering it.
			if (entries.length === manager.byId.size + 1 && entries[0].type === "session") {
				return entries.slice(1) as SessionEntry[];
			}
			return entries.filter((e): e is SessionEntry => e.type !== "session");
		};
		restoreBranchSystems = (manager) => {
			const path = manager.currentBranch().value;
			manager.deferHistory(path);
			const systems = path.filter((entry) => entry.type === "message" && entry.message.role === "system");
			// The index identifies candidates, not tool declarations. A missing delta must not clear the defaults.
			const messages: SystemMessage[] = [];
			for (const row of hydrateSessionEntries(manager, systems)) {
				if (manager.coldIds.has(row.id) || row.type !== "message" || row.message.role !== "system") return;
				messages.push(row.message);
			}
			return messages;
		};
		deferSessionHistory = (manager, entries, from, end) => manager.deferHistory(entries, from, end);
		hydrateSessionEntries = (manager, entries) => manager.hydratePath(entries, manager.coldIds);
		hydrateSessionMessages = (manager, role, restoredPath) => {
			if (!manager.coldIds.size) return;
			const needed = new Set<string>();
			const candidates = restoredPath ? manager.deferHistory(restoredPath) : manager.coldIds;
			for (const id of candidates) {
				const entry = manager.byId.get(id);
				if (entry?.type === "message" && entry.message.role === role) needed.add(id);
			}
			manager.hydrateColdEntries(needed);
		};
	}

	/** Preserve earlier selections across navigation. A full selection subsumes every earlier one. */
	private deferHistory(path: SessionEntry[], from = 0, end = path.length): Set<string> {
		const cold = this.coldIds;
		if (!cold.size || this.deferredHistory === cold) return cold;
		from = Math.max(0, Math.trunc(from));
		end = Math.min(path.length, Math.trunc(end));
		if (from === 0 && end === path.length && path.length === this.byId.size) this.deferredHistory = cold;
		const ids = (this.deferredHistory ??= new Set());
		for (let i = from; i < end && ids.size < cold.size; i++) {
			const { id } = path[i];
			if (cold.has(id)) ids.add(id);
		}
		if (ids.size === cold.size) this.deferredHistory = cold;
		// A caller may already hold a branch array containing stubs for this selection.
		if (ids.size && this.branchCache?.shared) this.branchCache = null;
		return this.deferredHistory;
	}

	/** Hydrate only selected rows. Never patch an array retained by a previous caller. */
	private hydratePath(entries: SessionEntry[], pool: Set<string>): SessionEntry[] {
		if (!pool.size || !entries.length) return entries;
		const before = pool.size;
		const current = this.branchCache?.value === entries;
		let needed = pool;
		if (entries.length !== this.byId.size) {
			needed = new Set();
			for (const entry of entries) if (pool.has(entry.id)) needed.add(entry.id);
		}
		this.hydrateColdEntries(needed, pool === this.deferredMetadata);
		if (pool.size === before) return entries;
		return current ? this.currentBranch().value : entries.map((entry) => this.byId.get(entry.id)!);
	}

	/** Consume a set of cold IDs, leaving only failures. hydrateAll passes coldIds itself. */
	private hydrateColdEntries(ids: Set<string>, metadataOnly = false): void {
		if (!ids.size || !this.sessionFile || !this.entryLocations) return;
		const count = ids.size;
		const slots: number[] = [];
		const ranges: EntryFileLocation[] = [];
		// Single lookups can find the stub by identity. Batches walk the file in order just once.
		const [first] = ids;
		const start = count === 1 ? this.fileEntries.indexOf(this.byId.get(first)!) : 0;
		for (let i = start; i >= 0 && i < this.fileEntries.length; i++) {
			const entry = this.fileEntries[i];
			if (entry.type === "session" || !ids.has(entry.id)) continue;
			const location = this.entryLocations.get(entry.id);
			if (!location) continue;
			slots.push(i);
			ranges.push(location);
			if (slots.length === count) break;
		}
		const rows = readEntriesAtLocations(this.sessionFile, ranges);
		for (let i = 0; i < slots.length; i++) {
			const slot = slots[i];
			const entry = rows[i];
			// Never install another row's payload under a stale index offset.
			const stub = this.fileEntries[slot];
			if (!entry || entry.type === "session" || entry.id !== stub.id) continue;
			const resident = metadataOnly ? stripColdEntry(entry) : entry;
			// Cold bodies are outside the projection. A repaired location or changed path is not safe to reuse.
			if (
				this.entryLocationsRepaired || stub.type !== entry.type || stub.parentId !== entry.parentId ||
				(stub.type === "message" && entry.type === "message" && stub.message.role !== entry.message.role)
			) {
				this.invalidateProjection();
			} else if (this.branchCache) {
				const { value, shared } = this.branchCache;
				if (!shared && value[slot - 1] === stub) value[slot - 1] = resident;
				else this.branchCache = null;
			}
			this.fileEntries[slot] = resident;
			this.byId.set(entry.id, resident);
			if (!metadataOnly) this.coldIds.delete(entry.id);
			if (this.deferredHistory !== this.coldIds) this.deferredHistory?.delete(entry.id);
			this.deferredMetadata?.delete(entry.id);
			if (entry.type === "message" && entry.message.role === "assistant") {
				// Misses are keyed by message identity. Reconcile indexed counts against the actual body.
				this.cacheMissSnapshot = null;
				const location = ranges[i];
				const calls = countToolCalls(entry.message);
				const stats = this.derivedStats;
				if (stats) {
					const previous = stats.legacyAssistants?.delete(entry.id) ? 0 : (location.toolCalls ?? 0);
					stats.counts.toolCalls += calls - previous;
					if (stats.cacheScanEntryId === entry.id) {
						stats.cacheScanPrev = advanceCacheScanPrev(stats.cacheScanPrev, entry);
					}
				}
				// A saved prefix may still contain an unknown or stale count. Upgrade on the next write.
				if (location.toolCalls !== calls) this.sessionIndexPrefix = undefined;
				location.toolCalls = calls;
			}
			if (ids !== this.coldIds) ids.delete(entry.id);
		}
		if (!ids.size) return;

		// A sealed index can still have bad offsets. Rescan once and retry only the misses as a batch.
		if (!this.entryLocationsRepaired) {
			this.entryLocationsRepaired = true;
			if (this._repairEntryLocationsFromJsonl()) return this.hydrateColdEntries(ids, metadataOnly);
		}
		for (const id of ids) this.entryLocations.delete(id);
	}

	/**
	 * After compaction: drop heavy payloads that fell outside the new working set,
	 * but only when an on-disk location exists so scroll/fork can rehydrate.
	 */
	private _releaseOutsideWorkingSet(): void {
		const locations = this.entryLocations;
		if (!locations?.size) return;
		const context = selectContextEntries(this.currentBranch().value);
		// A later cut can bring previously compacted rows back into the prompt.
		if (this.coldIds.size) hydrateSessionEntries(this, context);
		if (this.deferredHistory?.size) {
			// Do not read the old branch just to strip it, or alias coldIds as the cut adds new rows.
			const pending = (this.deferredMetadata ??= new Set());
			for (const id of this.deferredHistory) pending.add(id);
		}
		this.deferredHistory = undefined;
		if (context.length === this.byId.size) return;
		stripOutsideContext(this.fileEntries, this.byId, context, this.coldIds, (id) => locations.has(id));
		this.invalidateProjection();
	}

	// =========================================================================
	// Tree Traversal
	// =========================================================================

	getLeafId(): string | null {
		return this.leafId;
	}

	getLeafEntry(): SessionEntry | undefined {
		return this.leafId ? this.byId.get(this.leafId) : undefined;
	}

	getEntry(id: string): SessionEntry | undefined {
		if (this.coldIds.has(id)) return this.hydrateEntry(id);
		return this.byId.get(id);
	}

	/**
	 * Resolve a live message object to the id of the persisted entry that owns it.
	 *
	 * O(1) against the memoized projection view (see buildEntryIdsByMessage). Returns
	 * undefined for messages not in the persisted projection — i.e. the streaming tail
	 * that has not reached appendMessage yet — which callers already treat as "not
	 * persisted".
	 */
	getEntryIdByMessage(message: object): string | undefined {
		if (!this.entryIdsByMessageCache) {
			this.entryIdsByMessageCache = buildEntryIdsByMessage(this.buildSessionProjection());
		}
		return this.entryIdsByMessageCache.get(message);
	}
	/**
	 * Get all direct children of an entry.
	 */
	getChildren(parentId: string): SessionEntry[] {
		const children: SessionEntry[] = [];
		for (const entry of this.byId.values()) {
			if (entry.parentId === parentId) {
				children.push(entry);
			}
		}
		return this.readHistory(children);
	}

	private readHistory(entries: SessionEntry[]): SessionEntry[] {
		// Restoring a branch again takes precedence over a previous cut. Full reads consume both sets.
		if (this.deferredHistory?.size) entries = this.hydratePath(entries, this.deferredHistory);
		if (this.deferredMetadata?.size) entries = this.hydratePath(entries, this.deferredMetadata);
		return entries;
	}

	/**
	 * Get the label for an entry, if any.
	 */
	getLabel(id: string): string | undefined {
		return this.labelsById.get(id);
	}

	/**
	 * Set or clear a label on an entry.
	 * Labels are user-defined markers for bookmarking/navigation.
	 * Pass undefined or empty string to clear the label.
	 */
	appendLabelChange(targetId: string, label: string | undefined): string {
		if (!this.byId.has(targetId)) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const entry: LabelEntry = {
			type: "label",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			label,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/**
	 * Walk from entry to root, returning all entries in path order (root first).
	 * Includes all entry types (messages, compaction, model changes, etc.).
	 * Use buildSessionContext() to get the resolved messages for the LLM.
	 *
	 * The no-arg form memoizes the path per leaf; treat the returned array as read-only
	 * (same contract as buildSessionProjection()). Pass fromId to walk an arbitrary path
	 * without caching.
	 */
	getBranch(fromId?: string): SessionEntry[] {
		if (fromId === undefined && this.branchCache?.shared) return this.branchCache.value;
		const entries = this.readHistory(getResidentBranch(this, fromId));
		if (fromId === undefined) this.currentBranch().shared = true;
		return entries;
	}

	private currentBranch(): CachedView<SessionEntry[]> {
		return (this.branchCache ??= {
			leafId: this.leafId,
			byIdSize: this.byId.size,
			value: resolveSessionPath(this.leafId, this.byId),
			shared: false,
		});
	}

	/**
	 * Build the active, compaction-aware entry list for context/rendering.
	 * Uses tree traversal from current leaf.
	 */
	buildContextEntries(): SessionEntry[] {
		const path = this.currentBranch().value;
		const context = selectContextEntries(path);
		// Without a compaction the selector returns the path itself. Keep the public array independent.
		return context === path ? path.slice() : context;
	}

	/**
	 * Build the session context (what gets sent to the LLM).
	 * Uses tree traversal from current leaf.
	 */
	buildSessionProjection(): SessionProjection {
		const cache = this.currentProjection();
		cache.shared = true;
		return cache.value;
	}

	private currentProjection(): ProjectionCache {
		const cache = this.projectionCache;
		if (cache && cache.leafId === this.leafId && cache.byIdSize === this.byId.size) return cache;
		perfProbe.projectionRebuilds++;
		const value = projectSessionPath(this.currentBranch().value);
		this.projectionCache = {
			leafId: this.leafId,
			byIdSize: this.byId.size,
			value,
			shared: false,
			messageCount: value.messages.length,
		};
		this.entryIdsByMessageCache = null;
		return this.projectionCache;
	}

	buildSessionContext(): SessionContext {
		const { messages, thinkingLevel, model } = this.buildSessionProjection();
		return { messages, thinkingLevel, model };
	}

	/** Pre-aggregated usage totals for the interactive footer (incrementally maintained). */
	getSessionFooterUsageStats(): { usageTotals: UsageTotals; latestCacheHitRate: number | undefined } {
		return this.currentDerivedStats().footer;
	}

	/** Prompt-cache scan state after all persisted entries. */
	getCacheMissScanPrev(): CacheScanPrev {
		const stats = this.currentDerivedStats();
		// A legacy baseline can be on an abandoned branch. Resolve just that request.
		const id = stats.cacheScanEntryId;
		if (id && stats.legacyAssistants?.has(id)) this.hydrateEntry(id);
		return stats.cacheScanPrev;
	}

	detectCacheMissForMessage(message: AssistantMessage, models: ModelPriceSource): CacheMiss | undefined {
		return detectCacheMissFromPrev(this.getCacheMissScanPrev(), message, models);
	}

	collectCachedCacheMisses(models: ModelPriceSource): Map<AssistantMessage, CacheMiss> {
		// Only legacy rows lack the request metadata needed to price historical misses.
		if (!this.cacheMissSnapshot && this.coldIds.size) this.currentDerivedStats(true);
		this.cacheMissSnapshot = collectCacheMisses(this.fileEntries, models, this.cacheMissSnapshot);
		return this.cacheMissSnapshot.misses;
	}

	/**
	 * Get session header.
	 */
	getHeader(): SessionHeader | null {
		const h = this.fileEntries.find((e) => e.type === "session");
		return h ? (h as SessionHeader) : null;
	}

	/** Number of session entries (excludes header), without copying them like `getEntries()`. */
	getEntryCount(): number {
		return this.byId.size;
	}

	/**
	 * Get all session entries (excludes header). Returns a shallow copy.
	 * The session is append-only: use appendXXX() to add entries, branch() to
	 * change the leaf pointer. Entries cannot be modified or deleted.
	 */
	getEntries(): SessionEntry[] {
		if (this.deferredHistory?.size) this.hydrateColdEntries(this.deferredHistory);
		if (this.deferredMetadata?.size) this.hydrateColdEntries(this.deferredMetadata, true);
		return getResidentEntries(this);
	}

	/**
	 * Get the session as a tree structure. Returns a shallow defensive copy of all entries.
	 * A well-formed session has exactly one root (first entry with parentId === null).
	 * Orphaned entries (broken parent chain) are also returned as roots.
	 */
	getTree(): SessionTreeNode[] {
		this.hydrateAll("getTree");
		const nodeMap = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		// Create nodes with resolved labels
		for (const entry of this.byId.values()) {
			const label = this.labelsById.get(entry.id);
			const labelTimestamp = this.labelTimestampsById.get(entry.id);
			nodeMap.set(entry.id, { entry, children: [], label, labelTimestamp });
		}

		for (const node of nodeMap.values()) {
			const parentId = node.entry.parentId;
			const parent = parentId === null ? undefined : nodeMap.get(parentId);
			if (parent && parent !== node) parent.children.push(node);
			else roots.push(node);
		}

		// Every node is already indexed; no traversal stack is needed for deep or wide trees.
		for (const { children } of nodeMap.values()) {
			if (children.length > 1) children.sort((a, b) => Date.parse(a.entry.timestamp) - Date.parse(b.entry.timestamp));
		}

		return roots;
	}

	// =========================================================================
	// Branching
	// =========================================================================

	/**
	 * Start a new branch from an earlier entry.
	 * Moves the leaf pointer to the specified entry. The next appendXXX() call
	 * will create a child of that entry, forming a new branch. Existing entries
	 * are not modified or deleted.
	 */
	branch(branchFromId: string): void {
		if (!this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		// A direct branch need not have opened getTree(). Only the new working set needs bodies.
		if (this.coldIds.size) {
			const { context, modelSource } = entriesForHydration(resolveSessionPath(branchFromId, this.byId));
			if (modelSource) context.push(modelSource);
			hydrateSessionEntries(this, context);
		}
		this.leafId = branchFromId;
		this.invalidateProjection();
	}

	/**
	 * Reset the leaf pointer to null (before any entries).
	 * The next appendXXX() call will create a new root entry (parentId = null).
	 * Use this when navigating to re-edit the first user message.
	 */
	resetLeaf(): void {
		this.leafId = null;
		this.invalidateProjection();
	}

	/**
	 * Start a new branch with a summary of the abandoned path.
	 * Same as branch(), but also appends a branch_summary entry that captures
	 * context from the abandoned conversation path.
	 */
	branchWithSummary(
		branchFromId: string | null,
		summary: string,
		details?: unknown,
		fromHook?: boolean,
		usage?: Usage,
	): string {
		const fromId = this.leafId ?? "root";
		if (branchFromId === null) this.resetLeaf();
		else this.branch(branchFromId);
		const entry: BranchSummaryEntry = {
			type: "branch_summary",
			id: generateId(this.byId),
			parentId: branchFromId,
			timestamp: new Date().toISOString(),
			fromId,
			summary,
			details,
			usage,
			fromHook,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/**
	 * Create a new session file containing only the path from root to the specified leaf.
	 * Useful for extracting a single conversation path from a branched session.
	 * Returns the new session file path, or undefined if not persisting.
	 */
	createBranchedSession(leafId: string): string | undefined {
		const path = hydrateSessionEntries(this, resolveSessionPath(leafId, this.byId));
		if (!path.length) throw new Error(`Entry ${leafId} not found`);
		if (this.coldIds.size && path.some((entry) => this.coldIds.has(entry.id))) {
			throw new Error("Cannot branch with missing entry bodies");
		}

		const pathWithoutLabels = rechainPathWithoutLabels(path);
		const pathEntryIds = new Set(pathWithoutLabels.map((e) => e.id));
		const labelsToWrite: Array<{ targetId: string; label: string; timestamp: string }> = [];
		for (const [targetId, label] of this.labelsById) {
			if (pathEntryIds.has(targetId)) {
				labelsToWrite.push({ targetId, label, timestamp: this.labelTimestampsById.get(targetId)! });
			}
		}

		const labelEntries = buildLabelEntries(labelsToWrite, pathEntryIds, pathWithoutLabels.at(-1)?.id ?? null);
		this.newSession({ parentSession: this.persist ? this.sessionFile : undefined });
		this.fileEntries = this.fileEntries.concat(pathWithoutLabels, labelEntries);
		this._buildIndex();
		if (this.persist && pathWithoutLabels.some(startsConversation)) this._rewriteFile();
		return this.persist ? this.sessionFile : undefined;
	}

	/**
	 * Create a new session.
	 * @param cwd Working directory (stored in session header)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static create(cwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const manager = new SessionManager(cwd, dir, true);
		manager.newSession(options);
		return manager;
	}

	/**
	 * Open a specific session file.
	 * @param path Path to session file
	 * @param sessionDir Optional session directory for /new or /branch. If omitted, derives from file's parent.
	 * @param cwdOverride Optional cwd override instead of the session header cwd.
	 */
	static open(path: string, sessionDir?: string, cwdOverride?: string): SessionManager {
		const resolvedPath = resolvePath(path);
		const loaded = loadWorkingSetFromFile(resolvedPath);
		const header = loaded.entries[0];
		const cwd = cwdOverride ?? (header?.type === "session" ? getSessionHeaderCwd(header) : undefined) ?? process.cwd();
		const manager = new SessionManager(cwd, sessionDir || resolve(resolvedPath, ".."), true);
		manager._setSessionFile(resolvedPath, loaded);
		return manager;
	}

	/**
	 * Continue the most recent session, or create new if none.
	 * @param cwd Working directory
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static continueRecent(cwd: string, sessionDir?: string): SessionManager {
		const { dir, resolvedCwd } = getProjectSessionScope(cwd, sessionDir);
		const mostRecent = findMostRecentSession(dir, resolvedCwd);
		return mostRecent ? SessionManager.open(mostRecent, dir, cwd) : SessionManager.create(cwd, dir);
	}

	/** Create an in-memory session (no file persistence), optionally from entries held outside the filesystem. */
	static inMemory(cwd: string = process.cwd(), options?: NewSessionOptions, entries?: FileEntry[]): SessionManager {
		const manager = new SessionManager(cwd, "", false);
		if (entries?.length) manager._loadEntries(entries, options);
		else manager.newSession(options);
		return manager;
	}

	/**
	 * Fork a session from another project directory into the current project.
	 * Creates a new session in the target cwd with the full history from the source session.
	 * @param sourcePath Path to the source session file
	 * @param targetCwd Target working directory (where the new session will be stored)
	 * @param sessionDir Optional session directory. If omitted, uses default for targetCwd.
	 */
	static forkFrom(
		sourcePath: string,
		targetCwd: string,
		sessionDir?: string,
		options?: NewSessionOptions,
	): SessionManager {
		const resolvedSourcePath = resolvePath(sourcePath);
		const resolvedTargetCwd = resolvePath(targetCwd);
		const sourceEntries = loadEntriesFromFile(resolvedSourcePath);
		if (sourceEntries.length === 0) {
			throw new Error(`Cannot fork: source session file is empty or invalid: ${resolvedSourcePath}`);
		}

		// Reuse the parsed rows and their new byte ranges instead of reopening the copy.
		const fork = SessionManager.create(resolvedTargetCwd, sessionDir, {
			id: options?.id,
			parentSession: resolvedSourcePath,
		});
		fork.sessionFile = resolvePath(fork.sessionFile!);
		for (const entry of sourceEntries) {
			if (entry.type !== "session") fork.fileEntries.push(entry);
		}
		fork._buildIndex();
		fork._rewriteFile();
		fork._releaseOutsideWorkingSet();
		return fork;
	}

	/**
	 * Find an exact session ID without loading transcript bodies.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param id Exact session ID
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static findById(cwd: string, id: string, sessionDir?: string): string | undefined {
		return findExactSession(getProjectSessionScope(cwd, sessionDir), id);
	}

	/**
	 * List all sessions for a directory.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async list(
		cwd: string,
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const { dir, resolvedCwd } = getProjectSessionScope(cwd, sessionDir);
		return sortSessionInfos(await listSessionsFromDir(dir, onProgress, signal, resolvedCwd));
	}

	/**
	 * List all sessions across all project directories.
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async listAll(onProgress?: SessionListProgress, signal?: AbortSignal): Promise<SessionInfo[]>;
	static async listAll(
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]>;
	static async listAll(
		sessionDirOrOnProgress?: string | SessionListProgress,
		onProgressOrSignal?: SessionListProgress | AbortSignal,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const customSessionDir =
			typeof sessionDirOrOnProgress === "string" ? normalizePath(sessionDirOrOnProgress) : undefined;
		const progress =
			typeof sessionDirOrOnProgress === "function"
				? sessionDirOrOnProgress
				: typeof onProgressOrSignal === "function"
					? onProgressOrSignal
					: undefined;
		const abortSignal =
			typeof sessionDirOrOnProgress === "string" || typeof onProgressOrSignal === "function"
				? signal
				: (onProgressOrSignal ?? signal);
		return sortSessionInfos(await listSessionsFromDir(customSessionDir || undefined, progress, abortSignal));
	}
}
