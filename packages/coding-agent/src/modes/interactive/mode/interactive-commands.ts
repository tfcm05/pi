/**
 * Command handlers and session bind/rebind.
 * Does not import the controller.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Container, Markdown, Spacer, TuiAltScreen, matchesKey, visibleWidth } from "pi-tui";
import type { Component, KeyId, Keybinding } from "pi-tui";
import type { ExtensionContext, ExtensionRunner, UserBashEventResult } from "../../../core/extensions/index.ts";
import { computeCacheWaste } from "../../../models/observability/cache-stats.ts";
import { formatCacheWarmingStatus } from "../../../models/observability/cache-warmer.ts";
import { MissingSessionCwdError } from "../../../persistence/session-cwd.ts";
import { SessionImportFileNotFoundError } from "../../../session/agent/runtime.ts";
import { getUsageCostBreakdown } from "../../../session/usage-totals.ts";
import type { AppKeybinding } from "../../../settings/keybindings.ts";
import type { TruncationResult } from "../../../tools/truncate.ts";
import { formatKeyText, keyDisplayText } from "../../../ui-kit/keybinding-hints.ts";
import { setRegisteredThemes, theme } from "../../../ui-kit/theme/theme.ts";
import { copyToClipboard } from "../../../utils/image/clipboard.ts";
import { getDebugLogPath } from "../../../utils/storage/config.ts";
import { createModeCommandActions } from "../../mode-command-actions.ts";
import { ArminComponent } from "../components/chrome/armin.ts";
import { DynamicBorder } from "../components/chrome/dynamic-border.ts";
import { formatTokens } from "../components/chrome/footer.ts";
import { BashExecutionComponent } from "../components/messages/bash-execution.ts";
import { ThemedText } from "../components/render/themed-text.ts";
import {
	isExpandable,
} from "./interactive-shared.ts";
import {
	showLoadedResources,
} from "./interactive-format.ts";
import {
	applyRuntimeSettings,
	clearStatusIndicator,
	cycleThinkingLevel,
	invalidateActiveFooter,
	updateEditorBorderColor,
} from "./interactive-status.ts";
import {
	createExtensionUIContext,
	promptForMissingSessionCwd,
	resetExtensionUI,
	showExtensionConfirm,
	showExtensionError,
} from "./interactive-extension-ui.ts";
import {
	rebuildChatFromMessages,
	renderCurrentSessionState,
	renderInitialMessages,
} from "./interactive-render.ts";
import {
	handleFatalRuntimeError,
	shutdown,
} from "./interactive-lifecycle.ts";
import {
	findExactModelMatch,
	findLoginProviderOptions,
	handleResumeSession,
	maybeSaveImplicitProjectTrustAfterReload,
	maybeWarnAboutAnthropicSubscriptionAuth,
	selectThinkingLevel,
	showLoginAuthTypeSelector,
	showLoginProviderSelector,
	showModelSelector,
	showThinkingSelector,
	startProviderLogin,
	switchToForkedSession,
	updateAvailableProviderCount,
} from "./interactive-selectors.ts";
import {
	subscribeToAgent,
} from "./interactive-event.ts";
import * as uiHelpers from "./interactive-ui-helpers.ts";
import type { InteractiveCommandsHost } from "./interactive-host.ts";

export async function handleExportCommand(host: InteractiveCommandsHost, text: string): Promise<void> {
	const outputPath = getPathCommandArgument(host, text, "/export");

	try {
		const filePath = host.session.exportToJsonl(outputPath);
		uiHelpers.showStatus(host, `Session exported to: ${filePath}`);
	} catch (error: unknown) {
		uiHelpers.showError(host, `Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
	}
}

export function getPathCommandArgument(host: InteractiveCommandsHost, text: string, command: "/export" | "/import"): string | undefined {
	if (text === command) {
		return undefined;
	}
	if (!text.startsWith(`${command} `)) {
		return undefined;
	}

	const argsString = text.slice(command.length + 1).trimStart();
	if (!argsString) {
		return undefined;
	}

	const firstChar = argsString[0];
	if (firstChar === '"' || firstChar === "'") {
		const closingQuoteIndex = argsString.indexOf(firstChar, 1);
		if (closingQuoteIndex < 0) {
			return undefined;
		}
		return argsString.slice(1, closingQuoteIndex);
	}

	const firstWhitespaceIndex = argsString.search(/\s/);
	if (firstWhitespaceIndex < 0) {
		return argsString;
	}
	return argsString.slice(0, firstWhitespaceIndex);
}

export async function handleCopyCommand(host: InteractiveCommandsHost, 
	options: { flashConfirmation?: boolean; preferSelection?: boolean } = {},
): Promise<void> {
	if (
		options.preferSelection &&
		host.ui instanceof TuiAltScreen &&
		!host.ui.getCopyOnSelect() &&
		host.ui.hasActiveSelection()
	) {
		await host.ui.copyActiveSelectionToClipboard();
		return;
	}

	const text = host.session.getLastAssistantText();
	if (!text) {
		uiHelpers.showError(host, "No agent messages to copy yet.");
		return;
	}

	try {
		await copyToClipboard(text);
		if (options.flashConfirmation && host.ui instanceof TuiAltScreen) {
			host.ui.flash("Copied!");
		} else {
			uiHelpers.showStatus(host, "Copied last agent message to clipboard");
		}
	} catch (error) {
		uiHelpers.showError(host, error instanceof Error ? error.message : String(error));
	}
}

export function handleNameCommand(host: InteractiveCommandsHost, text: string): void {
	const name = text.replace(/^\/name\s*/, "").trim();
	if (!name) {
		const currentName = host.sessionManager.getSessionName();
		if (currentName) {
			host.chatContainer.addChild(new Spacer(1));
			host.chatContainer.addChild(new ThemedText(() => theme.fg("dim", `Session name: ${currentName}`), 1, 0));
		} else {
			uiHelpers.showWarning(host, "Usage: /name <name>");
		}
		host.ui.requestRender();
		return;
	}

	host.session.setSessionName(name);
	const sessionName = host.sessionManager.getSessionName();
	if (sessionName !== name) {
		uiHelpers.showWarning(host, `Session name was normalized from ${JSON.stringify(name)} to ${JSON.stringify(sessionName)}`);
	}
	host.chatContainer.addChild(new Spacer(1));
	const displayName = sessionName ?? name;
	host.chatContainer.addChild(new ThemedText(() => theme.fg("dim", `Session name set: ${displayName}`), 1, 0));
	host.ui.requestRender();
}

export function handleSessionCommand(host: InteractiveCommandsHost): void {
	const stats = host.session.getSessionStats();
	const sessionName = host.sessionManager.getSessionName();
	const entries = host.sessionManager.getEntries();
	const cacheWaste = computeCacheWaste(entries, host.session.modelRuntime);

	// Cost/token totals per provider/model actually used (e.g. OpenRouter `auto`
	// resolves to a concrete responseModel). Usage without model attribution is
	// grouped separately so the breakdown reconciles with the session total.
	const usageBreakdown = getUsageCostBreakdown(entries);

	// Snapshot the stats; the text is built on demand so it follows theme changes.
	const cacheWarmingStatus = host.session.cacheWarmingStatus;
	const cacheWarmingMode = host.settingsManager.getCacheWarmingMode();
	const model = host.session.model;
	const selectedModelKey = `${model?.provider}/${model?.id}`;
	const renderInfo = (): string => {
		let info = `${theme.bold("Session Info")}\n\n`;
		if (sessionName) {
			info += `${theme.fg("dim", "Name:")} ${sessionName}\n`;
		}
		info += `${theme.fg("dim", "File:")} ${stats.sessionFile ?? "In-memory"}\n`;
		info += `${theme.fg("dim", "ID:")} ${stats.sessionId}\n\n`;
		info += `${theme.bold("Messages")}\n`;
		info += `${theme.fg("dim", "Total:")} ${stats.totalMessages}\n`;
		info += `${theme.fg("dim", "User:")} ${stats.userMessages}\n`;
		info += `${theme.fg("dim", "Assistant:")} ${stats.assistantMessages}\n`;
		info += `${theme.fg("dim", "Tools:")} ${stats.toolCalls} calls, ${stats.toolResults} results\n\n`;
		info += `${theme.bold("Tokens")}\n`;
		// "Input" is the full prompt volume. With cache activity, split it into
		// cached (served from cache) vs uncached (everything else) - the only
		// provider-independent split. Cache writes, where reported, are a detail
		// of the uncached portion.
		const { input, cacheRead, cacheWrite } = stats.tokens;
		const promptTokens = input + cacheRead + cacheWrite;
		info += `${theme.fg("dim", "Input:")} ${promptTokens.toLocaleString()}\n`;
		if (promptTokens > 0 && (cacheRead > 0 || cacheWrite > 0)) {
			const hitRate = theme.fg("dim", `(${((cacheRead / promptTokens) * 100).toFixed(1)}%)`);
			info += `  ${theme.fg("dim", "Cached:")} ${cacheRead.toLocaleString()} ${hitRate}\n`;
			const written =
				cacheWrite > 0 ? ` ${theme.fg("dim", `(${cacheWrite.toLocaleString()} written to cache)`)}` : "";
			info += `  ${theme.fg("dim", "Uncached:")} ${(input + cacheWrite).toLocaleString()}${written}\n`;
		}
		info += `${theme.fg("dim", "Output:")} ${stats.tokens.output.toLocaleString()}\n`;
		info += `${theme.fg("dim", "Total:")} ${stats.tokens.total.toLocaleString()}\n`;

		info += `\n${theme.bold("Cache Warming")}\n`;
		info += `${theme.fg("dim", "Mode:")} ${cacheWarmingMode}\n`;
		info += `${theme.fg("dim", "Status:")} ${cacheWarmingStatus ? formatCacheWarmingStatus(cacheWarmingStatus) : "Inactive (cache warming unavailable)"}\n`;
		const decision = cacheWarmingStatus?.decision;
		if (decision?.economicsAvailable) {
			info += `${theme.fg("dim", "Cache miss penalty:")} $${decision.missCost.toFixed(3)}\n`;
			info += `${theme.fg("dim", "Refresh cost:")} $${decision.warmCost.toFixed(3)}\n`;
		}

		if (stats.cost > 0 || cacheWaste.missedTokens > 0) {
			info += `\n${theme.bold("Cost")}\n`;
			info += `${theme.fg("dim", "Total:")} $${stats.cost.toFixed(3)}`;
			// A single entry repeats the total, unless it names a model other than the selected one.
			if (usageBreakdown.length > 1 || usageBreakdown[0]?.key !== selectedModelKey) {
				for (const entry of usageBreakdown) {
					info += `\n  ${theme.fg("dim", `${entry.key}:`)} $${entry.cost.toFixed(3)} ${theme.fg("dim", `(${formatTokens(entry.tokens)} tokens)`)}`;
				}
			}
			if (cacheWaste.missedTokens > 0) {
				const missLabel = cacheWaste.missCount === 1 ? "1 miss" : `${cacheWaste.missCount} misses`;
				const detail = `${cacheWaste.missedTokens.toLocaleString()} tokens, ${missLabel}`;
				info +=
					cacheWaste.missedCost >= 0.0001
						? `\n${theme.fg("dim", "Cache Re-billed:")} $${cacheWaste.missedCost.toFixed(3)} ${theme.fg("dim", `(${detail})`)}`
						: `\n${theme.fg("dim", "Cache Re-billed:")} ${detail}`;
			}
		}
		return info;
	};

	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(new ThemedText(renderInfo, 1, 0));
	host.ui.requestRender();
}

/**
 * Get capitalized display string for an app keybinding action.
 */
export function getAppKeyDisplay(host: InteractiveCommandsHost, action: AppKeybinding): string {
	return keyDisplayText(action);
}

/**
 * Get capitalized display string for an editor keybinding action.
 */
export function getEditorKeyDisplay(host: InteractiveCommandsHost, action: Keybinding): string {
	return keyDisplayText(action);
}

export function handleHotkeysCommand(host: InteractiveCommandsHost): void {
	// Navigation keybindings
	const cursorUp = getEditorKeyDisplay(host, "tui.editor.cursorUp");
	const cursorDown = getEditorKeyDisplay(host, "tui.editor.cursorDown");
	const cursorLeft = getEditorKeyDisplay(host, "tui.editor.cursorLeft");
	const cursorRight = getEditorKeyDisplay(host, "tui.editor.cursorRight");
	const cursorWordLeft = getEditorKeyDisplay(host, "tui.editor.cursorWordLeft");
	const cursorWordRight = getEditorKeyDisplay(host, "tui.editor.cursorWordRight");
	const cursorLineStart = getEditorKeyDisplay(host, "tui.editor.cursorLineStart");
	const cursorLineEnd = getEditorKeyDisplay(host, "tui.editor.cursorLineEnd");
	const jumpForward = getEditorKeyDisplay(host, "tui.editor.jumpForward");
	const jumpBackward = getEditorKeyDisplay(host, "tui.editor.jumpBackward");
	const pageUp = getEditorKeyDisplay(host, "tui.editor.pageUp");
	const pageDown = getEditorKeyDisplay(host, "tui.editor.pageDown");

	// Editing keybindings
	const submit = getEditorKeyDisplay(host, "tui.input.submit");
	const newLine = getEditorKeyDisplay(host, "tui.input.newLine");
	const deleteWordBackward = getEditorKeyDisplay(host, "tui.editor.deleteWordBackward");
	const deleteWordForward = getEditorKeyDisplay(host, "tui.editor.deleteWordForward");
	const deleteToLineStart = getEditorKeyDisplay(host, "tui.editor.deleteToLineStart");
	const deleteToLineEnd = getEditorKeyDisplay(host, "tui.editor.deleteToLineEnd");
	const yank = getEditorKeyDisplay(host, "tui.editor.yank");
	const yankPop = getEditorKeyDisplay(host, "tui.editor.yankPop");
	const undo = getEditorKeyDisplay(host, "tui.editor.undo");
	const tab = getEditorKeyDisplay(host, "tui.input.tab");

	// App keybindings
	const interrupt = getAppKeyDisplay(host, "app.interrupt");
	const clear = getAppKeyDisplay(host, "app.clear");
	const exit = getAppKeyDisplay(host, "app.exit");
	const suspend = getAppKeyDisplay(host, "app.suspend");
	const cycleThinkingLevel = getAppKeyDisplay(host, "app.thinking.cycle");
	const cycleModelForward = getAppKeyDisplay(host, "app.model.cycleForward");
	const selectModel = getAppKeyDisplay(host, "app.model.select");
	const expandTools = getAppKeyDisplay(host, "app.tools.expand");
	const toggleThinking = getAppKeyDisplay(host, "app.thinking.toggle");
	const externalEditor = getAppKeyDisplay(host, "app.editor.external");
	const cycleModelBackward = getAppKeyDisplay(host, "app.model.cycleBackward");
	const copyMessage = getAppKeyDisplay(host, "app.message.copy");
	const followUp = getAppKeyDisplay(host, "app.message.followUp");
	const dequeue = getAppKeyDisplay(host, "app.message.dequeue");
	const pasteImage = getAppKeyDisplay(host, "app.clipboard.pasteImage");

	let hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
| \`${cursorUp}\` / \`${cursorDown}\` / \`${cursorLeft}\` / \`${cursorRight}\` | Move cursor / browse history |
| \`${cursorWordLeft}\` / \`${cursorWordRight}\` | Move by word |
| \`${cursorLineStart}\` | Start of line |
| \`${cursorLineEnd}\` | End of line |
| \`${jumpForward}\` | Jump forward to character |
| \`${jumpBackward}\` | Jump backward to character |
| \`${pageUp}\` / \`${pageDown}\` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| \`${submit}\` | Send message |
| \`${newLine}\` | New line |
| \`${deleteWordBackward}\` | Delete word backwards |
| \`${deleteWordForward}\` | Delete word forwards |
| \`${deleteToLineStart}\` | Delete to start of line |
| \`${deleteToLineEnd}\` | Delete to end of line |
| \`${yank}\` | Paste the most-recently-deleted text |
| \`${yankPop}\` | Cycle through the deleted text after pasting |
| \`${undo}\` | Undo |

**Other**
| Key | Action |
|-----|--------|
| \`${tab}\` | Path completion / accept autocomplete |
| \`${interrupt}\` | Cancel autocomplete / abort streaming |
| \`${clear}\` | Clear editor (first) / exit (second) |
| \`${exit}\` | Exit (when editor is empty) |
| \`${suspend}\` | Suspend to background |
| \`${cycleThinkingLevel}\` | Cycle thinking level |
| \`${cycleModelForward}\` / \`${cycleModelBackward}\` | Cycle models |
| \`${selectModel}\` | Open model selector |
| \`${expandTools}\` | Toggle tool output expansion |
| \`${toggleThinking}\` | Toggle thinking block visibility |
| \`${externalEditor}\` | Edit message in external editor |
| \`${copyMessage}\` | Copy selection or last assistant message |
| \`${followUp}\` | Queue follow-up message |
| \`${dequeue}\` | Restore queued messages |
| \`${pasteImage}\` | Paste images or text from clipboard |
| \`/\` | Slash commands |
| \`!\` | Run bash command |
| \`!!\` | Run bash command (excluded from context) |
`;

	// Add extension-registered shortcuts
	const extensionRunner = host.session.extensionRunner;
	const shortcuts = extensionRunner.getShortcuts(host.keybindings.getEffectiveConfig());
	if (shortcuts.size > 0) {
		hotkeys += `
**Extensions**
| Key | Action |
|-----|--------|
`;
		for (const [key, shortcut] of shortcuts) {
			const description = shortcut.description ?? shortcut.extensionPath;
			const keyDisplay = formatKeyText(key, { capitalize: true });
			hotkeys += `| \`${keyDisplay}\` | ${description} |\n`;
		}
	}

	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(new DynamicBorder());
	host.chatContainer.addChild(new ThemedText(() => theme.bold(theme.fg("accent", "Keyboard Shortcuts")), 1, 0));
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(new Markdown(hotkeys.trim(), 1, 1, host.getMarkdownThemeWithSettings()));
	host.chatContainer.addChild(new DynamicBorder());
	host.ui.requestRender();
}

export function handleDebugCommand(host: InteractiveCommandsHost): void {
	const width = host.ui.terminal.columns;
	const height = host.ui.terminal.rows;
	const allLines = host.ui.render(width);

	const debugLogPath = getDebugLogPath();
	const debugData = [
		`Debug output at ${new Date().toISOString()}`,
		`Terminal: ${width}x${height}`,
		`Total lines: ${allLines.length}`,
		"",
		"=== All rendered lines with visible widths ===",
		...allLines.map((line, idx) => {
			const vw = visibleWidth(line);
			const escaped = JSON.stringify(line);
			return `[${idx}] (w=${vw}) ${escaped}`;
		}),
		"",
		"=== Agent messages (JSONL) ===",
		...host.session.messages.map((msg) => JSON.stringify(msg)),
		"",
	].join("\n");

	fs.mkdirSync(path.dirname(debugLogPath), { recursive: true });
	fs.writeFileSync(debugLogPath, debugData);

	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(
		new ThemedText(() => `${theme.fg("accent", "✓ Debug log written")}\n${theme.fg("muted", debugLogPath)}`, 1, 1),
	);
	host.ui.requestRender();
}

export function handleArminSaysHi(host: InteractiveCommandsHost): void {
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(new ArminComponent(host.ui));
	host.ui.requestRender();
}

export async function handleBashCommand(host: InteractiveCommandsHost, command: string, excludeFromContext = false): Promise<void> {
	const extensionRunner = host.session.extensionRunner;

	// Emit user_bash event to let extensions intercept
	let eventResult: UserBashEventResult | undefined;
	try {
		eventResult = await extensionRunner.emitUserBash({
			type: "user_bash",
			command,
			excludeFromContext,
			cwd: host.sessionManager.getCwd(),
		});
	} catch {
		// The extension runner already reported the error. Do not fall back to local execution.
		return;
	}

	// If extension returned a full result, use it directly
	if (eventResult?.result) {
		const result = eventResult.result;

		// Create UI component for display
		host.bashComponent = new BashExecutionComponent(command, host.ui, excludeFromContext, host.outputPad);
		if (host.session.isStreaming) {
			host.pendingMessagesContainer.addChild(host.bashComponent);
			host.pendingBashComponents.push(host.bashComponent);
		} else {
			host.chatContainer.addChild(host.bashComponent);
		}

		// Show output and complete
		if (result.output) {
			host.bashComponent.appendOutput(result.output);
		}
		host.bashComponent.setComplete(
			result.exitCode,
			result.cancelled,
			result.truncated ? ({ truncated: true, content: result.output } as TruncationResult) : undefined,
			result.fullOutputPath,
			result.fullOutputError,
		);

		// Record the result in session
		host.session.recordBashResult(command, result, { excludeFromContext });
		host.bashComponent = undefined;
		host.ui.requestRender();
		return;
	}

	// Normal execution path (possibly with custom operations)
	const isDeferred = host.session.isStreaming;
	host.bashComponent = new BashExecutionComponent(command, host.ui, excludeFromContext, host.outputPad);

	if (isDeferred) {
		// Show in pending area when agent is streaming
		host.pendingMessagesContainer.addChild(host.bashComponent);
		host.pendingBashComponents.push(host.bashComponent);
	} else {
		// Show in chat immediately when agent is idle
		host.chatContainer.addChild(host.bashComponent);
	}
	host.ui.requestRender();

	try {
		const result = await host.session.executeBash(
			command,
			(chunk) => {
				if (host.bashComponent) {
					host.bashComponent.appendOutput(chunk);
				}
			},
			{ excludeFromContext, operations: eventResult?.operations },
		);

		if (host.bashComponent) {
			host.bashComponent.setComplete(
				result.exitCode,
				result.cancelled,
				result.truncated ? ({ truncated: true, content: result.output } as TruncationResult) : undefined,
				result.fullOutputPath,
				result.fullOutputError,
			);
		}
	} catch (error) {
		if (host.bashComponent) {
			host.bashComponent.setComplete(undefined, false);
		}
		uiHelpers.showError(host, `Bash command failed: ${error instanceof Error ? error.message : "Unknown error"}`);
	}

	host.bashComponent = undefined;
	host.ui.requestRender();
}

export async function handleCompactCommand(host: InteractiveCommandsHost, customInstructions?: string): Promise<void> {
	clearStatusIndicator(host);

	try {
		await host.session.compact(customInstructions);
	} catch {
		// Ignore, will be emitted as an event
	}
}

export async function handleCloneCommand(host: InteractiveCommandsHost): Promise<void> {
	const leafId = host.sessionManager.getLeafId();
	if (!leafId) {
		uiHelpers.showStatus(host, "Nothing to clone yet");
		return;
	}

	try {
		const result = await host.runtimeHost.fork(leafId, { position: "at" });
		if (result.cancelled) {
			host.ui.requestRender();
			return;
		}

		host.editor.setText("");
		uiHelpers.showStatus(host, "Cloned to new session");
	} catch (error: unknown) {
		uiHelpers.showError(host, error instanceof Error ? error.message : String(error));
	}
}

// Command handlers
// =========================================================================

export async function handleReloadCommand(host: InteractiveCommandsHost): Promise<void> {
	if (host.session.isStreaming) {
		uiHelpers.showWarning(host, "Wait for the current response to finish before reloading.");
		return;
	}
	if (host.session.isCompacting) {
		uiHelpers.showWarning(host, "Wait for compaction to finish before reloading.");
		return;
	}

	resetExtensionUI(host);

	const reloadBox = new Container();
	const borderColor = (s: string) => theme.fg("border", s);
	reloadBox.addChild(new DynamicBorder(borderColor));
	reloadBox.addChild(new Spacer(1));
	reloadBox.addChild(
		new ThemedText(
			() => theme.fg("muted", "Reloading keybindings, extensions, skills, prompts, themes, and context files..."),
			1,
			0,
		),
	);
	reloadBox.addChild(new Spacer(1));
	reloadBox.addChild(new DynamicBorder(borderColor));

	const previousEditor = host.editor;
	host.editorContainer.clear();
	host.editorContainer.addChild(reloadBox);
	host.ui.setFocus(reloadBox);
	host.ui.requestRender(true);
	await new Promise((resolve) => process.nextTick(resolve));

	const dismissReloadBox = (editor: Component) => {
		host.editorContainer.clear();
		host.editorContainer.addChild(editor);
		host.ui.setFocus(editor);
		host.ui.requestRender();
	};

	let chatRestoredBeforeSessionStart = false;
	let reloadBoxDismissed = false;
	const restoreChatBeforeSessionStart = () => {
		if (chatRestoredBeforeSessionStart) {
			return;
		}
		host.hideThinkingBlock = host.settingsManager.getHideThinkingBlock();
		host.outputPad = host.settingsManager.getOutputPad();
		rebuildChatFromMessages(host);
		chatRestoredBeforeSessionStart = true;
	};

	try {
		await host.session.reload({ beforeSessionStart: restoreChatBeforeSessionStart });
		restoreChatBeforeSessionStart();
		host.keybindings.reload();
		const activeHeader = host.customHeader ?? host.builtInHeader;
		if (isExpandable(activeHeader)) {
			activeHeader.setExpanded(host.toolOutputExpanded);
		}
		setRegisteredThemes(host.session.resourceLoader.getThemes().themes);
		applyRuntimeSettings(host);
		host.themeController.applyFromSettings();
		host.setupAutocompleteProvider();
		const runner = host.session.extensionRunner;
		setupExtensionShortcuts(host, runner);
		showLoadedResources(host, {
			force: false,
			showDiagnosticsWhenQuiet: true,
		});
		const savedImplicitProjectTrust = maybeSaveImplicitProjectTrustAfterReload(host);
		const modelsJsonError = host.session.modelRuntime.getError();
		if (modelsJsonError) {
			uiHelpers.showError(host, `models.json error: ${modelsJsonError}`);
		}
		uiHelpers.showStatus(host, 
			savedImplicitProjectTrust
				? "Reloaded keybindings, extensions, skills, prompts, themes, and context files; saved project trust"
				: "Reloaded keybindings, extensions, skills, prompts, themes, and context files",
		);
		dismissReloadBox(host.editor as Component);
		reloadBoxDismissed = true;
	} catch (error) {
		if (!reloadBoxDismissed) {
			dismissReloadBox(previousEditor as Component);
		}
		uiHelpers.showError(host, `Reload failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export async function handleImportCommand(host: InteractiveCommandsHost, text: string): Promise<void> {
	const inputPath = getPathCommandArgument(host, text, "/import");
	if (!inputPath) {
		uiHelpers.showError(host, "Usage: /import <path.jsonl>");
		return;
	}

	const confirmed = await showExtensionConfirm(host, "Import session", `Replace current session with ${inputPath}?`);
	if (!confirmed) {
		uiHelpers.showStatus(host, "Import cancelled");
		return;
	}

	try {
		clearStatusIndicator(host);
		const result = await host.runtimeHost.importFromJsonl(inputPath);
		if (result.cancelled) {
			uiHelpers.showStatus(host, "Import cancelled");
			return;
		}
		uiHelpers.showStatus(host, `Session imported from: ${inputPath}`);
	} catch (error: unknown) {
		if (error instanceof MissingSessionCwdError) {
			switch (await promptForMissingSessionCwd(host, error)) {
				case "continue": {
					const result = await host.runtimeHost.importFromJsonl(inputPath, error.issue.fallbackCwd);
					uiHelpers.showStatus(host, result.cancelled ? "Import cancelled" : `Session imported from: ${inputPath}`);
					return;
				}
				case "fork": {
					const result = await switchToForkedSession(host, inputPath, error.issue.fallbackCwd);
					if (result.cancelled) uiHelpers.showStatus(host, "Import cancelled");
					return;
				}
				case undefined:
					uiHelpers.showStatus(host, "Import cancelled");
					return;
			}
		}
		if (error instanceof SessionImportFileNotFoundError) {
			uiHelpers.showError(host, `Failed to import session: ${error.message}`);
			return;
		}
		await handleFatalRuntimeError(host, "Failed to import session", error);
	}
}

export async function handleClearCommand(host: InteractiveCommandsHost): Promise<void> {
	clearStatusIndicator(host);
	try {
		const result = await host.runtimeHost.newSession();
		if (result.cancelled) {
			return;
		}
		host.chatContainer.addChild(new Spacer(1));
		host.chatContainer.addChild(new ThemedText(() => theme.fg("accent", "✓ New session started"), 1, 1));
		host.ui.requestRender();
	} catch (error: unknown) {
		await handleFatalRuntimeError(host, "Failed to create session", error);
	}
}


// Extension System
// =========================================================================

/**
 * Initialize the extension system with TUI-based UI context.
 */
export async function bindCurrentSessionExtensions(host: InteractiveCommandsHost): Promise<void> {
	const uiContext = createExtensionUIContext(host);
	await host.session.bindExtensions({
		uiContext,
		mode: "tui",
		abortHandler: () => {
			uiHelpers.restoreQueuedMessagesToEditor(host, { abort: true });
		},
		commandContextActions: createModeCommandActions(host.runtimeHost, {
			newSession: async (options) => {
				clearStatusIndicator(host);
				try {
					return await host.runtimeHost.newSession(options);
				} catch (error: unknown) {
					return handleFatalRuntimeError(host, "Failed to create session", error);
				}
			},
			fork: async (entryId, options) => {
				try {
					const result = await host.runtimeHost.fork(entryId, options);
					if (!result.cancelled) {
						host.editor.setText(result.selectedText ?? "");
						uiHelpers.showStatus(host, "Forked to new session");
					}
					return { cancelled: result.cancelled };
				} catch (error: unknown) {
					return handleFatalRuntimeError(host, "Failed to fork session", error);
				}
			},
			navigateTree: async (targetId, options) => {
				const result = await host.session.navigateTree(targetId, {
					summarize: options?.summarize,
					customInstructions: options?.customInstructions,
					replaceInstructions: options?.replaceInstructions,
					label: options?.label,
				});
				if (result.cancelled) {
					return { cancelled: true };
				}

				host.chatContainer.clear();
				renderInitialMessages(host);
				if (result.editorText && !host.editor.getText().trim()) {
					host.editor.setText(result.editorText);
				}
				uiHelpers.showStatus(host, "Navigated to selected point");
				void uiHelpers.flushCompactionQueue(host, { willRetry: false });
				return { cancelled: false };
			},
			switchSession: async (sessionPath, options) => {
				return handleResumeSession(host, sessionPath, options);
			},
			reload: async () => {
				await handleReloadCommand(host);
			},
		}),
		shutdownHandler: () => {
			host.shutdownRequested = true;
			if (host.session.isIdle) {
				void shutdown(host);
			}
		},
		onError: (error) => {
			showExtensionError(host, error.extensionPath, error.error, error.stack);
		},
		refreshCommands: () => {
			// Extensions may register/re-register commands (e.g. after a lazy hydrate), and the
			// autocomplete provider snapshots the command table when it is built. Rebuild it so
			// a late registration (like /workflows gaining getArgumentCompletions) becomes visible.
			host.setupAutocompleteProvider();
		},
	});

	setRegisteredThemes(host.session.resourceLoader.getThemes().themes);
	host.setupAutocompleteProvider();

	const extensionRunner = host.session.extensionRunner;
	setupExtensionShortcuts(host, extensionRunner);
	showLoadedResources(host, { force: false, showDiagnosticsWhenQuiet: true });
}

export async function rebindCurrentSession(host: InteractiveCommandsHost, options: { renderBeforeBind?: boolean } = {}): Promise<void> {
	const session = host.session;

	host.unsubscribe?.();
	host.unsubscribe = undefined;
	host.programStatus.reset();
	host.programResume?.report();
	applyRuntimeSettings(host);

	if (options.renderBeforeBind) {
		renderCurrentSessionState(host);
		subscribeToAgent(host);
		// Flush so history is on screen while bind / session_start still run.
		host.ui?.renderNow();
	}

	await bindCurrentSessionExtensions(host);

	if (host.session !== session) {
		return;
	}

	if (!options.renderBeforeBind) {
		subscribeToAgent(host);
	}

	await updateAvailableProviderCount(host);
	updateEditorBorderColor(host);
	host.updateTerminalTitle();
}

/**
 * Set up keyboard shortcuts registered by extensions.
 */
export function setupExtensionShortcuts(host: InteractiveCommandsHost, extensionRunner: ExtensionRunner): void {
	const shortcuts = extensionRunner.getShortcuts(host.keybindings.getEffectiveConfig());
	if (shortcuts.size === 0) return;

	// Create a context for shortcut handlers
	const createContext = (): ExtensionContext => ({
		ui: createExtensionUIContext(host),
		mode: "tui",
		hasUI: true,
		cwd: host.sessionManager.getCwd(),
		sessionManager: host.sessionManager,
		modelRegistry: extensionRunner.getModelRegistry(),
		model: host.session.model,
		scopedModels: host.session.scopedModels,
		thinkingLevel: host.session.thinkingLevel,
		isIdle: () => host.session.isIdle,
		isProjectTrusted: () => host.settingsManager.isProjectTrusted(),
		signal: host.session.agent.signal,
		abort: () => {
			uiHelpers.restoreQueuedMessagesToEditor(host, { abort: true });
		},
		hasPendingMessages: () => host.session.pendingMessageCount > 0,
		shutdown: () => {
			host.shutdownRequested = true;
		},
		getContextUsage: () => host.session.getContextUsage(),
		compact: (options) => {
			void (async () => {
				try {
					const result = await host.session.compact(options?.customInstructions);
					options?.onComplete?.(result);
				} catch (error) {
					const err = error instanceof Error ? error : new Error(String(error));
					options?.onError?.(err);
				}
			})();
		},
		getSystemPrompt: () => host.session.systemPrompt,
	});

	// Set up the extension shortcut handler on the default editor
	host.defaultEditor.onExtensionShortcut = (data: string) => {
		for (const [shortcutStr, shortcut] of shortcuts) {
			// Cast to KeyId - extension shortcuts use the same format
			if (matchesKey(data, shortcutStr as KeyId)) {
				// Run handler async, don't block input
				Promise.resolve(shortcut.handler(createContext())).catch((err) => {
					uiHelpers.showError(host, `Shortcut handler error: ${err instanceof Error ? err.message : String(err)}`);
				});
				return true;
			}
		}
		return false;
	};
}

export function handleThinkingCommand(host: InteractiveCommandsHost, searchTerm?: string): void {
	const availableLevels = host.session.getAvailableThinkingLevels();
	if (!searchTerm) {
		showThinkingSelector(host);
		return;
	}

	const normalized = searchTerm.trim().toLowerCase();
	const level = availableLevels.find((candidate) => candidate.toLowerCase() === normalized);
	if (!level) {
		uiHelpers.showError(host, `Unknown thinking level "${searchTerm}". Available levels: ${availableLevels.join(", ")}.`);
		return;
	}

	selectThinkingLevel(host, level, false);
}

export async function handleModelCommand(host: InteractiveCommandsHost, searchTerm?: string): Promise<void> {
	if (!searchTerm) {
		showModelSelector(host);
		return;
	}

	const model = await findExactModelMatch(host, searchTerm);
	if (model) {
		try {
			await host.session.setModel(model, { persist: false });
			invalidateActiveFooter(host);
			updateEditorBorderColor(host);
			uiHelpers.showStatus(host, `Model: ${model.id}`);
			void maybeWarnAboutAnthropicSubscriptionAuth(host, model);
		} catch (error) {
			uiHelpers.showError(host, error instanceof Error ? error.message : String(error));
		}
		return;
	}

	showModelSelector(host, searchTerm);
}

export async function handleLoginCommand(host: InteractiveCommandsHost, providerRef?: string): Promise<void> {
	if (!providerRef) {
		showLoginAuthTypeSelector(host);
		return;
	}

	const providerOptions = findLoginProviderOptions(host, providerRef);
	if (providerOptions.length === 1) {
		await startProviderLogin(host, providerOptions[0]!);
		return;
	}

	if (providerOptions.length > 1) {
		const providerIds = new Set(providerOptions.map((provider) => provider.id));
		if (providerIds.size === 1) {
			showLoginAuthTypeSelector(host, providerOptions);
			return;
		}
	}

	showLoginProviderSelector(host, undefined, providerRef);
}
