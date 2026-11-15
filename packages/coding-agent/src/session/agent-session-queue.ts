/**
 * Queue / post-run helpers for AgentSession (single authority; no second session).
 */

import type { ImageContent, TextContent } from "pi-ai";
import type { InputSource } from "../core/extensions/index.ts";
import { expandPromptTemplate } from "../resources/prompt-templates.ts";
import type { QueuedInputDisposition } from "./agent-session-types.ts";
import type { AgentSessionQueueHost } from "./agent-session-host.ts";

export async function session_handlePostAgentRun(session: AgentSessionQueueHost): Promise<boolean> {
	const message = session._run.lastAssistantMessage;
	session._run.lastAssistantMessage = undefined;
	if (session._run.agentRunAbortRequested) {
		session._finishCancelledRetry();
		return false;
	}
	if (!message) return session.agent.hasQueuedMessages();

	if (session._isRetryableError(message) && (await session._prepareRetry(message))) {
		if (session._run.agentRunAbortRequested) session._finishCancelledRetry();
		session._run.failedResponse = message;
		return !session._run.agentRunAbortRequested;
	}
	if (session._run.agentRunAbortRequested) {
		session._finishCancelledRetry();
		return false;
	}

	if (message.stopReason === "error" && session._run.retryAttempt > 0) {
		session._emit({
			type: "auto_retry_end",
			success: false,
			attempt: session._run.retryAttempt,
			finalError: message.errorMessage,
		});
		session._run.retryAttempt = 0;
	}

	if (await session._checkCompaction(message)) {
		return !session._run.agentRunAbortRequested;
	}

	// The low-level loop drains both queues before agent_end. Messages queued by
	// agent_end handlers require a fresh run before pre-settlement handlers fire.
	return !session._run.agentRunAbortRequested && session.agent.hasQueuedMessages();
}

export async function session_queueUserInput(
	session: AgentSessionQueueHost,
	text: string,
	images: ImageContent[] | undefined,
	behavior: "steer" | "followUp",
	source: InputSource,
): Promise<QueuedInputDisposition> {
	if (text.startsWith("/")) {
		session._throwIfExtensionCommand(text);
	}

	const processedInput = await session._runInputHandlers(
		text,
		images,
		source,
		session.isStreaming ? behavior : undefined,
	);
	if (!processedInput) return "handled";

	let expandedText = session._expandSkillCommand(processedInput.text);
	expandedText = expandPromptTemplate(expandedText, [...session.promptTemplates]);

	if (behavior === "steer") {
		await session._queueSteer(expandedText, processedInput.images);
	} else {
		await session._queueFollowUp(expandedText, processedInput.images);
	}
	return "queued";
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
export async function sessionSteer(
	session: AgentSessionQueueHost,
	text: string,
	images?: ImageContent[],
	options?: { source?: InputSource },
): Promise<QueuedInputDisposition> {
	return session._queueUserInput(text, images, "steer", options?.source ?? "interactive");
}

/**
 * Queue a follow-up message to be processed after the agent finishes.
 * Delivered only when agent has no more tool calls or steering messages.
 * Expands skill commands and prompt templates. Errors on extension commands.
 * @param images Optional image attachments to include with the message
 * @param options Input source; defaults to interactive
 * @throws Error if text is an extension command
 */
export async function sessionFollowUp(
	session: AgentSessionQueueHost,
	text: string,
	images?: ImageContent[],
	options?: { source?: InputSource },
): Promise<QueuedInputDisposition> {
	return session._queueUserInput(text, images, "followUp", options?.source ?? "interactive");
}

/**
 * Internal: Queue a steering message (already expanded, no extension command check).
 */
export async function session_queueSteer(
	session: AgentSessionQueueHost,
	text: string,
	images?: ImageContent[],
): Promise<void> {
	session._queue.steeringMessages.push(text);
	session._emitQueueUpdate();
	const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
	if (images) {
		content.push(...images);
	}
	session.agent.steer({
		role: "user",
		content,
		timestamp: Date.now(),
	});
}

/**
 * Internal: Queue a follow-up message (already expanded, no extension command check).
 */
export async function session_queueFollowUp(
	session: AgentSessionQueueHost,
	text: string,
	images?: ImageContent[],
): Promise<void> {
	session._queue.followUpMessages.push(text);
	session._emitQueueUpdate();
	const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
	if (images) {
		content.push(...images);
	}
	session.agent.followUp({ role: "user", content, timestamp: Date.now() });
}

/**
 * Throw an error if the text is an extension command.
 */
export function session_throwIfExtensionCommand(session: AgentSessionQueueHost, text: string): void {
	const spaceIndex = text.indexOf(" ");
	const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
	const command = session._extensionRunner.getCommand(commandName);

	if (command) {
		throw new Error(
			`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
		);
	}
}

export function session_emitQueueUpdate(session: AgentSessionQueueHost): void {
	session._emit({
		type: "queue_update",
		steering: [...session._queue.steeringMessages],
		followUp: [...session._queue.followUpMessages],
	});
}

/**
 * Clear all queued messages and return them.
 * Useful for restoring to editor when user aborts.
 * @returns Object with steering and followUp arrays
 */
export function sessionClearQueue(session: AgentSessionQueueHost): { steering: string[]; followUp: string[] } {
	const steering = [...session._queue.steeringMessages];
	const followUp = [...session._queue.followUpMessages];
	session._queue.steeringMessages = [];
	session._queue.followUpMessages = [];
	session.agent.clearAllQueues();
	session._emitQueueUpdate();
	return { steering, followUp };
}

/** Number of pending messages (includes both steering and follow-up) */
export function sessionPendingMessageCount(session: AgentSessionQueueHost): number {
	return session._queue.steeringMessages.length + session._queue.followUpMessages.length;
}

/** Get pending steering messages (read-only) */
export function sessionGetSteeringMessages(session: AgentSessionQueueHost): readonly string[] {
	return session._queue.steeringMessages;
}

/** Get pending follow-up messages (read-only) */
export function sessionGetFollowUpMessages(session: AgentSessionQueueHost): readonly string[] {
	return session._queue.followUpMessages;
}
