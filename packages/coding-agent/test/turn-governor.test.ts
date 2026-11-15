/**
 * Turn governor decisions and the single finishTurn wrap on AgentSession.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { FinishTurn } from "pi-agent-core";
import type { AssistantMessage } from "pi-ai";
import { session_installAgentBoundaryHooks, type SessionBoundaryAccess } from "../src/session/agent/boundary.ts";
import { decideToolExecution as coreDecideToolExecution } from "pi-agent-core";
import {
	decideFinishTurn,
	decidePostTurnCompact,
	decideThresholdCompact,
	decideToolExecution,
	sessionTurnGovernor,
} from "../src/session/agent/turn-governor.ts";

test("finishTurn: continue, end, and undefined keep normal scheduling", () => {
	assert.deepEqual(
		decideFinishTurn({ previousDecision: { action: "continue" }, extensionContinue: false }),
		{ action: "continue" },
	);
	assert.deepEqual(
		decideFinishTurn({ previousDecision: { action: "end" }, extensionContinue: false }),
		{ action: "end" },
	);
	assert.equal(decideFinishTurn({ previousDecision: undefined, extensionContinue: false }), undefined);
});

test("finishTurn: extension continue is honored when no prior end is set", () => {
	assert.deepEqual(
		decideFinishTurn({ previousDecision: undefined, extensionContinue: true }),
		{ action: "continue" },
	);
	assert.deepEqual(
		decideFinishTurn({ previousDecision: { action: "continue" }, extensionContinue: true }),
		{ action: "continue" },
	);
});

test("finishTurn: prior end wins over continue, including extension continue", () => {
	assert.deepEqual(
		decideFinishTurn({ previousDecision: { action: "end" }, extensionContinue: true }),
		{ action: "end" },
	);
	assert.equal(sessionTurnGovernor.decideFinishTurn, decideFinishTurn);
});

test("threshold compact: skip without a model, under threshold, or under a virtual selection", () => {
	assert.deepEqual(
		decideThresholdCompact({ hasModel: false, deferForVirtualModel: false, exceedsThreshold: true }),
		{ action: "skip" },
	);
	assert.deepEqual(
		decideThresholdCompact({ hasModel: true, deferForVirtualModel: false, exceedsThreshold: false }),
		{ action: "skip" },
	);
	assert.deepEqual(
		decideThresholdCompact({ hasModel: true, deferForVirtualModel: true, exceedsThreshold: true }),
		{ action: "skip" },
	);
});

test("threshold compact: physical model over threshold triggers the session compact path", () => {
	assert.deepEqual(
		decideThresholdCompact({ hasModel: true, deferForVirtualModel: false, exceedsThreshold: true }),
		{ action: "compact", reason: "threshold" },
	);
	assert.equal(sessionTurnGovernor.decideThresholdCompact, decideThresholdCompact);
});

function installBoundary(options: {
	previousFinishTurn?: FinishTurn;
	extensionContinue?: boolean;
}): {
	agent: { finishTurn?: FinishTurn };
	previousCalls: number;
	dispatchCalls: number;
} {
	const previousCalls = { count: 0 };
	const dispatchCalls = { count: 0 };
	const previous = options.previousFinishTurn;
	const finishTurn: FinishTurn | undefined = previous
		? async (turn, signal) => {
				previousCalls.count += 1;
				const decision = await previous(turn, signal);
				return decision ?? undefined;
			}
		: undefined;
	const agent: { finishTurn?: FinishTurn } = { finishTurn };
	const access = {
		_run: { boundaryDispatchedMessages: new Set() },
		agent,
	} as unknown as SessionBoundaryAccess;
	session_installAgentBoundaryHooks(access, async () => {
		dispatchCalls.count += 1;
		return options.extensionContinue ?? false;
	});
	return {
		agent,
		get previousCalls() {
			return previousCalls.count;
		},
		get dispatchCalls() {
			return dispatchCalls.count;
		},
	};
}

function assistantTurn() {
	const message = { role: "assistant", stopReason: "stop" } as AssistantMessage;
	return {
		message,
		toolResults: [],
		context: { messages: [], tools: [] },
		newMessages: [],
	};
}

test("boundary hooks wrap finishTurn once and call the previous hook once", async () => {
	let previousCalls = 0;
	const previous: FinishTurn = async () => {
		previousCalls += 1;
		return { action: "continue" };
	};
	const installed = installBoundary({ previousFinishTurn: previous });
	const first = installed.agent.finishTurn;
	assert.ok(first);
	assert.notEqual(first, previous);

	const decision = await first?.(assistantTurn());
	assert.deepEqual(decision, { action: "continue" });
	assert.equal(previousCalls, 1);
	assert.equal(installed.dispatchCalls, 1);

	// The hook is a single wrapper: calling it again still hits the same previous once more.
	await first?.(assistantTurn());
	assert.equal(previousCalls, 2);
	assert.equal(installed.agent.finishTurn, first);
});

test("boundary hooks: prior finishTurn end wins over an extension continue", async () => {
	const installed = installBoundary({
		previousFinishTurn: async () => ({ action: "end" }),
		extensionContinue: true,
	});
	const decision = await installed.agent.finishTurn?.(assistantTurn());
	assert.deepEqual(decision, { action: "end" });
	assert.equal(installed.previousCalls, 1);
	assert.equal(installed.dispatchCalls, 1);
});

test("boundary hooks: extension continue is used when the previous hook does not end", async () => {
	const installed = installBoundary({ extensionContinue: true });
	const decision = await installed.agent.finishTurn?.(assistantTurn());
	assert.deepEqual(decision, { action: "continue" });
	assert.equal(installed.previousCalls, 0);
	assert.equal(installed.dispatchCalls, 1);
});

const postTurnBase = {
	enabled: true,
	skipAborted: false,
	beforeLatestCompaction: false,
	overflow: false,
	willRetryOverflow: false,
	overflowRecoveryAttempted: false,
	staleUsageEstimate: false,
	exceedsThreshold: false,
};

test("post-turn compact: skip when disabled, aborted, or before the latest compaction", () => {
	assert.deepEqual(
		decidePostTurnCompact({ ...postTurnBase, enabled: false, overflow: true, exceedsThreshold: true }),
		{ action: "skip" },
	);
	assert.deepEqual(
		decidePostTurnCompact({ ...postTurnBase, skipAborted: true, overflow: true, exceedsThreshold: true }),
		{ action: "skip" },
	);
	assert.deepEqual(
		decidePostTurnCompact({
			...postTurnBase,
			beforeLatestCompaction: true,
			overflow: true,
			exceedsThreshold: true,
		}),
		{ action: "skip" },
	);
});

test("post-turn compact: completed overflow compacts without retry and wins over threshold", () => {
	assert.deepEqual(
		decidePostTurnCompact({ ...postTurnBase, overflow: true, willRetryOverflow: false, exceedsThreshold: true }),
		{ action: "compact", reason: "overflow", willRetry: false, omitRecoveryAttempt: false },
	);
});

test("post-turn compact: retryable overflow omits the failed attempt and requests retry", () => {
	assert.deepEqual(
		decidePostTurnCompact({ ...postTurnBase, overflow: true, willRetryOverflow: true }),
		{ action: "compact", reason: "overflow", willRetry: true, omitRecoveryAttempt: true },
	);
});

test("post-turn compact: a second overflow compact-and-retry is rejected and does not fall through to threshold", () => {
	assert.deepEqual(
		decidePostTurnCompact({
			...postTurnBase,
			overflow: true,
			willRetryOverflow: true,
			overflowRecoveryAttempted: true,
			exceedsThreshold: true,
		}),
		{ action: "overflow_recovery_failed" },
	);
	assert.equal(sessionTurnGovernor.decidePostTurnCompact, decidePostTurnCompact);
});

test("post-turn compact: threshold compact when not overflow and usage is current", () => {
	assert.deepEqual(
		decidePostTurnCompact({ ...postTurnBase, exceedsThreshold: true }),
		{ action: "compact", reason: "threshold" },
	);
	assert.deepEqual(
		decidePostTurnCompact({ ...postTurnBase, exceedsThreshold: true, staleUsageEstimate: true }),
		{ action: "skip" },
	);
	assert.deepEqual(decidePostTurnCompact({ ...postTurnBase }), { action: "skip" });
});

test("tool execution: skip when there are no calls, or the response errored or aborted", () => {
	assert.deepEqual(decideToolExecution({ hasToolCalls: false, stopReason: "stop" }), { action: "skip" });
	assert.deepEqual(decideToolExecution({ hasToolCalls: true, stopReason: "error" }), { action: "skip" });
	assert.deepEqual(decideToolExecution({ hasToolCalls: true, stopReason: "aborted" }), { action: "skip" });
});

test("tool execution: length-truncated calls are failed; otherwise they execute", () => {
	assert.deepEqual(decideToolExecution({ hasToolCalls: true, stopReason: "length" }), {
		action: "fail_truncated",
	});
	assert.deepEqual(decideToolExecution({ hasToolCalls: true, stopReason: "stop" }), { action: "execute" });
	assert.deepEqual(decideToolExecution({ hasToolCalls: true, stopReason: "toolUse" }), { action: "execute" });
	assert.equal(sessionTurnGovernor.decideToolExecution, decideToolExecution);
	assert.equal(decideToolExecution, coreDecideToolExecution);
});

test("governor does not import or invoke compact authority", async () => {
	const source = await import("../src/session/agent/turn-governor.ts");
	assert.equal("compact" in source, false);
	assert.equal("_runAutoCompaction" in source, false);
	assert.equal("session_runAutoCompaction" in source, false);
	assert.equal("session_checkCompaction" in source, false);
	assert.equal("executeTool" in source, false);
});
