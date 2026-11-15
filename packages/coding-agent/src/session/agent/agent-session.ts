/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	type AgentContext,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	type AgentToolCallOutcome,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	runToolCall,
	type ThinkingLevel,
} from "pi-agent-core";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	contentText,
	getCurrentTools,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	modelsAreEqual,
	retryDelayMs,
	type AssistantMessage,
	type AuthResult,
	type ImageContent,
	type Model,
	type ProviderHeaders,
	type RetryCallbacks,
	type SystemMessage,
	type TextContent,
	type ToolResultMessage,
	type Usage,
	type UserMessage,
} from "pi-ai";
import { resetApiProviders, streamSimple } from "pi-ai/compat";
import { sleep } from "pi-ai/utils/http/sleep";
import { normalizeToolResultImages } from "../../utils/image/image-process.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "../../models/auth/auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "../../tools/bash/bash-executor.ts";
import type { CacheWarmer, CacheWarmingStatus } from "../../models/observability/cache-warmer.ts";
import {
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateTokens,
	generateBranchSummary,
	prepareCompaction,
	shouldCompact,
	exceedsCompactionThreshold,
	runDefaultSessionCompaction,
	pickCompactionFields,
} from "../compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "../../shared/settings/defaults.ts";
import {
	type AgentActivityOutcome,
	type BoundaryContextPreview,
	type ContextUsage,
	type ExecuteToolOptions,
	ExtensionRunner,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ReplacedSessionContext,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionBoundaryDraft,
	type SessionCompactFailedEvent,
	type SessionStartEvent,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolInfo,
	type ToolLoadout,
	type TreePreparation,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "../../core/extensions/index.ts";
import { type BeforeAgentStartTrigger, emitSessionShutdownEvent } from "../../core/extensions/host/runner.ts";
import { createToolNameMatcher, isMcpToolName } from "../../shared/view/mcp-servers.ts";
import {
	type BashExecutionMessage,
	type CustomMessage,
	convertToLlm,
	invalidateConvertToLlmCacheForMessage,
} from "../../shared/schema/messages.ts";
import { ModelRegistry } from "../../models/catalog/model-registry.ts";
import type { ModelRuntime } from "../../models/routing/model-runtime.ts";
import { NestedToolCallRunner } from "../nested-tool-calls.ts";
import type { PromptTemplate } from "../../resources/prompt-templates.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "../../resources/resource-loader.ts";
import { exportSessionToJsonl } from "../../persistence/session-export.ts";
import {
	type BranchSummaryEntry,
	type CompactionEntry,
	type ContextEditEntry,
	getLatestCompactionEntry,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
} from "../../persistence/session-manager.ts";
import {
	applyToolModifiers,
	type CacheWarmingMode,
	DEFAULT_TOOL_NAMES,
	type SettingsManager,
} from "../../settings/settings-manager.ts";
import type { SlashCommandInfo } from "../../shared/view/slash-commands.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo, isSyntheticPath, type SourceInfo } from "../../shared/view/source-info.ts";
import {
	buildSystemPrompt,
	type NormalizedBuildSystemPromptOptions,
} from "../../resources/system-prompt.ts";
import { type BashOperations, createLocalBashOperations } from "../../tools/bash/bash.ts";
import { createAllToolDefinitions } from "../../tools/index.ts";
import { createToolDefinitionFromAgentTool } from "../../tools/tool-definition-wrapper.ts";
import { addUsageToTotals, combineUsage, createUsageTotals } from "../usage-totals.ts";
import {
	findLatestResponse,
	getBranchSelection,
	getVirtualModelState,
	isVirtualModel,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelStateData,
} from "../../models/routing/virtual-models.ts";

import {
	parseSkillBlock,
	withoutDeletedHeaders,
	estimateMessagesTokens,
} from "./types.ts";
import type {
	ParsedSkillBlock,
	AgentSessionEvent,
	AgentSessionEventListener,
	AgentSessionConfig,
	ExtensionBindings,
	QueuedInputDisposition,
	PromptDisposition,
	PromptOptions,
	ModelMutationOptions,
	ModelCycleResult,
	SessionStats,
	ToolDefinitionEntry,
} from "./types.ts";

export type {
	ParsedSkillBlock,
	AgentSessionEvent,
	AgentSessionEventListener,
	AgentSessionConfig,
	ExtensionBindings,
	QueuedInputDisposition,
	PromptDisposition,
	PromptOptions,
	ModelMutationOptions,
	ModelCycleResult,
	SessionStats,
	ToolDefinitionEntry,
} from "./types.ts";
export {
	parseSkillBlock,
	withoutDeletedHeaders,
	estimateMessagesTokens,
} from "./types.ts";

import {
	sessionSetSessionName,
	sessionNavigateTree,
	sessionGetUserMessagesForForking,
	sessionGetSessionStats,
	sessionGetContextUsage,
	sessionExportToJsonl,
	sessionGetLastAssistantText,
} from "./inspect.ts";

import {
	sessionCompact,
	sessionAbortCompaction,
	sessionAbortBranchSummary,
	session_checkCompaction,
	session_runAutoCompaction,
	sessionSetAutoCompactionEnabled,
	sessionAutoCompactionEnabled,
} from "./compaction.ts";
import type { SessionCompactionAccess } from "./compaction.ts";
import {
	sessionExecuteBash,
	sessionRecordBashResult,
	sessionAbortBash,
	sessionIsBashRunning,
	sessionHasPendingBashMessages,
	session_flushPendingBashMessages,
} from "./bash.ts";

import {
	sessionGetActiveToolNames,
	sessionGetCallableToolNames,
	sessionGetAllTools,
	sessionGetToolDefinition,
	sessionSetActiveToolsByName,
	session_setActiveTools,
	session_isAllowedTool,
	session_getCallableTools,
	session_applyToolLoadout,
	session_refreshToolRegistry,
	session_isActivatedOnRegistration,
} from "./tools.ts";
import type { SessionToolsAccess } from "./tools.ts";
import {
	sessionBindExtensions,
	sessionExtendResourcesFromExtensions,
	session_applyExtensionBindings,
	session_bindExtensionCore,
} from "./extensions.ts";
import type { SessionExtensionBindAccess } from "./extensions.ts";

import {
	session_dispatchTurnEndBoundary,
	session_installAgentBoundaryHooks,
	session_refreshFinalizedContext,
	session_applyBoundaryDrafts,
	session_createBoundaryPreviewManager,
	session_getPendingBoundaryMessages,
	session_buildBoundaryContext,
	session_commitBoundaryDrafts,
	session_reportInvalidBoundaryContinuation,
	session_runBeforeSettleBoundary,
} from "./boundary.ts";
import type { SessionBoundaryAccess } from "./boundary.ts";
import {
	session_installAgentNextTurnRefresh,
	session_rebuildSystemPrompt,
	session_preparePromptAndToolLoadout,
	session_installHiddenDeclarationsProjection,
	session_installAgentForcedPromptProjection,
	session_startRun,
	session_prepareRun,
	session_runInputHandlers,
	session_normalizePromptImages,
	sessionPrompt,
	session_tryExecuteExtensionCommand,
	session_expandSkillCommand,
} from "./prompting.ts";
import type { SessionPromptingAccess } from "./prompting.ts";
import {
	session_handlePostAgentRun,
	session_queueUserInput,
	sessionSteer,
	sessionFollowUp,
	session_queueSteer,
	session_queueFollowUp,
	session_throwIfExtensionCommand,
	session_emitQueueUpdate,
	sessionClearQueue,
	sessionPendingMessageCount,
	sessionGetSteeringMessages,
	sessionGetFollowUpMessages,
} from "./queue.ts";
import type { SessionQueueAccess } from "./queue.ts";
import { createAgentSessionState } from "./state.ts";

/** Next index in a cyclic model list. `undefined` means nothing to switch to. */
function getNextCycleIndex(
	currentIndex: number,
	length: number,
	direction: "forward" | "backward",
): number | undefined {
	if (length === 0) return undefined;
	// The active model can sit outside the list (scoped models, or a model disabled meanwhile), so
	// forward starts at the first entry and backward at the last instead of skipping one.
	if (currentIndex === -1) return direction === "forward" ? 0 : length - 1;
	if (length === 1) return undefined;
	return direction === "forward" ? (currentIndex + 1) % length : (currentIndex - 1 + length) % length;
}

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	_scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];

	/** Grouped per-ownership state — see agent-session-state.ts for the ownership map. */
	readonly _state = createAgentSessionState();
	/** Run lifecycle state. */
	get _run() {
		return this._state.run;
	}
	/** Pending-message queues. */
	get _queue() {
		return this._state.queue;
	}
	/** Recovery task abort handles. */
	get _recovery() {
		return this._state.recovery;
	}
	/** Extension callback bindings. */
	get _ext() {
		return this._state.extension;
	}

	/**
	 * Access shims for the `agent-session-*.ts` helper modules. Each opens a short-lived view over
	 * this session's fields, which is what keeps those helpers free of `import type { AgentSession }`
	 * (that import would close a module cycle). Helpers only read through these views.
	 *
	 * `_refreshToolRegistry` is the one exception: it *writes* `_toolDefinitions`, `_toolPromptSnippets`,
	 * `_toolPromptGuidelines` and `_toolRegistry` as its way of installing a new registry. It is called
	 * with `this` instead of `this._toolsAccess()`, so those assignments land on the real fields;
	 * passing a throwaway view would silently discard them.
	 */
	private _toolsAccess(): SessionToolsAccess {
		return {
			agent: this.agent,
			_toolRegistry: this._toolRegistry,
			_toolDefinitions: this._toolDefinitions,
			_toolPromptSnippets: this._toolPromptSnippets,
			_toolPromptGuidelines: this._toolPromptGuidelines,
			_baseToolDefinitions: this._baseToolDefinitions,
			_customTools: this._customTools,
			_extensionRunner: this._extensionRunner,
			_allowedTools: this._allowedTools,
			_allowlistFiltersMcp: this._allowlistFiltersMcp,
			_excludedTools: this._excludedTools,
			_pendingToolNames: this._pendingToolNames,
			_rebuildSystemPrompt: (toolNames: string[]) => this._rebuildSystemPrompt(toolNames),
			_setHiddenDeclarations: (hidden: ReadonlySet<string>) => this._setHiddenDeclarations(hidden),
		};
	}

	private _boundaryAccess(): SessionBoundaryAccess {
		return {
			_run: this._run,
			_queue: this._queue,
			agent: this.agent,
			sessionManager: this.sessionManager,
			_cwd: this._cwd,
			_extensionRunner: this._extensionRunner,
			emit: (event: AgentSessionEvent) => this._emit(event),
			applyBoundaryDrafts: (manager: SessionManager, drafts: SessionBoundaryDraft[]) =>
				this._applyBoundaryDrafts(manager, drafts),
			buildBoundaryContext: (drafts: SessionBoundaryDraft[], boundary: "turn_end" | "agent_before_settle") =>
				this._buildBoundaryContext(drafts, boundary),
			commitBoundaryDrafts: (drafts: SessionBoundaryDraft[]) => this._commitBoundaryDrafts(drafts),
			createBoundaryPreviewManager: (drafts: SessionBoundaryDraft[]) => this._createBoundaryPreviewManager(drafts),
			getPendingBoundaryMessages: () => this._getPendingBoundaryMessages(),
			flushPendingCustomMessages: () => this._flushPendingCustomMessages(),
			reportInvalidBoundaryContinuation: (event: "turn_end" | "agent_before_settle") =>
				this._reportInvalidBoundaryContinuation(event),
		};
	}

	private _queueAccess(): SessionQueueAccess {
		return {
			_queue: this._queue,
			_run: this._run,
			agent: this.agent,
			isStreaming: this.isStreaming,
			promptTemplates: this.promptTemplates,
			extensionRunnerGetCommand: (name: string) => this._extensionRunner.getCommand(name),
			emit: (event: AgentSessionEvent) => this._emit(event),
			finishCancelledRetry: () => this._finishCancelledRetry(),
			isRetryableError: (message: AssistantMessage) => this._isRetryableError(message),
			prepareRetry: (message: AssistantMessage) => this._prepareRetry(message),
			checkCompaction: (message: AssistantMessage) => this._checkCompaction(message),
			runInputHandlers: (
				text: string,
				images: ImageContent[] | undefined,
				source: InputSource,
				streamingBehavior?: "steer" | "followUp",
			) => this._runInputHandlers(text, images, source, streamingBehavior),
			expandSkillCommand: (text: string) => this._expandSkillCommand(text),
			queueSteer: (text: string, images?: ImageContent[]) => this._queueSteer(text, images),
			queueFollowUp: (text: string, images?: ImageContent[]) => this._queueFollowUp(text, images),
		};
	}

	private _compactionAccess(): SessionCompactionAccess {
		return {
			_recovery: this._recovery,
			_run: this._run,
			agent: this.agent,
			sessionManager: this.sessionManager,
			settingsManager: this.settingsManager,
			getModel: () => this.model,
			_extensionRunner: this._extensionRunner,
			emit: (event: AgentSessionEvent) => this._emit(event),
			getSummarizationRequestAuth: (model: Model<any>, signal?: AbortSignal) =>
				this._getRequiredRequestAuth(model, signal),
			summarizationRetryCallbacks: (
				ctx:
					| { source: "branchSummary" }
					| { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
			) => this._summarizationRetryCallbacks(ctx),
			refreshFinalizedContext: () => this._refreshFinalizedContext(),
			resolveIdleWaitIfIdle: () => this._resolveIdleWaitIfIdle(),
			emitSessionCompactFailed: (event: Omit<SessionCompactFailedEvent, "type">) =>
				this._emitSessionCompactFailed(event),
			omitRecoveryAttempt: (message: AssistantMessage) => this._omitRecoveryAttempt(message),
			modelForMessage: (message: AssistantMessage) => this._modelForMessage(message),
			abort: () => this.abort(),
		};
	}

	private _promptingAccess(): SessionPromptingAccess {
		const session = this;
		return {
			_queue: this._queue,
			_recovery: this._recovery,
			_run: this._run,
			agent: this.agent,
			settingsManager: this.settingsManager,
			resourceLoader: this._resourceLoader,
			promptTemplates: this.promptTemplates,
			isStreaming: this.isStreaming,
			getModel: () => session.model,
			_cwd: this._cwd,
			_pendingToolNames: this._pendingToolNames,
			_hiddenDeclarations: this._hiddenDeclarations,
			_toolRegistry: this._toolRegistry,
			_toolPromptSnippets: this._toolPromptSnippets,
			_toolPromptGuidelines: this._toolPromptGuidelines,
			get _baseSystemPromptOptions() {
				return session._baseSystemPromptOptions;
			},
			get _runSystemPromptOptions() {
				return session._runSystemPromptOptions;
			},
			setRunSystemPromptOptions: (options: NormalizedBuildSystemPromptOptions | undefined) => {
				session._runSystemPromptOptions = options;
			},
			setBaseSystemPromptOptions: (options: NormalizedBuildSystemPromptOptions) => {
				session._baseSystemPromptOptions = options;
			},
			_extensionRunner: this._extensionRunner,
			_modelRuntime: this._modelRuntime,
			limitsModel: () => session._limitsModel(),
			applyToolLoadout: (toolNames: string[]) => session._applyToolLoadout(toolNames),
			compactBeforeNextAssistantResponse: (context: any) => session._compactBeforeNextAssistantResponse(context),
			checkCompaction: (message: AssistantMessage, skipAbortedCheck?: boolean) =>
				session._checkCompaction(message, skipAbortedCheck),
			emitAgentSettled: () => session._emitAgentSettled(),
			expandSkillCommand: (text: string) => session._expandSkillCommand(text),
			findLastAssistantMessage: () => session._findLastAssistantMessage(),
			finishCancelledRetry: () => session._finishCancelledRetry(),
			flushPendingBashMessages: () => session._flushPendingBashMessages(),
			flushPendingCustomMessages: () => session._flushPendingCustomMessages(),
			handlePostAgentRun: () => session._handlePostAgentRun(),
			normalizePromptImages: (images: ImageContent[] | undefined) => session._normalizePromptImages(images),
			preparePromptAndToolLoadout: (options: NormalizedBuildSystemPromptOptions, messages?: AgentMessage[]) =>
				session._preparePromptAndToolLoadout(options, messages),
			prepareRun: (trigger: BeforeAgentStartTrigger) => session._prepareRun(trigger),
			queueFollowUp: (text: string, images?: ImageContent[]) => session._queueFollowUp(text, images),
			queueSteer: (text: string, images?: ImageContent[]) => session._queueSteer(text, images),
			recordSelection: () => session._recordSelection(),
			resolveIdleWaitIfIdle: () => session._resolveIdleWaitIfIdle(),
			runBeforeSettleBoundary: () => session._runBeforeSettleBoundary(),
			runInputHandlers: (
				text: string,
				images: ImageContent[] | undefined,
				source: InputSource,
				streamingBehavior?: "steer" | "followUp",
			) => session._runInputHandlers(text, images, source, streamingBehavior),
			startRun: (trigger: BeforeAgentStartTrigger, onStarted?: () => void) => session._startRun(trigger, onStarted),
			tryExecuteExtensionCommand: (text: string) => session._tryExecuteExtensionCommand(text),
			prompt: (text: string, options?: PromptOptions) => session.prompt(text, options),
		};
	}

	private _extensionBindAccess(): SessionExtensionBindAccess {
		const session = this;
		return {
			_ext: this._ext,
			agent: this.agent,
			sessionManager: this.sessionManager,
			settingsManager: this.settingsManager,
			promptTemplates: this.promptTemplates,
			getSystemPrompt: () => session.systemPrompt,
			getThinkingLevel: () => session.thinkingLevel,
			getModel: () => session.model,
			getPendingMessageCount: () => session.pendingMessageCount,
			isIdle: () => session.isIdle,
			_cwd: this._cwd,
			_extensionRunner: this._extensionRunner,
			_sessionStartEvent: this._sessionStartEvent,
			_resourceLoader: this._resourceLoader,
			_modelRuntime: this._modelRuntime,
			_scopedModels: this._scopedModels,
			_baseSystemPromptOptions: this._baseSystemPromptOptions,
			emit: (event: AgentSessionEvent) => session._emit(event),
			rebuildSystemPrompt: (toolNames: string[]) => session._rebuildSystemPrompt(toolNames),
			refreshToolRegistry: (options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }) =>
				session._refreshToolRegistry(options),
			refreshCurrentModelFromRegistry: () => session._refreshCurrentModelFromRegistry(),
			getCallableTools: (active?: ReadonlySet<string>) => session._getCallableTools(active),
			executeNestedToolCall: (callerId: string, name: string, args: unknown, options?: ExecuteToolOptions) =>
				session._executeNestedToolCall(callerId, name, args, options ?? {}),
			abort: () => session.abort(),
			compact: (customInstructions?: string) => session.compact(customInstructions),
			getActiveToolNames: () => session.getActiveToolNames(),
			getAllTools: () => session.getAllTools(),
			getContextUsage: () => session.getContextUsage(),
			prompt: (text: string, options?: unknown) => session.prompt(text, options as PromptOptions | undefined),
			sendCustomMessage: (message: unknown, options?: unknown) =>
				session.sendCustomMessage(message as any, options as any),
			sendUserMessage: (content: unknown, options?: unknown) =>
				session.sendUserMessage(content as any, options as any),
			setActiveToolsByName: (toolNames: string[]) => session.setActiveToolsByName(toolNames),
			setModel: (model: Model<any>, options?: unknown) => session.setModel(model, options as ModelMutationOptions | undefined),
			setSessionName: (name: string) => session.setSessionName(name),
			setThinkingLevel: (level: ThinkingLevel) => session.setThinkingLevel(level),
		};
	}

	_resourceLoader: ResourceLoader;
	_customTools: ToolDefinition[];
	_baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	_cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	/** Extension runner; replaced wholesale on extension reload (see `reloadExtensions()`). */
	_extensionRunner!: ExtensionRunner;
	private _initialActiveToolNames?: string[];
	/**
	 * Tools of the restored or reloaded loadout that are not registered yet, such as tools of MCP
	 * servers that are still connecting. They are activated when they are registered, and dropped when
	 * `setActiveToolsByName()` deactivates a tool or the next agent run starts.
	 */
	_pendingToolNames = new Set<string>();
	private _usesDefaultTools: boolean;
	private _defaultToolModifiers: string[];
	/** Matches the `--tools` entries: tool names or patterns. */
	_allowedTools?: (name: string) => boolean;
	/**
	 * Whether the allowlist filters MCP tools: it is empty (`--no-tools`) or names an MCP tool
	 * (`mcp__*`). Otherwise it keeps MCP tools registered for codemode and tool_search.
	 */
	_allowlistFiltersMcp = false;
	_excludedTools?: (name: string) => boolean;
	private _baseToolsOverride?: Record<string, AgentTool>;
	_sessionStartEvent: SessionStartEvent;

	_modelRuntime: ModelRuntime;
	private _cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;

	// Tool registry for extension getTools/setTools
	_toolRegistry: Map<string, AgentTool> = new Map();
	/** Created on the first `ctx.executeTool()` call. */
	private _nestedToolCalls: NestedToolCallRunner | undefined;
	/** Declared tools whose declarations requests leave out, from `prepareLoadout` hooks. */
	_hiddenDeclarations: ReadonlySet<string> = new Set();
	_toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	_toolPromptSnippets: Map<string, string> = new Map();
	_toolPromptGuidelines: Map<string, string[]> = new Map();

	_baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	/** Prompt options after before_agent_start mutations for the active run. */
	_runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._cacheWarmer = config.cacheWarmer;
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = (entry) => this._emit({ type: "entry_appended", entry });
		}
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		if (config.allowedToolNames) {
			this._allowedTools = createToolNameMatcher(config.allowedToolNames);
			this._allowlistFiltersMcp =
				config.allowedToolNames.length === 0 || config.allowedToolNames.some((entry) => entry.startsWith("mcp__"));
		}
		this._excludedTools = config.excludedToolNames ? createToolNameMatcher(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();
		this._installAgentRequestProjection();
		this._installAgentBoundaryHooks();
		this._installHiddenDeclarationsProjection();
		this._installAgentForcedPromptProjection();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
		if (this._usesDefaultTools) this._restoreToolsFromTranscript(this._defaultToolModifiers);
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	async _getSummarizationRequestAuth(
		selectedModel: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		thinkingLevel: ThinkingLevel;
	}> {
		// Route a virtual model first: summaries size their input and output from the model they get.
		const { model, thinkingLevel } = isVirtualModel(selectedModel)
			? await this._modelRuntime.resolveModel(selectedModel, convertToLlm(this.messages), {
					reason: "direct",
					thinkingLevel: this.thinkingLevel,
					signal,
				})
			: { model: selectedModel, thinkingLevel: this.thinkingLevel };
		if (this.agent.streamFunction === streamSimple) {
			return { ...(await this._getRequiredRequestAuth(model, signal)), thinkingLevel };
		}

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model, thinkingLevel };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
				thinkingLevel,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			return { model, thinkingLevel };
		}
	}

	/**
	 * The model whose limits apply to `message`, or undefined when the message came from another
	 * model. Under a virtual selection, that is the physical model that produced it.
	 */
	_modelForMessage(message: AssistantMessage): Model<any> | undefined {
		const model = this.model;
		if (model && isVirtualModel(model)) return this._modelRuntime.getPhysicalModel(message.provider, message.model);
		return model?.provider === message.provider && model.id === message.model ? model : undefined;
	}

	/** Record the live model and thinking level on the current branch, so a resume restores them. */
	_recordSelection(): void {
		const branch = this.sessionManager.getBranch();
		this._recordModelSelection(branch);
		this._recordThinkingLevel(branch);
	}

	/**
	 * Record the model on the current branch when the branch implies another one. Tree navigation
	 * can leave the latest `model_change` on another branch; responses cannot record a virtual
	 * selection because they name physical models. Responses do record a physical selection unless
	 * the branch holds a virtual one; checking a physical selection against responses would record
	 * it on every prompt while `prepareRequest` redirects to another model.
	 */
	_recordModelSelection(branch: SessionEntry[]): void {
		const model = this.model;
		if (!model) return;
		const getModel = (provider: string, modelId: string) => this._modelRuntime.getModel(provider, modelId);
		const recorded = getBranchSelection(branch, getModel);
		if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
		const recordedModel = getModel(recorded.provider, recorded.modelId);
		if (!isVirtualModel(model) && !(recordedModel && isVirtualModel(recordedModel))) return;
		this.sessionManager.appendModelChange(model.provider, model.id);
	}

	/**
	 * Record the thinking level on the current branch when the branch implies another one.
	 * Tree navigation can leave the latest `thinking_level_change` on another branch. The recorded
	 * level is compared after clamping to the current model, so a level clamped on resume (e.g.
	 * `xhigh` running as `high`) is not recorded over the requested one.
	 */
	_recordThinkingLevel(branch: SessionEntry[]): void {
		const recorded = branch.findLast((entry) => entry.type === "thinking_level_change");
		if (!recorded) return;
		const recordedLevel = recorded.thinkingLevel as ThinkingLevel;
		const availableLevels = this.getAvailableThinkingLevels();
		const effective = availableLevels.includes(recordedLevel)
			? recordedLevel
			: this._clampThinkingLevel(recordedLevel, availableLevels);
		if (effective === this.thinkingLevel) return;
		this.sessionManager.appendThinkingLevelChange(this.thinkingLevel);
	}

	/** The model whose limits apply to the conversation. */
	_limitsModel(): Model<any> | undefined {
		return this.routedModel?.model ?? this.model;
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = (context) => this._beforeToolCall(context);
		this.agent.afterToolCall = (context) => this._afterToolCall(context);
	}

	/** `tool_call` handlers. `parentToolCallId` is set for calls another tool made. */
	private async _beforeToolCall(
		{ toolCall, args }: BeforeToolCallContext,
		parentToolCallId?: string,
	): Promise<BeforeToolCallResult | undefined> {
		const runner = this._extensionRunner;
		if (!runner.hasHandlers("tool_call")) {
			return undefined;
		}

		try {
			return await runner.emitToolCall({
				type: "tool_call",
				toolName: toolCall.name,
				toolCallId: toolCall.id,
				...(parentToolCallId ? { parentToolCallId } : {}),
				input: args as Record<string, unknown>,
			});
		} catch (err) {
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}
	}

	/** `tool_result` handlers and image normalization. `parentToolCallId` is set for calls another tool made. */
	private async _afterToolCall(
		{ toolCall, args, result, isError }: AfterToolCallContext,
		parentToolCallId?: string,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this._extensionRunner;
		const hookResult = runner.hasHandlers("tool_result")
			? await runner.emitToolResult({
					type: "tool_result",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					...(parentToolCallId ? { parentToolCallId } : {}),
					input: args as Record<string, unknown>,
					content: result.content,
					details: result.details,
					...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
					isError,
					usage: result.usage,
				})
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		const resizeOptions = this._limitsModel()?.inputLimits?.images?.resize;
		const normalizedContent = await normalizeToolResultImages(content, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
			...(resizeOptions ? { resizeOptions } : {}),
		});

		if (!hookResult && normalizedContent === content) {
			return undefined;
		}

		// The hook result already dropped structured content that replaced content no longer matches.
		return {
			content: normalizedContent,
			details: hookResult?.details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}

	/**
	 * Run a call that the tool call `parentToolCallId` made through `ctx.executeTool()`. It goes
	 * through the agent's tool pipeline with the session's hooks, against the callable tools.
	 */
	async _executeNestedToolCall(
		parentToolCallId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
	): Promise<AgentToolCallOutcome> {
		this._nestedToolCalls ??= new NestedToolCallRunner({
			getTools: () => this._getCallableTools(),
			isSequential: () => this.agent.toolExecution === "sequential",
			runToolCall: (toolCall, parentId, signal, onUpdate) => {
				const assistantMessage = this._findLastAssistantMessage();
				if (!assistantMessage) {
					return Promise.resolve({
						toolCall,
						result: { content: [{ type: "text", text: "No assistant message issued this call" }], details: {} },
						isError: true,
					});
				}
				return runToolCall(toolCall, {
					tools: this._getCallableTools(),
					assistantMessage,
					context: { messages: this.agent.state.messages, tools: this.agent.state.tools },
					beforeToolCall: (context) => this._beforeToolCall(context, parentId),
					afterToolCall: (context) => this._afterToolCall(context, parentId),
					signal,
					onUpdate,
				});
			},
			emit: async (event) => {
				await this._extensionRunner.emit(event);
				this._emit(event);
			},
		});
		return this._nestedToolCalls.execute(parentToolCallId, name, args, options);
	}

	/** Whether `projection`, the current session projection, exceeds the compaction threshold of `model`. */
	private _exceedsCompactionThreshold(model: Model<any>, projection: SessionProjection): boolean {
		return exceedsCompactionThreshold(
			model,
			projection,
			this.sessionManager.getBranch(),
			this.settingsManager.getCompactionSettings(this.model),
		);
	}

	async _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext> {
	/**
	 * Read path is the projection: request and compaction contexts always take messages from the
	 * SessionManager projection (persisted source of truth), deliberately overriding agent
	 * state. Streaming-tail messages are re-added by the boundary refresh
	 * (`session_refreshFinalizedContext`). Copy the messages array before handing it out; the loop pushes into it.
	 * Do NOT simplify these to `agent.state.messages`.
	 */
		const projection = this.sessionManager.buildSessionProjection();
		// A virtual selection is checked in prepareRequest, against the model the request is routed to.
		const model = this.model;
		if (!model || isVirtualModel(model) || !this._exceedsCompactionThreshold(model, projection)) {
			return { ...context, messages: projection.messages.slice() };
		}
		await this._runAutoCompaction("threshold", false);
		return { ...context, messages: this.sessionManager.buildSessionProjection().messages.slice() };
	}

	private _installAgentRequestProjection(): void {
		const previousPrepareRequest = this.agent.prepareRequest;
		this.agent.prepareRequest = async (request, signal) => {
			const failed = this._run.failedResponse;
			this._run.failedResponse = undefined;
			const prepare = async () => {
				const projection = this.sessionManager.buildSessionProjection();
				const canonicalContext = {
					...request.context,
					messages: projection.messages.slice(),
					// Messages declare the provider-visible loadout; context.tools keeps executable implementations.
					tools: this.agent.state.tools.slice(),
				};
				const previous = await previousPrepareRequest?.(
					{
						...request,
						context: canonicalContext,
						model: this.agent.state.model,
						thinkingLevel: this.agent.state.thinkingLevel,
					},
					signal,
				);
				return { previous, context: previous?.context ?? canonicalContext, projection };
			};
			let { previous, context, projection } = await prepare();
			const model = previous?.model ?? this.agent.state.model;
			const thinkingLevel = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
			if (!isVirtualModel(model)) return { ...previous, context, model, thinkingLevel };

			// The selection stays in agent state; only this request uses the routed model. A routing
			// failure rejects, which ends the run with an error response. Only messages the user wrote
			// start a turn; extension messages can follow them, e.g. from before_agent_start.
			const lastResponse = context.messages.findLastIndex((message) => message.role === "assistant");
			const userTurn = context.messages.slice(lastResponse + 1).some((message) => message.role === "user");
			const state = getVirtualModelState(this.sessionManager.getBranch(), model.provider, model.id);
			const route = await this._modelRuntime.resolveModel(model, convertToLlm(context.messages), {
				reason: failed ? "retry" : userTurn ? "user" : "continuation",
				thinkingLevel,
				signal,
				failed,
				state,
			});
			if (route.state !== undefined && route.state !== state) {
				const data: VirtualModelStateData = { provider: model.provider, modelId: model.id, state: route.state };
				const entry = this.sessionManager.getEntry(
					this.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data),
				);
				if (entry) this._emit({ type: "entry_appended", entry });
			}
			// The route stands: the router already decided this request. The state entry does not change
			// the projection.
			if (this._exceedsCompactionThreshold(route.model, projection)) {
				await this._runAutoCompaction("threshold", false);
				({ previous, context } = await prepare());
			}
			return { ...previous, context, model: route.model, thinkingLevel: route.thinkingLevel };
		};
	}

	async _dispatchTurnEndBoundary(
		message: AssistantMessage,
		toolResults: ToolResultMessage[],
	): Promise<boolean> {
		return session_dispatchTurnEndBoundary(this._boundaryAccess(), message, toolResults);
	}

	private _installAgentBoundaryHooks(): void {
		return session_installAgentBoundaryHooks(this._boundaryAccess(), (message, toolResults) => this._dispatchTurnEndBoundary(message, toolResults));
	}

	private _installAgentNextTurnRefresh(): void {
		return session_installAgentNextTurnRefresh(this._promptingAccess());
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	_refreshFinalizedContext(): void {
		return session_refreshFinalizedContext(this.agent, this.sessionManager);
	}

	_applyBoundaryDrafts(manager: SessionManager, drafts: SessionBoundaryDraft[]): SessionEntry[] {
		return session_applyBoundaryDrafts(this._boundaryAccess(), manager, drafts);
	}

	_createBoundaryPreviewManager(drafts: SessionBoundaryDraft[]): SessionManager {
		return session_createBoundaryPreviewManager(this._boundaryAccess(), drafts);
	}

	_getPendingBoundaryMessages(): AgentMessage[] {
		return session_getPendingBoundaryMessages(this._boundaryAccess());
	}

	_buildBoundaryContext(
		drafts: SessionBoundaryDraft[],
		boundary: "turn_end" | "agent_before_settle",
	): BoundaryContextPreview {
		return session_buildBoundaryContext(this._boundaryAccess(), drafts, boundary);
	}

	_commitBoundaryDrafts(drafts: SessionBoundaryDraft[]): void {
		return session_commitBoundaryDrafts(this._boundaryAccess(), drafts);
	}

	_reportInvalidBoundaryContinuation(event: "turn_end" | "agent_before_settle"): void {
		return session_reportInvalidBoundaryContinuation(this._boundaryAccess(), event);
	}

	/** Emit an event to all listeners */
	_emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	_emitQueueUpdate(): void {
		session_emitQueueUpdate(this._queueAccess());
	}

	async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._run.idleWaitPromise) {
			this._run.idleWaitPromise = new Promise((resolve) => {
				this._run.resolveIdleWait = resolve;
			});
		}
		return this._run.idleWaitPromise;
	}

	_resolveIdleWaitIfIdle(): void {
		if (!this.isIdle || !this._run.resolveIdleWait) {
			return;
		}
		const resolve = this._run.resolveIdleWait;
		this._run.idleWaitPromise = undefined;
		this._run.resolveIdleWait = undefined;
		resolve();
	}

	async _emitAgentSettled(): Promise<void> {
		this._cacheWarmer?.onAgentSettled();
		this._run.isAgentRunActive = false;
		this._run.isEmittingAgentSettled = true;
		try {
			const aborted = this._run.agentRunAbortRequested;
			await this._extensionRunner.emit({ type: "agent_settled", aborted });
			this._emit({ type: "agent_settled", aborted });
		} finally {
			this._run.isEmittingAgentSettled = false;
		}

		const deferred = this._run.deferredSettledActions.splice(0);
		if (deferred.length > 0) {
			try {
				for (const action of deferred) await action();
			} finally {
				this.sessionManager.flushSessionIndex();
				this._resolveIdleWaitIfIdle();
			}
			return;
		}
		this.sessionManager.flushSessionIndex();
		this._resolveIdleWaitIfIdle();
	}

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		// An abort requested while the run was starting, e.g. during before_agent_start, stops it
		// here. agent_start is awaited before the first request.
		if (event.type === "agent_start" && this._run.agentRunAbortRequested) this.agent.abort();
		// Record the calls a tool made through ctx.executeTool() and their usage on its result message.
		if (this._nestedToolCalls) {
			if (event.type === "message_start" && event.message.role === "toolResult") {
				const message = event.message;
				const summary = this._nestedToolCalls.takeRecord(message.toolCallId);
				if (summary?.calls) message.nestedCalls = summary.calls;
				if (summary?.usage) {
					message.usage = message.usage ? combineUsage(message.usage, summary.usage) : summary.usage;
				}
			} else if (event.type === "agent_end") {
				this._nestedToolCalls.clear();
			}
		}
		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			this._run.overflowRecoveryAttempted = false;
			const messageText = contentText(event.message.content, "");
			// Check steering queue first
			const steeringIndex = this._queue.steeringMessages.indexOf(messageText);
			if (steeringIndex !== -1) {
				this._queue.steeringMessages.splice(steeringIndex, 1);
				this._emitQueueUpdate();
			} else {
				// Check follow-up queue
				const followUpIndex = this._queue.followUpMessages.indexOf(messageText);
				if (followUpIndex !== -1) {
					this._queue.followUpMessages.splice(followUpIndex, 1);
					this._emitQueueUpdate();
				}
			}
			// Normalize queued images at delivery, before events and persistence see the message,
			// so they get the same resize as idle prompts with the current model's limits.
			if (this._queue.queuedMessagesWithImages.has(event.message)) {
				this._queue.queuedMessagesWithImages.delete(event.message);
				await this._normalizeQueuedMessageImages(event.message as UserMessage);
			}
		}

		// Emit to extensions first, then notify public listeners.
		await this._emitExtensionEvent(event);
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);

		// Handle session persistence
		if (event.type === "message_end") {
			let entryId: string | undefined;
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry
				entryId = this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
				);
			} else if (
				event.message.role === "system" ||
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				// Regular LLM message - persist as SessionMessageEntry
				entryId = this.sessionManager.appendMessage(event.message);
			}
			// Write path: appendMessage returns the entry id directly, and the message→entryId
			// mapping is the memoized projection view (sessionManager.getEntryIdByMessage) — appending
			// bumps the projection, so the view picks this message up with no side channel needed.
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				this._run.lastAssistantMessage = assistantMsg;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._run.overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._run.retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: true,
						attempt: this._run.retryAttempt,
					});
					this._run.retryAttempt = 0;
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			this._flushPendingCustomMessages();
		}
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this._run.agentRunAbortRequested) return false;
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._run.retryAttempt >= settings.maxRetries) {
			return false;
		}

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this._isRetryableError(message as AssistantMessage);
			}
		}
		return false;
	}

	/**
	 * Persistently omit a failed attempt and its tool results from model context. Results are
	 * found in the projected context, so the pair stays together whether the attempt comes from
	 * the current run or a resumed session. An unpaired result fails the next request.
	 */
	_omitRecoveryAttempt(message: AssistantMessage): void {
		const toolCallIds = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
		// A context edit replaces the projected copy with a new object, so also match any other
		// live message that maps to the same source entry. The mapping is the projection view.
		const entryId = this.sessionManager.getEntryIdByMessage(message);
		const messages = this.agent.state.messages;
		const index = messages.findIndex(
			(m) => m === message || (entryId !== undefined && this.sessionManager.getEntryIdByMessage(m) === entryId),
		);
		const toolResults: AgentMessage[] = [];
		for (const m of index < 0 ? [] : messages.slice(index + 1)) {
			if (m.role === "assistant") break;
			if (m.role === "toolResult" && toolCallIds.has(m.toolCallId)) toolResults.push(m);
		}
		const targets = [message, ...toolResults];
		const targetIds = targets.map((target) => this.sessionManager.getEntryIdByMessage(target));
		const unresolvedProjectedTarget = targets.some(
			(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
		);
		if (unresolvedProjectedTarget) {
			throw new Error("Cannot persist recovery omission because a projected message has no source entry");
		}
		for (const targetId of targetIds) {
			if (!targetId) continue;
			const editId = this.sessionManager.appendContextEdit(targetId, null);
			const entry = this.sessionManager.getEntry(editId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		this._refreshFinalizedContext();
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	_findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		invalidateConvertToLlmCacheForMessage(target);

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._run.turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._run.turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			if (event.message.role === "assistant" && !this._run.boundaryDispatchedMessages.delete(event.message)) {
				await this._dispatchTurnEndBoundary(event.message, event.toolResults);
			}
			this._run.turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}
		this.sessionManager.flushSessionIndex();

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		this._disconnectFromAgent();
		this._eventListeners = [];
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = undefined;
			this._cacheWarmer.cancel();
		}
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Refresh the public finalized transcript from the canonical session projection. */
	refreshContext(): void {
		this._refreshFinalizedContext();
	}

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current cache-warming state and the policy inputs that produced it. */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}

	/** Persist the cache-warming mode and immediately reconcile active warming. */
	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Under a virtual selection, the physical model and thinking level of the latest successful response. */
	get routedModel(): { model: Model<any>; thinkingLevel?: ThinkingLevel } | undefined {
		if (!this.model || !isVirtualModel(this.model)) return undefined;
		const latest = findLatestResponse(this.agent.state.messages);
		const model = latest && this._modelRuntime.getPhysicalModel(latest.provider, latest.model);
		return model && { model, thinkingLevel: latest?.thinkingLevel };
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._run.isAgentRunActive;
	}

	/** Whether the session has no active agent run, compaction, branch summary, retry, or queued continuation. */
	get isIdle(): boolean {
		return !this._run.isAgentRunActive && !this.isCompacting;
	}

	/** Current effective system prompt, including changes not yet sent to the model. */
	get systemPrompt(): string {
		return buildSystemPrompt(this._runSystemPromptOptions ?? this._baseSystemPromptOptions);
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._run.retryAttempt;
	}

	/**
	 * Get the names of currently active tools, which are the tools declared to the model.
	 * Tools with `codemode` or `deferred` exposure are callable from other tools without being active.
	 */
	getActiveToolNames(): string[] {
		return sessionGetActiveToolNames(this.agent);
	}

	/** Get the names of the tools that tools can call through `ctx.executeTool()`. */
	getCallableToolNames(): string[] {
		return sessionGetCallableToolNames(this._toolsAccess());
	}

	/**
	 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return sessionGetAllTools(this._toolsAccess());
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return sessionGetToolDefinition(this._toolsAccess(), name);
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown and hidden tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		return sessionSetActiveToolsByName(this._toolsAccess(), toolNames);
	}

	private _setActiveTools(toolNames: string[]): void {
		return session_setActiveTools(this._toolsAccess(), toolNames);
	}

	/**
	 * Whether `--tools` and `--exclude-tools` keep the tool registered. MCP tools stay registered
	 * unless the allowlist filters them (see `_allowlistFiltersMcp`).
	 */
	private _isAllowedTool(name: string): boolean {
		return session_isAllowedTool(this._toolsAccess(), name);
	}


	/**
	 * Tools callable through `ctx.executeTool()`: the active `direct` tools and every registered
	 * `codemode` or `deferred` tool.
	 */
	_getCallableTools(active: ReadonlySet<string> = new Set(this.getActiveToolNames())): AgentTool[] {
		return session_getCallableTools(this._toolsAccess(), active);
	}

	/**
	 * Set the agent's tools for the given active tool names and return them. The active tools are
	 * the registered, non-hidden ones; they are declared to the model. Active tools with a
	 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
	 * requests (see {@link _installHiddenDeclarationsProjection}).
	 */
	_applyToolLoadout(toolNames: string[]): AgentTool[] {
		return session_applyToolLoadout(this._toolsAccess(), toolNames);
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._recovery.autoCompactionAbortController !== undefined ||
			this._recovery.compactionAbortController !== undefined ||
			this._recovery.branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}


	_rebuildSystemPrompt(toolNames: string[]): void {
		return session_rebuildSystemPrompt(this._promptingAccess(), toolNames);
	}

	/** Hide tool declarations from requests, from `prepareLoadout` hooks. */
	_setHiddenDeclarations(hidden: ReadonlySet<string>): void {
		this._hiddenDeclarations = hidden;
	}

	_preparePromptAndToolLoadout(
		options: NormalizedBuildSystemPromptOptions,
		messages: AgentMessage[] = this.agent.state.messages,
	): SystemMessage | undefined {
		return session_preparePromptAndToolLoadout(this._promptingAccess(), options, messages);
	}

	private _installHiddenDeclarationsProjection(): void {
		return session_installHiddenDeclarationsProjection(this._promptingAccess());
	}

	private _installAgentForcedPromptProjection(): void {
		return session_installAgentForcedPromptProjection(this._promptingAccess());
	}

	/**
	 * Restore the active tool loadout declared by the session transcript, if it declares one.
	 * Tools reachable only from other tools are never declared, but they do not depend on the active
	 * set, so the transcript's declarations are the whole loadout.
	 * @param modifiers `+name`/`-name` entries applied to the restored loadout.
	 */
	private _restoreToolsFromTranscript(modifiers: readonly string[] = []): void {
		this._pendingToolNames.clear();
		// All system messages on the branch, including those before a compaction. Compaction snapshots
		// are derived from these, so replaying them gives the current loadout. Cold stubs from the
		// working-set index hold only `role`, so they are hydrated before their tool deltas are read.
		const coldIds = this.sessionManager.getColdEntryIds();
		const systemMessages = this.sessionManager.getBranch().flatMap((entry) => {
			const hydrated = coldIds.has(entry.id) ? (this.sessionManager.getEntry(entry.id) ?? entry) : entry;
			return hydrated.type === "message" && hydrated.message.role === "system" ? [hydrated.message] : [];
		});
		// No recorded loadout: keep the current tools.
		if (systemMessages.length === 0) return;
		// Tools the branch ever added or removed. Removed tools stay inactive.
		const mentioned = new Set(
			systemMessages
				.flatMap((message) => [...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])])
				.map((tool) => tool.name),
		);
		// Extension tools the branch never mentioned were registered after it recorded its loadout, so
		// they are activated like newly registered tools. Built-in tools follow `defaultTools` instead.
		const newTools = [...this._toolRegistry.keys()].filter(
			(name) =>
				!mentioned.has(name) && !this._baseToolDefinitions.has(name) && this._isActivatedOnRegistration(name),
		);
		// The recorded loadout plus the new tools, with `--tools +name`/`-name` applied.
		const names = applyToolModifiers(
			[...getCurrentTools(systemMessages).map((tool) => tool.name), ...newTools],
			modifiers,
		);
		// Recorded tools that are not registered yet, such as MCP tools of servers still connecting, are
		// activated when they register. Excluded tools never register, so they are not kept pending.
		this._pendingToolNames = new Set(names.filter((name) => this._isAllowedTool(name)));
		// Ignores names that are not registered.
		this._setActiveTools(names);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	async _startRun(trigger: BeforeAgentStartTrigger, onStarted?: () => void): Promise<void> {
		return session_startRun(this._promptingAccess(), trigger, onStarted);
	}

	async _prepareRun(trigger: BeforeAgentStartTrigger): Promise<AgentMessage[]> {
		return session_prepareRun(this._promptingAccess(), trigger);
	}

	async _handlePostAgentRun(): Promise<boolean> {
		return session_handlePostAgentRun(this._queueAccess());
	}

	async _runBeforeSettleBoundary(): Promise<boolean> {
		return session_runBeforeSettleBoundary(this._boundaryAccess());
	}

	async _runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		return session_runInputHandlers(this._promptingAccess(), text, images, source, streamingBehavior);
	}

	async _normalizePromptImages(
		images: ImageContent[] | undefined,
	): Promise<{ images: ImageContent[]; hints: string[] }> {
		return session_normalizePromptImages(this._promptingAccess(), images);
	}

	/** Replace a queued user message's images in place with normalized ones, appending hints to its text. */
	private async _normalizeQueuedMessageImages(message: UserMessage): Promise<void> {
		if (typeof message.content === "string") return;
		const [first, ...rest] = message.content;
		if (first?.type !== "text") return;
		const images = rest.filter((block): block is ImageContent => block.type === "image");
		const normalized = await this._normalizePromptImages(images);
		const text = normalized.hints.length > 0 ? `${first.text}\n\n${normalized.hints.join("\n")}` : first.text;
		message.content = [
			{ type: "text", text },
			...rest.filter((block) => block.type !== "image"),
			...normalized.images,
		];
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		return sessionPrompt(this._promptingAccess(), text, options);
	}

	async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		return session_tryExecuteExtensionCommand(this._promptingAccess(), text);
	}

	_expandSkillCommand(text: string): string {
		return session_expandSkillCommand(this._promptingAccess(), text);
	}


	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async steer(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		return sessionSteer(this._queueAccess(), text, images, options);
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async followUp(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		return sessionFollowUp(this._queueAccess(), text, images, options);
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	async _queueSteer(text: string, images?: ImageContent[]): Promise<void> {
		return session_queueSteer(this._queueAccess(), text, images);
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	async _queueFollowUp(text: string, images?: ImageContent[]): Promise<void> {
		return session_queueFollowUp(this._queueAccess(), text, images);
	}


	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._queue.pendingNextTurnMessages.push(appMessage);
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
		} else if (options?.triggerTurn) {
			if (this._run.isEmittingAgentSettled) {
				this._run.deferredSettledActions.push(async () => await this.sendCustomMessage(message, options));
				return;
			}
			await this._startRun({ messageType: "custom", message: appMessage });
		} else if (this.isStreaming) {
			// Appending now would put the message between an assistant tool call and its
			// result, which providers that validate message order reject on replay. Defer
			// to the end of the turn. Nothing is emitted yet: message events must not
			// describe messages the session tree does not contain.
			this._queue.pendingCustomMessages.push(appMessage);
		} else {
			this._appendCustomMessage(appMessage);
		}
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		this.sessionManager.appendCustomMessageEntry(
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
		);
		this._refreshFinalizedContext();
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	/**
	 * Append custom messages queued while the agent was running.
	 * Called once the current turn's tool results are in agent state and session history.
	 */
	_flushPendingCustomMessages(): void {
		if (this._queue.pendingCustomMessages.length === 0) return;

		const pending = this._queue.pendingCustomMessages;
		this._queue.pendingCustomMessages = [];
		for (const appMessage of pending) {
			this._appendCustomMessage(appMessage);
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		await this.prompt(text, {
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			streamingBehavior: options?.deliverAs,
			images,
			source: "extension",
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		return sessionClearQueue(this._queueAccess());
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return sessionPendingMessageCount(this._queueAccess());
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return sessionGetSteeringMessages(this._queueAccess());
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return sessionGetFollowUpMessages(this._queueAccess());
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		if (this._run.isAgentRunActive) {
			this._run.agentRunAbortRequested = true;
		}
		this.abortRetry();
		this.abortCompaction();
		this.abortBranchSummary();
		if (this._run.isBeforeSettle) this._run.abortDuringBeforeSettle = true;
		this.agent.abort();
		await this.waitForIdle();
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this.agent.state.model = model;
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		// Apply thinking level for the new model.
		// Per-model thinking level overrides take priority over the global default.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set");
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		const currentModel = this.model;
		const currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, scopedModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this.agent.state.model = next.model;
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		// Apply thinking level for the new model.
		// - Explicit scoped model thinking level overrides defaults
		// - Per-model thinking level overrides take priority over the global default
		// setThinkingLevel clamps to model capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		const currentModel = this.model;
		const currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, availableModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this.agent.state.model = nextModel;
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		// Apply thinking level for the new model.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction (impl in agent-session-compaction.ts)
	// =========================================================================

	async compact(customInstructions?: string): Promise<CompactionResult> {
		return sessionCompact(this._compactionAccess(), customInstructions);
	}

	abortCompaction(): void {
		sessionAbortCompaction(this._recovery);
	}

	abortBranchSummary(): void {
		sessionAbortBranchSummary(this._recovery);
	}

	async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		return session_checkCompaction(this._compactionAccess(), assistantMessage, skipAbortedCheck);
	}

	async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		return session_runAutoCompaction(this._compactionAccess(), reason, willRetry);
	}

	setAutoCompactionEnabled(enabled: boolean): void {
		sessionSetAutoCompactionEnabled(this.settingsManager, enabled);
	}

	get autoCompactionEnabled(): boolean {
		return sessionAutoCompactionEnabled(this.settingsManager);
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		return sessionBindExtensions(this._extensionBindAccess(), bindings);
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		return sessionExtendResourcesFromExtensions(this._extensionBindAccess(), reason);
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		return session_applyExtensionBindings(this._extensionBindAccess(), runner);
	}

	_refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		return session_bindExtensionCore(this._extensionBindAccess(), runner);
	}

	_refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		return session_refreshToolRegistry(this, options);
	}

	/** Whether registering the tool activates it, which declares it to the model. */
	private _isActivatedOnRegistration(name: string): boolean {
		return session_isActivatedOnRegistration(this._toolsAccess(), name);
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before reloading.");
		}
		if (this.isCompacting) {
			throw new Error("Wait for compaction to finish before reloading.");
		}
		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		oldRunner.invalidate();
		const getDefaultTools = () =>
			this._usesDefaultTools
				? applyToolModifiers(
						this.settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES,
						this._defaultToolModifiers,
					)
				: [];
		const previousDefaultTools = new Set(getDefaultTools());
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		// Activate tools newly added to defaultTools. Removed ones stay active, and tools disabled
		// during the session stay disabled unless the setting newly adds them.
		const addedDefaultTools = getDefaultTools().filter((name) => !previousDefaultTools.has(name));
		// Tools the new extensions register later, such as MCP tools, are pending until then.
		for (const name of this.getActiveToolNames()) this._pendingToolNames.add(name);
		this._buildRuntime({
			activeToolNames: [...this.getActiveToolNames(), ...addedDefaultTools],
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});

		const hasBindings =
			this._ext.extensionUIContext ||
			this._ext.extensionCommandContextActions ||
			this._ext.extensionShutdownHandler ||
			this._ext.extensionErrorListener;
		if (hasBindings) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			this._extensionRunner.reportUnhandledMcpServers();
			await this.extendResourcesFromExtensions("reload");
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	_isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	_summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	_finishCancelledRetry(): void {
		if (this._run.retryAttempt === 0) return;
		const attempt = this._run.retryAttempt;
		this._run.retryAttempt = 0;
		this._emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError: "Retry cancelled",
		});
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		this._run.retryAttempt++;

		if (this._run.retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._run.retryAttempt--;
			return false;
		}

		const delayMs = retryDelayMs(settings, this._run.retryAttempt);

		this._emit({
			type: "auto_retry_start",
			attempt: this._run.retryAttempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});

		// Keep the failed attempt in raw history while durably omitting it from model projection.
		this._omitRecoveryAttempt(message);

		// Wait with exponential backoff (abortable)
		this._run.retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this._run.retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			this._finishCancelledRetry();
			return false;
		} finally {
			this._run.retryAbortController = undefined;
		}

		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._run.retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._run.retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution (impl in agent-session-bash.ts)
	// =========================================================================

	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		return sessionExecuteBash(this._queue, this.settingsManager, this.sessionManager, (event) => this._emit(event), (command, result, options) => this.recordBashResult(command, result, options), command, onChunk, options);
	}

	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		sessionRecordBashResult(this._queue, this.isStreaming, this.sessionManager, () => this._refreshFinalizedContext(), command, result, options);
	}

	abortBash(): void {
		sessionAbortBash(this._queue);
	}

	get isBashRunning(): boolean {
		return sessionIsBashRunning(this._queue);
	}

	get hasPendingBashMessages(): boolean {
		return sessionHasPendingBashMessages(this._queue);
	}

	_flushPendingBashMessages(): void {
		session_flushPendingBashMessages(this._queue, this.sessionManager, () => this._refreshFinalizedContext());
	}

	// Session tree / stats / export (impl in agent-session-inspect.ts)

	setSessionName(name: string): void {
		sessionSetSessionName(this, name);
	}

	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		return sessionNavigateTree(this, targetId, options);
	}

	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		return sessionGetUserMessagesForForking(this);
	}

	getSessionStats(): SessionStats {
		return sessionGetSessionStats(this);
	}

	getContextUsage(): ContextUsage | undefined {
		return sessionGetContextUsage(this);
	}

	exportToJsonl(outputPath?: string): string {
		return sessionExportToJsonl(this, outputPath);
	}

	getLastAssistantText(): string | undefined {
		return sessionGetLastAssistantText(this);
	}

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
