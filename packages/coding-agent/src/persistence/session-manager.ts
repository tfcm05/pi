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
import { APP_NAME, getAgentDir as getDefaultAgentDir, getSessionsDir } from "../utils/storage/config.ts";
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
import {
	type BashExecutionMessage,
	type CustomMessage,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
} from "../shared/schema/messages.ts";
import {
	CURRENT_SESSION_VERSION,
	applyWorkingSetHydrate,
	assertValidSessionId,
	buildEntryIdsByMessage,
	buildSessionContext,
	buildSessionProjection,
	createSessionId,
	generateId,
	migrateToCurrentVersion,
	projectContextEntry,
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
	SessionHeaderScanLimitError,
	indexEntryFromFileEntry,
	loadEntriesFromFile,
	loadIndexedEntriesFromFile,
	loadWorkingSetFromFile,
	readEntriesAtLocations,
	readEntryAtLocation,
	readSessionHeader,
	readSessionHeaderForDiscovery,
	writeSessionIndex,
	type EntryFileLocation,
	type IndexedFileEntry,
	type SessionIndexEntry,
	type WorkingSetLoadResult,
} from "./session-store.ts";
import {
	ALL_SESSION_LIST_PUBLISH_INTERVAL,
	MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
	buildSessionInfosWithConcurrency,
	findMostRecentSession,
	getDefaultSessionDir,
	getSessionHeaderCwd,
	listSessionsFromDir,
	mapWithConcurrency,
	sessionCwdMatches,
	sortSessionInfos,
	type SessionFileCandidate,
	type SessionInfo,
	type SessionListProgress,
} from "./session-discovery.ts";
import {
	getDefaultSessionDirPath,
} from "./session-paths.ts";
import {
	buildContextEntries,
} from "./session-context-entries.ts";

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


const SESSION_PERF_PROBE_KEY = Symbol.for("@pi/coding-agent/perf-probe");

function bumpSessionProbe(field: "projectionRebuilds" | "projectionNoteAppends"): void {
	type Probe = {
		convertCalls: number;
		convertMessages: number;
		projectionRebuilds: number;
		projectionNoteAppends: number;
	};
	const g = globalThis as typeof globalThis & { [SESSION_PERF_PROBE_KEY]?: Probe };
	const probe = (g[SESSION_PERF_PROBE_KEY] ??= {
		convertCalls: 0,
		convertMessages: 0,
		projectionRebuilds: 0,
		projectionNoteAppends: 0,
	});
	probe[field]++;
}

export class SessionManager {
	private sessionId: string = "";
	private sessionFile: string | undefined;
	private sessionDir: string;
	private cwd: string;
	private persist: boolean;
	private flushed: boolean = false;
	/** JSONL has appends that are not in the sidecar seal yet. */
	private sessionIndexDirty = false;
	private fileEntries: FileEntry[] = [];
	/** Latest session_info display name. Empty means the title is cleared. */
	private sessionName: string | undefined;
	private byId: Map<string, SessionEntry> = new Map();
	private labelsById: Map<string, string> = new Map();
	private labelTimestampsById: Map<string, string> = new Map();
	private leafId: string | null = null;
	/** On-disk locations for on-demand hydrate (includes header; null when fully resident / in-memory). */
	private entryLocations: Map<string, EntryFileLocation> | null = null;
	/** Entry ids currently held as cold stubs (heavy payloads stripped). */
	private coldIds: Set<string> = new Set();
	/** After a cold hydrate miss we rebuild locations from JSONL at most once per open. */
	private entryLocationsRepaired = false;
	/**
	 * Memoized projection for the current leaf, plus the state fingerprint it was
	 * computed from. Bumped by invalidateProjection() on every mutation that can
	 * change the resolved context (append, branch, reset, hydrate, index rebuild).
	 */
	private projectionCache: SessionProjection | null = null;
	private projectionFingerprint = "";
	private projectionRevision = 0;
	/** Live message → entry id, memoized alongside the projection (see buildEntryIdsByMessage). */
	private entryIdsByMessageCache: Map<object, string> | null = null;
	/** Memoized root→leaf path for the current leaf (see getBranch). */
	private branchCache: {
		leafId: string | null;
		revision: number;
		byIdSize: number;
		path: SessionEntry[];
	} | null = null;

	/** Cumulative session usage for the interactive footer (see getSessionFooterUsageStats). */
	private footerUsageStats: { usageTotals: UsageTotals; latestCacheHitRate: number | undefined } | null = null;
	/** Prompt-cache scan tail for detectCacheMiss (entries must not include the target message). */
	private cacheScanPrevState: CacheScanPrev = undefined;
	private cacheScanPrevReady = false;
	private cacheMissesMap: Map<AssistantMessage, CacheMiss> | null = null;
	private cacheMissesMapEntryCount = -1;

	/** Drop the memoized projection. Safe to call unconditionally. */
	private invalidateProjection(): void {
		this.projectionCache = null;
		this.projectionRevision++;
		this.entryIdsByMessageCache = null;
		this.branchCache = null;
		this.recomputeSessionDerivedStats();
	}

	private buildProjectionFingerprint(): string {
		return `${this.leafId ?? ""}\u0000${this.byId.size}\u0000${this.fileEntries.length}\u0000${this.projectionRevision}`;
	}

	private applyFooterUsageFromEntry(
		entry: SessionEntry,
		usageTotals: UsageTotals,
		setLatestCacheHitRate: (rate: number | undefined) => void,
	): void {
		if (entry.type === "usage") {
			addUsageToTotals(usageTotals, entry.usage);
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			addUsageToTotals(usageTotals, entry.message.usage);
			const latestPromptTokens =
				entry.message.usage.input + entry.message.usage.cacheRead + entry.message.usage.cacheWrite;
			setLatestCacheHitRate(
				latestPromptTokens > 0 ? (entry.message.usage.cacheRead / latestPromptTokens) * 100 : undefined,
			);
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
			addUsageToTotals(usageTotals, entry.message.usage);
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			addUsageToTotals(usageTotals, entry.usage);
		}
	}

	private recomputeSessionDerivedStats(): void {
		const usageTotals = createUsageTotals();
		let latestCacheHitRate: number | undefined;
		let scanPrev: CacheScanPrev;
		for (const entry of this.fileEntries) {
			if (entry.type === "session") continue;
			this.applyFooterUsageFromEntry(entry, usageTotals, (rate) => {
				latestCacheHitRate = rate;
			});
			scanPrev = advanceCacheScanPrev(scanPrev, entry);
		}
		this.footerUsageStats = { usageTotals, latestCacheHitRate };
		this.cacheScanPrevState = scanPrev;
		this.cacheScanPrevReady = true;
		this.cacheMissesMap = null;
	}

	private noteAppend(entry: SessionEntry, previousLeafId: string | null): void {
		if (entry.type === "context_edit" || entry.type === "compaction") {
			this.invalidateProjection();
			return;
		}

		if (this.footerUsageStats) {
			this.applyFooterUsageFromEntry(entry, this.footerUsageStats.usageTotals, (rate) => {
				this.footerUsageStats!.latestCacheHitRate = rate;
			});
		} else {
			this.recomputeSessionDerivedStats();
		}
		if (this.cacheScanPrevReady) {
			this.cacheScanPrevState = advanceCacheScanPrev(this.cacheScanPrevState, entry);
		} else {
			this.recomputeSessionDerivedStats();
		}
		this.cacheMissesMap = null;

		if (!this.projectionCache || entry.parentId !== previousLeafId) {
			return;
		}

		// Pushes into a handed-out messages array are not entries. Extending a dirty
		// cache would keep them and force the context estimate onto the full-tree sum.
		const projectedLength = this.projectionCache.entries.reduce(
			(sum, projected) => sum + projected.messages.length,
			0,
		);
		if (this.projectionCache.messages.length !== projectedLength) {
			this.invalidateProjection();
			return;
		}

		bumpSessionProbe("projectionNoteAppends");

		const projectedMessages = projectContextEntry(entry, undefined);
		const projectedEntry: ProjectedSessionEntry = { sourceEntry: entry, messages: projectedMessages };

		let thinkingLevel = this.projectionCache.thinkingLevel;
		let model = this.projectionCache.model;
		if (entry.type === "thinking_level_change") {
			thinkingLevel = entry.thinkingLevel;
		} else if (entry.type === "model_change") {
			model = { provider: entry.provider, modelId: entry.modelId };
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			model = { provider: entry.message.provider, modelId: entry.message.model };
		}

		this.projectionCache = {
			entries: [...this.projectionCache.entries, projectedEntry],
			messages: [...this.projectionCache.messages, ...projectedMessages],
			thinkingLevel,
			model,
		};
		this.projectionFingerprint = this.buildProjectionFingerprint();

		if (!this.entryIdsByMessageCache) {
			this.entryIdsByMessageCache = buildEntryIdsByMessage(this.projectionCache);
		} else {
			for (const message of projectedMessages) {
				this.entryIdsByMessageCache.set(message, entry.id);
			}
		}

		const branchCache = this.branchCache;
		if (
			branchCache &&
			branchCache.leafId === previousLeafId &&
			branchCache.revision === this.projectionRevision &&
			branchCache.byIdSize === this.byId.size - 1
		) {
			this.branchCache = {
				leafId: this.leafId,
				revision: this.projectionRevision,
				byIdSize: this.byId.size,
				path: [...branchCache.path, entry],
			};
		} else {
			this.branchCache = null;
		}
	}

	private constructor(
		cwd: string,
		sessionDir: string,
		sessionFile: string | undefined,
		persist: boolean,
		newSessionOptions?: NewSessionOptions,
		preloadedFileEntries?: FileEntry[],
	) {
		this.cwd = resolvePath(cwd);
		this.sessionDir = normalizePath(sessionDir);
		this.persist = persist;
		if (persist && this.sessionDir && !existsSync(this.sessionDir)) {
			mkdirSync(this.sessionDir, { recursive: true });
		}

		if (sessionFile) {
			this._setSessionFile(sessionFile, preloadedFileEntries);
		} else if (preloadedFileEntries?.length) {
			this._loadEntries(preloadedFileEntries, newSessionOptions);
		} else {
			this.newSession(newSessionOptions);
		}
	}

	/** Switch to a different session file (used for resume and branching) */
	setSessionFile(sessionFile: string): void {
		this._setSessionFile(sessionFile);
	}

	private _setSessionFile(sessionFile: string, preloadedFileEntries?: FileEntry[]): void {
		this.flushSessionIndex();
		this.sessionIndexDirty = false;
		this.sessionFile = resolvePath(sessionFile);
		if (existsSync(this.sessionFile)) {
			let entries: FileEntry[];
			let locations: Map<string, EntryFileLocation> | null = null;

			if (preloadedFileEntries) {
				entries = preloadedFileEntries;
			} else {
				const loaded = loadWorkingSetFromFile(this.sessionFile);
				entries = loaded.entries;
				locations = loaded.locations;
			}

			// If file was empty, initialize it with a valid session header. If it was
			// non-empty but did not parse as a pi session, fail without modifying it.
			if (entries.length === 0) {
				const explicitPath = this.sessionFile;
				if (statSync(explicitPath).size > 0) {
					throw new Error(`Session file is not a valid ${APP_NAME} session: ${explicitPath}`);
				}
				this.newSession();
				this.sessionFile = explicitPath;
				this._rewriteFile();
				this.flushed = true;
				return;
			}

			this._loadEntries(entries, undefined, locations);
			this.flushed = true;
		} else {
			const explicitPath = this.sessionFile;
			this.newSession();
			this.sessionFile = explicitPath; // preserve explicit path from --session flag
		}
	}

	newSession(options?: NewSessionOptions): string | undefined {
		this.flushSessionIndex();
		this.sessionIndexDirty = false;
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
		this.sessionName = undefined;
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.leafId = null;
		this.invalidateProjection();
		this.entryLocations = null;
		this.coldIds.clear();
		this.entryLocationsRepaired = false;
		this.flushed = false;

		if (this.persist) {
			const fileTimestamp = timestamp.replace(/[:.]/g, "-");
			this.sessionFile = join(this.getSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);
		}
		return this.sessionFile;
	}

	private _loadEntries(
		entries: FileEntry[],
		options?: NewSessionOptions,
		locations?: Map<string, EntryFileLocation> | null,
	): void {
		this.entryLocationsRepaired = false;
		const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;

		if (header) {
			this.fileEntries = entries;
			this.sessionId = header.id;

			const migrated = migrateToCurrentVersion(this.fileEntries);
			if (migrated) {
				// Offsets are stale after rewrite; keep a fully hydrated tree.
				this.entryLocations = null;
				this.coldIds.clear();
				this._rewriteFile();
				this._buildIndex();
				this.recomputeSessionName();
				return;
			}
		} else {
			this.newSession(options);
			this.fileEntries = this.fileEntries.concat(entries);
			this.entryLocations = null;
			this.coldIds.clear();
			this._buildIndex();
			this.recomputeSessionName();
			return;
		}

		this._buildIndex();

		// Working Set Hydrate: strip pre-compaction payloads when we have on-disk offsets.
		if (locations && locations.size > 0 && this.persist && this.sessionFile) {
			this.entryLocations = locations;
			this.coldIds = applyWorkingSetHydrate(this.fileEntries, this.byId, this.leafId, {
				shouldStrip: (id) => locations.has(id),
			});
		} else {
			this.entryLocations = null;
			this.coldIds.clear();
		}
		this.recomputeSessionName();
	}

	private _buildIndex(): void {
		this.invalidateProjection();
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.leafId = null;
		for (const entry of this.fileEntries) {
			if (entry.type === "session") continue;
			this.byId.set(entry.id, entry);
			this.leafId = entry.id;
			if (entry.type === "label") {
				if (entry.label) {
					this.labelsById.set(entry.targetId, entry.label);
					this.labelTimestampsById.set(entry.targetId, entry.timestamp);
				} else {
					this.labelsById.delete(entry.targetId);
					this.labelTimestampsById.delete(entry.targetId);
				}
			}
		}
	}

	private _rewriteFile(): void {
		if (!this.persist || !this.sessionFile) return;
		// Never persist cold stubs back to disk.
		if (this.coldIds.size > 0) this.hydrateAll("rewrite");
		const locations = new Map<string, EntryFileLocation>();
		let offset = 0;
		const fd = openSync(this.sessionFile, "w");
		try {
			for (const entry of this.fileEntries) {
				const json = JSON.stringify(entry);
				const length = Buffer.byteLength(json, "utf8");
				writeFileSync(fd, `${json}\n`);
				locations.set(entry.id, { offset, length });
				offset += length + 1;
			}
		} finally {
			closeSync(fd);
		}
		this.entryLocations = locations;
		this._persistSessionIndex();
	}

	/** Best-effort sidecar index next to the JSONL (JSONL remains authoritative). */
	private _persistSessionIndex(): void {
		if (!this.persist || !this.sessionFile || !this.entryLocations) {
			this.sessionIndexDirty = false;
			return;
		}
		if (!existsSync(this.sessionFile)) {
			this.sessionIndexDirty = false;
			return;
		}
		const records: SessionIndexEntry[] = [];
		for (const entry of this.fileEntries) {
			const loc = this.entryLocations.get(entry.id);
			if (!loc) {
				try {
					const indexed = loadIndexedEntriesFromFile(this.sessionFile);
					if (indexed.length === 0) {
						this.sessionIndexDirty = false;
						return;
					}
					writeSessionIndex(
						this.sessionFile,
						indexed.map((row) => indexEntryFromFileEntry(row.entry, row.offset, row.length)),
					);
					const locations = new Map<string, EntryFileLocation>();
					for (const row of indexed) {
						locations.set(row.entry.id, { offset: row.offset, length: row.length });
					}
					this.entryLocations = locations;
					this.sessionIndexDirty = false;
				} catch {
					// ignore
				}
				return;
			}
			records.push(indexEntryFromFileEntry(entry, loc.offset, loc.length));
		}
		try {
			writeSessionIndex(this.sessionFile, records);
			this.sessionIndexDirty = false;
		} catch {
			// ignore
		}
	}

	/** Seal the sidecar if appends have moved the JSONL since the last seal. Safe when nothing is pending. */
	flushSessionIndex(): void {
		if (!this.sessionIndexDirty) return;
		this._persistSessionIndex();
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

	/**
	 * A new session file is created only once the session contains a user or assistant message.
	 * Setup entries alone (model, thinking level, system prompt) stay in memory so opening and
	 * closing pi without chatting leaves no file behind. Starting at the user message (not the
	 * first assistant reply) keeps the prompt on disk if the first turn never completes.
	 */
	private _hasConversation(): boolean {
		return this.fileEntries.some(
			(e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"),
		);
	}

	_persist(entry: SessionEntry): void {
		if (!this.persist || !this.sessionFile) return;

		if (!this.flushed) {
			if (!this._hasConversation()) return;
			const locations = new Map<string, EntryFileLocation>();
			let offset = 0;
			const fd = openSync(this.sessionFile, "wx");
			try {
				for (const e of this.fileEntries) {
					const json = JSON.stringify(e);
					const length = Buffer.byteLength(json, "utf8");
					writeFileSync(fd, `${json}\n`);
					locations.set(e.id, { offset, length });
					offset += length + 1;
				}
			} finally {
				closeSync(fd);
			}
			this.flushed = true;
			this.entryLocations = locations;
			this._persistSessionIndex();
		} else {
			const json = JSON.stringify(entry);
			const length = Buffer.byteLength(json, "utf8");
			const offset = existsSync(this.sessionFile) ? statSync(this.sessionFile).size : 0;
			appendFileSync(this.sessionFile, `${json}\n`);
			if (this.entryLocations) {
				this.entryLocations.set(entry.id, { offset, length });
				// Next open discards a stale size/mtime seal and scans the JSONL.
				this.sessionIndexDirty = true;
			}
		}
	}

	private _appendEntry(entry: SessionEntry): void {
		this.fileEntries.push(entry);
		if (entry.type === "session_info") {
			this.sessionName = entry.name?.trim() || undefined;
		}
		this.byId.set(entry.id, entry);
		const previousLeafId = this.leafId;
		this.leafId = entry.id;
		this.noteAppend(entry, previousLeafId);
		this._persist(entry);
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

	/** Latest session_info in file order. An empty name clears the title. */
	private recomputeSessionName(): void {
		for (let i = this.fileEntries.length - 1; i >= 0; i--) {
			const entry = this.fileEntries[i];
			if (entry.type === "session_info") {
				this.sessionName = entry.name?.trim() || undefined;
				return;
			}
		}
		this.sessionName = undefined;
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
		if (!this.getBranch().some((entry) => entry.id === targetId)) {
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
		if (!this.coldIds.has(id)) return this.byId.get(id);
		if (!this.sessionFile || !this.entryLocations) return this.byId.get(id);
		const tryInstall = (location: EntryFileLocation): SessionEntry | undefined => {
			const parsed = readEntryAtLocation(this.sessionFile!, location);
			// dirty offset must not transplant another row's payload under this id.
			if (!parsed || parsed.type === "session" || parsed.id !== id) return undefined;
			const full = parsed as SessionEntry;
			this.installHydratedEntry(id, full, location);
			this.invalidateProjection();
			return full;
		};

		const location = this.entryLocations.get(id);
		if (location) {
			const installed = tryInstall(location);
			if (installed) return installed;
		}

		// seal-intact idx with wrong cold offsets — recover content once via JSONL rescan,
		// rewrite honest idx, then retry. Prefer recover over leaving empty stubs after hydrateAll.
		if (!this.entryLocationsRepaired) {
			this.entryLocationsRepaired = true;
			if (this._repairEntryLocationsFromJsonl()) {
				const repaired = this.entryLocations.get(id);
				if (repaired) {
					const installed = tryInstall(repaired);
					if (installed) return installed;
				}
			}
		}

		// Still missing: drop the bad location so callers do not keep retrying a poisoned range.
		this.entryLocations.delete(id);
		return this.byId.get(id);
	}

	/** Install a re-read cold entry; the caller decides when to invalidate derived views. */
	private installHydratedEntry(id: string, full: SessionEntry, location: EntryFileLocation): void {
		const index = this.fileEntries.findIndex((e) => e.type !== "session" && e.id === id);
		if (index >= 0) this.fileEntries[index] = full;
		this.byId.set(id, full);
		this.coldIds.delete(id);
		this.entryLocations!.set(id, location);
		if (full.type === "session_info") this.recomputeSessionName();
	}

	/**
	 * Treat cold hydrate failure as idx poison — rescan JSONL for locations and rewrite idx.
	 * One full scan; subsequent hydrates use the repaired map.
	 */
	private _repairEntryLocationsFromJsonl(): boolean {
		if (!this.sessionFile || !this.persist) return false;
		try {
			const indexed = loadIndexedEntriesFromFile(this.sessionFile);
			if (indexed.length === 0) return false;
			const locations = new Map<string, EntryFileLocation>();
			const records: SessionIndexEntry[] = [];
			for (const row of indexed) {
				locations.set(row.entry.id, { offset: row.offset, length: row.length });
				records.push(indexEntryFromFileEntry(row.entry, row.offset, row.length));
			}
			this.entryLocations = locations;
			try {
				writeSessionIndex(this.sessionFile, records);
			} catch {
				// Index rewrite is best-effort; in-memory locations still recover hydrate.
			}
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
		if (this.coldIds.size === 0) return;
		if (!this.sessionFile || !this.entryLocations) {
			this.coldIds.clear();
			return;
		}
		// one fd for the whole batch instead of per-entry open/read/close.
		// Per-entry hydrateEntry remains as the miss fallback so the repair stays exact.
		const ids = [...this.coldIds];
		const located: Array<{ id: string; location: EntryFileLocation }> = [];
		for (const id of ids) {
			const location = this.entryLocations.get(id);
			if (location) located.push({ id, location });
		}
		const rows = readEntriesAtLocations(this.sessionFile, located.map((l) => l.location));
		let installed = false;
		for (let i = 0; i < located.length; i++) {
			const { id, location } = located[i]!;
			const parsed = rows[i];
			// dirty offset must not transplant another row's payload under this id.
			if (!parsed || parsed.type === "session" || parsed.id !== id) continue;
			this.installHydratedEntry(id, parsed as SessionEntry, location);
			installed = true;
		}
		// Derived views rebuild once for the batch, not per entry.
		if (installed) this.invalidateProjection();
		for (const id of ids) {
			if (this.coldIds.has(id)) this.hydrateEntry(id);
		}
	}

	/**
	 * After compaction: drop heavy payloads that fell outside the new working set,
	 * but only when an on-disk location exists so scroll/fork can rehydrate.
	 */
	private _releaseOutsideWorkingSet(): void {
		if (!this.entryLocations || this.entryLocations.size === 0) return;
		const locations = this.entryLocations;
		this.coldIds = applyWorkingSetHydrate(this.fileEntries, this.byId, this.leafId, {
			shouldStrip: (id) => locations.has(id),
		});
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
		return children;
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
		if (label) {
			this.labelsById.set(targetId, label);
			this.labelTimestampsById.set(targetId, entry.timestamp);
		} else {
			this.labelsById.delete(targetId);
			this.labelTimestampsById.delete(targetId);
		}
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
		if (fromId === undefined) {
			const cache = this.branchCache;
			if (
				cache &&
				cache.leafId === this.leafId &&
				cache.revision === this.projectionRevision &&
				cache.byIdSize === this.byId.size
			) {
				return cache.path;
			}
		}

		const path: SessionEntry[] = [];
		const startId = fromId ?? this.leafId;
		// Use byId (not getEntry) so structural walks do not hydrate the entire cold zone.
		let current = startId ? this.byId.get(startId) : undefined;
		while (current) {
			path.push(current);
			current = current.parentId ? this.byId.get(current.parentId) : undefined;
		}
		path.reverse();

		if (fromId === undefined) {
			this.branchCache = {
				leafId: this.leafId,
				revision: this.projectionRevision,
				byIdSize: this.byId.size,
				path,
			};
		}

		return path;
	}

	/**
	 * Build the active, compaction-aware entry list for context/rendering.
	 * Uses tree traversal from current leaf.
	 */
	buildContextEntries(): SessionEntry[] {
		// byId is enough for path walk; avoid copying cold stubs via getEntries().
		return buildContextEntries([], this.leafId, this.byId);
	}

	/**
	 * Build the session context (what gets sent to the LLM).
	 * Uses tree traversal from current leaf.
	 */
	buildSessionProjection(): SessionProjection {
		// Memoized: the walk from leaf to root is O(depth) and callers hit this on
		// every request path (compaction checks, prepareRequest), sometimes twice
		// in one frame. Every mutation that can change the resolved context bumps
		// projectionRevision; the size fingerprint additionally self-heals if a
		// future mutation path forgets to.
		const fingerprint = this.buildProjectionFingerprint();
		if (this.projectionCache && this.projectionFingerprint === fingerprint) {
			return this.projectionCache;
		}

		bumpSessionProbe("projectionRebuilds");
		const projection = buildSessionProjection([], this.leafId, this.byId);
		this.projectionCache = projection;
		this.projectionFingerprint = fingerprint;
		return projection;
	}

	buildSessionContext(): SessionContext {
		const { messages, thinkingLevel, model } = this.buildSessionProjection();
		return { messages, thinkingLevel, model };
	}

	/** Pre-aggregated usage totals for the interactive footer (incrementally maintained). */
	getSessionFooterUsageStats(): { usageTotals: UsageTotals; latestCacheHitRate: number | undefined } {
		if (!this.footerUsageStats) {
			this.recomputeSessionDerivedStats();
		}
		return this.footerUsageStats!;
	}

	/** Prompt-cache scan state after all persisted entries (for detectCacheMiss). */
	getCacheMissScanPrev(): CacheScanPrev {
		if (!this.cacheScanPrevReady) {
			this.recomputeSessionDerivedStats();
		}
		return this.cacheScanPrevState;
	}

	detectCacheMissForMessage(message: AssistantMessage, models: ModelPriceSource): CacheMiss | undefined {
		return detectCacheMissFromPrev(this.getCacheMissScanPrev(), message, models);
	}

	collectCachedCacheMisses(models: ModelPriceSource): Map<AssistantMessage, CacheMiss> {
		const entryCount = this.byId.size;
		if (this.cacheMissesMap && this.cacheMissesMapEntryCount === entryCount) {
			return this.cacheMissesMap;
		}
		this.cacheMissesMap = collectCacheMisses(this.getEntries(), models);
		this.cacheMissesMapEntryCount = entryCount;
		return this.cacheMissesMap;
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
		return this.fileEntries.filter((e): e is SessionEntry => e.type !== "session");
	}

	/**
	 * Get the session as a tree structure. Returns a shallow defensive copy of all entries.
	 * A well-formed session has exactly one root (first entry with parentId === null).
	 * Orphaned entries (broken parent chain) are also returned as roots.
	 */
	getTree(): SessionTreeNode[] {
		this.hydrateAll("getTree");
		const entries = this.getEntries();
		const nodeMap = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		// Create nodes with resolved labels
		for (const entry of entries) {
			const label = this.labelsById.get(entry.id);
			const labelTimestamp = this.labelTimestampsById.get(entry.id);
			nodeMap.set(entry.id, { entry, children: [], label, labelTimestamp });
		}

		// Build tree
		for (const entry of entries) {
			const node = nodeMap.get(entry.id)!;
			if (entry.parentId === null || entry.parentId === entry.id) {
				roots.push(node);
			} else {
				const parent = nodeMap.get(entry.parentId);
				if (parent) {
					parent.children.push(node);
				} else {
					// Orphan - treat as root
					roots.push(node);
				}
			}
		}

		// Sort children by timestamp (oldest first, newest at bottom)
		// Use iterative approach to avoid stack overflow on deep trees
		const stack: SessionTreeNode[] = [...roots];
		while (stack.length > 0) {
			const node = stack.pop()!;
			node.children.sort((a, b) => new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime());
			stack.push(...node.children);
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
		if (branchFromId !== null && !this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		const fromId = this.leafId ?? "root";
		this.leafId = branchFromId;
		// Branch switch is structural: the abandoned path leaves the projection, so the
		// incremental noteAppend path must not extend a projection rooted at the old leaf.
		this.invalidateProjection();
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
		this.hydrateAll("createBranchedSession");
		const previousSessionFile = this.sessionFile;
		const path = this.getBranch(leafId);
		if (path.length === 0) {
			throw new Error(`Entry ${leafId} not found`);
		}

		// Filter out LabelEntry from path - we'll recreate them from the resolved map.
		// Because labels are real tree entries, later entries can be children of labels;
		// removing labels requires re-chaining the retained path to avoid orphaned subtrees.
		const pathWithoutLabels: SessionEntry[] = [];
		const replacementByLabelId = new Map<string, string>();
		const pendingLabelIds: string[] = [];
		let pathParentId: string | null = null;
		for (const entry of path) {
			if (entry.type === "label") {
				pendingLabelIds.push(entry.id);
				continue;
			}
			for (const labelId of pendingLabelIds) {
				replacementByLabelId.set(labelId, entry.id);
			}
			pendingLabelIds.length = 0;
			pathWithoutLabels.push(
				entry.type === "compaction"
					? {
							...entry,
							parentId: pathParentId,
							firstKeptEntryId:
								entry.firstKeptEntryId === entry.id
									? entry.id
									: (replacementByLabelId.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId),
						}
					: { ...entry, parentId: pathParentId },
			);
			pathParentId = entry.id;
		}

		const newSessionId = createSessionId();
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const newSessionFile = join(this.getSessionDir(), `${fileTimestamp}_${newSessionId}.jsonl`);

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: this.persist ? previousSessionFile : undefined,
		};

		// Collect labels for entries in the path
		const pathEntryIds = new Set(pathWithoutLabels.map((e) => e.id));
		const labelsToWrite: Array<{ targetId: string; label: string; timestamp: string }> = [];
		for (const [targetId, label] of this.labelsById) {
			if (pathEntryIds.has(targetId)) {
				labelsToWrite.push({ targetId, label, timestamp: this.labelTimestampsById.get(targetId)! });
			}
		}

		if (this.persist) {
			this.flushSessionIndex();
			this.sessionIndexDirty = false;
			// Build label entries
			const lastEntryId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
			let parentId = lastEntryId;
			const labelEntries: LabelEntry[] = [];
			for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
				const labelEntry: LabelEntry = {
					type: "label",
					id: generateId(new Set(pathEntryIds)),
					parentId,
					timestamp: labelTimestamp,
					targetId,
					label,
				};
				pathEntryIds.add(labelEntry.id);
				labelEntries.push(labelEntry);
				parentId = labelEntry.id;
			}

			this.fileEntries = [header, ...pathWithoutLabels, ...labelEntries];
			this.recomputeSessionName();
			this.sessionId = newSessionId;
			this.sessionFile = newSessionFile;
			this.entryLocations = null;
			this.coldIds.clear();
			this._buildIndex();

			// Use the same rule as _persist(): write now if the branched path already
			// has a conversation, otherwise let _persist() create the file later.
			if (this._hasConversation()) {
				this._rewriteFile();
				this.flushed = true;
			} else {
				this.flushed = false;
			}

			return newSessionFile;
		}

		// In-memory mode: replace current session with the path + labels
		const labelEntries: LabelEntry[] = [];
		let parentId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
		for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
			const labelEntry: LabelEntry = {
				type: "label",
				id: generateId(new Set([...pathEntryIds, ...labelEntries.map((e) => e.id)])),
				parentId,
				timestamp: labelTimestamp,
				targetId,
				label,
			};
			labelEntries.push(labelEntry);
			parentId = labelEntry.id;
		}
		this.fileEntries = [header, ...pathWithoutLabels, ...labelEntries];
		this.recomputeSessionName();
		this.sessionId = newSessionId;
		this.entryLocations = null;
		this.coldIds.clear();
		this._buildIndex();
		return undefined;
	}

	/**
	 * Create a new session.
	 * @param cwd Working directory (stored in session header)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static create(cwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		return new SessionManager(cwd, dir, undefined, true, options);
	}

	/**
	 * Open a specific session file.
	 * @param path Path to session file
	 * @param sessionDir Optional session directory for /new or /branch. If omitted, derives from file's parent.
	 * @param cwdOverride Optional cwd override instead of the session header cwd.
	 */
	static open(path: string, sessionDir?: string, cwdOverride?: string): SessionManager {
		const resolvedPath = resolvePath(path);
		let header: SessionHeader | null = null;
		let preloadedFileEntries: FileEntry[] | undefined;
		if (cwdOverride === undefined && existsSync(resolvedPath)) {
			try {
				header = readSessionHeader(resolvedPath);
			} catch (error) {
				if (!(error instanceof SessionHeaderScanLimitError)) throw error;
				// The bounded scan is only a discovery optimization. A full load remains
				// authoritative for legacy files with very large headers or prefixes.
				preloadedFileEntries = loadEntriesFromFile(resolvedPath);
				const firstEntry = preloadedFileEntries[0];
				header = firstEntry?.type === "session" ? firstEntry : null;
			}
		}
		const cwd = cwdOverride ?? (header ? getSessionHeaderCwd(header) : undefined) ?? process.cwd();
		// If no sessionDir provided, derive from file's parent directory
		const dir = sessionDir ? normalizePath(sessionDir) : resolve(resolvedPath, "..");
		return new SessionManager(cwd, dir, resolvedPath, true, undefined, preloadedFileEntries);
	}

	/**
	 * Continue the most recent session, or create new if none.
	 * @param cwd Working directory
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static continueRecent(cwd: string, sessionDir?: string): SessionManager {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && dir !== getDefaultSessionDirPath(cwd);
		const mostRecent = findMostRecentSession(dir, filterCwd ? cwd : undefined);
		if (mostRecent) {
			return new SessionManager(cwd, dir, mostRecent, true);
		}
		return new SessionManager(cwd, dir, undefined, true);
	}

	/** Create an in-memory session (no file persistence), optionally from entries held outside the filesystem. */
	static inMemory(cwd: string = process.cwd(), options?: NewSessionOptions, entries?: FileEntry[]): SessionManager {
		return new SessionManager(cwd, "", undefined, false, options, entries);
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

		const sourceHeader = sourceEntries.find((e) => e.type === "session") as SessionHeader | undefined;
		if (!sourceHeader) {
			throw new Error(`Cannot fork: source session has no header: ${resolvedSourcePath}`);
		}

		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(resolvedTargetCwd);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		// Create new session file with new ID but forked content
		if (options?.id !== undefined) {
			assertValidSessionId(options.id);
		}
		const newSessionId = options?.id ?? createSessionId();
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const newSessionFile = join(dir, `${fileTimestamp}_${newSessionId}.jsonl`);

		// Write new header pointing to source as parent, with updated cwd
		const newHeader: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: resolvedTargetCwd,
			parentSession: resolvedSourcePath,
		};
		writeFileSync(newSessionFile, `${JSON.stringify(newHeader)}\n`, { flag: "wx" });

		// Copy all non-header entries from source
		for (const entry of sourceEntries) {
			if (entry.type !== "session") {
				appendFileSync(newSessionFile, `${JSON.stringify(entry)}\n`);
			}
		}

		return new SessionManager(resolvedTargetCwd, dir, newSessionFile, true);
	}

	/**
	 * Find an exact session ID without loading transcript bodies.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param id Exact session ID
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static findById(cwd: string, id: string, sessionDir?: string): string | undefined {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && dir !== getDefaultSessionDirPath(cwd);
		const resolvedCwd = resolvePath(cwd);

		try {
			for (const file of readdirSync(dir)) {
				if (!file.endsWith(".jsonl")) continue;
				const path = join(dir, file);
				const header = readSessionHeaderForDiscovery(path);
				if (header?.id !== id) continue;
				if (filterCwd && !sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd)) continue;
				return path;
			}
		} catch {
			// Exact session discovery is best-effort, matching list().
		}
		return undefined;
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
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && dir !== getDefaultSessionDirPath(cwd);
		const resolvedCwd = resolvePath(cwd);
		const includeSession = (session: SessionInfo) => !filterCwd || sessionCwdMatches(session.cwd, resolvedCwd);
		const progress: SessionListProgress | undefined = onProgress
			? (loaded, total, partialSessions) => onProgress(loaded, total, partialSessions?.filter(includeSession))
			: undefined;
		const sessions = (await listSessionsFromDir(dir, progress, signal)).filter(includeSession);
		return sortSessionInfos(sessions);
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
		abortSignal?.throwIfAborted();
		if (customSessionDir) {
			return sortSessionInfos(await listSessionsFromDir(customSessionDir, progress, abortSignal));
		}

		const sessionsDir = getSessionsDir();

		try {
			if (!existsSync(sessionsDir)) return [];
			const entries = await readdir(sessionsDir, { withFileTypes: true });
			const dirs = entries
				.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
				.map((entry) => join(sessionsDir, entry.name));

			const dirFiles = await mapWithConcurrency(
				dirs,
				MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
				async (dir) => {
					try {
						return (await readdir(dir)).filter((file) => file.endsWith(".jsonl")).map((file) => join(dir, file));
					} catch {
						return [];
					}
				},
				abortSignal,
			);
			const allFiles = dirFiles.flat();
			const candidates = await mapWithConcurrency(
				allFiles,
				MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
				async (path): Promise<SessionFileCandidate> => {
					try {
						return { path, stats: await stat(path) };
					} catch {
						return { path };
					}
				},
				abortSignal,
			);
			candidates.sort(
				(a, b) =>
					(b.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) - (a.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) ||
					basename(b.path).localeCompare(basename(a.path)),
			);

			const totalFiles = candidates.length;
			let loaded = 0;
			let firstCandidateLoaded = false;
			const partialSessions: SessionInfo[] = [];
			const results = await buildSessionInfosWithConcurrency(
				candidates,
				(info, index) => {
					loaded++;
					if (index === 0) firstCandidateLoaded = true;
					if (info) partialSessions.push(info);
					const publishPartial =
						firstCandidateLoaded &&
						(index === 0 || loaded % ALL_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === totalFiles);
					progress?.(loaded, totalFiles, publishPartial ? sortSessionInfos([...partialSessions]) : undefined);
				},
				abortSignal,
			);

			return sortSessionInfos(results.filter((info): info is SessionInfo => info !== null));
		} catch {
			abortSignal?.throwIfAborted();
			return [];
		}
	}
}
