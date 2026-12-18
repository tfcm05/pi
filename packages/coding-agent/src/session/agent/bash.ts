/**
 * Bash execution helpers for AgentSession (single authority; no second session).
 */

import { type BashResult, executeBashWithOperations } from "../../tools/bash/bash-executor.ts";
import type { BashExecutionMessage } from "../../shared/schema/messages.ts";
import { type BashOperations, createLocalBashOperations } from "../../tools/bash/bash.ts";
import type { SessionManager } from "../../persistence/session-manager.ts";
import type { SettingsManager } from "../../settings/settings-manager.ts";
import type { AgentSessionEvent } from "./types.ts";
import type { AgentSessionQueueState } from "./state.ts";

export async function sessionExecuteBash(
	queue: AgentSessionQueueState,
	settingsManager: SettingsManager,
	sessionManager: SessionManager,
	emit: (event: AgentSessionEvent) => void,
	recordBashResult: (
		command: string,
		result: BashResult,
		options?: { excludeFromContext?: boolean },
	) => void,
	command: string,
	onChunk?: (chunk: string) => void,
	options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
): Promise<BashResult> {
	// In-memory forks reuse the manager but replace its header, even when an ID is reused.
	const header = sessionManager.getHeader();
	const abortController = new AbortController();
	queue.bashAbortControllers.add(abortController);
	const isCurrent = () => queue.bashAbortControllers.has(abortController) && sessionManager.getHeader() === header;
	try {
		const prefix = settingsManager.getShellCommandPrefix();
		const shellPath = settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;
		const result = await executeBashWithOperations(
			resolvedCommand,
			sessionManager.getCwd(),
			options?.operations ?? createLocalBashOperations({ shellPath }),
			{
				onChunk: (delta) => {
					if (!isCurrent()) return;
					onChunk?.(delta);
					emit({ type: "bash_execution_update", id: options?.id, delta });
				},
				signal: abortController.signal,
			},
		);

		if (isCurrent()) recordBashResult(command, result, options);
		return result;
	} finally {
		queue.bashAbortControllers.delete(abortController);
	}
}

export function sessionRecordBashResult(
	queue: AgentSessionQueueState,
	isStreaming: boolean,
	sessionManager: SessionManager,
	refreshFinalizedContext: () => void,
	command: string,
	result: BashResult,
	options?: { excludeFromContext?: boolean },
): void {
	const bashMessage: BashExecutionMessage = {
		role: "bashExecution",
		command,
		output: result.output,
		exitCode: result.exitCode,
		cancelled: result.cancelled,
		truncated: result.truncated,
		fullOutputPath: result.fullOutputPath,
		...(result.fullOutputError === undefined ? {} : { fullOutputError: result.fullOutputError }),
		timestamp: Date.now(),
		excludeFromContext: options?.excludeFromContext,
	};

	if (isStreaming) {
		queue.pendingBashMessages.push(bashMessage);
	} else {
		sessionManager.appendMessage(bashMessage);
		refreshFinalizedContext();
	}
}

export function sessionAbortBash(queue: AgentSessionQueueState): void {
	for (const abortController of [...queue.bashAbortControllers]) {
		abortController.abort();
	}
}

export function sessionIsBashRunning(queue: AgentSessionQueueState): boolean {
	return queue.bashAbortControllers.size > 0;
}

export function sessionHasPendingBashMessages(queue: AgentSessionQueueState): boolean {
	return queue.pendingBashMessages.length > 0;
}

export function session_flushPendingBashMessages(
	queue: AgentSessionQueueState,
	sessionManager: SessionManager,
	refreshFinalizedContext: () => void,
): void {
	if (queue.pendingBashMessages.length === 0) return;

	for (const bashMessage of queue.pendingBashMessages) {
		sessionManager.appendMessage(bashMessage);
	}
	queue.pendingBashMessages = [];
	refreshFinalizedContext();
}
