/**
 * Minimal structured Host faces for AgentSession helper modules.
 * Prefer per-module Host; combine with `&` when a helper needs multiple faces.
 * Do not import AgentSession here as Host (cycle / loses minimal face).
 */

import type { Agent, AgentTool, ThinkingLevel } from "pi-agent-core";
import type { AgentMessage } from "pi-agent-core";
import type {
	AssistantMessage,
	ImageContent,
	Model,
	SystemMessage,
} from "pi-ai";
import type {
	AgentActivityOutcome,
	BoundaryContextPreview,
	ContextUsage,
	ExtensionCommandContextActions,
	ExtensionErrorListener,
	ExtensionMode,
	ExtensionRunner,
	ExtensionUIContext,
	InputSource,
	SessionBoundaryDraft,
	SessionCompactFailedEvent,
	SessionStartEvent,
	ShutdownHandler,
	ToolDefinition,
	ToolInfo,
} from "../core/extensions/index.ts";
import type { BashExecutionMessage, CustomMessage } from "../shared/messages.ts";
import type { ModelRuntime } from "../models/model-runtime.ts";
import type { PromptTemplate } from "../resources/prompt-templates.ts";
import type { ResourceLoader } from "../resources/resource-loader.ts";
import type { SessionManager } from "../persistence/session-manager.ts";
import type { SettingsManager } from "../settings/settings-manager.ts";
import type { BashResult } from "../tools/bash-executor.ts";
import type {
	AgentSessionEvent,
	QueuedInputDisposition,
	ToolDefinitionEntry,
} from "./agent-session-types.ts";
import type { NormalizedBuildSystemPromptOptions } from "../resources/system-prompt.ts";
import type { CompactionPreparation, CompactionResult } from "./compaction/index.ts";

/** Bash helper Host */
export interface AgentSessionBashHost {
	readonly settingsManager: SettingsManager;
	readonly sessionManager: SessionManager;
	readonly isStreaming: boolean;
	_bashAbortControllers: Set<AbortController>;
	_pendingBashMessages: BashExecutionMessage[];
	_emit(event: AgentSessionEvent): void;
	_refreshFinalizedContext(): void;
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void;
}

/** Tools / registry helper Host */
export interface AgentSessionToolsHost {
	readonly agent: Agent;
	_toolRegistry: Map<string, AgentTool>;
	_toolDefinitions: Map<string, ToolDefinitionEntry>;
	_toolPromptSnippets: Map<string, string>;
	_toolPromptGuidelines: Map<string, string[]>;
	_baseToolDefinitions: Map<string, ToolDefinition>;
	_customTools: ToolDefinition[];
	_extensionRunner: ExtensionRunner;
	_allowedTools?: (name: string) => boolean;
	_allowlistFiltersMcp: boolean;
	_excludedTools?: (name: string) => boolean;
	_hiddenDeclarations: ReadonlySet<string>;
	_pendingToolNames: Set<string>;
	_rebuildSystemPrompt(toolNames: string[]): void;
}

/** Extensions binding helper Host */
export interface AgentSessionExtensionsHost {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	readonly promptTemplates: ReadonlyArray<PromptTemplate>;
	readonly systemPrompt: string;
	readonly thinkingLevel: ThinkingLevel;
	readonly model: Model<any> | undefined;
	readonly pendingMessageCount: number;
	readonly isIdle: boolean;
	_cwd: string;
	_extensionRunner: ExtensionRunner;
	_extensionUIContext?: ExtensionUIContext;
	_extensionMode: ExtensionMode;
	_extensionCommandContextActions?: ExtensionCommandContextActions;
	_extensionAbortHandler?: () => void;
	_extensionShutdownHandler?: ShutdownHandler;
	_extensionErrorListener?: ExtensionErrorListener;
	_extensionErrorUnsubscriber?: () => void;
	_sessionStartEvent: SessionStartEvent;
	_resourceLoader: ResourceLoader;
	_modelRuntime: ModelRuntime;
	_scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	_baseSystemPromptOptions: NormalizedBuildSystemPromptOptions;
	_emit(event: AgentSessionEvent): void;
	_rebuildSystemPrompt(toolNames: string[]): void;
	_refreshToolRegistry(options?: any): Promise<void> | void;
	_refreshCurrentModelFromRegistry(): void | Promise<void>;
	_getCallableTools(active?: boolean): AgentTool[];
	_executeNestedToolCall: (...args: any[]) => any;
	abort(): Promise<void>;
	compact(...args: any[]): Promise<any>;
	getActiveToolNames(): string[];
	getAllTools(): ToolInfo[];
	getContextUsage(): ContextUsage | undefined;
	prompt(...args: any[]): Promise<any>;
	sendCustomMessage(...args: any[]): Promise<void>;
	sendUserMessage(...args: any[]): Promise<void>;
	setActiveToolsByName(toolNames: string[]): void;
	setModel(...args: any[]): Promise<any> | any;
	setSessionName(name: string): void;
	setThinkingLevel(level: ThinkingLevel): void;
}

/** Prompting / loadout helper Host */
export interface AgentSessionPromptingHost {
	readonly agent: Agent;
	readonly settingsManager: SettingsManager;
	readonly resourceLoader: ResourceLoader;
	readonly promptTemplates: ReadonlyArray<PromptTemplate>;
	readonly isStreaming: boolean;
	readonly model: Model<any> | undefined;
	systemPrompt: string;
	_cwd: string;
	_agentRunAbortRequested: boolean;
	_isAgentRunActive: boolean;
	_isEmittingAgentSettled: boolean;
	_failedResponse: AssistantMessage | undefined;
	_compactionAbortController: AbortController | undefined;
	_deferredSettledActions: Array<() => Promise<void>>;
	_pendingNextTurnMessages: CustomMessage[];
	_pendingToolNames: Set<string>;
	_hiddenDeclarations: ReadonlySet<string>;
	_toolRegistry: Map<string, AgentTool>;
	_toolPromptSnippets: Map<string, string>;
	_toolPromptGuidelines: Map<string, string[]>;
	_baseSystemPromptOptions: NormalizedBuildSystemPromptOptions;
	_runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;
	_extensionRunner: ExtensionRunner;
	_resourceLoader: ResourceLoader;
	_modelRuntime: ModelRuntime;
	_limitsModel: any;
	_applyToolLoadout(toolNames: string[]): import("pi-agent-core").AgentTool[];
	_checkCompaction(message: AssistantMessage, skipAbortedCheck?: boolean): Promise<boolean>;
	_compactBeforeNextAssistantResponse(context: any): Promise<any>;
	_emitAgentSettled(): Promise<void>;
	_expandSkillCommand(text: string): string;
	_findLastAssistantMessage(): AssistantMessage | undefined;
	_finishCancelledRetry(): void;
	_flushPendingBashMessages(): void;
	_flushPendingCustomMessages(): void;
	_handlePostAgentRun(): Promise<boolean>;
	_normalizePromptImages(images: ImageContent[] | undefined): Promise<{ images: ImageContent[]; hints: string[] }>;
	_preparePromptAndToolLoadout(options: any, messages?: AgentMessage[]): SystemMessage | undefined;
	_prepareRun(trigger: any): Promise<AgentMessage[]>;
	_queueFollowUp(text: string, images?: ImageContent[]): Promise<void>;
	_queueSteer(text: string, images?: ImageContent[]): Promise<void>;
	_recordSelection(...args: any[]): void;
	_resolveIdleWaitIfIdle(): void;
	_runBeforeSettleBoundary(): Promise<boolean>;
	_runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined>;
	_startRun(...args: any[]): Promise<void>;
	_tryExecuteExtensionCommand(text: string): Promise<boolean>;
	getActiveToolNames(): string[];
	prompt(text: string, options?: any): Promise<void>;
}

/** Boundary helper Host */
export interface AgentSessionBoundaryHost {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	_cwd: string;
	_turnIndex: number;
	_lastActivityOutcome: AgentActivityOutcome;
	_abortDuringBeforeSettle: boolean;
	_isBeforeSettle: boolean;
	_extensionRunner: ExtensionRunner;
	_entryIdsByMessage: WeakMap<object, string>;
	_boundaryDispatchedMessages: WeakSet<object>;
	_pendingCustomMessages: CustomMessage[];
	_emit(event: AgentSessionEvent): void;
	_applyBoundaryDrafts(manager: SessionManager, drafts: SessionBoundaryDraft[]): import("../persistence/session-manager.ts").SessionEntry[];
	_buildBoundaryContext(drafts: SessionBoundaryDraft[], boundary: string): BoundaryContextPreview;
	_commitBoundaryDrafts(drafts: SessionBoundaryDraft[]): void;
	_createBoundaryPreviewManager(drafts: SessionBoundaryDraft[]): any;
	_dispatchTurnEndBoundary(message: AssistantMessage, toolResults: any[]): Promise<boolean>;
	_findPersistedMessageEntryId(message: object): string | undefined;
	_flushPendingCustomMessages(): void;
	_getPendingBoundaryMessages(): AgentMessage[];
	_refreshFinalizedContext(): void;
	_reportInvalidBoundaryContinuation(event: string): void;
}

/** Compaction helper Host */
export interface AgentSessionCompactionHost {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	readonly model: Model<any> | undefined;
	_autoCompactionAbortController: AbortController | undefined;
	_branchSummaryAbortController: AbortController | undefined;
	_compactionAbortController: AbortController | undefined;
	_failedResponse: AssistantMessage | undefined;
	_omitRecoveryAttempt: any;
	_overflowRecoveryAttempted: boolean;
	_extensionRunner: ExtensionRunner;
	_emit(event: AgentSessionEvent): void;
	_emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void>;
	_clearManualCompactionState(): void;
	_findPersistedMessageEntryId(message: object): string | undefined;
	_getSummarizationRequestAuth(model: Model<any>, signal: AbortSignal): Promise<any>;
	_modelForMessage(message: AssistantMessage): Model<any> | undefined;
	_refreshFinalizedContext(): void;
	_resolveIdleWaitIfIdle(): void;
	_runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean>;
	_runDefaultCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
	): Promise<CompactionResult>;
	_summarizationRetryCallbacks: any;
	abort(): Promise<void>;
}

/** Queue / post-run helper Host */
export interface AgentSessionQueueHost {
	readonly agent: {
		hasQueuedMessages(): boolean;
		steer(message: any): void;
		followUp(message: any): void;
		clearAllQueues(): void;
	};
	readonly isStreaming: boolean;
	readonly promptTemplates: ReadonlyArray<PromptTemplate>;
	_lastAssistantMessage: AssistantMessage | undefined;
	_agentRunAbortRequested: boolean;
	_failedResponse: AssistantMessage | undefined;
	_retryAttempt: number;
	_steeringMessages: string[];
	_followUpMessages: string[];
	_extensionRunner: { getCommand(name: string): unknown };
	_emit(event: AgentSessionEvent): void;
	_emitQueueUpdate(): void;
	_throwIfExtensionCommand(text: string): void;
	_finishCancelledRetry(): void;
	_isRetryableError(message: AssistantMessage): boolean;
	_prepareRetry(message: AssistantMessage): Promise<boolean>;
	_checkCompaction(message: AssistantMessage, skipAbortedCheck?: boolean): Promise<boolean>;
	_runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined>;
	_expandSkillCommand(text: string): string;
	_queueUserInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
	): Promise<QueuedInputDisposition>;
	_queueSteer(text: string, images?: ImageContent[]): Promise<void>;
	_queueFollowUp(text: string, images?: ImageContent[]): Promise<void>;
}
