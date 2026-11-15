/**
 * Internal turn governor used by AgentSession.
 * Session remains the only world; the agent loop turns; this module only decides
 * whether a turn continues or ends, whether tools execute, and whether the session
 * should compact (threshold or overflow) before the next request or after a turn.
 *
 * Compact authority stays on AgentSession (`compact`, `_checkCompaction`,
 * `_runAutoCompaction`). This module never compacts or executes tools.
 * The agent loop applies the tool verdict: it executes the calls, or marks
 * length-truncated calls as failed. ctx.executeTool and the nested-tool path
 * do not consult this module.
 *
 * Bounds:
 * - A prior finishTurn `end` wins over `continue`.
 * - Virtual-model threshold compact is deferred until prepareRequest has a physical route.
 * - prepareNextTurn therefore skips compact under a virtual selection.
 * - Overflow compact wins over post-turn threshold compact.
 * - A second overflow compact-and-retry in the same run is rejected.
 * - Tool calls in a length-truncated assistant message are not executed.
 * - finishTurn stays wrapped once by session_installAgentBoundaryHooks.
 */

import {
	type AgentTurnDecision,
	decideToolExecution,
	type ToolExecutionInput,
	type ToolExecutionVerdict,
} from "pi-agent-core";

export type { ToolExecutionInput, ToolExecutionVerdict };
export { decideToolExecution };

export type FinishTurnDecisionInput = {
	previousDecision: AgentTurnDecision | undefined;
	extensionContinue: boolean;
};

export type ThresholdCompactInput = {
	hasModel: boolean;
	/** True when the current selection is virtual; compact waits for prepareRequest routing. */
	deferForVirtualModel: boolean;
	exceedsThreshold: boolean;
};

export type ThresholdCompactVerdict =
	| { action: "compact"; reason: "threshold" }
	| { action: "skip" };

export type PostTurnCompactInput = {
	/** Compaction is enabled in settings. */
	enabled: boolean;
	/** Aborted messages are skipped unless the caller opted out of that check. */
	skipAborted: boolean;
	/** The assistant message is from before the latest compaction boundary. */
	beforeLatestCompaction: boolean;
	/** Context overflow or a recoverable length stop on the current model. */
	overflow: boolean;
	/** Overflow compact should retry the request (stopReason is not "stop"). */
	willRetryOverflow: boolean;
	/** A compact-and-retry overflow recovery was already tried this run. */
	overflowRecoveryAttempted: boolean;
	/** Usage-backed token estimate is stale (pre-compaction). */
	staleUsageEstimate: boolean;
	/** Threshold compact would fire for the computed context tokens. */
	exceedsThreshold: boolean;
};

export type PostTurnCompactVerdict =
	| { action: "compact"; reason: "overflow"; willRetry: boolean; omitRecoveryAttempt: boolean }
	| { action: "compact"; reason: "threshold" }
	| { action: "overflow_recovery_failed" }
	| { action: "skip" };

export interface TurnGovernor {
	decideFinishTurn(input: FinishTurnDecisionInput): AgentTurnDecision | undefined;
	decideThresholdCompact(input: ThresholdCompactInput): ThresholdCompactVerdict;
	decidePostTurnCompact(input: PostTurnCompactInput): PostTurnCompactVerdict;
	decideToolExecution(input: ToolExecutionInput): ToolExecutionVerdict;
}

/** A prior finishTurn `end` wins over an extension or prior `continue`. */
export function decideFinishTurn(input: FinishTurnDecisionInput): AgentTurnDecision | undefined {
	if (input.previousDecision?.action === "end") return input.previousDecision;
	if (input.extensionContinue || input.previousDecision?.action === "continue") {
		return { action: "continue" };
	}
	return undefined;
}

/**
 * Threshold compact before the next provider request.
 * Skips when no model is selected, when the selection is still virtual, or when
 * the projection is under the model's compaction threshold.
 */
export function decideThresholdCompact(input: ThresholdCompactInput): ThresholdCompactVerdict {
	if (!input.hasModel || input.deferForVirtualModel || !input.exceedsThreshold) {
		return { action: "skip" };
	}
	return { action: "compact", reason: "threshold" };
}

/**
 * Overflow or threshold compact after an assistant turn, used by `_checkCompaction`
 * on the queue and prepareRun paths.
 * Skips when compaction is disabled, the message is aborted, or it predates the
 * latest compaction. Overflow compact wins over threshold compact. A second
 * compact-and-retry in the same run is rejected instead of falling through.
 */
export function decidePostTurnCompact(input: PostTurnCompactInput): PostTurnCompactVerdict {
	if (!input.enabled || input.skipAborted || input.beforeLatestCompaction) {
		return { action: "skip" };
	}
	if (input.overflow) {
		if (!input.willRetryOverflow) {
			return { action: "compact", reason: "overflow", willRetry: false, omitRecoveryAttempt: false };
		}
		if (input.overflowRecoveryAttempted) {
			return { action: "overflow_recovery_failed" };
		}
		return { action: "compact", reason: "overflow", willRetry: true, omitRecoveryAttempt: true };
	}
	const threshold = decideThresholdCompact({
		hasModel: true,
		deferForVirtualModel: false,
		exceedsThreshold: !input.staleUsageEstimate && input.exceedsThreshold,
	});
	return threshold.action === "compact" ? { action: "compact", reason: "threshold" } : { action: "skip" };
}

export const sessionTurnGovernor: TurnGovernor = {
	decideFinishTurn,
	decideThresholdCompact,
	decidePostTurnCompact,
	decideToolExecution,
};
