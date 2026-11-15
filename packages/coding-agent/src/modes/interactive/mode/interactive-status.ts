/**
 * Working-status indicators, footer invalidation, and thinking/tool expansion.
 */

import { TuiAltScreen, markComponentDirty, setCapabilityOverrides } from "pi-tui";
import type { WorkingIndicatorOptions } from "../../../core/extensions/index.ts";
import { configureHttpDispatcher } from "../../../models/observability/http-dispatcher.ts";
import { ensurePngTranscoder as ensurePngTranscoderUtil } from "../../../utils/image/image-convert.ts";
import { theme } from "../../../ui-kit/theme/theme.ts";
import { WorkingStatusIndicator } from "../components/chrome/status-indicator.ts";
import type { StatusIndicator } from "../components/chrome/status-indicator.ts";
import { AssistantMessageComponent } from "../components/messages/assistant-message.ts";
import {
	isEmbeddedStatus,
	isExpandable,
} from "./interactive-shared.ts";
import * as uiHelpers from "./interactive-ui-helpers.ts";
import type { InteractiveStatusHost } from "./interactive-host.ts";

export function applyFullscreenScrollbarSetting(host: InteractiveStatusHost): void {
	host.transcriptScrollView?.setScrollbar(host.settingsManager.getFullscreenScrollbar());
}

/** Lets extension images use the PNG transcoder; tool results register it themselves. */
export function ensurePngTranscoder(host: InteractiveStatusHost): void {
	ensurePngTranscoderUtil(() => {
		host.ui.invalidate();
		host.ui.requestRender();
	});
}

export function applyRuntimeSettings(host: InteractiveStatusHost): void {
	setCapabilityOverrides(host.settingsManager.getTerminalCapabilityOverrides());
	ensurePngTranscoder(host);
	configureHttpDispatcher(host.settingsManager.getHttpIdleTimeoutMs());
	applyFullscreenScrollbarSetting(host);
	if (host.renderer instanceof TuiAltScreen) {
		host.renderer.setCopyOnSelect(host.settingsManager.getFullscreenCopyOnSelect());
		host.renderer.setWheelScrollLines(host.settingsManager.getFullscreenWheelScrollLines());
	}
	host.footer.setSession(host.session);
	host.footer.setAutoCompactEnabled(host.session.autoCompactionEnabled);
	host.footerDataProvider.setCwd(host.sessionManager.getCwd());
	host.hideThinkingBlock = host.settingsManager.getHideThinkingBlock();
	host.outputPad = host.settingsManager.getOutputPad();
	host.ui.setShowHardwareCursor(host.settingsManager.getShowHardwareCursor());
	const clearOnShrink = host.settingsManager.getClearOnShrink();
	host.ui.setClearOnShrink(clearOnShrink);
	if (!clearOnShrink && !host.activeStatusIndicator) {
		host.statusContainer.clear();
	}
	const editorPaddingX = host.settingsManager.getEditorPaddingX();
	const autocompleteMaxVisible = host.settingsManager.getAutocompleteMaxVisible();
	host.defaultEditor.setPaddingX(editorPaddingX);
	host.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
	if (host.editor !== host.defaultEditor) {
		host.editor.setPaddingX?.(editorPaddingX);
		host.editor.setAutocompleteMaxVisible?.(autocompleteMaxVisible);
	}
}

/** Dirty the footer currently mounted (built-in or extension custom). */
export function invalidateActiveFooter(host: InteractiveStatusHost): void {
	if (host.customFooter) {
		host.customFooter.invalidate();
	} else {
		host.footer.invalidate();
	}
	// Always dirty the dock slot itself: leaf invalidate is a silent no-op when the
	// parent chain is broken, and retained cache on footerContainer would keep stale
	// model / context lines even after setModel.
	markComponentDirty(host.footerContainer);
	host.ui.requestRender();
}

export function setEditorWorkingStatusIndicator(host: InteractiveStatusHost, indicator: StatusIndicator | undefined): boolean {
	host.defaultEditor.setWorkingStatusIndicator(undefined);
	if (!isEmbeddedStatus(host.editor)) return false;
	host.editor.setWorkingStatusIndicator(indicator);
	return true;
}

export function showStatusIndicator(host: InteractiveStatusHost, indicator: StatusIndicator): void {
	host.activeStatusIndicator?.dispose();
	host.activeStatusIndicator = indicator;
	host.activeWorkingIndicatorEmbedded = false;
	host.statusContainer.clear();
	setEditorWorkingStatusIndicator(host, undefined);
	if (setEditorWorkingStatusIndicator(host, indicator)) {
		host.activeWorkingIndicatorEmbedded = true;
		return;
	}
	host.statusContainer.addChild(indicator);
}

export function clearStatusIndicator(host: InteractiveStatusHost, kind?: StatusIndicator["kind"]): void {
	if (kind && host.activeStatusIndicator?.kind !== kind) {
		return;
	}
	const clearedIndicator = host.activeStatusIndicator;
	const clearedIndicatorWasEmbedded = host.activeWorkingIndicatorEmbedded;
	clearedIndicator?.dispose();
	host.activeStatusIndicator = undefined;
	host.activeWorkingIndicatorEmbedded = false;
	host.statusContainer.clear();
	setEditorWorkingStatusIndicator(host, undefined);
	if (
		clearedIndicator &&
		!clearedIndicatorWasEmbedded &&
		host.options.tuiMode === "regular" &&
		host.ui.getClearOnShrink()
	) {
		host.statusContainer.addChild(host.idleStatus);
	}
}

export function showWorkingStatusIndicator(host: InteractiveStatusHost): void {
	const colorFn = isEmbeddedStatus(host.editor)
		? (text: string) =>
				(host.editor.borderColor ?? theme.getThinkingBorderColor(host.session.thinkingLevel || "off"))(text)
		: undefined;
	showStatusIndicator(host, 
		new WorkingStatusIndicator(
			host.ui,
			host.workingMessage ?? host.defaultWorkingMessage,
			host.workingIndicatorOptions,
			colorFn,
		),
	);
}

export function setWorkingVisible(host: InteractiveStatusHost, visible: boolean): void {
	host.workingVisible = visible;
	if (!visible) {
		clearStatusIndicator(host, "working");
		host.ui.requestRender();
		return;
	}
	if (host.session.isStreaming && host.activeStatusIndicator?.kind !== "working") {
		showWorkingStatusIndicator(host);
	}
	host.ui.requestRender();
}

export function setWorkingIndicator(host: InteractiveStatusHost, options?: WorkingIndicatorOptions): void {
	host.workingIndicatorOptions = options;
	if (host.activeStatusIndicator?.kind === "working") {
		host.activeStatusIndicator.setIndicator(options);
	}
	host.ui.requestRender();
}

export function setHiddenThinkingLabel(host: InteractiveStatusHost, label?: string): void {
	host.hiddenThinkingLabel = label ?? host.defaultHiddenThinkingLabel;
	for (const child of host.chatContainer.children) {
		if (child instanceof AssistantMessageComponent) {
			child.setHiddenThinkingLabel(host.hiddenThinkingLabel);
		}
	}
	if (host.streamingComponent) {
		host.streamingComponent.setHiddenThinkingLabel(host.hiddenThinkingLabel);
	}
	host.ui.requestRender();
}

export function updateEditorBorderColor(host: InteractiveStatusHost): void {
	if (host.isBashMode) {
		host.editor.borderColor = theme.getBashModeBorderColor();
	} else {
		const level = host.session.thinkingLevel || "off";
		host.editor.borderColor = theme.getThinkingBorderColor(level);
	}
	host.activeStatusIndicator?.invalidate();
	host.ui.requestRender();
}

export function cycleThinkingLevel(host: InteractiveStatusHost): void {
	const newLevel = host.session.cycleThinkingLevel();
	if (newLevel === undefined) {
		uiHelpers.showStatus(host, "Current model does not support thinking");
	} else {
		invalidateActiveFooter(host);
		updateEditorBorderColor(host);
		uiHelpers.showStatus(host, `Thinking level: ${newLevel}`);
	}
}

export function toggleToolOutputExpansion(host: InteractiveStatusHost): void {
	setToolsExpanded(host, !host.toolOutputExpanded);
}

export function setToolsExpanded(host: InteractiveStatusHost, expanded: boolean): void {
	if (expanded === host.toolOutputExpanded) return;

	host.toolOutputExpanded = expanded;
	const activeHeader = host.customHeader ?? host.builtInHeader;
	if (isExpandable(activeHeader)) {
		activeHeader.setExpanded(expanded);
	}
	for (const container of [host.loadedResourcesContainer, host.chatContainer, host.pendingMessagesContainer]) {
		for (const child of container.children) {
			if (isExpandable(child)) {
				child.setExpanded(expanded);
			}
		}
	}
	uiHelpers.showStatus(host, `Tool output: ${expanded ? "expanded" : "collapsed"}`);
}

/** Update rendered assistant messages without rebuilding live tool components. */
export function updateThinkingBlockVisibility(host: InteractiveStatusHost): void {
	for (const child of host.chatContainer.children) {
		if (child instanceof AssistantMessageComponent) {
			child.setHideThinkingBlock(host.hideThinkingBlock);
		}
	}
	host.ui.requestRender();
}

export function toggleThinkingBlockVisibility(host: InteractiveStatusHost): void {
	host.hideThinkingBlock = !host.hideThinkingBlock;
	host.settingsManager.setHideThinkingBlock(host.hideThinkingBlock);
	updateThinkingBlockVisibility(host);
	uiHelpers.showStatus(host, `Thinking blocks: ${host.hideThinkingBlock ? "hidden" : "visible"}`);
}
