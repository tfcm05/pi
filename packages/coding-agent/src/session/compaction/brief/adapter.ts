/**
 * Bridge from the agent's message union to the brief compiler's input.
 *
 * The compiler reads LLM messages, so agent-only roles (`custom`, `bashExecution`,
 * `branchSummary`, `compactionSummary`) go through `convertToLlm` first. That
 * function is elementwise — it drops or replaces one message and keeps the order —
 * so entry positions stay aligned by converting one message at a time, never by
 * position in the output.
 */

import type { AgentMessage } from "pi-agent-core";
import type { Message } from "pi-ai";
import { convertToLlm } from "../../../shared/schema/messages.ts";

export interface BriefInput {
	messages: Message[];
	/** Session index per message, parallel to `messages`; undefined prints no ref. */
	sourceIndices: Array<number | undefined>;
}

export const toBriefInput = (
	messages: readonly AgentMessage[],
	sourceIndices: readonly (number | undefined)[],
): BriefInput => {
	const converted: Array<Message & { injected?: boolean }> = [];
	const indices: Array<number | undefined> = [];
	for (let i = 0; i < messages.length; i++) {
		const source = messages[i];
		for (const message of convertToLlm([source])) {
			// A custom message is extension-injected text: it belongs in the brief but
			// must not be read as something the user wrote.
			converted.push(source.role === "custom" ? { ...message, injected: true } : message);
			indices.push(sourceIndices[i]);
		}
	}
	return { messages: converted, sourceIndices: indices };
};
