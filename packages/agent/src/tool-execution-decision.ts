/**
 * Decide whether the agent loop should execute tool calls from an assistant
 * message, fail them as truncated, or skip them.
 *
 * Error and aborted responses remain hard exits in the loop; this decision is
 * not consulted for those stop reasons, and still returns `skip` if it is.
 * A "length" stop means the output was cut off by the token limit, so every
 * tool call in the message may carry truncated arguments and must not execute.
 */

import type { AssistantMessage } from "pi-ai";

export type ToolExecutionInput = {
	hasToolCalls: boolean;
	stopReason: AssistantMessage["stopReason"];
};

export type ToolExecutionVerdict =
	| { action: "execute" }
	| { action: "fail_truncated" }
	| { action: "skip" };

export function decideToolExecution(input: ToolExecutionInput): ToolExecutionVerdict {
	if (!input.hasToolCalls || input.stopReason === "error" || input.stopReason === "aborted") {
		return { action: "skip" };
	}
	if (input.stopReason === "length") {
		return { action: "fail_truncated" };
	}
	return { action: "execute" };
}
