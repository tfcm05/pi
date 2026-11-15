/**
 * AgentSession 状态分组。
 *
 * `AgentSession` 曾把 60 个 `_*` 字段平铺在类体上，读代码时看不出哪组状态属于哪个
 * 生命周期。这里按**所有权**把它们聚成 5 个状态对象：类只留协调逻辑，字段各归其主。
 * 约束是“切状态，不切 this”——分组不改变任何方法签名、事件行为或时序，只是把
 * `this._field` 变成 `this.<group>.field`，让每组状态可被整体理解和整体重置。
 *
 * 各组的所有权边界：
 * - `AgentSessionRunState`     一次 agent run 的活跃/中止/收尾生命周期。
 * - `AgentSessionQueueState`   尚未进入 agent 状态的待发消息（steer/followUp/nextTurn/custom/bash）。
 * - `AgentSessionRecoveryState` 补救型长任务（compaction / branch summary）的中断句柄。
 * - `AgentSessionMappingState` message ↔ 持久化 entry 的映射侧信道。
 * - `AgentSessionExtensionState` UI/命令/错误等扩展回调绑定（reload 时不重建，随时可换）。
 *
 * 注意：`AgentSessionHost` 族接口（agent-session-host.ts）描述的是“helper 模块看到的
 * session 门面”，字段在类上是分组对象、在 Host 上是平铺字段——helper 保持 `session._x`
 * 写法，由类上的 getter/访问器适配。若未来把 helper 也切到分组对象，应整组一起切。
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
} from "../core/extensions/index.ts";
import type { BashExecutionMessage, CustomMessage } from "../shared/messages.ts";

/** 一次 agent run 的活跃/中止/收尾生命周期（run 之间重置的字段都在这里）。 */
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
	/** Overflow recovery runs at most once per user message / successful response. */
	overflowRecoveryAttempted: boolean;
}

/** 待发消息：已接受但尚未写入 agent 状态的消息队列（含 bash 的中止句柄）。 */
export interface AgentSessionQueueState {
	/** Tracks pending steering messages for UI display. Removed when delivered. */
	steeringMessages: string[];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	followUpMessages: string[];
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	pendingNextTurnMessages: CustomMessage[];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	pendingCustomMessages: CustomMessage[];
	/** Bash executions waiting for the current run to end before entering agent state. */
	pendingBashMessages: BashExecutionMessage[];
	/** Abort controllers of running bash executions (`abortBash()` cancels them all). */
	readonly bashAbortControllers: Set<AbortControllerLike>;
}

/** 补救型长任务（compaction / branch summarization）的中断句柄。 */
export interface AgentSessionRecoveryState {
	/** Manual `compact()` in progress. */
	compactionAbortController: AbortControllerLike | undefined;
	/** Auto compaction (threshold / overflow) in progress. */
	autoCompactionAbortController: AbortControllerLike | undefined;
	/** Branch summarization (tree navigation) in progress. */
	branchSummaryAbortController: AbortControllerLike | undefined;
}

/** Boundary dispatch 去重（§2.2 已把 message→entryId 收敛为 projection 视图，不再有 WeakMap 侧信道）。 */
export interface AgentSessionMappingState {
	/** Assistant messages whose `turn_end` boundary was already dispatched by an extension. */
	readonly boundaryDispatchedMessages: WeakSet<object>;
}

/** 扩展回调绑定：UI 上下文、命令上下文动作、中止/关闭/错误钩子。 */
export interface AgentSessionExtensionState {
	extensionUIContext: ExtensionUIContext | undefined;
	extensionMode: ExtensionMode;
	extensionCommandContextActions:
		| ExtensionCommandContextActions
		| undefined;
	extensionAbortHandler: (() => void) | undefined;
	extensionShutdownHandler: ShutdownHandler | undefined;
	extensionErrorListener: ExtensionErrorListener | undefined;
	extensionErrorUnsubscriber: (() => void) | undefined;
}

/** All grouped state, created once per session. */
export interface AgentSessionState {
	readonly run: AgentSessionRunState;
	readonly queue: AgentSessionQueueState;
	readonly recovery: AgentSessionRecoveryState;
	readonly mapping: AgentSessionMappingState;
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
			overflowRecoveryAttempted: false,
		},
		queue: {
			steeringMessages: [],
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
		mapping: {
			boundaryDispatchedMessages: new WeakSet(),
		},
		extension: {
			extensionUIContext: undefined,
			extensionMode: "print",
			extensionCommandContextActions: undefined,
			extensionAbortHandler: undefined,
			extensionShutdownHandler: undefined,
			extensionErrorListener: undefined,
			extensionErrorUnsubscriber: undefined,
		},
	};
}
