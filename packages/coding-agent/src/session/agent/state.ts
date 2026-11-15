/**
 * AgentSession state groups.
 *
 * `AgentSession` used to keep 60 `_*` fields flat on the class body, so a reader could not
 * tell which state belonged to which lifecycle. They are grouped here by **ownership** into 4
 * state objects: the class keeps only coordination logic and each field goes to its group.
 * The constraint is cut state, not this: grouping changes no method signature, event behavior
 * or ordering; it only turns `this._field` into `this.<group>.field` so a group can be
 * understood and reset as a whole.
 *
 * Ownership per group:
 * - `AgentSessionRunState`       liveness/abort/teardown lifecycle of one agent run.
 * - `AgentSessionQueueState`     messages not yet in agent state (steer/followUp/nextTurn/custom/bash).
 * - `AgentSessionRecoveryState`  abort handles for long corrective work (compaction / branch summary).
 * - `AgentSessionExtensionState` extension callback bindings (UI/commands/errors); survives reload.
 *
 * Helper modules receive state slices and collaborators as explicit parameters; `AgentSession`
 * private methods assemble and delegate.
 */

/** DOM-style global AbortController (same as agent-session.ts uses for run/compaction handles). */
type AbortControllerLike = AbortController;
import type { AssistantMessage } from "pi-ai";
import type {
	AgentActivityOutcome,
	ExtensionCommandContextActions,
	ExtensionErrorListener,
	ExtensionMode,
	ExtensionRunner,
	ExtensionUIContext,
	ShutdownHandler,
} from "../../core/extensions/index.ts";
import type { BashExecutionMessage, CustomMessage } from "../../shared/schema/messages.ts";

/** Liveness/abort/teardown lifecycle of one agent run (fields reset between runs). */
export interface AgentSessionRunState {
	/** Whether an agent run (or its post-run continuation) is currently active. */
	isAgentRunActive: boolean;
	/** Abort was requested while the run was starting/active; checked at run boundaries. */
	agentRunAbortRequested: boolean;
	/** Promise + resolver backing `waitForIdle()`. */
	idleWaitPromise: Promise<void> | undefined;
	resolveIdleWait: (() => void) | undefined;
	/** Inside the `agent_before_settle` boundary. */
	isBeforeSettle: boolean;
	/** Abort was requested during the before-settle boundary. */
	abortDuringBeforeSettle: boolean;
	/** Guard against re-entrant `agent_settled` dispatch (deferred actions re-enter `prompt`). */
	isEmittingAgentSettled: boolean;
	/** Actions queued while `agent_settled` was being emitted; drained before idle resolution. */
	deferredSettledActions: Array<() => Promise<void>>;
	/**
	 * Failed response that the next request repeats, set by auto-retry and overflow recovery. The
	 * retry is routed with it as `failed`, since the context no longer contains it.
	 */
	failedResponse: AssistantMessage | undefined;
	/** Current auto-retry attempt (0 when not retrying). */
	retryAttempt: number;
	/** Abort handle for the in-progress retry backoff sleep. */
	retryAbortController: AbortControllerLike | undefined;
	/** Last finalized assistant message, kept for post-run handling. */
	lastAssistantMessage: AssistantMessage | undefined;
	/** Outcome recorded by the last boundary for the next `turn_end`/`agent_before_settle`. */
	lastActivityOutcome: AgentActivityOutcome;
	/** Index of the current turn within the run (reset at `agent_start`). */
	turnIndex: number;
	/** Prompt preflights awaiting async input hooks and auth; tree navigation waits for them. */
	promptPreflightCount: number;
	/** Overflow recovery runs at most once per user message / successful response. */
	overflowRecoveryAttempted: boolean;
	/** Assistant messages whose turn_end boundary was already dispatched. Not cleared between runs. */
	readonly boundaryDispatchedMessages: WeakSet<object>;
}

/** Accepted but not yet in agent state, including the bash abort handles. */
export interface AgentSessionQueueState {
	/** Tracks pending steering messages for UI display. Removed when delivered. */
	steeringMessages: string[];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	followUpMessages: string[];
	/** Queued user messages whose images are normalized when they are delivered. */
	readonly queuedMessagesWithImages: WeakSet<object>;
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	pendingNextTurnMessages: CustomMessage[];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	pendingCustomMessages: CustomMessage[];
	/** Bash executions waiting for the current run to end before entering agent state. */
	pendingBashMessages: BashExecutionMessage[];
	/** Abort controllers of running bash executions (`abortBash()` cancels them all). */
	readonly bashAbortControllers: Set<AbortControllerLike>;
}

/** Abort handles for long corrective work (compaction / branch summarization). */
export interface AgentSessionRecoveryState {
	/** Manual `compact()` in progress. */
	compactionAbortController: AbortControllerLike | undefined;
	/** Auto compaction (threshold / overflow) in progress. */
	autoCompactionAbortController: AbortControllerLike | undefined;
	/** Branch summarization (tree navigation) in progress. */
	branchSummaryAbortController: AbortControllerLike | undefined;
}

/** Extension callback bindings: UI context, command actions, abort/shutdown/error hooks. */
export interface AgentSessionExtensionState {
	extensionUIContext: ExtensionUIContext | undefined;
	extensionMode: ExtensionMode;
	extensionCommandContextActions:
		| ExtensionCommandContextActions
		| undefined;
	extensionAbortHandler: (() => void) | undefined;
	extensionShutdownHandler: ShutdownHandler | undefined;
	extensionErrorListener: ExtensionErrorListener | undefined;
	extensionRefreshCommandsHandler: (() => void) | undefined;
	extensionErrorUnsubscriber: (() => void) | undefined;
}

/** All grouped state, created once per session. */
export interface AgentSessionState {
	readonly run: AgentSessionRunState;
	readonly queue: AgentSessionQueueState;
	readonly recovery: AgentSessionRecoveryState;
	readonly extension: AgentSessionExtensionState;
}

export function createAgentSessionState(): AgentSessionState {
	return {
		run: {
			isAgentRunActive: false,
			agentRunAbortRequested: false,
			idleWaitPromise: undefined,
			resolveIdleWait: undefined,
			isBeforeSettle: false,
			abortDuringBeforeSettle: false,
			isEmittingAgentSettled: false,
			deferredSettledActions: [],
			failedResponse: undefined,
			retryAttempt: 0,
			retryAbortController: undefined,
			lastAssistantMessage: undefined,
			lastActivityOutcome: "completed",
			turnIndex: 0,
			promptPreflightCount: 0,
			overflowRecoveryAttempted: false,
			boundaryDispatchedMessages: new WeakSet(),
		},
		queue: {
			steeringMessages: [],
			queuedMessagesWithImages: new WeakSet(),
			followUpMessages: [],
			pendingNextTurnMessages: [],
			pendingCustomMessages: [],
			pendingBashMessages: [],
			bashAbortControllers: new Set(),
		},
		recovery: {
			compactionAbortController: undefined,
			autoCompactionAbortController: undefined,
			branchSummaryAbortController: undefined,
		},
		extension: {
			extensionUIContext: undefined,
			extensionMode: "print",
			extensionCommandContextActions: undefined,
			extensionAbortHandler: undefined,
			extensionShutdownHandler: undefined,
			extensionErrorListener: undefined,
			extensionRefreshCommandsHandler: undefined,
			extensionErrorUnsubscriber: undefined,
		},
	};
}
