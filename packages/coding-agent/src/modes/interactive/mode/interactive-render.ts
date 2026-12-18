/**
 * Session transcript rendering, streaming paints, and cache or compaction notices.
 * Does not import the controller.
 */

import type { AgentMessage } from "pi-agent-core";
import { type AssistantMessage, contentText, isRetryableAssistantError } from "pi-ai";
import { type Component, Spacer, TranscriptContainer, TuiAltScreen } from "pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/index.ts";
import { CACHE_TTL_MS } from "../../../models/observability/cache-stats.ts";
import type { CacheMiss } from "../../../models/observability/cache-stats.ts";
import { formatCacheWarmingUsage } from "../../../models/observability/cache-warmer.ts";
import { getResidentBranch, getSessionCompactionCount } from "../../../persistence/session-manager.ts";
import { sessionEntryToContextMessages } from "../../../persistence/session-projection.ts";
import type { SessionEntry, UsageEntry } from "../../../shared/schema/session-entry.ts";
import { parseSkillBlock } from "../../../session/agent/agent-session.ts";
import { hasTrustRequiringProjectResources } from "../../../settings/trust-manager.ts";
import { withBuiltInRenderers } from "../../../tools/renderers/index.ts";
import { theme } from "../../../ui-kit/theme/theme.ts";
import { APP_NAME, CONFIG_DIR_NAME, VERSION, detectInstallChange } from "../../../utils/storage/config.ts";
import type { ToolStatus } from "../../../utils/tools-manager.ts";
import { formatTokens } from "../components/chrome/footer.ts";
import { AssistantMessageComponent } from "../components/messages/assistant-message.ts";
import { BashExecutionComponent, finishBashExecution } from "../components/messages/bash-execution.ts";
import { CompactionSummaryContent, SummaryMessageComponent } from "../components/messages/summary-message.ts";
import { CustomEntryComponent } from "../components/messages/custom-entry.ts";
import { CustomMessageComponent } from "../components/messages/custom-message.ts";
import { SkillInvocationMessageComponent } from "../components/messages/skill-invocation-message.ts";
import { ToolExecutionComponent } from "../components/messages/tool-execution.ts";
import { UserMessageComponent } from "../components/messages/user-message.ts";
import { ThemedText } from "../components/render/themed-text.ts";
import { type CompactionCostNotice, formatResumeCommand } from "./interactive-shared.ts";
import { invalidateActiveFooter, updateEditorBorderColor } from "./interactive-status.ts";
import * as uiHelpers from "./interactive-ui-helpers.ts";
import type { InteractiveRenderHost } from "./interactive-host.ts";
import { calibrateRowMeans, virtualAboveRows } from "../view/transcript-virtual-above.ts";


/** Provider and cancellation errors are not a sign that host install was replaced mid-session. */
export function maybeWarnInstallChanged(host: InteractiveRenderHost, message: AssistantMessage): void {
	if (message.stopReason !== "error" || isRetryableAssistantError(message)) return;
	if (/\b(?:abort(?:ed)?|cancel(?:l?ed)?)\b/i.test(message.errorMessage ?? "")) return;
	maybeShowInstallChangeWarning(host);
}

/**
 * After an error, check whether an update replaced or removed host install while the session ran.
 * Code loaded on demand then fails with missing modules until restart. Returns true when
 * the install changed.
 */
export function maybeShowInstallChangeWarning(host: InteractiveRenderHost): boolean {
	if (host.installChangeWarningShown) return true;
	const change = detectInstallChange();
	if (!change) return false;
	host.installChangeWarningShown = true;
	const cause =
		change.kind === "updated"
			? `${APP_NAME} was updated to ${change.version} while host session was running (${VERSION})`
			: `The ${APP_NAME} installation host session runs from was removed or replaced`;
	const resumeCommand = formatResumeCommand(host.sessionManager);
	const restart = resumeCommand
		? `Restart with \`${resumeCommand}\` to continue host session.`
		: `Restart ${APP_NAME}.`;
	uiHelpers.showWarning(host, `${cause}. Features that load code on demand can fail until restart. ${restart}`);
	return true;
}

/**
 * Rebuild the in-progress assistant message. Scheduled from message_update so a token
 * burst does not re-lex the whole message on the event-handler path. message_end paints
 * the finished message itself.
 */
export function applyScheduledStreamingContent(host: InteractiveRenderHost): void {
	if (!host.streamingComponent || !host.streamingMessage) return;
	host.streamingComponent.updateContent(host.streamingMessage, true);
	host.ui.requestRender();
}

export function settleStreamingOutputPaints(host: InteractiveRenderHost): void {
	host.bashComponent?.flushPendingPaint();
	for (const component of host.pendingTools.values()) component.flushPendingPaint();
	for (const component of host.pendingBashComponents) component.flushPendingPaint();
}

export function freezePendingToolTimers(host: InteractiveRenderHost): void {
	for (const component of host.pendingTools.values()) component.freezeToolTimer();
}

export function dropStreamingOutputPaints(host: InteractiveRenderHost): void {
	// Only the active command owns a spinner. A final transcript paint must not restart it.
	host.bashComponent?.setComplete(undefined, false);
	for (const component of host.pendingTools.values()) component.cancelPendingPaint();
	for (const component of host.pendingBashComponents) component.cancelPendingPaint();
	host.bashComponent = undefined;
	host.pendingBashComponents.length = 0;
}

export function renderCurrentSessionState(host: InteractiveRenderHost): void {
	host.streamingContentCoalescer.cancel();
	dropStreamingOutputPaints(host);
	host.loadedResourcesContainer.clear();
	host.chatContainer.clear();
	host.pendingMessagesContainer.clear();
	host.lastStatusSpacer = undefined;
	host.lastStatusText = undefined;
	host.lastStatusMessage = "";
	cacheWarmingNotices.delete(host);
	host.compactionQueuedMessages = [];
	host.streamingComponent = undefined;
	host.streamingMessage = undefined;
	renderInitialMessages(host);
}

/**
 * Extension-registered definition, falling back to the built-in one. The renderer components take
 * whatever host returns, so they never reach into the tool registry themselves.
 */
export function getRegisteredToolDefinition(host: InteractiveRenderHost, toolName: string) {
	return host.session.extensionRunner.resolveToolRenderers(toolName, () =>
		withBuiltInRenderers(toolName, host.session.getToolDefinition(toolName)),
	);
}

export function addToolToChat(host: InteractiveRenderHost, name: string, id: string, args: unknown): ToolExecutionComponent {
	const component = new ToolExecutionComponent(
		name,
		id,
		args,
		{
			showImages: host.settingsManager.getShowImages(),
			imageWidthCells: host.settingsManager.getImageWidthCells(),
			outputPad: host.outputPad,
		},
		getRegisteredToolDefinition(host, name),
		host.ui,
		host.sessionManager.getCwd(),
	);
	if (host.toolOutputExpanded) component.setExpanded(true);
	host.chatContainer.addChild(component);
	return component;
}

export function getMarkdownTransformers(host: InteractiveRenderHost): MarkdownTransformer[] {
	return [host.mermaidMarkdownTransformer, ...host.session.extensionRunner.getMarkdownTransformers()];
}

/** Show a managed-tool status update in the chat. */
export function showManagedToolStatus(host: InteractiveRenderHost, status: ToolStatus): void {
	if (!host.managedToolStatusStarted) {
		host.chatContainer.addChild(new Spacer(1));
		host.managedToolStatusStarted = true;
	}
	const message = status.type === "warning" ? `Warning: ${status.message}` : status.message;
	const color = status.type === "warning" ? "warning" : "dim";
	host.chatContainer.addChild(new ThemedText(() => theme.fg(color, message), 1, 0));
	host.lastStatusSpacer = undefined;
	host.lastStatusText = undefined;
	host.ui.requestRender();
}


export function addCustomEntryToChat(host: InteractiveRenderHost, entry: Extract<SessionEntry, { type: "custom" }>): void {
	const renderer = host.session.extensionRunner.getEntryRenderer(entry.customType);
	if (!renderer) {
		return;
	}
	const component = new CustomEntryComponent(entry, renderer, host.outputPad);
	component.setExpanded(host.toolOutputExpanded);
	if (!component.hasContent()) {
		return;
	}

	if (host.streamingComponent) {
		const streamingIndex = host.chatContainer.children.indexOf(host.streamingComponent);
		if (streamingIndex >= 0) {
			host.chatContainer.insertChild(streamingIndex, component);
			return;
		}
	}

	host.chatContainer.addChild(component);
}

export function addMessageToChat(host: InteractiveRenderHost, message: AgentMessage, options?: { populateHistory?: boolean }): void {
	switch (message.role) {
		case "bashExecution": {
			const row = new BashExecutionComponent(message.command, host.ui, message.excludeFromContext, host.outputPad);
			if (message.output) row.appendOutput(message.output);
			finishBashExecution(row, message);
			host.chatContainer.addChild(row);
			break;
		}
		case "custom": {
			if (message.display) {
				const renderer = host.session.extensionRunner.getMessageRenderer(message.customType);
				const component = new CustomMessageComponent(
					message,
					renderer,
					host.getMarkdownThemeWithSettings(),
					host.outputPad,
					getMarkdownTransformers(host),
				);
				component.setExpanded(host.toolOutputExpanded);
				host.chatContainer.addChild(component);
			}
			break;
		}
		case "compactionSummary":
		case "branchSummary": {
			host.chatContainer.addChild(new Spacer(1));
			const component = new SummaryMessageComponent(
				message.role === "compactionSummary"
					? new CompactionSummaryContent(message.tokensBefore, message.summary)
					: { tag: "branch", headline: "Branch Summary", summary: message.summary },
				host.getMarkdownThemeWithSettings(),
				host.outputPad,
				getMarkdownTransformers(host),
			);
			if (host.toolOutputExpanded) component.setExpanded(true);
			host.chatContainer.addChild(component);
			break;
		}
		case "system":
			break;
		case "user": {
			const textContent = contentText(message.content, "");
			if (!textContent) break;
			if (host.chatContainer.children.length > 0) host.chatContainer.addChild(new Spacer(1));
			const skill = parseSkillBlock(textContent);
			if (skill) {
				const component = new SkillInvocationMessageComponent(
					skill,
					host.getMarkdownThemeWithSettings(),
					host.outputPad,
					getMarkdownTransformers(host),
				);
				if (host.toolOutputExpanded) component.setExpanded(true);
				host.chatContainer.addChild(component);
			}
			const prompt = skill ? skill.userMessage : textContent;
			if (prompt) {
				if (skill) host.chatContainer.addChild(new Spacer(1));
				host.chatContainer.addChild(
					new UserMessageComponent(
						prompt,
						host.getMarkdownThemeWithSettings(),
						host.outputPad,
						getMarkdownTransformers(host),
					),
				);
			}
			if (options?.populateHistory) host.editor.addToHistory?.(textContent);
			break;
		}
		case "assistant": {
			const assistantComponent = new AssistantMessageComponent(
				message,
				host.hideThinkingBlock,
				host.getMarkdownThemeWithSettings(),
				host.hiddenThinkingLabel,
				host.outputPad,
				getMarkdownTransformers(host),
			);
			host.chatContainer.addChild(assistantComponent);
			break;
		}
		case "toolResult": {
			// Tool results are rendered inline with tool calls, handled separately
			break;
		}
		default: {
			const _exhaustive: never = message;
		}
	}
}

export function getToolFailureMessage(host: InteractiveRenderHost, message: AssistantMessage): string | undefined {
	if (message.stopReason === "error") return message.errorMessage || "Error";
	if (message.stopReason !== "aborted") return undefined;
	const attempts = host.session.retryAttempt;
	return attempts > 0 ? `Aborted after ${attempts} retry attempt${attempts > 1 ? "s" : ""}` : "Operation aborted";
}

/** Render a context window in file order, keeping derived notices next to the messages that paid for them. */
export function renderSessionEntries(
	host: InteractiveRenderHost,
	entries: readonly SessionEntry[],
	options: { updateFooter?: boolean; populateHistory?: boolean; prepend?: boolean } = {},
): void {
	// A prepended history page must not reset selection, freeze live timers or claim new results.
	const pending = options.prepend ? new Map<string, ToolExecutionComponent>() : host.pendingTools;
	if (!options.prepend) {
		if (host.renderer instanceof TuiAltScreen) host.renderer.resetTextSelection();
		if (entries.length > 0) clearWelcomeBlock(host);
		freezePendingToolTimers(host);
		pending.clear();
	}
	const cacheMisses = host.settingsManager.getNotices().cacheMisses
		? host.sessionManager.collectCachedCacheMisses(host.session.modelRuntime)
		: undefined;
	if (options.updateFooter) {
		invalidateActiveFooter(host);
		updateEditorBorderColor(host);
	}

	for (const entry of entries) {
		if (entry.type === "custom") {
			addCustomEntryToChat(host, entry);
			continue;
		}
		if (entry.type === "usage") {
			if (entry.kind === "cache_warm") addCacheWarmingUsage(host, entry);
			continue;
		}
		const messages = sessionEntryToContextMessages(entry);
		for (const message of messages) {
			if (message.role === "toolResult") {
				pending.get(message.toolCallId)?.updateResult(message);
				pending.delete(message.toolCallId);
				continue;
			}
			addMessageToChat(host, message, options);
			if (message.role !== "assistant") continue;
			const failure = getToolFailureMessage(host, message);
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				const component = addToolToChat(host, block.name, block.id, block.arguments);
				if (failure) component.updateResult({ content: [{ type: "text", text: failure }], isError: true });
				else pending.set(block.id, component);
			}
			const miss = !failure && cacheMisses?.get(message);
			if (miss) addCacheMissNotice(host, miss);
		}
		if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage && messages.length) {
			addCompactionCostNotice(host, { kind: entry.type, usage: entry.usage });
		}
	}
	host.ui.requestRender();
}

/** Results have no standalone row. Extend a page back to the call, across sibling results and metadata. */
function contextPageStart(entries: readonly SessionEntry[], end: number, size: number): number {
	const start = Math.max(0, end - size);
	if (start === 0) return 0;
	let first = start;
	while (first < end && entries[first].type !== "message") first++;
	const head = entries[first];
	if (first === end || head.type !== "message" || head.message.role !== "toolResult") return start;
	const { toolCallId } = head.message;
	for (let i = start - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message" || entry.message.role === "toolResult") continue;
		if (entry.message.role !== "assistant") break;
		return entry.message.content?.some((c) => c.type === "toolCall" && c.id === toolCallId) ? i : start;
	}
	return start;
}

/** Keep scroll-up window state aligned after a full or partial chat remount. */
export function syncContextUiState(host: InteractiveRenderHost, entries: SessionEntry[], mountedFromStart: boolean): void {
	host.contextUiEntries = entries;
	host.contextUiStart = mountedFromStart ? 0 : contextPageStart(entries, entries.length, 48);
	host.contextUiMeasuredWidth = 0;
	syncTranscriptVirtualAbove(host);
}

/** First paint / rebuild: mount only the recent context window. */
export function mountContextUiWindow(host: InteractiveRenderHost, options: { updateFooter?: boolean; populateHistory?: boolean } = {}): void {
	const slice = host.contextUiEntries.slice(host.contextUiStart);
	renderSessionEntries(host, slice, options);
	if (host.contextUiStart > 0) {
		host.chatContainer.insertChild(
			0,
			new ThemedText(() => theme.fg("dim", "↑ scroll for earlier messages"), 1, 0),
		);
		host.chatContainer.insertChild(1, new Spacer(1));
	}
}

function syncTranscriptVirtualAbove(host: InteractiveRenderHost): void {
	host.transcriptVirtualAbove = virtualAboveRows(host.contextUiEntries, host.contextUiStart, host.contextUiRowMeans);
}

/** Calibrate only from measured rows. An estimate must never force offscreen messages to render. */
export function recalibrateTranscriptFromLayout(host: InteractiveRenderHost): void {
	if (host.contextUiStart <= 0 || !(host.chatContainer instanceof TranscriptContainer)) return;
	const index = host.chatContainer.transcriptIndex;
	if (!index.allMeasured()) return;
	const terminalWidth = Math.max(1, host.ui.terminal.columns);
	const contentWidth = host.transcriptScrollView?.getContentWidth(terminalWidth) ?? terminalWidth;
	if (contentWidth === host.contextUiMeasuredWidth) return;
	const rows = index.totalHeight() - index.prefix(2); // exclude the hint and spacer
	if (rows <= 0) return;
	const mounted = host.contextUiEntries.slice(host.contextUiStart);
	host.contextUiRowMeans = calibrateRowMeans(host.contextUiRowMeans, mounted, rows);
	host.contextUiMeasuredWidth = contentWidth;
	syncTranscriptVirtualAbove(host);
}

export function onTranscriptScroll(host: InteractiveRenderHost, scrollTop: number): void {
	if (scrollTop <= 8 && !host.transcriptScrollView?.isScrollbarDragging) loadOlderContextUi(host);
}

/** Prepend once the thumb is released at the top, after drag suppressed the scroll listener. */
export function onTranscriptScrollbarDragEnd(host: InteractiveRenderHost): void {
	const scrollTop = host.transcriptScrollView?.scrollTop;
	if (scrollTop !== undefined) onTranscriptScroll(host, scrollTop);
}

/**
 * Prepend an older page of compaction-aware context when the user scrolls near the top.
 * Does not change model context (buildContextEntries / SessionManager working set).
 */
export function loadOlderContextUi(host: InteractiveRenderHost): void {
	if (host.contextUiLoadingOlder || host.contextUiStart <= 0) return;
	host.contextUiLoadingOlder = true;
	try {
		const sv = host.transcriptScrollView;
		const prevScrollTop = sv?.scrollTop ?? 0;
		const prevStart = host.contextUiStart;
		host.contextUiStart = contextPageStart(host.contextUiEntries, prevStart, 24);
		const prefixEntries = host.contextUiEntries.slice(host.contextUiStart, prevStart);
		if (prefixEntries.length === 0) return;

		// Every partial window starts with the hint and its spacer, even if all
		// mounted entries are invisible metadata. Keep them until the final page.
		const { chatContainer } = host;
		const hint = chatContainer.children.slice(0, 2);
		const existing = chatContainer.children.slice(2);
		const terminalWidth = Math.max(1, host.ui.terminal.columns);
		const contentWidth = sv?.getContentWidth(terminalWidth) ?? terminalWidth;
		const index = chatContainer instanceof TranscriptContainer ? chatContainer.transcriptIndex : undefined;
		index?.beginLayout(contentWidth);
		const heights = index && existing.map((_, i) => index.isMeasuredAt(i + 2) ? index.heightAt(i + 2) : undefined);
		chatContainer.clear();
		renderSessionEntries(host, prefixEntries, { prepend: true });
		const prefixCount = chatContainer.children.length;
		const hintCount = host.contextUiStart > 0 ? hint.length : 0;
		for (let i = 0; i < hintCount; i++) chatContainer.insertChild(i, hint[i]);
		// Preserve the measured suffix and record the heights used for scrollTo. Treating
		// them as fresh estimates would apply the prepend offset again on the next frame.
		let entryRows = 0;
		for (let i = 0; i < hintCount + prefixCount; i++) {
			const height = chatContainer.children[i].render(contentWidth).length;
			index?.setHeight(i, height);
			if (i >= hintCount) entryRows += height;
		}
		for (const [i, child] of existing.entries()) {
			chatContainer.addChild(child);
			const height = heights?.[i];
			if (height !== undefined) index?.setHeight(hintCount + prefixCount + i, height);
		}
		if (entryRows > 0) {
			host.contextUiRowMeans = calibrateRowMeans(host.contextUiRowMeans, prefixEntries, entryRows);
		}
		host.contextUiMeasuredWidth = contentWidth;
		syncTranscriptVirtualAbove(host);

		// contentHeightField only updates in updateLayout; bump it before scrollTo
		// so the anchor is not clamped to the pre-prepend maxScrollTop.
		if (sv) {
			// Adjust by the net change: the old hint was already part of contentHeight.
			const removedRows = hintCount ? 0 : hint.reduce((n, child) => n + child.render(contentWidth).length, 0);
			const prefixHeight = entryRows - removedRows;
			sv.updateLayout(sv.contentHeight + prefixHeight, sv.viewportHeight, () => host.ui.requestRender());
			sv.scrollTo(prevScrollTop + prefixHeight, { disableFollow: true });
		}
		host.ui.requestRender();
	} finally {
		host.contextUiLoadingOlder = false;
	}
}

interface CacheWarmingNotice {
	component: ThemedText;
	/** Accumulated cost of the warms this line reports; `build` reads it on every paint. */
	total: { cost: number };
	note: string | undefined;
}

/** Last cache-warming line per host, extended in place while it is the last chat line. */
const cacheWarmingNotices = new WeakMap<object, CacheWarmingNotice>();

export function addCacheWarmingUsage(host: InteractiveRenderHost, entry: UsageEntry): void {
	if (!host.settingsManager.getNotices().cacheWarming) return;
	// Back-to-back warms collapse into one line with the cumulative cost.
	const previous = cacheWarmingNotices.get(host);
	if (previous && host.chatContainer.children.at(-1) === previous.component && previous.note === entry.note) {
		previous.total.cost += entry.usage.cost.total;
		previous.component.invalidate();
		return;
	}
	const total = { cost: entry.usage.cost.total };
	const component = new ThemedText(() => theme.fg("dim", formatCacheWarmingUsage(total.cost, entry.note)), 1, 0);
	cacheWarmingNotices.set(host, { component, total, note: entry.note });
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(component);
}

/**
 * Render billing usage for a compaction or branch summary. The notice is derived
 * from persisted summary usage and is not stored as a separate session entry.
 */
export function addCompactionCostNotice(host: InteractiveRenderHost, notice: CompactionCostNotice): void {
	if (!host.settingsManager.getNotices().compactionCosts) return;

	const { usage } = notice;
	const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	const cost = usage.cost.total >= 0.01 ? ` (~$${usage.cost.total.toFixed(2)})` : "";
	const label = notice.kind === "compaction" ? "Compaction" : "Branch summary";
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(
		new ThemedText(() => theme.fg("warning", `${label}: ${formatTokens(tokens)} tokens billed${cost}`), 1, 0),
	);
}

export function countDroppedThinkingBlocks(message: AssistantMessage): number {
	let count = 0;
	for (const diagnostic of message.diagnostics ?? []) {
		if (diagnostic.type !== "anthropic_input_transformations") continue;
		const transformations = diagnostic.details?.transformations;
		if (!Array.isArray(transformations)) continue;
		count += transformations.filter(
			(transformation) =>
				typeof transformation === "object" &&
				transformation !== null &&
				(transformation as Record<string, unknown>).type === "thinking_dropped",
		).length;
	}
	return count;
}

export function maybeShowThinkingDropNotice(host: InteractiveRenderHost, message: AssistantMessage): void {
	if (!host.settingsManager.getNotices().reasoningDrops) return;

	const droppedCount = countDroppedThinkingBlocks(message);
	if (droppedCount === 0) return;

	// message_end runs before persistence. Only the previous response needs its diagnostics.
	const entry = getResidentBranch(host.sessionManager).findLast(
		(e) => e.type === "message" && e.message.role === "assistant",
	);
	if (entry?.type === "message") {
		const previous = "api" in entry.message ? entry : host.sessionManager.getEntry(entry.id);
		if (
			previous?.type === "message" && previous.message.role === "assistant" &&
			droppedCount <= countDroppedThinkingBlocks(previous.message)
		) return;
	}

	const noun = droppedCount === 1 ? "thinking block" : "thinking blocks";
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(
		new ThemedText(
			() => theme.fg("warning", `Anthropic dropped ${droppedCount} ${noun} (details in session)`),
			1,
			0,
		),
	);
}

/**
 * Show a transcript notice when a completed assistant message paid for a
 * significant cache miss. Only states observable facts: the miss itself,
 * a model switch, or an idle gap past the cache TTL.
 */
export function maybeShowCacheMissNotice(host: InteractiveRenderHost, message: AssistantMessage): void {
	if (!host.settingsManager.getNotices().cacheMisses) return;

	// Entries don't contain `message` yet: message_end fires before persistence.
	const miss = host.sessionManager.detectCacheMissForMessage(message, host.session.modelRuntime);
	if (miss) addCacheMissNotice(host, miss);
}

export function addCacheMissNotice(host: InteractiveRenderHost, miss: CacheMiss): void {
	if (miss.missedTokens < 20_000 && miss.missedCost < 0.1) return;

	const cost = miss.missedCost >= 0.01 ? ` (~$${miss.missedCost.toFixed(2)})` : "";
	const reBilled = `${formatTokens(miss.missedTokens)} tokens re-billed${cost}`;
	let label = "Cache miss";
	if (miss.modelChanged) {
		label = "Cache miss after model switch";
	} else if (miss.idleMs >= CACHE_TTL_MS) {
		label = `Cache miss after ${Math.round(miss.idleMs / 60_000)}m idle`;
	}
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(new ThemedText(() => theme.fg("warning", `${label}: ${reBilled}`), 1, 0));
}

/** Empty-session welcome — one positioning line + core keys; removed on first message. */
function mountWelcomeBlock(host: InteractiveRenderHost): void {
	const welcome: Component[] = [
		new Spacer(1),
		new ThemedText(() => theme.fg("dim", `${APP_NAME} — coding agent`), 1, 0),
		new ThemedText(() => theme.fg("dim", "/ commands · ! bash · ctrl+t thinking"), 1, 0),
	];
	host.welcomeComponents = welcome;
	for (const component of welcome) host.chatContainer.addChild(component);
}

function clearWelcomeBlock(host: InteractiveRenderHost): void {
	const welcome = host.welcomeComponents;
	if (!welcome) return;
	host.welcomeComponents = undefined;
	const dropped = new Set<Component>(welcome);
	host.chatContainer.children = host.chatContainer.children.filter((child) => !dropped.has(child));
}
export function renderInitialMessages(host: InteractiveRenderHost): void {
	syncContextUiState(host, host.sessionManager.buildContextEntries(), false);
	mountContextUiWindow(host, {
		updateFooter: true,
		populateHistory: true,
	});
	if (host.contextUiEntries.length === 0) {
		mountWelcomeBlock(host);
	}
	renderProjectTrustWarningIfNeeded(host);

	const compactionCount = getSessionCompactionCount(host.sessionManager);
	if (compactionCount > 0) {
		const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
		uiHelpers.showStatus(host, `Session compacted ${times}`);
	}
}

export function renderProjectTrustWarningIfNeeded(host: InteractiveRenderHost): void {
	if (host.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(host.sessionManager.getCwd())) {
		return;
	}

	if (host.chatContainer.children.length > 0) {
		host.chatContainer.addChild(new Spacer(1));
	}
	host.chatContainer.addChild(
		new ThemedText(
			() =>
				theme.fg(
					"warning",
					`This project is not trusted. Project ${CONFIG_DIR_NAME} resources and packages are ignored. Use /trust to save a trust decision, then restart pi.`,
				),
			1,
			0,
		),
	);
}

export async function getUserInput(host: Pick<InteractiveRenderHost, "pendingUserInputs" | "onInputCallback">): Promise<string> {
	const queuedInput = host.pendingUserInputs.shift();
	if (queuedInput !== undefined) {
		return queuedInput;
	}

	return new Promise((resolve) => {
		host.onInputCallback = (text: string) => {
			host.onInputCallback = undefined;
			resolve(text);
		};
	});
}

/** Resolves a waiting getUserInput() so the interactive loop can end. */
export function releaseUserInput(host: Pick<InteractiveRenderHost, "onInputCallback">): void {
	const pending = host.onInputCallback;
	if (!pending) return;
	host.onInputCallback = undefined;
	pending("");
}

export function rebuildChatFromMessages(host: InteractiveRenderHost): void {
	host.chatContainer.clear();
	syncContextUiState(host, host.sessionManager.buildContextEntries(), false);
	mountContextUiWindow(host);
}
