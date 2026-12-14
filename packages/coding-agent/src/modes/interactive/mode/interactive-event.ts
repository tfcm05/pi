/**
 * Agent event subscription and the session event handler.
 * Does not import the controller.
 */

import { Spacer } from "pi-tui";
import type { AgentSessionEvent } from "../../../session/agent/agent-session.ts";
import { createCustomMessage } from "../../../shared/schema/messages.ts";
import { theme } from "../../../ui-kit/theme/theme.ts";
import { CompactionStatusIndicator, RetryStatusIndicator } from "../components/chrome/status-indicator.ts";
import { AssistantMessageComponent } from "../components/messages/assistant-message.ts";
import { ThemedText } from "../components/render/themed-text.ts";
import {
	isEmbeddedStatus,
} from "./interactive-shared.ts";
import {
	clearStatusIndicator,
	invalidateActiveFooter,
	showStatusIndicator,
	showWorkingStatusIndicator,
	updateEditorBorderColor,
} from "./interactive-status.ts";
import {
	addCacheWarmingUsage,
	addCustomEntryToChat,
	addMessageToChat,
	addToolToChat,
	getMarkdownTransformers,
	maybeShowCacheMissNotice,
	maybeShowInstallChangeWarning,
	maybeShowThinkingDropNotice,
	maybeWarnInstallChanged,
	renderSessionEntries,
	settleStreamingOutputPaints,
	freezePendingToolTimers,
	syncContextUiState,
} from "./interactive-render.ts";
import {
	checkShutdownRequested,
} from "./interactive-lifecycle.ts";
import * as uiHelpers from "./interactive-ui-helpers.ts";
import type { InteractiveEventHost } from "./interactive-host.ts";


export function subscribeToAgent(host: InteractiveEventHost): void {
	host.unsubscribe = host.session.subscribe(async (event) => {
		await handleEvent(host, event);
	});
}

export async function handleEvent(host: InteractiveEventHost, event: AgentSessionEvent): Promise<void> {
	if (!host.isInitialized) {
		await host.init();
	}

	host.programStatus.handleEvent(event);

	switch (event.type) {
		case "agent_start":
			freezePendingToolTimers(host);
			host.pendingTools.clear();
			// Restore main escape handler if retry handler is still active
			// (retry success event fires later, but we need main handler now)
			if (host.retryEscapeHandler) {
				host.defaultEditor.onEscape = host.retryEscapeHandler;
				host.retryEscapeHandler = undefined;
			}
			break;

		case "turn_start":
			if (host.settingsManager.getShowTerminalProgress()) {
				host.ui.terminal.setProgress(true);
			}
			if (host.workingVisible) {
				if (host.activeStatusIndicator?.kind !== "working") {
					showWorkingStatusIndicator(host);
				}
			} else {
				clearStatusIndicator(host);
			}
			host.ui.requestRender();
			break;

		case "queue_update":
			uiHelpers.updatePendingMessagesDisplay(host);
			host.ui.requestRender();
			break;

		case "entry_appended":
			if (host.entriesRenderedByBoundaryCompaction.delete(event.entry.id)) break;
			if (event.entry.type === "custom") {
				addCustomEntryToChat(host, event.entry);
				host.ui.requestRender();
			} else if (event.entry.type === "usage" && event.entry.kind === "cache_warm") {
				addCacheWarmingUsage(host, event.entry);
				host.ui.requestRender();
			} else if (event.entry.type === "custom_message" && event.entry.display) {
				addMessageToChat(host, 
					createCustomMessage(
						event.entry.customType,
						event.entry.content,
						event.entry.display,
						event.entry.details,
						event.entry.timestamp,
					),
				);
				host.ui.requestRender();
			} else if (event.entry.type === "compaction") {
				const entries = host.sessionManager.buildContextEntries();
				if (entries[0]?.id !== event.entry.id) break;
				host.chatContainer.clear();
				// Context is [cut, ...retained, ...tail]. The tail starts at the cut's direct child.
				const child = entries.findIndex((entry) => entry.parentId === event.entry.id);
				const split = child === -1 ? entries.length : child;
				const retained = entries.slice(1, split);
				retained.push(event.entry);
				renderSessionEntries(host, retained);
				const tail = entries.slice(split);
				renderSessionEntries(host, tail);
				for (const entry of tail) host.entriesRenderedByBoundaryCompaction.add(entry.id);
				syncContextUiState(host, entries, true);
				invalidateActiveFooter(host);
				host.ui.requestRender();
			}
			break;

		case "session_info_changed":
			host.updateTerminalTitle();
			invalidateActiveFooter(host);
			host.ui.requestRender();
			break;

		case "thinking_level_changed":
			invalidateActiveFooter(host);
			updateEditorBorderColor(host);
			break;

		case "message_start":
			// The first message may be what gives the session a file to resume.
			host.programResume?.reportIfNone();
			if (event.message.role === "custom") {
				addMessageToChat(host, event.message);
				host.ui.requestRender();
			} else if (event.message.role === "user") {
				addMessageToChat(host, event.message);
				uiHelpers.updatePendingMessagesDisplay(host);
				host.ui.requestRender();
			} else if (event.message.role === "assistant") {
				host.streamingContentCoalescer.cancel();
				host.streamingComponent = new AssistantMessageComponent(
					undefined,
					host.hideThinkingBlock,
					host.getMarkdownThemeWithSettings(),
					host.hiddenThinkingLabel,
					host.outputPad,
					getMarkdownTransformers(host),
				);
				host.streamingMessage = event.message;
				host.chatContainer.addChild(host.streamingComponent);
				host.streamingComponent.updateContent(host.streamingMessage, true);
				host.ui.requestRender();
			}
			break;

		case "message_update":
			if (host.streamingComponent && event.message.role === "assistant") {
				host.streamingMessage = event.message;
				// Markdown rebuild is coalesced. Tool-argument rebuilds are coalesced inside the row.
				host.streamingContentCoalescer.schedule();

				// The partial is live and may already contain the next tool. Mount every
				// new row, but an argument delta only invalidates the indicated call.
				const update = event.assistantMessageEvent;
				const target = update.type === "toolcall_delta" ? event.message.content[update.contentIndex] : undefined;
				let addedToolRow = false;
				for (const content of event.message.content) {
					if (content.type !== "toolCall") continue;
					const row = host.pendingTools.get(content.id);
					if (!row) {
						host.pendingTools.set(content.id, addToolToChat(host, content.name, content.id, content.arguments));
						addedToolRow = true;
					} else if (target?.type !== "toolCall" || target === content) {
						row.updateArgs(content.arguments);
					}
				}
				if (addedToolRow) host.ui.requestRender();
			}
			break;

		case "message_end":
			if (event.message.role === "user") break;
			if (host.streamingComponent && event.message.role === "assistant") {
				host.streamingMessage = event.message;
				host.streamingContentCoalescer.cancel();
				let errorMessage: string | undefined;
				if (host.streamingMessage.stopReason === "aborted") {
					const retryAttempt = host.session.retryAttempt;
					errorMessage =
						retryAttempt > 0
							? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
							: "Operation aborted";
					host.streamingMessage.errorMessage = errorMessage;
				}
				host.streamingComponent.updateContent(host.streamingMessage, false);

				if (host.streamingMessage.stopReason === "aborted" || host.streamingMessage.stopReason === "error") {
					if (!errorMessage) {
						errorMessage = host.streamingMessage.errorMessage || "Error";
					}
					for (const [, component] of host.pendingTools.entries()) {
						component.updateResult({
							content: [{ type: "text", text: errorMessage }],
							isError: true,
						});
					}
					host.pendingTools.clear();
					maybeWarnInstallChanged(host, host.streamingMessage);
				} else {
					// Args are now complete - trigger diff computation for edit tools
					for (const [, component] of host.pendingTools.entries()) {
						component.setArgsComplete();
					}
					maybeShowThinkingDropNotice(host, host.streamingMessage);
					maybeShowCacheMissNotice(host, host.streamingMessage);
				}
				host.streamingComponent = undefined;
				host.streamingMessage = undefined;
				invalidateActiveFooter(host);
			}
			host.ui.requestRender();
			break;

		case "bash_execution_update":
			// The bash execution callback handles TUI output rendering.
			break;

		case "tool_execution_start": {
			// Nested calls (from codemode scripts) are shown inside their parent's row.
			if (event.parentToolCallId) break;
			let component = host.pendingTools.get(event.toolCallId);
			if (!component) {
				component = addToolToChat(host, event.toolName, event.toolCallId, event.args);
				host.pendingTools.set(event.toolCallId, component);
			}
			component.markExecutionStarted();
			break;
		}

		case "tool_execution_update": {
			const component = host.pendingTools.get(event.toolCallId);
			if (component) {
				component.updateResult({ ...event.partialResult, isError: false }, true);
			}
			break;
		}

		case "tool_execution_end": {
			if (event.isError) maybeShowInstallChangeWarning(host);
			const component = host.pendingTools.get(event.toolCallId);
			if (component) {
				component.updateResult({ ...event.result, isError: event.isError, durationMs: event.durationMs });
				host.pendingTools.delete(event.toolCallId);
				host.ui.requestRender();
			}
			break;
		}

		case "agent_end":
			if (host.settingsManager.getShowTerminalProgress()) {
				host.ui.terminal.setProgress(false);
			}
			clearStatusIndicator(host, "working");
			if (host.streamingComponent) {
				host.streamingContentCoalescer.cancel();
				host.chatContainer.removeChild(host.streamingComponent);
				host.streamingComponent = undefined;
				host.streamingMessage = undefined;
			}
			settleStreamingOutputPaints(host);
			freezePendingToolTimers(host);
			host.pendingTools.clear();

			host.ui.requestRender();
			break;

		case "agent_settled":
			host.programResume?.reportIfNone();
			await checkShutdownRequested(host);
			break;

		case "compaction_start": {
			if (host.settingsManager.getShowTerminalProgress()) {
				host.ui.terminal.setProgress(true);
			}
			// Keep editor active; submissions are queued during compaction.
			host.autoCompactionEscapeHandler = host.defaultEditor.onEscape;
			host.defaultEditor.onEscape = () => {
				host.session.abortCompaction();
			};
			const colorFn = isEmbeddedStatus(host.editor)
				? (text: string) =>
						(host.editor.borderColor ?? theme.getThinkingBorderColor(host.session.thinkingLevel || "off"))(
							text,
						)
				: undefined;
			showStatusIndicator(host, new CompactionStatusIndicator(host.ui, event.reason, colorFn));
			host.ui.requestRender();
			break;
		}

		case "compaction_end": {
			if (host.settingsManager.getShowTerminalProgress()) {
				host.ui.terminal.setProgress(false);
			}
			if (host.autoCompactionEscapeHandler) {
				host.defaultEditor.onEscape = host.autoCompactionEscapeHandler;
				host.autoCompactionEscapeHandler = undefined;
			}
			clearStatusIndicator(host, "compaction");
			if (event.aborted) {
				if (event.reason === "manual") {
					uiHelpers.showError(host, "Compaction cancelled");
				} else {
					uiHelpers.showStatus(host, "Auto-compaction cancelled");
				}
			} else if (event.result) {
				const entries = host.sessionManager.buildContextEntries();
				if (entries[0]?.type !== "compaction") {
					throw new Error("Completed compaction is missing from the session context");
				}
				host.chatContainer.clear();
				// Show the summary and its billing notice after the retained entries, not at the head.
				const retained = entries.slice(1);
				const { summary, tokensBefore, usage } = event.result;
				retained.push({ ...entries[0], summary, tokensBefore, usage });
				renderSessionEntries(host, retained);
				syncContextUiState(host, entries, true);
				invalidateActiveFooter(host);
			} else if (event.errorMessage) {
				if (event.reason === "manual") {
					uiHelpers.showError(host, event.errorMessage);
				} else {
					host.chatContainer.addChild(new Spacer(1));
					const errorMessage = event.errorMessage;
					host.chatContainer.addChild(new ThemedText(() => theme.fg("error", errorMessage), 1, 0));
				}
			}
			void uiHelpers.flushCompactionQueue(host, { willRetry: event.willRetry });
			host.ui.requestRender();
			break;
		}

		case "auto_retry_start": {
			// Set up escape to abort retry
			host.retryEscapeHandler = host.defaultEditor.onEscape;
			host.defaultEditor.onEscape = () => {
				host.session.abortRetry();
			};
			showStatusIndicator(host, 
				new RetryStatusIndicator(host.ui, event.attempt, event.maxAttempts, event.delayMs),
			);
			host.ui.requestRender();
			break;
		}

		case "auto_retry_end": {
			// Restore escape handler
			if (host.retryEscapeHandler) {
				host.defaultEditor.onEscape = host.retryEscapeHandler;
				host.retryEscapeHandler = undefined;
			}
			clearStatusIndicator(host, "retry");
			// Show error only on final failure (success shows normal response)
			if (!event.success) {
				uiHelpers.showError(host, `Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`);
			}
			host.ui.requestRender();
			break;
		}

	}
}
