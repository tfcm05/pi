/**
 * Agent event subscription and the session event handler.
 * Does not import the controller.
 */

import { Spacer } from "pi-tui";
import type { AgentSessionEvent } from "../../../session/agent/agent-session.ts";
import { createCompactionSummaryMessage, createCustomMessage } from "../../../shared/schema/messages.ts";
import { theme } from "../../../ui-kit/theme/theme.ts";
import { BranchSummaryStatusIndicator, CompactionStatusIndicator, RetryStatusIndicator } from "../components/chrome/status-indicator.ts";
import { AssistantMessageComponent } from "../components/messages/assistant-message.ts";
import { ToolExecutionComponent } from "../components/messages/tool-execution.ts";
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
	addCompactionCostNotice,
	addCustomEntryToChat,
	addMessageToChat,
	getMarkdownTransformers,
	getRegisteredToolDefinition,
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
				const branch = host.sessionManager.getBranch();
				const compactionIndex = branch.findIndex((entry) => entry.id === event.entry.id);
				const entriesAfterCompaction = new Set(branch.slice(compactionIndex + 1).map((entry) => entry.id));
				const retainedEntries = entries.slice(1);
				renderSessionEntries(host, retainedEntries.filter((entry) => !entriesAfterCompaction.has(entry.id)));
				addMessageToChat(host, 
					createCompactionSummaryMessage(event.entry.summary, event.entry.tokensBefore, event.entry.timestamp),
				);
				if (event.entry.usage) {
					addCompactionCostNotice(host, {
						type: "compaction_cost",
						kind: "compaction",
						usage: event.entry.usage,
					});
				}
				renderSessionEntries(host, retainedEntries.filter((entry) => entriesAfterCompaction.has(entry.id)));
				for (const entryId of entriesAfterCompaction) host.entriesRenderedByBoundaryCompaction.add(entryId);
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

				let addedToolRow = false;
				for (const content of host.streamingMessage.content) {
					if (content.type === "toolCall") {
						if (!host.pendingTools.has(content.id)) {
							const component = new ToolExecutionComponent(
								content.name,
								content.id,
								content.arguments,
								{
									showImages: host.settingsManager.getShowImages(),
									imageWidthCells: host.settingsManager.getImageWidthCells(),
									outputPad: host.outputPad,
								},
								getRegisteredToolDefinition(host, content.name),
								host.ui,
								host.sessionManager.getCwd(),
							);
							component.setExpanded(host.toolOutputExpanded);
							host.chatContainer.addChild(component);
							host.pendingTools.set(content.id, component);
							addedToolRow = true;
						} else {
							const component = host.pendingTools.get(content.id);
							if (component) {
								component.updateArgs(content.arguments);
							}
						}
					}
				}
				// The new row is already built. Later argument deltas repaint on the coalesced frame.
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
				component = new ToolExecutionComponent(
					event.toolName,
					event.toolCallId,
					event.args,
					{
						showImages: host.settingsManager.getShowImages(),
						imageWidthCells: host.settingsManager.getImageWidthCells(),
						outputPad: host.outputPad,
					},
					getRegisteredToolDefinition(host, event.toolName),
					host.ui,
					host.sessionManager.getCwd(),
				);
				component.setExpanded(host.toolOutputExpanded);
				host.chatContainer.addChild(component);
				host.pendingTools.set(event.toolCallId, component);
			}
			component.markExecutionStarted();
			host.ui.requestRender();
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
				// The latest compaction is prepended for model context; append it below at its chronological position.
				renderSessionEntries(host, entries.slice(1));
				addMessageToChat(host, 
					createCompactionSummaryMessage(
						event.result.summary,
						event.result.tokensBefore,
						new Date().toISOString(),
					),
				);
				if (event.result.usage) {
					addCompactionCostNotice(host, {
						type: "compaction_cost",
						kind: "compaction",
						usage: event.result.usage,
					});
				}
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

		case "summarization_retry_scheduled": {
			uiHelpers.showError(host, event.errorMessage);
			showStatusIndicator(host, 
				new RetryStatusIndicator(host.ui, event.attempt, event.maxAttempts, event.delayMs),
			);
			host.ui.requestRender();
			break;
		}

		case "summarization_retry_attempt_start": {
			clearStatusIndicator(host, "retry");
			if (event.source === "branchSummary") {
				showStatusIndicator(host, new BranchSummaryStatusIndicator(host.ui));
			} else {
				const colorFn = isEmbeddedStatus(host.editor)
					? (text: string) =>
							(host.editor.borderColor ?? theme.getThinkingBorderColor(host.session.thinkingLevel || "off"))(
								text,
							)
					: undefined;
				showStatusIndicator(host, new CompactionStatusIndicator(host.ui, event.reason, colorFn));
			}
			host.ui.requestRender();
			break;
		}

		case "summarization_retry_finished": {
			clearStatusIndicator(host, "retry");
			host.ui.requestRender();
			break;
		}
	}
}
