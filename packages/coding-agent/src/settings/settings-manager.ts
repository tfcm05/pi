import type { ThinkingLevel } from "pi-agent-core";
import type { Model } from "pi-ai";
import type { ScrollViewScrollbar, TerminalCapabilities, WheelScrollLines } from "pi-tui";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import lockfile from "proper-lockfile";
import { CONFIG_DIR_NAME, getAgentDir } from "../utils/storage/config.ts";
import { getFileRevision, normalizePath, resolvePath } from "../utils/storage/paths.ts";
import { stripBom } from "../utils/render/text.ts";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS, parseHttpIdleTimeoutMs } from "../models/observability/http-dispatcher.ts";
import { SETTINGS_DEFAULTS } from "../shared/settings/settings-defaults.ts";
import type { ResolvedCompactionSettings } from "../shared/schema/compaction-types.ts";
import type {
	CacheWarmingMode,
	DefaultProjectTrust,
	FullscreenExitOutput,
	MermaidRenderingMode,
	PackageSource,
	NoticeSettings,
	QuietStartup,
	Settings,
	ThinkingBudgetsSettings,
	TransportSetting,
	TuiMode,
	WarningSettings,
} from "../shared/settings/settings-schema.ts";

export type {
	BranchSummarySettings,
	CacheWarmingMode,
	CodemodeMode,
	CodemodeSettings,
	CompactionSettings,
	DefaultProjectTrust,
	FullscreenExitOutput,
	ImageSettings,
	MarkdownSettings,
	MermaidRenderingMode,
	PackageSource,
	ProviderRetrySettings,
	QuietStartup,
	RetrySettings,
	Settings,
	NoticeSettings,
	TerminalSettings,
	ThinkingBudgetsSettings,
	TransportSetting,
	TuiMode,
	WarningSettings,
} from "../shared/settings/settings-schema.ts";
/** Cache-warming profile. "idle" also warms between agent runs. */
export const CACHE_WARMING_MODES = ["off", "streaming", "idle"] as const satisfies readonly CacheWarmingMode[];

const DEFAULT_COMPACTION_TOKEN_SETTINGS = {
	reserveTokens: SETTINGS_DEFAULTS.compaction.reserveTokens,
	keepRecentTokens: SETTINGS_DEFAULTS.compaction.keepRecentTokens,
};

function isMergeableObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMergeObjects(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
	const result = { ...base };

	for (const key of Object.keys(overrides)) {
		const overrideValue = overrides[key];
		if (overrideValue === undefined) {
			continue;
		}

		const baseValue = base[key];
		result[key] =
			isMergeableObject(baseValue) && isMergeableObject(overrideValue)
				? deepMergeObjects(baseValue, overrideValue)
				: overrideValue;
	}

	return result;
}

/** Tools enabled at startup when `defaultTools` does not change them. */
export const DEFAULT_TOOL_NAMES: readonly string[] = ["read", "bash", "edit", "write", "recall"];

/** Whether a tool selection entry is a `+name` or `-name` modifier. */
export function isToolModifier(entry: unknown): boolean {
	return typeof entry === "string" && (entry.startsWith("+") || entry.startsWith("-"));
}

/**
 * Validate a tool list from `--tools` or the SDK `tools` option. It is either an allowlist of plain
 * names and patterns or a list of only `+name`/`-name` entries with exact names. Returns the
 * problem, or undefined when the list is valid.
 */
export function getToolListError(entries: readonly string[]): string | undefined {
	const modifiers = entries.filter(isToolModifier);
	if (modifiers.length === 0) return undefined;
	if (modifiers.length < entries.length) return "tool names cannot be mixed with +name or -name entries";
	const pattern = modifiers.find((entry) => entry.includes("*"));
	if (pattern) return `+name and -name entries take exact tool names, not patterns: ${pattern}`;
	return undefined;
}

/**
 * Apply the `+name` and `-name` entries of `entries` to `base` in order: `+name` adds a tool and
 * `-name` removes one. Other entries are ignored.
 */
export function applyToolModifiers(base: readonly string[], entries: readonly string[]): string[] {
	const tools = [...base];
	for (const entry of entries) {
		if (!isToolModifier(entry)) continue;
		const name = entry.slice(1);
		const index = tools.indexOf(name);
		if (entry.startsWith("+") && index === -1 && name) tools.push(name);
		else if (entry.startsWith("-") && index !== -1) tools.splice(index, 1);
	}
	return tools;
}

/**
 * Merge `defaultTools` of two settings layers. A list with plain tool names replaces the inherited
 * one; a list of only `+name`/`-name` entries is appended, so it modifies the inherited selection.
 */
function mergeDefaultTools(base: string[] | undefined, overrides: string[] | undefined): string[] | undefined {
	if (overrides === undefined) return base;
	// Settings files are not validated; a malformed value replaces instead of throwing here.
	if (!Array.isArray(base) || !Array.isArray(overrides) || !overrides.every(isToolModifier)) return overrides;
	return [...base, ...overrides];
}

/**
 * Resolve a merged `defaultTools` list: plain names replace `DEFAULT_TOOL_NAMES`, then `+name` adds
 * and `-name` removes a tool, in list order.
 */
function resolveDefaultTools(entries: string[]): string[] {
	const plain = entries.filter((entry) => !isToolModifier(entry));
	return applyToolModifiers(plain.length > 0 || entries.length === 0 ? plain : DEFAULT_TOOL_NAMES, entries);
}

/** Deep merge settings: project/overrides take precedence, nested objects merge recursively */
function deepMergeSettings(base: Settings, overrides: Settings): Settings {
	const merged = deepMergeObjects(base as Record<string, unknown>, overrides as Record<string, unknown>) as Settings;
	const defaultTools = mergeDefaultTools(base.defaultTools, overrides.defaultTools);
	if (defaultTools !== undefined) merged.defaultTools = defaultTools;
	return merged;
}

function parseTimeoutSetting(value: unknown, settingName: string): number | undefined {
	const timeoutMs = parseHttpIdleTimeoutMs(value);
	if (timeoutMs !== undefined) {
		return timeoutMs;
	}
	if (value !== undefined) {
		throw new Error(`Invalid ${settingName} setting: ${String(value)}`);
	}
	return undefined;
}

export type SettingsScope = "global" | "project";

export interface SettingsManagerCreateOptions {
	projectTrusted?: boolean;
}

export interface SettingsStorage {
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
}

export interface SettingsError {
	scope: SettingsScope;
	path?: string;
	error: Error;
}

/** Settings and trust reads are synchronous. Sleep instead of spinning on a contended lock. */
export function acquireSettingsLock(path: string, lockfilePath?: string): () => void {
	const options = { realpath: false, lockfilePath };
	let sleeper: Int32Array | undefined;
	for (let attempt = 1; ; attempt++) {
		try {
			return lockfile.lockSync(path, options);
		} catch (error) {
			if (attempt === 10 || (error as NodeJS.ErrnoException)?.code !== "ELOCKED") throw error;
			sleeper ??= new Int32Array(new SharedArrayBuffer(4));
			Atomics.wait(sleeper, 0, 0, 20);
		}
	}
}

type SettingsPaths = Partial<Record<SettingsScope, string>>;

export class FileSettingsStorage implements SettingsStorage {
	private globalSettingsPath: string;
	private projectSettingsPath: string;

	constructor(cwd: string, agentDir: string) {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		this.globalSettingsPath = join(resolvedAgentDir, "settings.json");
		this.projectSettingsPath = join(resolvedCwd, CONFIG_DIR_NAME, "settings.json");
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const dir = dirname(path);

		let release: (() => void) | undefined;
		try {
			// Only create directory and lock if file exists or we need to write
			const fileExists = existsSync(path);
			if (fileExists) {
				release = acquireSettingsLock(path);
			}
			const current = fileExists ? readFileSync(path, "utf-8") : undefined;
			const next = fn(current);
			if (next !== undefined) {
				// Only create directory when we actually need to write
				if (!existsSync(dir)) {
					mkdirSync(dir, { recursive: true });
				}
				if (!release) {
					release = acquireSettingsLock(path);
				}
				writeFileSync(path, next, "utf-8");
			}
		} finally {
			release?.();
		}
	}
}

export class InMemorySettingsStorage implements SettingsStorage {
	private global: string | undefined;
	private project: string | undefined;

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const current = scope === "global" ? this.global : this.project;
		const next = fn(current);
		if (next !== undefined) {
			if (scope === "global") {
				this.global = next;
			} else {
				this.project = next;
			}
		}
	}
}

/** SettingsManager structurally satisfies SettingsPort (shared/settings-port.ts); the port exists
 * so layers below `settings/` (package-manager, resource-loader) do not import the class.
 * Collapsing the port into the class would make
 * those layers depend on `settings/`, recreating the edge the port removes. */
export class SettingsManager {
	private readonly storage: SettingsStorage;
	private readonly settingsPaths: SettingsPaths;
	private globalSettings: Settings;
	private projectSettings: Settings;
	private settings: Settings;
	private projectTrusted: boolean;
	private readonly initialReads: Partial<Record<SettingsScope, { revision: string; content: string }>> = {};
	private readonly loadFailed = { global: false, project: false };
	// A missing set of nested keys means the whole field was replaced.
	private readonly modified: Record<SettingsScope, Map<keyof Settings, Set<string> | undefined>> = {
		global: new Map(),
		project: new Map(),
	};
	private writeQueue: Promise<void> = Promise.resolve();
	private errors: SettingsError[] = [];

	private constructor(storage: SettingsStorage, options: SettingsManagerCreateOptions, paths: SettingsPaths) {
		this.storage = storage;
		this.settingsPaths = paths;
		this.projectTrusted = options.projectTrusted ?? true;
		this.globalSettings = this.load("global");
		this.projectSettings = this.load("project");
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	/** Create a SettingsManager that loads from files */
	static create(
		cwd: string,
		agentDir: string = getAgentDir(),
		options: SettingsManagerCreateOptions = {},
	): SettingsManager {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		const storage = new FileSettingsStorage(resolvedCwd, resolvedAgentDir);
		return new SettingsManager(storage, options, {
			global: join(resolvedAgentDir, "settings.json"),
			project: join(resolvedCwd, CONFIG_DIR_NAME, "settings.json"),
		});
	}

	/** Create a SettingsManager from an arbitrary storage backend */
	static fromStorage(storage: SettingsStorage, options: SettingsManagerCreateOptions = {}): SettingsManager {
		return new SettingsManager(storage, options, {});
	}

	/** Create an in-memory SettingsManager (no file I/O) */
	static inMemory(settings: Partial<Settings> = {}, options: SettingsManagerCreateOptions = {}): SettingsManager {
		const storage = new InMemorySettingsStorage();
		const initialSettings = SettingsManager.migrateSettings(structuredClone(settings) as Record<string, unknown>);
		storage.withLock("global", () => JSON.stringify(initialSettings, null, 2));
		return SettingsManager.fromStorage(storage, options);
	}

	private load(scope: SettingsScope, previous?: Settings): Settings {
		this.modified[scope].clear();
		this.loadFailed[scope] = false;
		const initial = this.initialReads[scope];
		delete this.initialReads[scope];
		if (scope === "project" && !this.projectTrusted) return {};

		try {
			// Resource discovery reloads immediately after construction. Reuse only the original
			// file text once, never mutable settings, overrides, or a custom storage backend.
			const path = this.settingsPaths[scope];
			if (initial && path && !existsSync(`${path}.lock`) && getFileRevision(path) === initial.revision) {
				return SettingsManager.parse(initial.content);
			}
			const revision = !previous && path && existsSync(path) ? getFileRevision(path) : undefined;
			let content: string | undefined;
			this.storage.withLock(scope, (current) => {
				content = current;
				return undefined;
			});
			const settings = SettingsManager.parse(content);
			if (content && path && revision && getFileRevision(path) === revision) {
				this.initialReads[scope] = { revision, content };
			}
			return settings;
		} catch (error) {
			this.loadFailed[scope] = true;
			this.recordError(scope, error);
			return previous ?? {};
		}
	}

	private static parse(content: string | undefined): Settings {
		return content ? SettingsManager.migrateSettings(JSON.parse(stripBom(content))) : {};
	}

	/** Migrate old settings format to new format */
	private static migrateSettings(settings: Record<string, unknown>): Settings {
		// Migrate queueMode -> steeringMode
		if ("queueMode" in settings && !("steeringMode" in settings)) {
			settings.steeringMode = settings.queueMode;
			delete settings.queueMode;
		}

		// Migrate legacy websockets boolean -> transport enum
		if (!("transport" in settings) && typeof settings.websockets === "boolean") {
			settings.transport = settings.websockets ? "websocket" : "sse";
			delete settings.websockets;
		}

		// Migrate showCacheMissNotices -> notices.*; keys already set in notices win
		if (typeof settings.showCacheMissNotices === "boolean") {
			const shown = settings.showCacheMissNotices;
			const notices = typeof settings.notices === "object" && settings.notices !== null ? settings.notices : {};
			settings.notices = {
				cacheMisses: shown,
				cacheWarming: shown,
				compactionCosts: shown,
				reasoningDrops: shown,
				...notices,
			};
		}
		delete settings.showCacheMissNotices;

		// Migrate old skills object format to new array format
		if (
			"skills" in settings &&
			typeof settings.skills === "object" &&
			settings.skills !== null &&
			!Array.isArray(settings.skills)
		) {
			const skillsSettings = settings.skills as {
				enableSkillCommands?: boolean;
				customDirectories?: unknown;
			};
			if (skillsSettings.enableSkillCommands !== undefined && settings.enableSkillCommands === undefined) {
				settings.enableSkillCommands = skillsSettings.enableSkillCommands;
			}
			if (Array.isArray(skillsSettings.customDirectories) && skillsSettings.customDirectories.length > 0) {
				settings.skills = skillsSettings.customDirectories;
			} else {
				delete settings.skills;
			}
		}

		// Migrate retry.maxDelayMs -> retry.provider.maxRetryDelayMs
		if (
			"retry" in settings &&
			typeof settings.retry === "object" &&
			settings.retry !== null &&
			!Array.isArray(settings.retry)
		) {
			const retrySettings = settings.retry as Record<string, unknown>;
			const providerSettings =
				typeof retrySettings.provider === "object" && retrySettings.provider !== null
					? (retrySettings.provider as Record<string, unknown>)
					: undefined;
			if (
				typeof retrySettings.maxDelayMs === "number" &&
				(providerSettings?.maxRetryDelayMs === undefined || providerSettings?.maxRetryDelayMs === null)
			) {
				retrySettings.provider = {
					...(providerSettings ?? {}),
					maxRetryDelayMs: retrySettings.maxDelayMs,
				};
			}
			delete retrySettings.maxDelayMs;
		}

		return settings as Settings;
	}

	/** A copy of the effective settings: global and project settings merged, with overrides. */
	getSettings(): Settings {
		return structuredClone(this.settings);
	}

	getGlobalSettings(): Settings {
		return structuredClone(this.globalSettings);
	}

	getProjectSettings(): Settings {
		return structuredClone(this.projectSettings);
	}

	isProjectTrusted(): boolean {
		return this.projectTrusted;
	}

	setProjectTrusted(trusted: boolean): void {
		if (this.projectTrusted === trusted) return;
		this.projectTrusted = trusted;
		this.projectSettings = this.load("project", {});
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	async reload(): Promise<void> {
		await this.writeQueue;
		this.globalSettings = this.load("global", this.globalSettings);
		this.projectSettings = this.load("project", this.projectSettings);
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	/** Apply additional overrides on top of current settings */
	applyOverrides(overrides: Partial<Settings>): void {
		this.settings = deepMergeSettings(this.settings, overrides);
	}

	private updateGlobal(changes: Settings): void {
		Object.assign(this.globalSettings, changes);
		for (const field of Object.keys(changes) as (keyof Settings)[]) this.modified.global.set(field, undefined);
		this.save("global");
	}

	private saveNested(field: keyof Settings, key: string): void {
		const keys = this.modified.global.get(field) ?? new Set<string>();
		keys.add(key);
		this.modified.global.set(field, keys);
		this.save("global");
	}

	private assertProjectTrustedForWrite(): void {
		if (!this.projectTrusted) {
			throw new Error("Project is not trusted; refusing to write project settings");
		}
	}

	private recordError(scope: SettingsScope, error: unknown): void {
		const path = this.settingsPaths[scope];
		this.errors.push({
			scope,
			...(path ? { path } : {}),
			error: error instanceof Error ? error : new Error(String(error)),
		});
	}

	private save(scope: SettingsScope): void {
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
		delete this.initialReads[scope];
		if (this.loadFailed[scope]) return;

		// Snapshot only pending edits. A failed write leaves them pending for the next setter.
		const source = scope === "global" ? this.globalSettings : this.projectSettings;
		const modified = this.modified[scope];
		const edits = Array.from(modified, ([field, keys]) => {
			const value = source[field];
			if (!keys) return { field, value: typeof value === "object" ? structuredClone(value) : value };
			const patch: Record<string, unknown> = {};
			for (const key of keys) patch[key] = (value as Record<string, unknown>)[key];
			return { field, patch };
		});

		this.writeQueue = this.writeQueue
			.then(() => {
				if (scope === "project") this.assertProjectTrustedForWrite();
				this.storage.withLock(scope, (current) => {
					const merged: Record<string, unknown> = { ...SettingsManager.parse(current) };
					for (const { field, value, patch } of edits) {
						merged[field] = patch ? { ...(merged[field] as object), ...patch } : value;
					}
					return JSON.stringify(merged, null, 2);
				});
				modified.clear();
			})
			.catch((error) => this.recordError(scope, error));
	}

	private updateProjectSettings<K extends keyof Settings>(field: K, value: Settings[K]): void {
		this.assertProjectTrustedForWrite();
		// A caller can supply a value returned by another getter. Keep the two fields independent.
		const next = structuredClone(this.projectSettings);
		next[field] = structuredClone(value);
		this.projectSettings = next;
		this.modified.project.set(field, undefined);
		this.save("project");
	}

	async flush(): Promise<void> {
		await this.writeQueue;
	}

	drainErrors(): SettingsError[] {
		const drained = this.errors;
		this.errors = [];
		return drained;
	}

	getSessionDir(): string | undefined {
		const sessionDir = this.settings.sessionDir;
		return sessionDir ? normalizePath(sessionDir) : sessionDir;
	}

	getDefaultProvider(): string | undefined {
		return this.settings.defaultProvider;
	}

	getDefaultModel(): string | undefined {
		return this.settings.defaultModel;
	}

	setDefaultProvider(provider: string): void {
		this.updateGlobal({ defaultProvider: provider });
	}

	setDefaultModel(modelId: string): void {
		this.updateGlobal({ defaultModel: modelId });
	}

	setDefaultModelAndProvider(provider: string, modelId: string): void {
		this.updateGlobal({ defaultProvider: provider, defaultModel: modelId });
	}

	getSteeringMode(): "all" | "one-at-a-time" {
		return this.settings.steeringMode || SETTINGS_DEFAULTS.steeringMode;
	}

	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.updateGlobal({ steeringMode: mode });
	}

	getFollowUpMode(): "all" | "one-at-a-time" {
		return this.settings.followUpMode || SETTINGS_DEFAULTS.followUpMode;
	}

	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.updateGlobal({ followUpMode: mode });
	}

	getThemeSetting(): string | undefined {
		const value = this.settings.theme;
		if (typeof value === "string") return value;
		return undefined;
	}

	getTheme(): string | undefined {
		const theme = this.getThemeSetting();
		return theme?.includes("/") ? undefined : theme;
	}

	setTheme(theme: string): void {
		this.updateGlobal({ theme });
	}

	getDefaultThinkingLevel(): ThinkingLevel | undefined {
		return this.settings.defaultThinkingLevel;
	}

	setDefaultThinkingLevel(level: ThinkingLevel): void {
		this.updateGlobal({ defaultThinkingLevel: level });
	}

	getModelThinkingLevel(provider: string, modelId: string): ThinkingLevel | undefined {
		return this.settings.modelThinkingLevels?.[`${provider}/${modelId}`];
	}

	getAllModelThinkingLevels(): Record<string, ThinkingLevel> {
		return { ...(this.settings.modelThinkingLevels ?? {}) };
	}

	setModelThinkingLevel(provider: string, modelId: string, level: ThinkingLevel): void {
		const levels = this.globalSettings.modelThinkingLevels || {};
		levels[`${provider}/${modelId}`] = level;
		this.updateGlobal({ modelThinkingLevels: levels });
	}

	removeModelThinkingLevel(provider: string, modelId: string): void {
		if (!this.globalSettings.modelThinkingLevels) return;
		delete this.globalSettings.modelThinkingLevels[`${provider}/${modelId}`];
		if (Object.keys(this.globalSettings.modelThinkingLevels).length === 0) {
			delete this.globalSettings.modelThinkingLevels;
		}
		this.modified.global.set("modelThinkingLevels", undefined);
		this.save("global");
	}

	getTransport(): TransportSetting {
		return this.settings.transport ?? SETTINGS_DEFAULTS.transport;
	}

	setTransport(transport: TransportSetting): void {
		this.updateGlobal({ transport });
	}

	getCompactionEnabled(): boolean {
		return this.settings.compaction?.enabled ?? SETTINGS_DEFAULTS.compaction.enabled;
	}

	setCompactionEnabled(enabled: boolean): void {
		(this.globalSettings.compaction ||= {}).enabled = enabled;
		this.saveNested("compaction", "enabled");
	}

	private getCompactionThresholdPercent(): number | undefined {
		const value = this.settings.compaction?.thresholdPercent;
		if (value === undefined) return undefined;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
			throw new Error(`Invalid compaction.thresholdPercent setting: ${String(value)}. Expected a number from 0 to 100.`);
		}
		return value;
	}

	private getCompactionListSetting(field: "skipCustomTypes" | "trackCommands"): readonly string[] {
		const value = this.settings.compaction?.[field];
		if (value === undefined) return SETTINGS_DEFAULTS.compaction[field];
		if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
			throw new Error(`Invalid compaction.${field} setting: expected an array of strings.`);
		}
		return value;
	}

	private getCompactionTokenSetting(field: keyof typeof DEFAULT_COMPACTION_TOKEN_SETTINGS): number {
		const value = this.settings.compaction?.[field];
		if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) {
			throw new Error(
				`Invalid compaction.${field} setting: ${String(value)}. Expected a non-negative safe integer.`,
			);
		}
		return value ?? DEFAULT_COMPACTION_TOKEN_SETTINGS[field];
	}

	/** The cut policy's knobs. Compaction itself needs no model, so nothing here is per-model. */
	getCompactionSettings(): ResolvedCompactionSettings {
		return {
			enabled: this.getCompactionEnabled(),
			reserveTokens: this.getCompactionTokenSetting("reserveTokens"),
			keepRecentTokens: this.getCompactionTokenSetting("keepRecentTokens"),
			thresholdPercent: this.getCompactionThresholdPercent(),
			skipCustomTypes: this.getCompactionListSetting("skipCustomTypes"),
			trackCommands: this.getCompactionListSetting("trackCommands"),
		};
	}

	getBranchSummarySkipPrompt(): boolean {
		return this.settings.branchSummary?.skipPrompt ?? SETTINGS_DEFAULTS.branchSummary.skipPrompt;
	}

	getRetryEnabled(): boolean {
		return this.settings.retry?.enabled ?? SETTINGS_DEFAULTS.retry.enabled;
	}

	setRetryEnabled(enabled: boolean): void {
		(this.globalSettings.retry ||= {}).enabled = enabled;
		this.saveNested("retry", "enabled");
	}

	getRetrySettings(): { enabled: boolean; maxRetries: number; baseDelayMs: number; maxAgentDelayMs: number } {
		return {
			enabled: this.getRetryEnabled(),
			maxRetries: this.settings.retry?.maxRetries ?? SETTINGS_DEFAULTS.retry.maxRetries,
			baseDelayMs: this.settings.retry?.baseDelayMs ?? SETTINGS_DEFAULTS.retry.baseDelayMs,
			maxAgentDelayMs: this.settings.retry?.maxAgentDelayMs ?? SETTINGS_DEFAULTS.retry.maxAgentDelayMs,
		};
	}

	getHttpIdleTimeoutMs(): number {
		return parseTimeoutSetting(this.settings.httpIdleTimeoutMs, "httpIdleTimeoutMs") ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
	}

	setHttpIdleTimeoutMs(timeoutMs: number): void {
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			throw new Error(`Invalid httpIdleTimeoutMs setting: ${String(timeoutMs)}`);
		}
		this.updateGlobal({ httpIdleTimeoutMs: Math.floor(timeoutMs) });
	}

	/** Read from global settings only because warming costs money. */
	getCacheWarmingMode(): CacheWarmingMode {
		const mode = this.globalSettings.cacheWarming;
		return mode !== undefined && CACHE_WARMING_MODES.includes(mode) ? mode : SETTINGS_DEFAULTS.cacheWarming;
	}

	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.updateGlobal({ cacheWarming: mode });
	}

	getProviderRetrySettings(): { timeoutMs?: number; maxRetries?: number; maxRetryDelayMs: number } {
		return {
			timeoutMs: this.settings.retry?.provider?.timeoutMs,
			maxRetries: this.settings.retry?.provider?.maxRetries,
			maxRetryDelayMs:
				this.settings.retry?.provider?.maxRetryDelayMs ?? SETTINGS_DEFAULTS.retry.provider.maxRetryDelayMs,
		};
	}

	getWebSocketConnectTimeoutMs(): number | undefined {
		return parseTimeoutSetting(this.settings.websocketConnectTimeoutMs, "websocketConnectTimeoutMs");
	}

	getHideThinkingBlock(): boolean {
		return this.settings.hideThinkingBlock ?? SETTINGS_DEFAULTS.hideThinkingBlock;
	}

	/** Which transcript notices to show, with defaults filled in. */
	getNotices(): Required<NoticeSettings> {
		return { ...SETTINGS_DEFAULTS.notices, ...this.settings.notices };
	}

	getExternalEditorCommand(): string {
		const configuredEditor = this.settings.externalEditor;
		if (typeof configuredEditor === "string" && configuredEditor.trim() !== "") {
			return configuredEditor;
		}
		const environmentEditor = process.env.VISUAL || process.env.EDITOR;
		if (environmentEditor) {
			return environmentEditor;
		}
		return "nano";
	}

	setHideThinkingBlock(hide: boolean): void {
		this.updateGlobal({ hideThinkingBlock: hide });
	}

	/** Show or hide one transcript notice. Writes only that key, so the other notices keep following their defaults. */
	setNotice(key: keyof NoticeSettings, shown: boolean): void {
		this.globalSettings.notices = { ...this.globalSettings.notices, [key]: shown };
		this.saveNested("notices", key);
	}

	getShellPath(): string | undefined {
		const shellPath = this.settings.shellPath;
		return shellPath ? normalizePath(shellPath) : shellPath;
	}

	setShellPath(path: string | undefined): void {
		this.updateGlobal({ shellPath: path });
	}

	getQuietStartup(): QuietStartup {
		const value = this.settings.quietStartup;
		return value === true || value === "header" ? value : SETTINGS_DEFAULTS.quietStartup;
	}

	setQuietStartup(quiet: QuietStartup): void {
		this.updateGlobal({ quietStartup: quiet });
	}

	getDefaultProjectTrust(): DefaultProjectTrust {
		const value = this.globalSettings.defaultProjectTrust;
		return value === "always" || value === "never" ? value : SETTINGS_DEFAULTS.defaultProjectTrust;
	}

	setDefaultProjectTrust(defaultProjectTrust: DefaultProjectTrust): void {
		this.updateGlobal({ defaultProjectTrust });
	}

	getShellCommandPrefix(): string | undefined {
		return this.settings.shellCommandPrefix;
	}

	setShellCommandPrefix(prefix: string | undefined): void {
		this.updateGlobal({ shellCommandPrefix: prefix });
	}

	getNpmCommand(): string[] | undefined {
		return this.settings.npmCommand ? [...this.settings.npmCommand] : undefined;
	}

	setNpmCommand(command: string[] | undefined): void {
		this.updateGlobal({ npmCommand: command ? [...command] : undefined });
	}

	/**
	 * Stable ID of this installation, e.g. sent to OpenAI as its agent host ID.
	 * Created on first use. Project settings are ignored so a committed project
	 * settings file cannot give every clone the same ID.
	 */
	getOrCreateDeviceId(): string {
		if (!this.globalSettings.deviceId) {
			const deviceId = randomUUID();
			this.updateGlobal({ deviceId });
			return deviceId;
		}
		return this.globalSettings.deviceId;
	}

	getPackages(): PackageSource[] {
		return [...(this.settings.packages ?? [])];
	}

	setPackages(packages: PackageSource[]): void {
		this.updateGlobal({ packages });
	}

	setProjectPackages(packages: PackageSource[]): void {
		this.updateProjectSettings("packages", packages);
	}

	getExtensionPaths(): string[] {
		return [...(this.settings.extensions ?? [])];
	}

	setExtensionPaths(paths: string[]): void {
		this.updateGlobal({ extensions: paths });
	}

	setProjectExtensionPaths(paths: string[]): void {
		this.updateProjectSettings("extensions", paths);
	}

	getSkillPaths(): string[] {
		return [...(this.settings.skills ?? [])];
	}

	setSkillPaths(paths: string[]): void {
		this.updateGlobal({ skills: paths });
	}

	setProjectSkillPaths(paths: string[]): void {
		this.updateProjectSettings("skills", paths);
	}

	getPromptTemplatePaths(): string[] {
		return [...(this.settings.prompts ?? [])];
	}

	setPromptTemplatePaths(paths: string[]): void {
		this.updateGlobal({ prompts: paths });
	}

	setProjectPromptTemplatePaths(paths: string[]): void {
		this.updateProjectSettings("prompts", paths);
	}

	getThemePaths(): string[] {
		return [...(this.settings.themes ?? [])];
	}

	setThemePaths(paths: string[]): void {
		this.updateGlobal({ themes: paths });
	}

	setProjectThemePaths(paths: string[]): void {
		this.updateProjectSettings("themes", paths);
	}

	getEnableSkillCommands(): boolean {
		return this.settings.enableSkillCommands ?? SETTINGS_DEFAULTS.enableSkillCommands;
	}

	setEnableSkillCommands(enabled: boolean): void {
		this.updateGlobal({ enableSkillCommands: enabled });
	}

	getThinkingBudgets(): ThinkingBudgetsSettings | undefined {
		return this.settings.thinkingBudgets;
	}

	getTerminalCapabilityOverrides(): Partial<TerminalCapabilities> {
		const terminal = this.settings.terminal;
		const images = terminal?.images;
		return {
			...(images === "kitty" ? { images } : images === false ? { images: null } : {}),
			...(typeof terminal?.trueColor === "boolean" ? { trueColor: terminal.trueColor } : {}),
			...(typeof terminal?.hyperlinks === "boolean" ? { hyperlinks: terminal.hyperlinks } : {}),
		};
	}

	getShowImages(): boolean {
		return this.settings.terminal?.showImages ?? SETTINGS_DEFAULTS.terminal.showImages;
	}

	setShowImages(show: boolean): void {
		(this.globalSettings.terminal ||= {}).showImages = show;
		this.saveNested("terminal", "showImages");
	}

	getImageWidthCells(): number {
		const width = this.settings.terminal?.imageWidthCells;
		if (typeof width !== "number" || !Number.isFinite(width)) {
			return SETTINGS_DEFAULTS.terminal.imageWidthCells;
		}
		return Math.max(1, Math.floor(width));
	}

	setImageWidthCells(width: number): void {
		(this.globalSettings.terminal ||= {}).imageWidthCells = Math.max(1, Math.floor(width));
		this.saveNested("terminal", "imageWidthCells");
	}

	getClearOnShrink(): boolean {
		// Settings takes precedence, then env var, then default false
		if (this.settings.terminal?.clearOnShrink !== undefined) {
			return this.settings.terminal.clearOnShrink;
		}
		if (process.env.PI_CLEAR_ON_SHRINK === "1") return true;
		return SETTINGS_DEFAULTS.terminal.clearOnShrink;
	}

	setClearOnShrink(enabled: boolean): void {
		(this.globalSettings.terminal ||= {}).clearOnShrink = enabled;
		this.saveNested("terminal", "clearOnShrink");
	}

	getShowTerminalProgress(): boolean {
		return this.settings.terminal?.showTerminalProgress ?? SETTINGS_DEFAULTS.terminal.showTerminalProgress;
	}

	setShowTerminalProgress(enabled: boolean): void {
		(this.globalSettings.terminal ||= {}).showTerminalProgress = enabled;
		this.saveNested("terminal", "showTerminalProgress");
	}

	getTuiMode(): TuiMode {
		return this.settings.tuiMode === "regular" ? "regular" : SETTINGS_DEFAULTS.tuiMode;
	}

	setTuiMode(mode: TuiMode): void {
		this.updateGlobal({ tuiMode: mode });
	}

	getFullscreenExitOutput(): FullscreenExitOutput {
		return this.settings.fullscreenExitOutput === "resume-hint"
			? "resume-hint"
			: SETTINGS_DEFAULTS.fullscreenExitOutput;
	}

	setFullscreenExitOutput(output: FullscreenExitOutput): void {
		this.updateGlobal({ fullscreenExitOutput: output });
	}

	getFullscreenScrollbar(): ScrollViewScrollbar {
		const mode = this.settings.fullscreenScrollbar;
		return mode === "always" || mode === "hidden" ? mode : SETTINGS_DEFAULTS.fullscreenScrollbar;
	}

	setFullscreenScrollbar(mode: ScrollViewScrollbar): void {
		this.updateGlobal({ fullscreenScrollbar: mode });
	}

	getFullscreenCopyOnSelect(): boolean {
		return this.settings.fullscreenCopyOnSelect ?? SETTINGS_DEFAULTS.fullscreenCopyOnSelect;
	}

	setFullscreenCopyOnSelect(enabled: boolean): void {
		this.updateGlobal({ fullscreenCopyOnSelect: enabled });
	}

	getFullscreenWheelScrollLines(): WheelScrollLines {
		const lines = this.settings.fullscreenWheelScrollLines;
		return typeof lines === "number" && Number.isFinite(lines)
			? Math.max(1, Math.min(100, Math.floor(lines)))
			: SETTINGS_DEFAULTS.fullscreenWheelScrollLines;
	}

	setFullscreenWheelScrollLines(lines: WheelScrollLines): void {
		this.updateGlobal({
			fullscreenWheelScrollLines: lines === "auto" ? lines : Math.max(1, Math.min(100, Math.floor(lines))),
		});
	}

	getImageAutoResize(): boolean {
		return this.settings.images?.autoResize ?? SETTINGS_DEFAULTS.images.autoResize;
	}

	setImageAutoResize(enabled: boolean): void {
		(this.globalSettings.images ||= {}).autoResize = enabled;
		this.saveNested("images", "autoResize");
	}

	getBlockImages(): boolean {
		return this.settings.images?.blockImages ?? SETTINGS_DEFAULTS.images.blockImages;
	}

	setBlockImages(blocked: boolean): void {
		(this.globalSettings.images ||= {}).blockImages = blocked;
		this.saveNested("images", "blockImages");
	}

	getEnabledModels(): string[] | undefined {
		return this.settings.enabledModels;
	}

	/** The resolved `defaultTools` selection, or undefined when no settings layer sets it. */
	getDefaultTools(): string[] | undefined {
		const tools = this.settings.defaultTools;
		if (tools === undefined) return undefined;
		return resolveDefaultTools(Array.isArray(tools) ? tools.filter((tool) => typeof tool === "string") : []);
	}

	setEnabledModels(patterns: string[] | undefined): void {
		this.updateGlobal({ enabledModels: patterns });
	}

	getDoubleEscapeAction(): "fork" | "tree" | "none" {
		return this.settings.doubleEscapeAction ?? SETTINGS_DEFAULTS.doubleEscapeAction;
	}

	setDoubleEscapeAction(action: "fork" | "tree" | "none"): void {
		this.updateGlobal({ doubleEscapeAction: action });
	}

	getTreeFilterMode(): "default" | "no-tools" | "user-only" | "labeled-only" | "all" {
		const mode = this.settings.treeFilterMode;
		const valid = ["default", "no-tools", "user-only", "labeled-only", "all"];
		return mode && valid.includes(mode) ? mode : SETTINGS_DEFAULTS.treeFilterMode;
	}

	setTreeFilterMode(mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all"): void {
		this.updateGlobal({ treeFilterMode: mode });
	}

	getShowHardwareCursor(): boolean {
		return this.settings.showHardwareCursor ?? process.env.PI_HARDWARE_CURSOR === "1";
	}

	setShowHardwareCursor(enabled: boolean): void {
		this.updateGlobal({ showHardwareCursor: enabled });
	}

	getEditorPaddingX(): number {
		return this.settings.editorPaddingX ?? SETTINGS_DEFAULTS.editorPaddingX;
	}

	setEditorPaddingX(padding: number): void {
		this.updateGlobal({ editorPaddingX: Math.max(0, Math.min(3, Math.floor(padding))) });
	}

	getOutputPad(): 0 | 1 {
		return this.settings.outputPad === 0 ? 0 : SETTINGS_DEFAULTS.outputPad;
	}

	setOutputPad(padding: 0 | 1): void {
		this.updateGlobal({ outputPad: padding });
	}

	getAutocompleteMaxVisible(): number {
		return this.settings.autocompleteMaxVisible ?? SETTINGS_DEFAULTS.autocompleteMaxVisible;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.updateGlobal({ autocompleteMaxVisible: Math.max(3, Math.min(20, Math.floor(maxVisible))) });
	}

	getCodeBlockIndent(): string {
		return this.settings.markdown?.codeBlockIndent ?? SETTINGS_DEFAULTS.markdown.codeBlockIndent;
	}

	getMermaidRenderingMode(): MermaidRenderingMode {
		const mode = this.settings.markdown?.mermaid;
		return mode === "off" || mode === "final" ? mode : SETTINGS_DEFAULTS.markdown.mermaid;
	}

	setMermaidRenderingMode(mode: MermaidRenderingMode): void {
		this.globalSettings.markdown ??= {};
		this.globalSettings.markdown.mermaid = mode;
		this.saveNested("markdown", "mermaid");
	}

	getWarnings(): WarningSettings {
		return { ...(this.settings.warnings ?? {}) };
	}

	setWarnings(warnings: WarningSettings): void {
		this.updateGlobal({ warnings: { ...warnings } });
	}
}
