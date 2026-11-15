/**
 * Queue / post-run helpers for AgentSession (single authority; no second session).
 */

import type { ImageContent, TextContent } from "pi-ai";
import type { AssistantMessage } from "pi-ai";
import type { InputSource } from "../../core/extensions/index.ts";
import { expandPromptTemplate } from "../../resources/prompt-templates.ts";
import type { PromptTemplate } from "../../resources/prompt-templates.ts";
import type { QueuedInputDisposition, AgentSessionEvent } from "./types.ts";
import type { AgentSessionQueueState, AgentSessionRunState } from "./state.ts";

type SessionQueueAgent = {
	hasQueuedMessages(): boolean;
	steer(message: any): void;
	followUp(message: any): void;
	clearAllQueues(): void;
};

export type SessionQueueAccess = {
	_queue: AgentSessionQueueState;
	_run: AgentSessionRunState;
	agent: SessionQueueAgent;
	isStreaming: boolean;
	promptTemplates: ReadonlyArray<PromptTemplate>;
	extensionRunnerGetCommand: (name: string) => unknown;
	emit: (event: AgentSessionEvent) => void;
	finishCancelledRetry: () => void;
	isRetryableError: (message: AssistantMessage) => boolean;
	prepareRetry: (message: AssistantMessage) => Promise<boolean>;
	checkCompaction: (message: AssistantMessage) => Promise<boolean>;
	runInputHandlers: (
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	) => Promise<{ text: string; images: ImageContent[] | undefined } | undefined>;
	expandSkillCommand: (text: string) => string;
	queueSteer: (text: string, images?: ImageContent[]) => Promise<void>;
	queueFollowUp: (text: string, images?: ImageContent[]) => Promise<void>;
};

export async function session_handlePostAgentRun(access: SessionQueueAccess): Promise<boolean> {
	const message = access._run.lastAssistantMessage;
	access._run.lastAssistantMessage = undefined;
	if (access._run.agentRunAbortRequested) {
		access.finishCancelledRetry();
		return false;
	}
	if (!message) return access.agent.hasQueuedMessages();

	if (access.isRetryableError(message) && (await access.prepareRetry(message))) {
		if (access._run.agentRunAbortRequested) access.finishCancelledRetry();
		access._run.failedResponse = message;
		return !access._run.agentRunAbortRequested;
	}
	if (access._run.agentRunAbortRequested) {
		access.finishCancelledRetry();
		return false;
	}

	if (message.stopReason === "error" && access._run.retryAttempt > 0) {
		access.emit({
			type: "auto_retry_end",
			success: false,
			attempt: access._run.retryAttempt,
			finalError: message.errorMessage,
		});
		access._run.retryAttempt = 0;
	}

	if (await access.checkCompaction(message)) {
		return !access._run.agentRunAbortRequested;
	}

	return !access._run.agentRunAbortRequested && access.agent.hasQueuedMessages();
}

export async function session_queueUserInput(
	access: SessionQueueAccess,
	text: string,
	images: ImageContent[] | undefined,
	behavior: "steer" | "followUp",
	source: InputSource,
): Promise<QueuedInputDisposition> {
	if (text.startsWith("/")) {
		session_throwIfExtensionCommand(access, text);
	}

	const processedInput = await access.runInputHandlers(
		text,
		images,
		source,
		access.isStreaming ? behavior : undefined,
	);
	if (!processedInput) return "handled";

	let expandedText = access.expandSkillCommand(processedInput.text);
	expandedText = expandPromptTemplate(expandedText, [...access.promptTemplates]);

	if (behavior === "steer") {
		await access.queueSteer(expandedText, processedInput.images);
	} else {
		await access.queueFollowUp(expandedText, processedInput.images);
	}
	return "queued";
}

export async function sessionSteer(
	access: SessionQueueAccess,
	text: string,
	images?: ImageContent[],
	options?: { source?: InputSource },
): Promise<QueuedInputDisposition> {
	return session_queueUserInput(access, text, images, "steer", options?.source ?? "interactive");
}

export async function sessionFollowUp(
	access: SessionQueueAccess,
	text: string,
	images?: ImageContent[],
	options?: { source?: InputSource },
): Promise<QueuedInputDisposition> {
	return session_queueUserInput(access, text, images, "followUp", options?.source ?? "interactive");
}

export async function session_queueSteer(
	access: SessionQueueAccess,
	text: string,
	images?: ImageContent[],
): Promise<void> {
	access._queue.steeringMessages.push(text);
	session_emitQueueUpdate(access);
	const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
	if (images) {
		content.push(...images);
	}
	const message = { role: "user" as const, content, timestamp: Date.now() };
	if (images?.length) access._queue.queuedMessagesWithImages.add(message);
	access.agent.steer(message);
}

export async function session_queueFollowUp(
	access: SessionQueueAccess,
	text: string,
	images?: ImageContent[],
): Promise<void> {
	access._queue.followUpMessages.push(text);
	session_emitQueueUpdate(access);
	const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
	if (images) {
		content.push(...images);
	}
	const message = { role: "user" as const, content, timestamp: Date.now() };
	if (images?.length) access._queue.queuedMessagesWithImages.add(message);
	access.agent.followUp(message);
}

export function session_throwIfExtensionCommand(access: SessionQueueAccess, text: string): void {
	const spaceIndex = text.indexOf(" ");
	const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
	const command = access.extensionRunnerGetCommand(commandName);

	if (command) {
		throw new Error(
			`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
		);
	}
}

export function session_emitQueueUpdate(access: SessionQueueAccess): void {
	access.emit({
		type: "queue_update",
		steering: [...access._queue.steeringMessages],
		followUp: [...access._queue.followUpMessages],
	});
}

export function sessionClearQueue(access: SessionQueueAccess): { steering: string[]; followUp: string[] } {
	const steering = [...access._queue.steeringMessages];
	const followUp = [...access._queue.followUpMessages];
	access._queue.steeringMessages = [];
	access._queue.followUpMessages = [];
	access.agent.clearAllQueues();
	session_emitQueueUpdate(access);
	return { steering, followUp };
}

export function sessionPendingMessageCount(access: SessionQueueAccess): number {
	return access._queue.steeringMessages.length + access._queue.followUpMessages.length;
}

export function sessionGetSteeringMessages(access: SessionQueueAccess): readonly string[] {
	return access._queue.steeringMessages;
}

export function sessionGetFollowUpMessages(access: SessionQueueAccess): readonly string[] {
	return access._queue.followUpMessages;
}
