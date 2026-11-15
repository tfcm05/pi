/**
 * Thinking-level vocabulary. The list itself lives in pi-ai (`providers/model-schema`); this module
 * only adds the runtime validator the CLI and model resolver need, so there is exactly one place
 * that defines which levels exist.
 */
import type { ThinkingLevel } from "pi-agent-core";
import { MODEL_THINKING_LEVELS } from "pi-ai/providers/model-schema";

export const VALID_THINKING_LEVELS = MODEL_THINKING_LEVELS;

export function isValidThinkingLevel(level: string): level is ThinkingLevel {
	return (MODEL_THINKING_LEVELS as readonly string[]).includes(level);
}
