import type { Agent } from "pi-agent-core";
import type { AssistantMessage, ImageContent, UserMessage } from "pi-ai";
import type { ExtensionRunner, InputSource } from "../../core/extensions/index.ts";
import { expandPromptTemplate, type PromptTemplate } from "../../resources/prompt-templates.ts";
import type { AgentSessionQueueState, AgentSessionRunState } from "./state.ts";
import type { AgentSessionEvent, QueuedInputDisposition } from "./types.ts";

export interface SessionQueueAccess {
	agent: Agent;
	_queue: AgentSessionQueueState;
	_run: AgentSessionRunState;
	_extensionRunner: ExtensionRunner;
	isStreaming: boolean;
	promptTemplates: readonly PromptTemplate[];
	_emit(event: AgentSessionEvent): void;
	_emitQueueUpdate(): void;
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
	_queueSteer(text: string, images?: ImageContent[]): Promise<void>;
	_queueFollowUp(text: string, images?: ImageContent[]): Promise<void>;
}

export async function session_handlePostAgentRun(access: SessionQueueAccess): Promise<boolean> {
	const run = access._run;
	const message = run.lastAssistantMessage;
	run.lastAssistantMessage = undefined;
	if (run.agentRunAbortRequested) {
		access._finishCancelledRetry();
		return false;
	}
	if (!message) return access.agent.hasQueuedMessages();

	if (access._isRetryableError(message) && (await access._prepareRetry(message))) {
		if (run.agentRunAbortRequested) access._finishCancelledRetry();
		run.failedResponse = message;
		return !run.agentRunAbortRequested;
	}
	if (run.agentRunAbortRequested) {
		access._finishCancelledRetry();
		return false;
	}

	if (message.stopReason === "error" && run.retryAttempt > 0) {
		access._emit({
			type: "auto_retry_end",
			success: false,
			attempt: run.retryAttempt,
			finalError: message.errorMessage,
		});
		run.retryAttempt = 0;
	}

	const compacted = await access._checkCompaction(message);
	return !run.agentRunAbortRequested && (compacted || access.agent.hasQueuedMessages());
}

export async function session_queueUserInput(
	access: SessionQueueAccess,
	text: string,
	images: ImageContent[] | undefined,
	behavior: "steer" | "followUp",
	source: InputSource,
): Promise<QueuedInputDisposition> {
	if (text.startsWith("/")) {
		const space = text.indexOf(" ");
		const name = text.slice(1, space === -1 ? undefined : space);
		if (access._extensionRunner.getCommand(name)) {
			throw new Error(
				`Extension command "/${name}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	const templates = access.promptTemplates;
	const input = await access._runInputHandlers(text, images, source, access.isStreaming ? behavior : undefined);
	if (!input) return "handled";
	const expanded = expandPromptTemplate(access._expandSkillCommand(input.text), templates);
	if (behavior === "steer") await access._queueSteer(expanded, input.images);
	else await access._queueFollowUp(expanded, input.images);
	return "queued";
}

/** Publish the queue snapshot before handing the message to the agent. Images are normalized on delivery. */
export function session_enqueueMessage(
	session: SessionQueueAccess,
	behavior: "steer" | "followUp",
	text: string,
	images?: ImageContent[],
): void {
	const queue = session._queue;
	const pending = behavior === "steer" ? queue.steeringMessages : queue.followUpMessages;
	pending.push(text);
	session._emitQueueUpdate();
	const message: UserMessage = {
		role: "user",
		content: [{ type: "text", text }, ...(images ?? [])],
		timestamp: Date.now(),
	};
	if (images?.length) queue.queuedMessagesWithImages.add(message);
	session.agent[behavior](message);
}
