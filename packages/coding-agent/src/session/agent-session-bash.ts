/**
 * Bash execution helpers for AgentSession (single authority; no second session).
 */

import { type BashResult, executeBashWithOperations } from "../tools/bash-executor.ts";
import type { BashExecutionMessage } from "../shared/messages.ts";
import { type BashOperations, createLocalBashOperations } from "../tools/bash.ts";

import type { AgentSessionBashHost } from "./agent-session-host.ts";


export async function sessionExecuteBash(session: AgentSessionBashHost, command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },): Promise<BashResult> {

	const abortController = new AbortController();
	session._queue.bashAbortControllers.add(abortController);

	// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
	const prefix = session.settingsManager.getShellCommandPrefix();
	const shellPath = session.settingsManager.getShellPath();
	const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

	try {
		const result = await executeBashWithOperations(
			resolvedCommand,
			session.sessionManager.getCwd(),
			options?.operations ?? createLocalBashOperations({ shellPath }),
			{
				onChunk: (delta) => {
					onChunk?.(delta);
					session._emit({ type: "bash_execution_update", id: options?.id, delta });
				},
				signal: abortController.signal,
			},
		);

		session.recordBashResult(command, result, options);
		return result;
	} finally {
		session._queue.bashAbortControllers.delete(abortController);
	}
}

export function sessionRecordBashResult(session: AgentSessionBashHost, command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {

	const bashMessage: BashExecutionMessage = {
		role: "bashExecution",
		command,
		output: result.output,
		exitCode: result.exitCode,
		cancelled: result.cancelled,
		truncated: result.truncated,
		fullOutputPath: result.fullOutputPath,
		timestamp: Date.now(),
		excludeFromContext: options?.excludeFromContext,
	};

	// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
	if (session.isStreaming) {
		// Queue for later - will be flushed on agent_end
		session._queue.pendingBashMessages.push(bashMessage);
	} else {
		session.sessionManager.appendMessage(bashMessage);
		session._refreshFinalizedContext();
	}
}

export function sessionAbortBash(session: AgentSessionBashHost): void {

	for (const abortController of [...session._queue.bashAbortControllers]) {
		abortController.abort();
	}
}

export function sessionIsBashRunning(session: AgentSessionBashHost): boolean {

	return session._queue.bashAbortControllers.size > 0;
}

export function sessionHasPendingBashMessages(session: AgentSessionBashHost): boolean {

	return session._queue.pendingBashMessages.length > 0;
}

export function session_flushPendingBashMessages(session: AgentSessionBashHost): void {

	if (session._queue.pendingBashMessages.length === 0) return;

	for (const bashMessage of session._queue.pendingBashMessages) {
		session.sessionManager.appendMessage(bashMessage);
	}
	session._queue.pendingBashMessages = [];
	session._refreshFinalizedContext();
}

