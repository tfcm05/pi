/**
 * Thinking-level vocabulary shared by the model layer, the CLI, and the TUI. The CLI re-exports it
 * for its own callers.
 */
import type { ThinkingLevel } from "pi-agent-core";

export const VALID_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function isValidThinkingLevel(level: string): level is ThinkingLevel {
	return VALID_THINKING_LEVELS.includes(level as ThinkingLevel);
}
