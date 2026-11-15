import {
	crypto,
	fs,
	os,
	path,
	TuiLayouts,
	chalk,
	isRetryableAssistantError,
	CombinedAutocompleteProvider,
	Container,
	fuzzyFilter,
	Markdown,
	matchesKey,
	Spacer,
	setCapabilityOverrides,
	setKeybindings,
	Text,
	TranscriptContainer,
	TuiAltScreen,
	TuiMainScreen,
	markAlwaysDirty,
	markComponentDirty,
	visibleWidth,
	spawn,
	APP_NAME,
	APP_TITLE,
	CONFIG_DIR_NAME,
	detectInstallChange,
	getAgentDir,
	getAuthPath,
	getDebugLogPath,
	VERSION,
	parseSkillBlock,
	SessionImportFileNotFoundError,
	CACHE_TTL_MS,
	collectCacheMisses,
	computeCacheWaste,
	detectCacheMiss,
	formatCacheWarmingStatus,
	formatCacheWarmingUsage,
	findExtensionStackMatches,
	recordCrash as recordCrashToLog,
	takeUnnotifiedCrash,
	DEFAULT_THINKING_LEVEL,
	THINKING_LEVEL_OPTIONS,
	FooterDataProvider,
	configureHttpDispatcher,
	formatHttpIdleTimeoutMs,
	KeybindingsManager,
	createCompactionSummaryMessage,
	createCustomMessage,
	defaultModelPerProvider,
	findExactModelReferenceMatch,
	resolveModelScopeFromModels,
	CredentialSynchronizationError,
	DefaultPackageManager,
	formatMissingSessionCwdPrompt,
	MissingSessionCwdError,
	SessionManager,
	sessionEntryToContextMessages,
	BUILTIN_SLASH_COMMANDS,
	withBuiltInRenderers,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
	getUsageCostBreakdown,
	copyToClipboard,
	readClipboardText,
	extensionForImageMimeType,
	readClipboardImage,
	parseGitUrl,
	ensurePngTranscoder as ensurePngTranscoderUtil,
	getCwdRelativePath,
	killTrackedDetachedChildren,
	createModeCommandActions,
	loadAllHighlightLanguages,
	ensureTool,
	createChatViewport,
	ArminComponent,
	AssistantMessageComponent,
	BashExecutionComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomEditor,
	CustomEntryComponent,
	CustomMessageComponent,
	DynamicBorder,
	ExtensionEditorComponent,
	ExtensionInputComponent,
	ExtensionSelectorComponent,
	FooterComponent,
	formatTokens,
	formatKeyText,
	keyDisplayText,
	keyHint,
	keyText,
	rawKeyHint,
	LoginDialogComponent,
	createMermaidMarkdownTransformer,
	ModelSelectorComponent,
	formatAuthSelectorProviderType,
	OAuthSelectorComponent,
	piLogoLines,
	piWordmark,
	supportsPiLogo,
	ScopedModelsSelectorComponent,
	SessionSelectorComponent,
	SettingsSelectorComponent,
	SkillInvocationMessageComponent,
	BranchSummaryStatusIndicator,
	CompactionStatusIndicator,
	IdleStatus,
	RetryStatusIndicator,
	WorkingStatusIndicator,
	ThemedText,
	ThinkingSelectorComponent,
	ToolExecutionComponent,
	TreeSelectorComponent,
	TrustSelectorComponent,
	UserMessageComponent,
	UserMessageSelectorComponent,
	editInExternalEditor,
	refreshModelCatalogs,
	getModelSearchText,
	ProgramStatusReporter,
	StreamingContentCoalescer,
	getAvailableThemes,
	getAvailableThemesWithPaths,
	getEditorTheme,
	getMarkdownTheme,
	getThemeByName,
	onThemeChange,
	SYSTEM_THEME_NAME,
	setRegisteredThemes,
	stopThemeWatcher,
	Theme,
	theme,
	InteractiveThemeController,
	createInteractiveTui,
	createInteractiveTuiReference,
} from "./interactive-deps.ts";
import type {
	AgentMessage,
	ThinkingLevel,
	AuthEvent,
	AuthPrompt,
	AssistantMessage,
	ImageContent,
	Message,
	Model,
	Usage,
	AutocompleteItem,
	AutocompleteProvider,
	EditorComponent,
	Keybinding,
	KeyId,
	MarkdownTheme,
	OverlayHandle,
	OverlayOptions,
	SlashCommand,
	TuiMainScreenRenderState,
	Component,
	Terminal,
	TUI,
	AgentSession,
	AgentSessionEvent,
	AgentSessionRuntime,
	CacheMiss,
	AutocompleteProviderFactory,
	EditorFactory,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	MarkdownTransformer,
	ProjectTrustContext,
	UserBashEventResult,
	WorkingIndicatorOptions,
	ReadonlyFooterDataProvider,
	AppKeybinding,
	ResourceDiagnostic,
	SessionEntry,
	UsageEntry,
	FullscreenExitOutput,
	TuiMode,
	SourceInfo,
	TruncationResult,
	ToolStatus,
	AuthSelectorProvider,
	StatusIndicator,
	BlockedStatus,
	ThemeColor,
} from "./interactive-deps.ts";

import * as uiHelpers from "./interactive-ui-helpers.ts";

import {
	ANTHROPIC_SUBSCRIPTION_AUTH_WARNING,
	AUTH_TYPE_ORDER,
	type ActiveEditor,
	BuiltInHeader,
	type CompactionCostNotice,
	type CompactionQueuedMessage,
	DEAD_TERMINAL_ERROR_CODES,
	type EditorSlotDialog,
	type Expandable,
	ExpandableText,
	type ExtensionDialogComponent,
	type InteractiveModeOptions,
	type LoginProviderCompletionOption,
	type RenderSessionItem,
	type WorkingStatusEditor,
	createFuzzyAutocompleteItems,
	formatCrashExtensionHint,
	formatLoginProviderCompletionDescription,
	formatResumeCommand,
	getLoginProviderCompletionOptions,
	getLoginProviderSearchText,
	hasDefaultModelProvider,
	isAnthropicSubscriptionAuthKey,
	isCompactionCostNotice,
	isCustomSessionEntry,
	isDeadTerminalError,
	isEmbeddedStatus,
	isExpandable,
	isUnknownModel,
	isUsageSessionEntry,
	quoteIfNeeded,
} from "./interactive-shared.ts";
import type { InteractiveHost } from "./interactive-host.ts";

// Command handlers
// =========================================================================

export async function handleReloadCommand(host: InteractiveHost): Promise<void> {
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

export async function handleExportCommand(host: InteractiveHost, text: string): Promise<void> {
	const outputPath = getPathCommandArgument(host, text, "/export");

	try {
		const filePath = host.session.exportToJsonl(outputPath);
		uiHelpers.showStatus(host, `Session exported to: ${filePath}`);
	} catch (error: unknown) {
		uiHelpers.showError(host, `Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
	}
}

export function getPathCommandArgument(host: InteractiveHost, text: string, command: "/export" | "/import"): string | undefined {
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

export async function handleImportCommand(host: InteractiveHost, text: string): Promise<void> {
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
			const selectedCwd = await promptForMissingSessionCwd(host, error);
			if (!selectedCwd) {
				uiHelpers.showStatus(host, "Import cancelled");
				return;
			}
			const result = await host.runtimeHost.importFromJsonl(inputPath, selectedCwd);
			if (result.cancelled) {
				uiHelpers.showStatus(host, "Import cancelled");
				return;
			}
			uiHelpers.showStatus(host, `Session imported from: ${inputPath}`);
			return;
		}
		if (error instanceof SessionImportFileNotFoundError) {
			uiHelpers.showError(host, `Failed to import session: ${error.message}`);
			return;
		}
		await handleFatalRuntimeError(host, "Failed to import session", error);
	}
}

export async function handleCopyCommand(host: InteractiveHost, 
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

export function handleNameCommand(host: InteractiveHost, text: string): void {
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

export function handleSessionCommand(host: InteractiveHost): void {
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
export function getAppKeyDisplay(host: InteractiveHost, action: AppKeybinding): string {
	return keyDisplayText(action);
}

/**
 * Get capitalized display string for an editor keybinding action.
 */
export function getEditorKeyDisplay(host: InteractiveHost, action: Keybinding): string {
	return keyDisplayText(action);
}

export function handleHotkeysCommand(host: InteractiveHost): void {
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

export async function handleClearCommand(host: InteractiveHost): Promise<void> {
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

export function handleDebugCommand(host: InteractiveHost): void {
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

export function handleArminSaysHi(host: InteractiveHost): void {
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(new ArminComponent(host.ui));
	host.ui.requestRender();
}

export async function handleBashCommand(host: InteractiveHost, command: string, excludeFromContext = false): Promise<void> {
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

export async function handleCompactCommand(host: InteractiveHost, customInstructions?: string): Promise<void> {
	clearStatusIndicator(host);

	try {
		await host.session.compact(customInstructions);
	} catch {
		// Ignore, will be emitted as an event
	}
}

export function stop(host: InteractiveHost, fullscreenExitOutput = host.settingsManager.getFullscreenExitOutput()): void {
	host.streamingContentCoalescer.cancel();
	dropStreamingOutputPaints(host);
	clearEditorSlotDialogs(host);
	if (host.settingsManager.getShowTerminalProgress()) {
		host.ui.terminal.setProgress(false);
	}
	clearStatusIndicator(host);
	host.themeController.disableAutoSync();
	clearExtensionTerminalInputListeners(host);
	host.footer.dispose();
	host.footerDataProvider.dispose();
	if (host.unsubscribe) {
		host.unsubscribe();
	}
	if (host.isInitialized) {
		host.stopInteractiveTui(fullscreenExitOutput);
		host.isInitialized = false;
	}
	unregisterSignalHandlers(host);
}


// Extension System
// =========================================================================

export function formatDisplayPath(host: InteractiveHost, p: string): string {
	const home = os.homedir();
	let result = p;

	// Replace home directory with ~
	if (result.startsWith(home)) {
		result = `~${result.slice(home.length)}`;
	}

	return result;
}

export function formatExtensionDisplayPath(host: InteractiveHost, path: string): string {
	let result = formatDisplayPath(host, path);
	result = result.replace(/\/index\.ts$/, "").replace(/\/index\.js$/, "");
	return result;
}

export function formatContextPath(host: InteractiveHost, p: string): string {
	const cwd = path.resolve(host.sessionManager.getCwd());
	const absolutePath = path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
	const relativePath = getCwdRelativePath(absolutePath, cwd);
	if (relativePath !== undefined) {
		return relativePath;
	}

	return formatDisplayPath(host, absolutePath);
}

export function getStartupExpansionState(host: InteractiveHost): boolean {
	return host.options.verbose || host.toolOutputExpanded;
}

/** Startup header (logo, version, key hints). Hidden only by quietStartup: true. */
export function shouldShowStartupHeader(host: InteractiveHost): boolean {
	return host.options.verbose === true || host.settingsManager.getQuietStartup() !== true;
}

/** Startup details (model scope, loaded resources). Hidden by quietStartup: true or "header". */
export function shouldShowStartupDetails(host: InteractiveHost): boolean {
	return host.options.verbose === true || host.settingsManager.getQuietStartup() === false;
}

/**
 * Get a short path relative to the package root for display.
 */
export function getShortPath(host: InteractiveHost, fullPath: string, sourceInfo?: SourceInfo): string {
	const normalizedFullPath = fullPath.replace(/\\/g, "/");
	const baseDir = sourceInfo?.baseDir;
	if (baseDir && isPackageSource(host, sourceInfo)) {
		const normalizedBaseDir = baseDir.replace(/\\/g, "/");
		const npmRootMatch = normalizedBaseDir.match(/^(.*\/node_modules)\/(@?[^/]+(?:\/[^/]+)?)$/);
		// If fullPath is under the same node_modules root as baseDir, preserve that relative topology.
		if (npmRootMatch?.[1] && normalizedFullPath.startsWith(`${npmRootMatch[1]}/`)) {
			return path.posix.relative(normalizedBaseDir, normalizedFullPath);
		}

		const relativePath = path.relative(path.resolve(baseDir), path.resolve(fullPath));
		if (
			relativePath &&
			relativePath !== "." &&
			!relativePath.startsWith("..") &&
			!relativePath.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relativePath)
		) {
			return relativePath.replace(/\\/g, "/");
		}
	}

	const source = sourceInfo?.source ?? "";
	const npmMatch = normalizedFullPath.match(/node_modules\/(@?[^/]+(?:\/[^/]+)?)\/(.*)/);
	if (npmMatch && source.startsWith("npm:")) {
		return npmMatch[2];
	}

	const gitMatch = normalizedFullPath.match(/git\/[^/]+\/[^/]+\/(.*)/);
	if (gitMatch && source.startsWith("git:")) {
		return gitMatch[1];
	}

	return formatDisplayPath(host, fullPath);
}

export function getCompactPathLabel(host: InteractiveHost, resourcePath: string, sourceInfo?: SourceInfo): string {
	const shortPath = getShortPath(host, resourcePath, sourceInfo);
	const normalizedPath = shortPath.replace(/\\/g, "/");
	const segments = normalizedPath.split("/").filter((segment) => segment.length > 0 && segment !== "~");
	if (segments.length > 0) {
		return segments[segments.length - 1]!;
	}
	return shortPath;
}

export function getCompactPackageSourceLabel(host: InteractiveHost, sourceInfo?: SourceInfo): string {
	const source = sourceInfo?.source ?? "";
	if (source.startsWith("npm:")) {
		return source.slice("npm:".length) || source;
	}

	const gitSource = parseGitUrl(source);
	if (gitSource) {
		return gitSource.path || source;
	}

	return source;
}

export function getCompactExtensionLabel(host: InteractiveHost, resourcePath: string, sourceInfo?: SourceInfo): string {
	if (!isPackageSource(host, sourceInfo)) {
		return getCompactPathLabel(host, resourcePath, sourceInfo);
	}

	const sourceLabel = getCompactPackageSourceLabel(host, sourceInfo);
	if (!sourceLabel) {
		return getCompactPathLabel(host, resourcePath, sourceInfo);
	}

	const shortPath = getShortPath(host, resourcePath, sourceInfo).replace(/\\/g, "/");
	const packagePath = shortPath.startsWith("extensions/") ? shortPath.slice("extensions/".length) : shortPath;
	const parsedPath = path.posix.parse(packagePath);

	if (parsedPath.name === "index") {
		return !parsedPath.dir || parsedPath.dir === "." ? sourceLabel : `${sourceLabel}:${parsedPath.dir}`;
	}

	return `${sourceLabel}:${packagePath}`;
}

export function getCompactDisplayPathSegments(host: InteractiveHost, resourcePath: string): string[] {
	return formatDisplayPath(host, resourcePath)
		.replace(/\\/g, "/")
		.split("/")
		.filter((segment) => segment.length > 0 && segment !== "~");
}

export function getCompactNonPackageExtensionLabel(host: InteractiveHost, 
	resourcePath: string,
	index: number,
	allPaths: Array<{ path: string; segments: string[] }>,
): string {
	const segments = allPaths[index]?.segments;
	if (!segments || segments.length === 0) {
		return getCompactPathLabel(host, resourcePath);
	}

	for (let segmentCount = 1; segmentCount <= segments.length; segmentCount += 1) {
		const candidate = segments.slice(-segmentCount).join("/");
		const isUnique = allPaths.every((item, itemIndex) => {
			if (itemIndex === index) {
				return true;
			}
			return item.segments.slice(-segmentCount).join("/") !== candidate;
		});

		if (isUnique) {
			return candidate;
		}
	}

	return segments.join("/");
}

export function getCompactExtensionLabels(host: InteractiveHost, extensions: Array<{ path: string; sourceInfo?: SourceInfo }>): string[] {
	const nonPackageExtensions = extensions
		.map((extension) => {
			const segments = getCompactDisplayPathSegments(host, extension.path);
			const lastSegment = segments[segments.length - 1];
			if (segments.length > 1 && (lastSegment === "index.ts" || lastSegment === "index.js")) {
				segments.pop();
			}
			return {
				path: extension.path,
				sourceInfo: extension.sourceInfo,
				segments,
			};
		})
		.filter((extension) => !isPackageSource(host, extension.sourceInfo));

	return extensions.map((extension) => {
		if (isPackageSource(host, extension.sourceInfo)) {
			return getCompactExtensionLabel(host, extension.path, extension.sourceInfo);
		}

		const nonPackageIndex = nonPackageExtensions.findIndex((item) => item.path === extension.path);
		if (nonPackageIndex === -1) {
			return getCompactPathLabel(host, extension.path, extension.sourceInfo);
		}

		return getCompactNonPackageExtensionLabel(host, extension.path, nonPackageIndex, nonPackageExtensions);
	});
}

export function getDisplaySourceInfo(host: InteractiveHost, sourceInfo?: SourceInfo): {
	label: string;
	scopeLabel?: string;
	color: "accent" | "muted";
} {
	const source = sourceInfo?.source ?? "local";
	const scope = sourceInfo?.scope ?? "project";
	if (source === "local") {
		if (scope === "user") {
			return { label: "user", color: "muted" };
		}
		if (scope === "project") {
			return { label: "project", color: "muted" };
		}
		if (scope === "temporary") {
			return { label: "path", scopeLabel: "temp", color: "muted" };
		}
		return { label: "path", color: "muted" };
	}

	if (source === "cli") {
		return { label: "path", scopeLabel: scope === "temporary" ? "temp" : undefined, color: "muted" };
	}

	const scopeLabel =
		scope === "user" ? "user" : scope === "project" ? "project" : scope === "temporary" ? "temp" : undefined;
	return { label: source, scopeLabel, color: "accent" };
}

export function getScopeGroup(host: InteractiveHost, sourceInfo?: SourceInfo): "user" | "project" | "path" {
	const source = sourceInfo?.source ?? "local";
	const scope = sourceInfo?.scope ?? "project";
	if (source === "cli" || scope === "temporary") return "path";
	if (scope === "user") return "user";
	if (scope === "project") return "project";
	return "path";
}

export function isPackageSource(host: InteractiveHost, sourceInfo?: SourceInfo): boolean {
	const source = sourceInfo?.source ?? "";
	return source.startsWith("npm:") || source.startsWith("git:");
}

export function buildScopeGroups(host: InteractiveHost, items: Array<{ path: string; sourceInfo?: SourceInfo }>): Array<{
	scope: "user" | "project" | "path";
	paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
	packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
}> {
	const groups: Record<
		"user" | "project" | "path",
		{
			scope: "user" | "project" | "path";
			paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
			packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
		}
	> = {
		user: { scope: "user", paths: [], packages: new Map() },
		project: { scope: "project", paths: [], packages: new Map() },
		path: { scope: "path", paths: [], packages: new Map() },
	};

	for (const item of items) {
		const groupKey = getScopeGroup(host, item.sourceInfo);
		const group = groups[groupKey];
		const source = item.sourceInfo?.source ?? "local";

		if (isPackageSource(host, item.sourceInfo)) {
			const list = group.packages.get(source) ?? [];
			list.push(item);
			group.packages.set(source, list);
		} else {
			group.paths.push(item);
		}
	}

	return [groups.project, groups.user, groups.path].filter(
		(group) => group.paths.length > 0 || group.packages.size > 0,
	);
}

export function formatScopeGroups(host: InteractiveHost, 
	groups: Array<{
		scope: "user" | "project" | "path";
		paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
		packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
	}>,
	options: {
		formatPath: (item: { path: string; sourceInfo?: SourceInfo }) => string;
		formatPackagePath: (item: { path: string; sourceInfo?: SourceInfo }, source: string) => string;
	},
): string {
	const lines: string[] = [];

	for (const group of groups) {
		lines.push(`  ${theme.fg("accent", group.scope)}`);

		const sortedPaths = [...group.paths].sort((a, b) => a.path.localeCompare(b.path));
		for (const item of sortedPaths) {
			lines.push(theme.fg("dim", `    ${options.formatPath(item)}`));
		}

		const sortedPackages = Array.from(group.packages.entries()).sort(([a], [b]) => a.localeCompare(b));
		for (const [source, items] of sortedPackages) {
			lines.push(`    ${theme.fg("mdLink", source)}`);
			const sortedPackagePaths = [...items].sort((a, b) => a.path.localeCompare(b.path));
			for (const item of sortedPackagePaths) {
				lines.push(theme.fg("dim", `      ${options.formatPackagePath(item, source)}`));
			}
		}
	}

	return lines.join("\n");
}

export function findSourceInfoForPath(host: InteractiveHost, p: string, sourceInfos: Map<string, SourceInfo>): SourceInfo | undefined {
	const exact = sourceInfos.get(p);
	if (exact) return exact;

	let current = p;
	while (current.includes("/")) {
		current = current.substring(0, current.lastIndexOf("/"));
		const parent = sourceInfos.get(current);
		if (parent) return parent;
	}

	return undefined;
}

export function formatPathWithSource(host: InteractiveHost, p: string, sourceInfo?: SourceInfo): string {
	if (sourceInfo) {
		const shortPath = getShortPath(host, p, sourceInfo);
		const { label, scopeLabel } = getDisplaySourceInfo(host, sourceInfo);
		const labelText = scopeLabel ? `${label} (${scopeLabel})` : label;
		return `${labelText} ${shortPath}`;
	}
	return formatDisplayPath(host, p);
}

export function formatDiagnostics(host: InteractiveHost, diagnostics: readonly ResourceDiagnostic[], sourceInfos: Map<string, SourceInfo>): string {
	const lines: string[] = [];

	// Group collision diagnostics by name
	const collisions = new Map<string, ResourceDiagnostic[]>();
	const otherDiagnostics: ResourceDiagnostic[] = [];

	for (const d of diagnostics) {
		if (d.type === "collision" && d.collision) {
			const list = collisions.get(d.collision.name) ?? [];
			list.push(d);
			collisions.set(d.collision.name, list);
		} else {
			otherDiagnostics.push(d);
		}
	}

	// Format collision diagnostics grouped by name
	for (const [name, collisionList] of collisions) {
		const first = collisionList[0]?.collision;
		if (!first) continue;
		lines.push(theme.fg("warning", `  "${name}" collision:`));
		lines.push(
			theme.fg(
				"dim",
				`    ${theme.fg("success", "✓")} ${formatPathWithSource(host, first.winnerPath, findSourceInfoForPath(host, first.winnerPath, sourceInfos))}`,
			),
		);
		for (const d of collisionList) {
			if (d.collision) {
				lines.push(
					theme.fg(
						"dim",
						`    ${theme.fg("warning", "✗")} ${formatPathWithSource(host, d.collision.loserPath, findSourceInfoForPath(host, d.collision.loserPath, sourceInfos))} (skipped)`,
					),
				);
			}
		}
	}

	for (const d of otherDiagnostics) {
		if (d.path) {
			const formattedPath = formatPathWithSource(host, d.path, findSourceInfoForPath(host, d.path, sourceInfos));
			lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${formattedPath}`));
			lines.push(theme.fg(d.type === "error" ? "error" : "warning", `    ${d.message}`));
		} else {
			lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${d.message}`));
		}
	}

	return lines.join("\n");
}

export function showLoadedResources(host: InteractiveHost, options?: {
	extensions?: Array<{ path: string; sourceInfo?: SourceInfo }>;
	force?: boolean;
	showDiagnosticsWhenQuiet?: boolean;
}): void {
	// Resource rendering is idempotent; chat clears no longer clear host separate container.
	host.loadedResourcesContainer.clear();

	const showListing = options?.force || shouldShowStartupDetails(host);
	const showDiagnostics = showListing || options?.showDiagnosticsWhenQuiet === true;
	if (!showListing && !showDiagnostics) {
		return;
	}

	const sectionHeader = (name: string, color: ThemeColor = "mdHeading") => theme.fg(color, `[${name}]`);
	const formatCompactList = (items: string[], options?: { sort?: boolean }): string => {
		const labels = items.map((item) => item.trim()).filter((item) => item.length > 0);
		if (options?.sort !== false) {
			labels.sort((a, b) => a.localeCompare(b));
		}
		return theme.fg("dim", `  ${labels.join(", ")}`);
	};
	// Bodies are built on demand so the listing follows theme changes.
	const addLoadedSection = (
		name: string,
		collapsedBody: () => string,
		expandedBody = collapsedBody,
		color: ThemeColor = "mdHeading",
	): void => {
		const section = new ExpandableText(
			() => `${sectionHeader(name, color)}\n${collapsedBody()}`,
			() => `${sectionHeader(name, color)}\n${expandedBody()}`,
			getStartupExpansionState(host),
			0,
			0,
		);
		host.loadedResourcesContainer.addChild(section);
		host.loadedResourcesContainer.addChild(new Spacer(1));
	};

	const skillsResult = host.session.resourceLoader.getSkills();
	const promptsResult = host.session.resourceLoader.getPrompts();
	const themesResult = host.session.resourceLoader.getThemes();
	const extensions =
		options?.extensions ??
		host.session.resourceLoader
			.getExtensions()
			.extensions.filter((extension) => !extension.hidden)
			.map((extension) => ({
				path: extension.path,
				sourceInfo: extension.sourceInfo,
			}));
	const sourceInfos = new Map<string, SourceInfo>();
	for (const extension of extensions) {
		if (extension.sourceInfo) {
			sourceInfos.set(extension.path, extension.sourceInfo);
		}
	}
	for (const skill of skillsResult.skills) {
		if (skill.sourceInfo) {
			sourceInfos.set(skill.filePath, skill.sourceInfo);
		}
	}
	for (const prompt of promptsResult.prompts) {
		if (prompt.sourceInfo) {
			sourceInfos.set(prompt.filePath, prompt.sourceInfo);
		}
	}
	for (const loadedTheme of themesResult.themes) {
		if (loadedTheme.sourcePath && loadedTheme.sourceInfo) {
			sourceInfos.set(loadedTheme.sourcePath, loadedTheme.sourceInfo);
		}
	}

	if (showListing) {
		const systemPromptSource = host.session.resourceLoader.getSystemPromptSource();
		const contextFiles = [
			...(systemPromptSource ? [systemPromptSource] : []),
			...host.session.resourceLoader.getAppendSystemPromptSources(),
			...host.session.resourceLoader.getAgentsFiles().agentsFiles,
		];
		if (contextFiles.length > 0) {
			host.loadedResourcesContainer.addChild(new Spacer(1));
			const contextList = () =>
				contextFiles.map((f) => theme.fg("dim", `  ${formatDisplayPath(host, f.path)}`)).join("\n");
			const contextCompactList = () =>
				formatCompactList(
					contextFiles.map((contextFile) => formatContextPath(host, contextFile.path)),
					{ sort: false },
				);
			addLoadedSection("Context", contextCompactList, contextList);
		}

		const skills = skillsResult.skills;
		if (skills.length > 0) {
			const groups = buildScopeGroups(host, 
				skills.map((skill) => ({ path: skill.filePath, sourceInfo: skill.sourceInfo })),
			);
			const skillList = () =>
				formatScopeGroups(host, groups, {
					formatPath: (item) => formatDisplayPath(host, item.path),
					formatPackagePath: (item) => getShortPath(host, item.path, item.sourceInfo),
				});
			const skillCompactList = () => formatCompactList(skills.map((skill) => skill.name));
			addLoadedSection("Skills", skillCompactList, skillList);
		}

		const templates = host.session.promptTemplates;
		if (templates.length > 0) {
			const groups = buildScopeGroups(host, 
				templates.map((template) => ({ path: template.filePath, sourceInfo: template.sourceInfo })),
			);
			const templateByPath = new Map(templates.map((t) => [t.filePath, t]));
			const templateList = () =>
				formatScopeGroups(host, groups, {
					formatPath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : formatDisplayPath(host, item.path);
					},
					formatPackagePath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : formatDisplayPath(host, item.path);
					},
				});
			const promptCompactList = () => formatCompactList(templates.map((template) => `/${template.name}`));
			addLoadedSection("Prompts", promptCompactList, templateList);
		}

		if (extensions.length > 0) {
			const groups = buildScopeGroups(host, extensions);
			const extList = () =>
				formatScopeGroups(host, groups, {
					formatPath: (item) => formatExtensionDisplayPath(host, item.path),
					formatPackagePath: (item) =>
						formatExtensionDisplayPath(host, getShortPath(host, item.path, item.sourceInfo)),
				});
			const extensionLabels = getCompactExtensionLabels(host, extensions);
			const extensionCompactList = () => formatCompactList(extensionLabels);
			addLoadedSection("Extensions", extensionCompactList, extList, "mdHeading");
		}
	}

	if (showDiagnostics) {
		const skillDiagnostics = skillsResult.diagnostics;
		if (skillDiagnostics.length > 0) {
			const warningLines = () => formatDiagnostics(host, skillDiagnostics, sourceInfos);
			host.loadedResourcesContainer.addChild(
				new ThemedText(() => `${theme.fg("warning", "[Skill conflicts]")}\n${warningLines()}`, 0, 0),
			);
			host.loadedResourcesContainer.addChild(new Spacer(1));
		}

		const promptDiagnostics = promptsResult.diagnostics;
		if (promptDiagnostics.length > 0) {
			const warningLines = () => formatDiagnostics(host, promptDiagnostics, sourceInfos);
			host.loadedResourcesContainer.addChild(
				new ThemedText(() => `${theme.fg("warning", "[Prompt conflicts]")}\n${warningLines()}`, 0, 0),
			);
			host.loadedResourcesContainer.addChild(new Spacer(1));
		}

		const extensionDiagnostics: ResourceDiagnostic[] = [];
		const extensionsResult = host.session.resourceLoader.getExtensions();
		for (const error of extensionsResult.errors) {
			extensionDiagnostics.push({ type: "error", message: error.error, path: error.path });
		}
		for (const warning of extensionsResult.warnings ?? []) {
			extensionDiagnostics.push({ type: "warning", message: warning.warning, path: warning.path });
		}

		const commandDiagnostics = host.session.extensionRunner.getCommandDiagnostics();
		extensionDiagnostics.push(...commandDiagnostics);
		extensionDiagnostics.push(...host.getBuiltInCommandConflictDiagnostics(host.session.extensionRunner));

		const shortcutDiagnostics = host.session.extensionRunner.getShortcutDiagnostics();
		extensionDiagnostics.push(...shortcutDiagnostics);

		if (extensionDiagnostics.length > 0) {
			const warningLines = () => formatDiagnostics(host, extensionDiagnostics, sourceInfos);
			host.loadedResourcesContainer.addChild(
				new ThemedText(() => `${theme.fg("warning", "[Extension issues]")}\n${warningLines()}`, 0, 0),
			);
			host.loadedResourcesContainer.addChild(new Spacer(1));
		}

		const themeDiagnostics = themesResult.diagnostics;
		if (themeDiagnostics.length > 0) {
			const warningLines = () => formatDiagnostics(host, themeDiagnostics, sourceInfos);
			host.loadedResourcesContainer.addChild(
				new ThemedText(() => `${theme.fg("warning", "[Theme conflicts]")}\n${warningLines()}`, 0, 0),
			);
			host.loadedResourcesContainer.addChild(new Spacer(1));
		}
	}
}

/**
 * Initialize the extension system with TUI-based UI context.
 */
export async function bindCurrentSessionExtensions(host: InteractiveHost): Promise<void> {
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
	});

	setRegisteredThemes(host.session.resourceLoader.getThemes().themes);
	host.setupAutocompleteProvider();

	const extensionRunner = host.session.extensionRunner;
	setupExtensionShortcuts(host, extensionRunner);
	showLoadedResources(host, { force: false, showDiagnosticsWhenQuiet: true });
}

export function applyFullscreenScrollbarSetting(host: InteractiveHost): void {
	host.transcriptScrollView?.setScrollbar(host.settingsManager.getFullscreenScrollbar());
}

/** Lets extension images use the PNG transcoder; tool results register it themselves. */
export function ensurePngTranscoder(host: InteractiveHost): void {
	ensurePngTranscoderUtil(() => {
		host.ui.invalidate();
		host.ui.requestRender();
	});
}

export function applyRuntimeSettings(host: InteractiveHost): void {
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

export async function rebindCurrentSession(host: InteractiveHost, options: { renderBeforeBind?: boolean } = {}): Promise<void> {
	const session = host.session;

	host.unsubscribe?.();
	host.unsubscribe = undefined;
	host.programStatus.reset();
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

export async function handleFatalRuntimeError(host: InteractiveHost, prefix: string, error: unknown): Promise<never> {
	const message = error instanceof Error ? error.message : String(error);
	uiHelpers.showError(host, `${prefix}: ${message}`);
	const extensionHint = getCrashExtensionHint(host, error);
	if (extensionHint) {
		host.chatContainer.addChild(new ThemedText(() => theme.fg("warning", extensionHint), host.outputPad, 0));
	}
	recordCrash(host, "fatal_error", error);
	stopThemeWatcher();
	stop(host, "transcript");
	process.exit(1);
}

export function getCrashExtensionHint(host: InteractiveHost, error: unknown): string | undefined {
	try {
		return formatCrashExtensionHint(
			findExtensionStackMatches(
				error instanceof Error ? error.stack : undefined,
				host.session.resourceLoader.getExtensions().extensions,
			),
		);
	} catch {
		return undefined;
	}
}

/** Persist a crash so the next start can mention it. Returns false when nothing was written. */
export function recordCrash(host: InteractiveHost, kind: "uncaught_exception" | "fatal_error", error: unknown): boolean {
	try {
		return (
			recordCrashToLog({
				kind,
				error,
				sessionFile: host.session.sessionFile,
				cwd: host.session.sessionManager.getCwd(),
			}) !== undefined
		);
	} catch {
		return false;
	}
}

/** Provider and cancellation errors are not a sign that host install was replaced mid-session. */
export function maybeWarnInstallChanged(host: InteractiveHost, message: AssistantMessage): void {
	if (message.stopReason !== "error" || isRetryableAssistantError(message)) return;
	if (/\b(?:abort(?:ed)?|cancel(?:l?ed)?)\b/i.test(message.errorMessage ?? "")) return;
	maybeShowInstallChangeWarning(host);
}

/**
 * After an error, check whether an update replaced or removed host install while the session ran.
 * Code loaded on demand then fails with missing modules until restart (#10439). Returns true when
 * the install changed.
 */
export function maybeShowInstallChangeWarning(host: InteractiveHost): boolean {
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
export function applyScheduledStreamingContent(host: InteractiveHost): void {
	if (!host.streamingComponent || !host.streamingMessage) return;
	host.streamingComponent.updateContent(host.streamingMessage, true);
	host.ui.requestRender();
}

export function settleStreamingOutputPaints(host: InteractiveHost): void {
	host.bashComponent?.flushPendingPaint();
	for (const component of host.pendingTools.values()) component.flushPendingPaint();
	for (const component of host.pendingBashComponents) component.flushPendingPaint();
}

export function dropStreamingOutputPaints(host: InteractiveHost): void {
	host.bashComponent?.cancelPendingPaint();
	for (const component of host.pendingTools.values()) component.cancelPendingPaint();
	for (const component of host.pendingBashComponents) component.cancelPendingPaint();
}

export function renderCurrentSessionState(host: InteractiveHost): void {
	host.streamingContentCoalescer.cancel();
	dropStreamingOutputPaints(host);
	host.loadedResourcesContainer.clear();
	host.chatContainer.clear();
	host.pendingMessagesContainer.clear();
	host.compactionQueuedMessages = [];
	host.streamingComponent = undefined;
	host.streamingMessage = undefined;
	host.pendingTools.clear();
	renderInitialMessages(host);
}

/**
 * Get a registered tool definition by name (for custom rendering).
 */
/**
 * Extension-registered definition, falling back to the built-in one. The renderer components take
 * whatever host returns, so they never reach into the tool registry themselves.
 */
export function getRegisteredToolDefinition(host: InteractiveHost, toolName: string) {
	return host.session.extensionRunner.resolveToolRenderers(toolName, () =>
		withBuiltInRenderers(toolName, host.session.getToolDefinition(toolName)),
	);
}

export function getMarkdownTransformers(host: InteractiveHost): MarkdownTransformer[] {
	return [host.mermaidMarkdownTransformer, ...host.session.extensionRunner.getMarkdownTransformers()];
}

/**
 * Set up keyboard shortcuts registered by extensions.
 */
export function setupExtensionShortcuts(host: InteractiveHost, extensionRunner: ExtensionRunner): void {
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

/** Dirty the footer currently mounted (built-in or extension custom). */
export function invalidateActiveFooter(host: InteractiveHost): void {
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

/**
 * Set extension status text in the footer.
 */
export function setExtensionStatus(host: InteractiveHost, key: string, text: string | undefined): void {
	host.footerDataProvider.setExtensionStatus(key, text);
	invalidateActiveFooter(host);
	host.ui.requestRender();
}

export function setEditorWorkingStatusIndicator(host: InteractiveHost, indicator: StatusIndicator | undefined): boolean {
	host.defaultEditor.setWorkingStatusIndicator(undefined);
	if (!isEmbeddedStatus(host.editor)) return false;
	host.editor.setWorkingStatusIndicator(indicator);
	return true;
}

export function showStatusIndicator(host: InteractiveHost, indicator: StatusIndicator): void {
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

export function clearStatusIndicator(host: InteractiveHost, kind?: StatusIndicator["kind"]): void {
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

export function showWorkingStatusIndicator(host: InteractiveHost): void {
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

export function setWorkingVisible(host: InteractiveHost, visible: boolean): void {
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

export function setWorkingIndicator(host: InteractiveHost, options?: WorkingIndicatorOptions): void {
	host.workingIndicatorOptions = options;
	if (host.activeStatusIndicator?.kind === "working") {
		host.activeStatusIndicator.setIndicator(options);
	}
	host.ui.requestRender();
}

export function setHiddenThinkingLabel(host: InteractiveHost, label?: string): void {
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

/**
 * Set an extension widget (string array or custom component).
 */
export function setExtensionWidget(host: InteractiveHost, 
	key: string,
	content: string[] | ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined,
	options?: ExtensionWidgetOptions,
): void {
	const placement = options?.placement ?? "aboveEditor";
	const removeExisting = (map: Map<string, Component & { dispose?(): void }>) => {
		const existing = map.get(key);
		if (existing?.dispose) existing.dispose();
		map.delete(key);
	};

	removeExisting(host.extensionWidgetsAbove);
	removeExisting(host.extensionWidgetsBelow);

	if (content === undefined) {
		renderWidgets(host);
		return;
	}

	let component: Component & { dispose?(): void };

	if (Array.isArray(content)) {
		// Wrap string array in a Container with Text components
		const container = new Container();
		for (const line of content.slice(0, MAX_WIDGET_LINES)) {
			container.addChild(new Text(line, 1, 0));
		}
		if (content.length > MAX_WIDGET_LINES) {
			container.addChild(new ThemedText(() => theme.fg("muted", "... (widget truncated)"), 1, 0));
		}
		component = container;
	} else {
		// Factory function - create component
		component = content(host.ui, theme);
	}

	const targetMap = placement === "belowEditor" ? host.extensionWidgetsBelow : host.extensionWidgetsAbove;
	targetMap.set(key, component);
	renderWidgets(host);
}

export function clearExtensionWidgets(host: InteractiveHost): void {
	for (const widget of host.extensionWidgetsAbove.values()) {
		widget.dispose?.();
	}
	for (const widget of host.extensionWidgetsBelow.values()) {
		widget.dispose?.();
	}
	host.extensionWidgetsAbove.clear();
	host.extensionWidgetsBelow.clear();
	renderWidgets(host);
}

export function resetExtensionUI(host: InteractiveHost): void {
	if (host.extensionDialogs.length > 0) {
		for (const dialog of host.extensionDialogs) {
			dialog.dispose?.();
			dialog.component.dispose?.();
		}
		host.extensionDialogs = [];
		showTopExtensionDialog(host);
	}
	host.ui.hideOverlay();
	clearExtensionTerminalInputListeners(host);
	setExtensionFooter(host, undefined);
	setExtensionHeader(host, undefined);
	clearExtensionWidgets(host);
	host.footerDataProvider.clearExtensionStatuses();
	invalidateActiveFooter(host);
	host.autocompleteProviderWrappers = [];
	setCustomEditorComponent(host, undefined);
	host.setupAutocompleteProvider();
	host.defaultEditor.onExtensionShortcut = undefined;
	host.updateTerminalTitle();
	host.workingMessage = undefined;
	host.workingVisible = true;
	setWorkingIndicator(host);
	if (host.activeStatusIndicator?.kind === "working") {
		host.activeStatusIndicator.setMessage(
			`${host.defaultWorkingMessage} (${keyText("app.interrupt")} to interrupt)`,
		);
	}
	setHiddenThinkingLabel(host);
}

// Maximum total widget lines to prevent viewport overflow
export const MAX_WIDGET_LINES = 10;

/**
 * Render all extension widgets to the widget container.
 */
export function renderWidgets(host: InteractiveHost): void {
	if (!host.widgetContainerAbove || !host.widgetContainerBelow) return;
	renderWidgetContainer(host, host.widgetContainerAbove, host.extensionWidgetsAbove, true, true);
	renderWidgetContainer(host, host.widgetContainerBelow, host.extensionWidgetsBelow, false, false);
	host.ui.requestRender();
}

export function renderWidgetContainer(host: InteractiveHost, 
	container: Container,
	widgets: Map<string, Component & { dispose?(): void }>,
	spacerWhenEmpty: boolean,
	leadingSpacer: boolean,
): void {
	container.clear();

	if (widgets.size === 0) {
		if (spacerWhenEmpty) {
			container.addChild(new Spacer(1));
		}
		return;
	}

	if (leadingSpacer) {
		container.addChild(new Spacer(1));
	}
	for (const component of widgets.values()) {
		container.addChild(component);
	}
}

/**
 * Set a custom footer component, or restore the built-in footer.
 */
export function setExtensionFooter(host: InteractiveHost, 
	factory:
		| ((tui: TUI, thm: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose?(): void })
		| undefined,
): void {
	// Dispose existing custom footer
	if (host.customFooter?.dispose) {
		host.customFooter.dispose();
	}

	host.footerContainer.clear();
	if (factory) {
		// Create and add custom footer, passing the data provider
		host.customFooter = factory(host.ui, theme, host.footerDataProvider);
		host.footerContainer.addChild(host.customFooter);
	} else {
		// Restore built-in footer
		host.customFooter = undefined;
		host.footerContainer.addChild(host.footer);
	}

	host.ui.requestRender();
}

/**
 * Set a custom header component, or restore the built-in header.
 */
export function setExtensionHeader(host: InteractiveHost, factory: ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined): void {
	// Header may not be initialized yet if called during early initialization
	if (!host.builtInHeader) {
		return;
	}

	// Dispose existing custom header
	if (host.customHeader?.dispose) {
		host.customHeader.dispose();
	}

	// Find the index of the current header in the header container
	const currentHeader = host.customHeader || host.builtInHeader;
	const index = host.headerContainer.children.indexOf(currentHeader);

	if (factory) {
		// Create and add custom header
		host.customHeader = factory(host.ui, theme);
		if (isExpandable(host.customHeader)) {
			host.customHeader.setExpanded(host.toolOutputExpanded);
		}
		if (index !== -1) {
			host.headerContainer.replaceChild(index, host.customHeader);
		} else {
			// If not found (e.g. builtInHeader was never added), add at the top
			host.headerContainer.insertChild(0, host.customHeader);
		}
	} else {
		// Restore built-in header
		host.customHeader = undefined;
		if (isExpandable(host.builtInHeader)) {
			host.builtInHeader.setExpanded(host.toolOutputExpanded);
		}
		if (index !== -1) {
			host.headerContainer.replaceChild(index, host.builtInHeader);
		}
	}

	host.ui.requestRender();
}

export function addExtensionTerminalInputListener(host: InteractiveHost, 
	handler: (data: string) => { consume?: boolean; data?: string } | undefined,
): () => void {
	const subscription = { handler, unsubscribe: host.ui.addInputListener(handler) };
	host.extensionTerminalInputSubscriptions.add(subscription);
	return () => {
		subscription.unsubscribe();
		host.extensionTerminalInputSubscriptions.delete(subscription);
	};
}

export function rebindExtensionTerminalInputListeners(host: InteractiveHost): void {
	for (const subscription of host.extensionTerminalInputSubscriptions) {
		subscription.unsubscribe();
		subscription.unsubscribe = host.ui.addInputListener(subscription.handler);
	}
}

export function clearExtensionTerminalInputListeners(host: InteractiveHost): void {
	for (const subscription of host.extensionTerminalInputSubscriptions) subscription.unsubscribe();
	host.extensionTerminalInputSubscriptions.clear();
}

/**
 * Create the ExtensionUIContext for extensions.
 */
export function createProjectTrustContext(host: InteractiveHost, cwd: string): ProjectTrustContext {
	const ui = createExtensionUIContext(host);
	return {
		cwd,
		mode: "tui",
		hasUI: true,
		ui: {
			select: ui.select,
			confirm: ui.confirm,
			input: ui.input,
			notify: ui.notify,
		},
	};
}

export function createExtensionUIContext(host: InteractiveHost): ExtensionUIContext {
	return {
		select: (title, options, opts) => showExtensionSelector(host, title, options, opts),
		confirm: (title, message, opts) => showExtensionConfirm(host, title, message, opts),
		input: (title, placeholder, opts) => showExtensionInput(host, title, placeholder, opts),
		notify: (message, type) => showExtensionNotify(host, message, type),
		onTerminalInput: (handler) => addExtensionTerminalInputListener(host, handler),
		setStatus: (key, text) => setExtensionStatus(host, key, text),
		setWorkingMessage: (message) => {
			host.workingMessage = message;
			if (host.activeStatusIndicator?.kind === "working") {
				host.activeStatusIndicator.setMessage(message ?? host.defaultWorkingMessage);
			}
		},
		setWorkingVisible: (visible) => setWorkingVisible(host, visible),
		setWorkingIndicator: (options) => setWorkingIndicator(host, options),
		setHiddenThinkingLabel: (label) => setHiddenThinkingLabel(host, label),
		setWidget: (key, content, options) => setExtensionWidget(host, key, content, options),
		setFooter: (factory) => setExtensionFooter(host, factory),
		setHeader: (factory) => setExtensionHeader(host, factory),
		setTitle: (title) => host.ui.terminal.setTitle(title),
		custom: (factory, options) => showExtensionCustom(host, factory, options),
		pasteToEditor: (text) => host.editor.handleInput(`\x1b[200~${text}\x1b[201~`),
		setEditorText: (text) => host.editor.setText(text),
		getEditorText: () => host.editor.getExpandedText?.() ?? host.editor.getText(),
		editor: (title, prefill) => showExtensionEditor(host, title, prefill),
		addAutocompleteProvider: (factory) => {
			host.autocompleteProviderWrappers.push(factory);
			host.setupAutocompleteProvider();
		},
		setEditorComponent: (factory) => setCustomEditorComponent(host, factory),
		getEditorComponent: () => host.editorComponentFactory,
		get theme() {
			return theme;
		},
		getAllThemes: () => getAvailableThemesWithPaths(),
		getTheme: (name) => getThemeByName(name),
		setTheme: (themeOrName) => {
			if (themeOrName instanceof Theme) {
				return host.themeController.setThemeInstance(themeOrName);
			}
			const result = host.themeController.setThemeName(themeOrName);
			if (result.success) {
				if (host.settingsManager.getTheme() !== themeOrName) {
					host.settingsManager.setTheme(themeOrName);
				}
			}
			return result;
		},
		getToolsExpanded: () => host.toolOutputExpanded,
		setToolsExpanded: (expanded) => setToolsExpanded(host, expanded),
	};
}

/**
 * Move keyboard focus for an editor-slot dialog and keep the stack entry in sync.
 * showTop restores from entry.focus; a live-only ui.setFocus leaves a stale target after overlay pop
 * (e.g. rename focuses the shell, then an extension dialog stacks and closes).
 */
export function setEditorSlotDialogFocus(host: InteractiveHost, dialog: ExtensionDialogComponent, focus: Component): void {
	const entry = host.extensionDialogs.find((d) => d.component === dialog);
	if (entry) entry.focus = focus;
	host.ui.setFocus(focus);
}

/**
 * Show an extension dialog in the editor slot.
 * Dialogs form a stack: a new dialog hides the visible one, and closing the visible dialog shows
 * the previous one again. Every dialog stays answerable, so no dialog promise is left pending,
 * and dialogs opened from inside another dialog (for example a confirm from a custom component) work.
 */
export function pushExtensionDialog(host: InteractiveHost, 
	component: ExtensionDialogComponent,
	blocked?: BlockedStatus,
	focus?: Component,
	dispose?: () => void,
): void {
	// Built-in selectors and extension dialogs share one editor-slot stack (no parallel path).
	host.extensionDialogs.push({ component, blocked, focus, dispose });
	showTopExtensionDialog(host);
}

/** Remove an editor-slot dialog. If it was visible, show the previous dialog or the editor. */
export function removeExtensionDialog(host: InteractiveHost, component: ExtensionDialogComponent): void {
	const index = host.extensionDialogs.findIndex((dialog) => dialog.component === component);
	if (index === -1) return;
	const [removed] = host.extensionDialogs.splice(index, 1);
	removed?.dispose?.();
	if (index === host.extensionDialogs.length) showTopExtensionDialog(host);
}

export function showTopExtensionDialog(host: InteractiveHost): void {
	const top = host.extensionDialogs.at(-1);
	const component = top?.component ?? host.editor;
	// Prefer an explicit focus target that can receive keys; never leave the editor focused
	// while a dialog is mounted in the slot (that reads as "no cursor move / select").
	const requested = top?.focus ?? component;
	const focus = requested.handleInput ? requested : component.handleInput ? component : requested;
	host.editorContainer.clear();
	host.editorContainer.addChild(component);
	host.ui.setFocus(focus);
	host.programStatus.setBlocked("extension-dialog", top?.blocked);
	host.ui.requestRender();
}

/**
 * Show a selector for extensions.
 */
export function showExtensionSelector(host: InteractiveHost, 
	title: string,
	options: string[],
	opts?: ExtensionUIDialogOptions,
	blocked: BlockedStatus = { kind: "question", message: title },
): Promise<string | undefined> {
	return new Promise((resolve) => {
		if (opts?.signal?.aborted) {
			resolve(undefined);
			return;
		}

		const finish = (option: string | undefined) => {
			opts?.signal?.removeEventListener("abort", onAbort);
			selector.dispose();
			removeExtensionDialog(host, selector);
			resolve(option);
		};
		const onAbort = () => finish(undefined);
		opts?.signal?.addEventListener("abort", onAbort, { once: true });

		const selector = new ExtensionSelectorComponent(
			title,
			options,
			(option) => finish(option),
			() => finish(undefined),
			{ tui: host.ui, timeout: opts?.timeout, onToggleToolsExpanded: () => toggleToolOutputExpansion(host) },
		);
		// Explicit focus = the component that owns handleInput (ExtensionSelector is the list).
		pushExtensionDialog(host, selector, blocked, selector);
	});
}

/**
 * Show a confirmation dialog for extensions.
 */
export async function showExtensionConfirm(host: InteractiveHost, 
	title: string,
	message: string,
	opts?: ExtensionUIDialogOptions,
): Promise<boolean> {
	const result = await showExtensionSelector(host, `${title}\n${message}`, ["Yes", "No"], opts, {
		kind: "permission",
		message: title,
	});
	return result === "Yes";
}

export async function promptForMissingSessionCwd(host: InteractiveHost, error: MissingSessionCwdError): Promise<string | undefined> {
	const confirmed = await showExtensionConfirm(host, 
		"Session cwd not found",
		formatMissingSessionCwdPrompt(error.issue),
	);
	return confirmed ? error.issue.fallbackCwd : undefined;
}

/**
 * Show a text input for extensions.
 */
export function showExtensionInput(host: InteractiveHost, 
	title: string,
	placeholder?: string,
	opts?: ExtensionUIDialogOptions,
): Promise<string | undefined> {
	return new Promise((resolve) => {
		if (opts?.signal?.aborted) {
			resolve(undefined);
			return;
		}

		const finish = (value: string | undefined) => {
			opts?.signal?.removeEventListener("abort", onAbort);
			input.dispose();
			removeExtensionDialog(host, input);
			resolve(value);
		};
		const onAbort = () => finish(undefined);
		opts?.signal?.addEventListener("abort", onAbort, { once: true });

		const input = new ExtensionInputComponent(
			title,
			placeholder,
			(value) => finish(value),
			() => finish(undefined),
			{ tui: host.ui, timeout: opts?.timeout },
		);
		pushExtensionDialog(host, input, { kind: "question", message: title });
	});
}

/**
 * Show a multi-line editor for extensions (with Ctrl+G support).
 */
export function showExtensionEditor(host: InteractiveHost, title: string, prefill?: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		const finish = (value: string | undefined) => {
			removeExtensionDialog(host, editor);
			resolve(value);
		};
		const editor = new ExtensionEditorComponent(
			host.ui,
			host.keybindings,
			title,
			prefill,
			(value) => finish(value),
			() => finish(undefined),
			undefined,
			host.settingsManager.getExternalEditorCommand(),
		);
		pushExtensionDialog(host, editor, { kind: "question", message: title });
	});
}

/**
 * Set a custom editor component from an extension.
 * Pass undefined to restore the default editor.
 */
export function setCustomEditorComponent(host: InteractiveHost, factory: EditorFactory | undefined): void {
	host.editorComponentFactory = factory;

	// Save text from current editor before switching
	const currentText = host.editor.getText();

	clearEditorSlotDialogs(host);
	host.editorContainer.clear();

	if (factory) {
		// Create the custom editor with tui, theme, and keybindings
		const newEditor = factory(host.ui, getEditorTheme(), host.keybindings);

		// Wire up callbacks from the default editor
		newEditor.onSubmit = host.defaultEditor.onSubmit;
		newEditor.onChange = host.defaultEditor.onChange;

		// Copy text from previous editor
		newEditor.setText(currentText);

		// Copy appearance settings if supported
		if (newEditor.borderColor !== undefined) {
			newEditor.borderColor = host.defaultEditor.borderColor;
		}
		if (newEditor.setPaddingX !== undefined) {
			newEditor.setPaddingX(host.defaultEditor.getPaddingX());
		}
		if (newEditor.setAutocompleteMaxVisible !== undefined) {
			newEditor.setAutocompleteMaxVisible(host.defaultEditor.getAutocompleteMaxVisible());
		}

		// Set autocomplete if supported
		if (newEditor.setAutocompleteProvider && host.autocompleteProvider) {
			newEditor.setAutocompleteProvider(host.autocompleteProvider);
		}

		// If extending CustomEditor, copy app-level handlers
		// Use duck typing since instanceof fails across jiti module boundaries
		const customEditor = newEditor as unknown as Record<string, unknown>;
		if ("actionHandlers" in customEditor && customEditor.actionHandlers instanceof Map) {
			if (!customEditor.onEscape) {
				customEditor.onEscape = () => host.defaultEditor.onEscape?.();
			}
			if (!customEditor.onCtrlD) {
				customEditor.onCtrlD = () => host.defaultEditor.onCtrlD?.();
			}
			if (!customEditor.onPasteImage) {
				customEditor.onPasteImage = () => host.defaultEditor.onPasteImage?.();
			}
			if (!customEditor.onExtensionShortcut) {
				customEditor.onExtensionShortcut = (data: string) => host.defaultEditor.onExtensionShortcut?.(data);
			}
			// Copy action handlers (clear, suspend, model switching, etc.)
			for (const [action, handler] of host.defaultEditor.actionHandlers) {
				(customEditor.actionHandlers as Map<string, () => void>).set(action, handler);
			}
		}

		host.editor = newEditor;
	} else {
		// Restore default editor with text from custom editor
		host.defaultEditor.setText(currentText);
		host.editor = host.defaultEditor;
	}

	host.editorContainer.addChild(host.editor as Component);
	if (host.activeStatusIndicator) {
		host.statusContainer.clear();
		host.activeWorkingIndicatorEmbedded = setEditorWorkingStatusIndicator(host, host.activeStatusIndicator);
		if (!host.activeWorkingIndicatorEmbedded) {
			host.statusContainer.addChild(host.activeStatusIndicator);
		}
	}
	host.ui.setFocus(host.editor as Component);
	host.ui.requestRender();
}

/**
 * Show a notification for extensions.
 */
export function showExtensionNotify(host: InteractiveHost, message: string, type?: "info" | "warning" | "error"): void {
	if (type === "error") {
		uiHelpers.showError(host, message);
	} else if (type === "warning") {
		uiHelpers.showWarning(host, message);
	} else {
		uiHelpers.showStatus(host, message);
	}
}

/** Show a custom component with keyboard focus. Overlay mode renders on top of existing content. */
export async function showExtensionCustom<T>(host: InteractiveHost, 
	factory: (
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		done: (result: T) => void,
	) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
	options?: {
		overlay?: boolean;
		overlayOptions?: OverlayOptions | (() => OverlayOptions);
		onHandle?: (handle: OverlayHandle) => void;
	},
): Promise<T> {
	const savedText = host.editor.getText();
	const isOverlay = options?.overlay ?? false;

	return new Promise((resolve, reject) => {
		let component: ExtensionDialogComponent | undefined;
		let overlayHandle: OverlayHandle | undefined;
		let closed = false;

		const restoreEditor = () => {
			if (component) removeExtensionDialog(host, component);
			host.editor.setText(savedText);
			host.ui.requestRender();
		};

		const close = (result: T) => {
			if (closed) return;
			closed = true;
			// Remove host overlay, not the topmost one: another overlay may have opened above it.
			if (isOverlay) overlayHandle?.hide();
			else restoreEditor();
			// Note: both branches above already call requestRender
			resolve(result);
			try {
				component?.dispose?.();
			} catch {
				/* ignore dispose errors */
			}
		};

		Promise.resolve(factory(host.ui, theme, host.keybindings, close))
			.then((c) => {
				if (closed) return;
				// Plain {render,invalidate,handleInput} shells (legacy extension pattern) do not
				// adopt their inner SelectList/Container into the host parent map. Retained cache
				// then freezes them after keys unless every paint skips cache. Tree-shaped returns
				// (Container with children, same as ThemeSelector) stay on the normal dirty path.
				const treeShaped =
					typeof (c as Container).addChild === "function" && Array.isArray((c as Container).children);
				if (!treeShaped) {
					markAlwaysDirty(c);
				}
				component = c;
				if (isOverlay) {
					// Resolve overlay options - can be static or dynamic function
					const resolveOptions = (): OverlayOptions | undefined => {
						if (options?.overlayOptions) {
							const opts =
								typeof options.overlayOptions === "function"
									? options.overlayOptions()
									: options.overlayOptions;
							return opts;
						}
						// Fallback: use component's width property if available
						const w = (c as { width?: number }).width;
						return w ? { width: w } : undefined;
					};
					overlayHandle = host.ui.showOverlay(c, resolveOptions());
					// Expose handle to caller for visibility control
					options?.onHandle?.(overlayHandle);
				} else {
					pushExtensionDialog(host, c);
				}
			})
			.catch((err) => {
				if (closed) return;
				if (!isOverlay) restoreEditor();
				reject(err);
			});
	});
}

/**
 * Show an extension error in the UI.
 */
export function showExtensionError(host: InteractiveHost, extensionPath: string, error: string, stack?: string): void {
	const errorMsg = `Extension "${extensionPath}" error: ${error}`;
	const errorText = new ThemedText(() => theme.fg("error", errorMsg), 1, 0);
	host.chatContainer.addChild(errorText);
	if (stack) {
		// Show stack trace in dim color, indented
		const stackLines = stack.split("\n").slice(1); // Skip first line (duplicates error message)
		if (stackLines.length > 0) {
			const renderStack = () => stackLines.map((line) => theme.fg("dim", `  ${line.trim()}`)).join("\n");
			host.chatContainer.addChild(new ThemedText(renderStack, 1, 0));
		}
	}
	host.ui.requestRender();
}


// Key Handlers
// =========================================================================

export function setupKeyHandlers(host: InteractiveHost): void {
	// Set up handlers on defaultEditor - they use host.editor for text access
	// so they work correctly regardless of which editor is active
	host.defaultEditor.onEscape = () => {
		if (host.session.isStreaming) {
			uiHelpers.restoreQueuedMessagesToEditor(host, { abort: true });
		} else if (host.session.isBashRunning) {
			host.session.abortBash();
		} else if (host.isBashMode) {
			host.editor.setText("");
			host.isBashMode = false;
			updateEditorBorderColor(host);
		} else if (!host.editor.getText().trim()) {
			// Double-escape with empty editor triggers /tree, /fork, or nothing based on setting
			const action = host.settingsManager.getDoubleEscapeAction();
			if (action !== "none") {
				const now = Date.now();
				if (now - host.lastEscapeTime < 500) {
					if (action === "tree") {
						showTreeSelector(host);
					} else {
						showUserMessageSelector(host);
					}
					host.lastEscapeTime = 0;
				} else {
					host.lastEscapeTime = now;
				}
			}
		}
	};

	// Register app action handlers
	host.defaultEditor.onAction("app.clear", () => handleCtrlC(host));
	host.defaultEditor.onCtrlD = () => handleCtrlD(host);
	host.defaultEditor.onAction("app.suspend", () => handleCtrlZ(host));
	host.defaultEditor.onAction("app.thinking.cycle", () => cycleThinkingLevel(host));
	host.defaultEditor.onAction("app.model.cycleForward", () => cycleModel(host, "forward"));
	host.defaultEditor.onAction("app.model.cycleBackward", () => cycleModel(host, "backward"));

	// Global debug handler on TUI (works regardless of focus)
	host.ui.onDebug = () => handleDebugCommand(host);
	host.defaultEditor.onAction("app.model.select", () => showModelSelector(host));
	host.defaultEditor.onAction("app.tools.expand", () => toggleToolOutputExpansion(host));
	host.defaultEditor.onAction("app.thinking.toggle", () => toggleThinkingBlockVisibility(host));
	host.defaultEditor.onAction("app.editor.external", () => void handleOpenExternalEditor(host));
	host.defaultEditor.onAction(
		"app.message.copy",
		() => void handleCopyCommand(host, { flashConfirmation: true, preferSelection: true }),
	);
	host.defaultEditor.onAction("app.message.followUp", () => handleFollowUp(host));
	host.defaultEditor.onAction("app.message.dequeue", () => handleDequeue(host));
	host.defaultEditor.onAction("app.session.new", () => handleClearCommand(host));
	host.defaultEditor.onAction("app.session.tree", () => showTreeSelector(host));
	host.defaultEditor.onAction("app.session.fork", () => showUserMessageSelector(host));
	host.defaultEditor.onAction("app.session.resume", () => showSessionSelector(host));

	host.defaultEditor.onChange = (text: string) => {
		const wasBashMode = host.isBashMode;
		host.isBashMode = text.trimStart().startsWith("!");
		if (wasBashMode !== host.isBashMode) {
			updateEditorBorderColor(host);
		}
	};

	// Handle clipboard paste (triggered on Ctrl+V). Images are attached via temporary files,
	// and plain text is the fallback.
	host.defaultEditor.onPasteImage = () => {
		void handleClipboardPaste(host);
	};
}

export async function handleClipboardPaste(host: InteractiveHost): Promise<void> {
	try {
		const image = await readClipboardImage();
		if (image) {
			const tmpDir = os.tmpdir();
			const ext = extensionForImageMimeType(image.mimeType) ?? "png";
			const fileName = `pi-clipboard-${crypto.randomUUID()}.${ext}`;
			const filePath = path.join(tmpDir, fileName);
			fs.writeFileSync(filePath, Buffer.from(image.bytes));

			host.editor.insertTextAtCursor?.(filePath);
			host.ui.requestRender();
			return;
		}

		const text = await readClipboardText();
		if (text) {
			host.editor.insertTextAtCursor?.(text);
			host.ui.requestRender();
		}
	} catch (error) {
		uiHelpers.showError(host, `Failed to paste from clipboard: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export function handleStartupSubmit(host: InteractiveHost, text: string): void {
	host.editor.setText(text);
	uiHelpers.showStatus(host, "Startup is still in progress");
}

export function setupEditorSubmitHandler(host: InteractiveHost): void {
	host.defaultEditor.onSubmit = async (text: string) => {
		text = text.trim();
		if (!text) return;

		// Handle commands
		if (text === "/settings") {
			showSettingsSelector(host);
			host.editor.setText("");
			return;
		}
		if (text === "/scoped-models") {
			host.editor.setText("");
			await showModelsSelector(host);
			return;
		}
		if (text === "/model" || text.startsWith("/model ")) {
			const searchTerm = text.startsWith("/model ") ? text.slice(7).trim() : undefined;
			host.editor.setText("");
			await handleModelCommand(host, searchTerm);
			return;
		}
		if (text === "/thinking" || text.startsWith("/thinking ")) {
			const searchTerm = text.startsWith("/thinking ") ? text.slice(10).trim() : undefined;
			host.editor.setText("");
			handleThinkingCommand(host, searchTerm);
			return;
		}
		if (text === "/export" || text.startsWith("/export ")) {
			await handleExportCommand(host, text);
			host.editor.setText("");
			return;
		}
		if (text === "/import" || text.startsWith("/import ")) {
			await handleImportCommand(host, text);
			host.editor.setText("");
			return;
		}
		if (text === "/copy") {
			await handleCopyCommand(host);
			host.editor.setText("");
			return;
		}
		if (text === "/name" || text.startsWith("/name ")) {
			handleNameCommand(host, text);
			host.editor.setText("");
			return;
		}
		if (text === "/session") {
			handleSessionCommand(host);
			host.editor.setText("");
			return;
		}
		if (text === "/hotkeys") {
			handleHotkeysCommand(host);
			host.editor.setText("");
			return;
		}
		if (text === "/fork") {
			showUserMessageSelector(host);
			host.editor.setText("");
			return;
		}
		if (text === "/clone") {
			host.editor.setText("");
			await handleCloneCommand(host);
			return;
		}
		if (text === "/tree") {
			showTreeSelector(host);
			host.editor.setText("");
			return;
		}
		if (text === "/trust") {
			showTrustSelector(host);
			host.editor.setText("");
			return;
		}
		if (text === "/login" || text.startsWith("/login ")) {
			const providerRef = text.startsWith("/login ") ? text.slice(7).trim() : undefined;
			host.editor.setText("");
			await handleLoginCommand(host, providerRef);
			return;
		}
		if (text === "/logout") {
			showOAuthSelector(host, "logout");
			host.editor.setText("");
			return;
		}
		if (text === "/new") {
			host.editor.setText("");
			await handleClearCommand(host);
			return;
		}
		if (text === "/compact" || text.startsWith("/compact ")) {
			const customInstructions = text.startsWith("/compact ") ? text.slice(9).trim() : undefined;
			host.editor.setText("");
			await handleCompactCommand(host, customInstructions);
			return;
		}
		if (text === "/reload") {
			host.editor.setText("");
			await handleReloadCommand(host);
			return;
		}
		if (text === "/debug") {
			handleDebugCommand(host);
			host.editor.setText("");
			return;
		}
		if (text === "/arminsayshi") {
			handleArminSaysHi(host);
			host.editor.setText("");
			return;
		}
		if (text === "/resume") {
			showSessionSelector(host);
			host.editor.setText("");
			return;
		}
		if (text === "/quit") {
			host.editor.setText("");
			await shutdown(host);
			return;
		}

		// Handle bash command (! for normal, !! for excluded from context)
		if (text.startsWith("!")) {
			const isExcluded = text.startsWith("!!");
			const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
			if (command) {
				if (host.session.isBashRunning) {
					uiHelpers.showWarning(host, "A bash command is already running. Press Esc to cancel it first.");
					host.editor.setText(text);
					return;
				}
				host.editor.addToHistory?.(text);
				await handleBashCommand(host, command, isExcluded);
				host.isBashMode = false;
				updateEditorBorderColor(host);
				return;
			}
		}

		// Queue input during compaction (extension commands execute immediately)
		if (host.session.isCompacting) {
			if (uiHelpers.isExtensionCommand(host, text)) {
				host.editor.addToHistory?.(text);
				host.editor.setText("");
				await host.session.prompt(text);
			} else {
				uiHelpers.queueCompactionMessage(host, text, "steer");
			}
			return;
		}

		// If streaming, use prompt() with steer behavior
		// This handles extension commands (execute immediately), prompt template expansion, and queueing
		if (host.session.isStreaming) {
			host.editor.addToHistory?.(text);
			host.editor.setText("");
			await host.session.prompt(text, { streamingBehavior: "steer" });
			uiHelpers.updatePendingMessagesDisplay(host);
			host.ui.requestRender();
			return;
		}

		// Normal message submission
		// First, move any pending bash components to chat
		uiHelpers.flushPendingBashComponents(host);

		if (host.onInputCallback) {
			host.onInputCallback(text);
		} else {
			host.pendingUserInputs.push(text);
		}
		host.editor.addToHistory?.(text);
	};
}

export function subscribeToAgent(host: InteractiveHost): void {
	host.unsubscribe = host.session.subscribe(async (event) => {
		await handleEvent(host, event);
	});
}

export async function handleEvent(host: InteractiveHost, event: AgentSessionEvent): Promise<void> {
	if (!host.isInitialized) {
		await host.init();
	}

	invalidateActiveFooter(host);
	host.programStatus.handleEvent(event);

	switch (event.type) {
		case "agent_start":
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

/** Extract text content from a user message */
export function getUserMessageText(host: InteractiveHost, message: Message): string {
	if (message.role !== "user") return "";
	const textBlocks =
		typeof message.content === "string"
			? [{ type: "text", text: message.content }]
			: message.content.filter((c: { type: string }) => c.type === "text");
	return textBlocks.map((c) => (c as { text: string }).text).join("");
}

/** Show a managed-tool status update in the chat. */
export function showManagedToolStatus(host: InteractiveHost, status: ToolStatus): void {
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


export function addCustomEntryToChat(host: InteractiveHost, entry: Extract<SessionEntry, { type: "custom" }>): void {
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

export function addMessageToChat(host: InteractiveHost, message: AgentMessage, options?: { populateHistory?: boolean }): void {
	switch (message.role) {
		case "bashExecution": {
			const component = new BashExecutionComponent(
				message.command,
				host.ui,
				message.excludeFromContext,
				host.outputPad,
			);
			if (message.output) {
				component.appendOutput(message.output);
			}
			component.setComplete(
				message.exitCode,
				message.cancelled,
				message.truncated ? ({ truncated: true } as TruncationResult) : undefined,
				message.fullOutputPath,
			);
			host.chatContainer.addChild(component);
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
				);
				component.setExpanded(host.toolOutputExpanded);
				host.chatContainer.addChild(component);
			}
			break;
		}
		case "compactionSummary": {
			host.chatContainer.addChild(new Spacer(1));
			const component = new CompactionSummaryMessageComponent(
				message,
				host.getMarkdownThemeWithSettings(),
				host.outputPad,
			);
			component.setExpanded(host.toolOutputExpanded);
			host.chatContainer.addChild(component);
			break;
		}
		case "branchSummary": {
			host.chatContainer.addChild(new Spacer(1));
			const component = new BranchSummaryMessageComponent(
				message,
				host.getMarkdownThemeWithSettings(),
				host.outputPad,
			);
			component.setExpanded(host.toolOutputExpanded);
			host.chatContainer.addChild(component);
			break;
		}
		case "system":
			break;
		case "user": {
			const textContent = getUserMessageText(host, message);
			if (textContent) {
				if (host.chatContainer.children.length > 0) {
					host.chatContainer.addChild(new Spacer(1));
				}
				const skillBlock = parseSkillBlock(textContent);
				if (skillBlock) {
					// Render skill block (collapsible)
					const component = new SkillInvocationMessageComponent(
						skillBlock,
						host.getMarkdownThemeWithSettings(),
						host.outputPad,
					);
					component.setExpanded(host.toolOutputExpanded);
					host.chatContainer.addChild(component);
					// Render user message separately if present
					if (skillBlock.userMessage) {
						host.chatContainer.addChild(new Spacer(1));
						const userComponent = new UserMessageComponent(
							skillBlock.userMessage,
							host.getMarkdownThemeWithSettings(),
							host.outputPad,
							getMarkdownTransformers(host),
						);
						host.chatContainer.addChild(userComponent);
					}
				} else {
					const userComponent = new UserMessageComponent(
						textContent,
						host.getMarkdownThemeWithSettings(),
						host.outputPad,
						getMarkdownTransformers(host),
					);
					host.chatContainer.addChild(userComponent);
				}
				if (options?.populateHistory) {
					host.editor.addToHistory?.(textContent);
				}
			}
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

export function renderSessionItems(host: InteractiveHost, 
	items: readonly RenderSessionItem[],
	options: { updateFooter?: boolean; populateHistory?: boolean } = {},
): void {
	host.pendingTools.clear();
	const renderedPendingTools = new Map<string, ToolExecutionComponent>();
	// Cache misses are not persisted, unlike successful cache-warming usage.
	// Re-derive them and inject them after the assistant messages that paid for them.
	const cacheMisses = host.settingsManager.getShowCacheMissNotices()
		? collectCacheMisses(host.sessionManager.getEntries(), host.session.modelRuntime)
		: new Map<AssistantMessage, CacheMiss>();

	if (options.updateFooter) {
		invalidateActiveFooter(host);
		updateEditorBorderColor(host);
	}

	for (const item of items) {
		if (isCustomSessionEntry(item)) {
			addCustomEntryToChat(host, item);
			continue;
		}
		if (isUsageSessionEntry(item)) {
			addCacheWarmingUsage(host, item);
			continue;
		}
		if (isCompactionCostNotice(item)) {
			addCompactionCostNotice(host, item);
			continue;
		}

		const message = item;
		// Assistant messages need special handling for tool calls
		if (message.role === "assistant") {
			addMessageToChat(host, message);
			// Render tool call components
			for (const content of message.content) {
				if (content.type === "toolCall") {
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

					if (message.stopReason === "aborted" || message.stopReason === "error") {
						let errorMessage: string;
						if (message.stopReason === "aborted") {
							const retryAttempt = host.session.retryAttempt;
							errorMessage =
								retryAttempt > 0
									? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
									: "Operation aborted";
						} else {
							errorMessage = message.errorMessage || "Error";
						}
						component.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true });
					} else {
						renderedPendingTools.set(content.id, component);
					}
				}
			}
			if (message.stopReason !== "aborted" && message.stopReason !== "error") {
				const miss = cacheMisses.get(message);
				if (miss) addCacheMissNotice(host, miss);
			}
		} else if (message.role === "toolResult") {
			// Match tool results to pending tool components
			const component = renderedPendingTools.get(message.toolCallId);
			if (component) {
				component.updateResult(message);
				renderedPendingTools.delete(message.toolCallId);
			}
		} else {
			// All other messages use standard rendering
			addMessageToChat(host, message, options);
		}
	}

	for (const [toolCallId, component] of renderedPendingTools) {
		host.pendingTools.set(toolCallId, component);
	}
	host.ui.requestRender();
}

/**
 * Render session entries to chat. Used for initial load and rebuild after compaction.
 * @param entries Compaction-aware session entries to render
 * @param options.updateFooter Update footer state
 * @param options.populateHistory Add user messages to editor history
 */
export function entriesToRenderItems(host: InteractiveHost, entries: readonly SessionEntry[]): RenderSessionItem[] {
	return entries.flatMap((entry): RenderSessionItem[] => {
		if (entry.type === "custom" || (entry.type === "usage" && entry.kind === "cache_warm")) {
			return [entry];
		}
		const messages = sessionEntryToContextMessages(entry);
		if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage && messages.length > 0) {
			return [...messages, { type: "compaction_cost", kind: entry.type, usage: entry.usage }];
		}
		return messages;
	});
}

export function renderSessionEntries(host: InteractiveHost, 
	entries: SessionEntry[],
	options: { updateFooter?: boolean; populateHistory?: boolean } = {},
): void {
	// Selection coordinates point into the transcript being replaced (#9311).
	if (host.renderer instanceof TuiAltScreen) host.renderer.resetTextSelection();
	renderSessionItems(host, entriesToRenderItems(host, entries), options);
}

/** Keep scroll-up window state aligned after a full or partial chat remount. */
export function syncContextUiState(host: InteractiveHost, entries: SessionEntry[], mountedFromStart: boolean): void {
	host.contextUiEntries = entries;
	host.contextUiStart = mountedFromStart
		? 0
		: Math.max(0, entries.length - 48);
}

/** First paint / rebuild: mount only the recent context window. */
export function mountContextUiWindow(host: InteractiveHost, options: { updateFooter?: boolean; populateHistory?: boolean } = {}): void {
	const slice = host.contextUiEntries.slice(host.contextUiStart);
	renderSessionEntries(host, slice, options);
	if (host.contextUiStart > 0 && host.chatContainer.children.length > 0) {
		host.chatContainer.insertChild(
			0,
			new ThemedText(() => theme.fg("dim", "↑ scroll for earlier messages"), 1, 0),
		);
		host.chatContainer.insertChild(1, new Spacer(1));
	}
}

export function onTranscriptScroll(host: InteractiveHost, scrollTop: number): void {
	if (scrollTop > 8) return;
	void loadOlderContextUi(host);
}

/**
 * Prepend an older page of compaction-aware context when the user scrolls near the top.
 * Does not change model context (buildContextEntries / SessionManager working set).
 */
export function loadOlderContextUi(host: InteractiveHost): void {
	if (host.contextUiLoadingOlder || host.contextUiStart <= 0) return;
	host.contextUiLoadingOlder = true;
	try {
		const sv = host.transcriptScrollView;
		const prevScrollTop = sv?.scrollTop ?? 0;
		const prevStart = host.contextUiStart;
		const hadHint = prevStart > 0;
		host.contextUiStart = Math.max(0, host.contextUiStart - 24);
		const prefixEntries = host.contextUiEntries.slice(host.contextUiStart, prevStart);
		if (prefixEntries.length === 0) return;

		let existing = [...host.chatContainer.children];
		if (hadHint && existing.length >= 2) {
			existing = existing.slice(2); // drop prior "scroll for earlier" hint + spacer
		}
		host.chatContainer.clear();

		const prefixItems = entriesToRenderItems(host, prefixEntries);
		renderSessionItems(host, prefixItems, {});
		const prefixCount = host.chatContainer.children.length;
		for (const child of existing) {
			host.chatContainer.addChild(child);
		}

		let hintCount = 0;
		if (host.contextUiStart > 0) {
			host.chatContainer.insertChild(
				0,
				new ThemedText(() => theme.fg("dim", "↑ scroll for earlier messages"), 1, 0),
			);
			host.chatContainer.insertChild(1, new Spacer(1));
			hintCount = 2;
		}

		const terminalWidth = Math.max(1, host.ui.terminal.columns);
		const contentWidth = sv?.getContentWidth(terminalWidth) ?? terminalWidth;
		let prefixHeight = 0;
		for (let i = 0; i < prefixCount + hintCount; i++) {
			const child = host.chatContainer.children[i];
			if (!child) break;
			prefixHeight += child.render(contentWidth).length;
		}

		// contentHeightField only updates in updateLayout; bump it before scrollTo
		// so the anchor is not clamped to the pre-prepend maxScrollTop.
		if (sv) {
			sv.updateLayout(
				sv.contentHeight + prefixHeight,
				sv.viewportHeight,
				() => host.ui.requestRender(),
			);
			sv.scrollTo(prevScrollTop + prefixHeight, { disableFollow: true });
		}
		host.ui.requestRender();
	} finally {
		host.contextUiLoadingOlder = false;
	}
}

export function addCacheWarmingUsage(host: InteractiveHost, entry: UsageEntry): void {
	if (!host.settingsManager.getShowCacheMissNotices()) return;
	host.chatContainer.addChild(new Spacer(1));
	const usage = formatCacheWarmingUsage(entry);
	host.chatContainer.addChild(new ThemedText(() => theme.fg("dim", usage), 1, 0));
}

/**
 * Render billing usage for a compaction or branch summary. The notice is derived
 * from persisted summary usage and is not stored as a separate session entry.
 */
export function addCompactionCostNotice(host: InteractiveHost, notice: CompactionCostNotice): void {
	if (!host.settingsManager.getShowCacheMissNotices()) return;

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

export function maybeShowThinkingDropNotice(host: InteractiveHost, message: AssistantMessage): void {
	if (!host.settingsManager.getShowCacheMissNotices()) return;

	const droppedCount = countDroppedThinkingBlocks(message);
	if (droppedCount === 0) return;

	let previousDroppedCount = 0;
	// message_end reaches the UI before the current message is persisted,
	// so the branch's last assistant message is the previous response.
	const branch = host.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "message" && entry.message.role === "assistant") {
			previousDroppedCount = countDroppedThinkingBlocks(entry.message);
			break;
		}
	}
	if (droppedCount <= previousDroppedCount) return;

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
export function maybeShowCacheMissNotice(host: InteractiveHost, message: AssistantMessage): void {
	if (!host.settingsManager.getShowCacheMissNotices()) return;

	// Entries don't contain `message` yet: message_end fires before persistence.
	const miss = detectCacheMiss(host.sessionManager.getEntries(), message, host.session.modelRuntime);
	if (miss) addCacheMissNotice(host, miss);
}

export function addCacheMissNotice(host: InteractiveHost, miss: CacheMiss): void {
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

export function renderInitialMessages(host: InteractiveHost): void {
	host.contextUiEntries = host.sessionManager.buildContextEntries();
	host.contextUiStart = Math.max(
		0,
		host.contextUiEntries.length - 48,
	);
	mountContextUiWindow(host, {
		updateFooter: true,
		populateHistory: true,
	});
	renderProjectTrustWarningIfNeeded(host);

	// Show compaction info if session was compacted (type check works on cold stubs).
	let compactionCount = 0;
	for (const entry of host.sessionManager.getEntries()) {
		if (entry.type === "compaction") compactionCount++;
	}
	if (compactionCount > 0) {
		const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
		uiHelpers.showStatus(host, `Session compacted ${times}`);
	}
}

export function renderProjectTrustWarningIfNeeded(host: InteractiveHost): void {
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

export async function getUserInput(host: InteractiveHost): Promise<string> {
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

export function rebuildChatFromMessages(host: InteractiveHost): void {
	host.chatContainer.clear();
	host.contextUiEntries = host.sessionManager.buildContextEntries();
	host.contextUiStart = Math.max(
		0,
		host.contextUiEntries.length - 48,
	);
	mountContextUiWindow(host);
}

// =========================================================================
// Key handlers
// =========================================================================

export function handleCtrlC(host: InteractiveHost): void {
	const now = Date.now();
	if (now - host.lastSigintTime < 500) {
		void shutdown(host);
	} else {
		uiHelpers.clearEditor(host);
		host.lastSigintTime = now;
	}
}

export function handleCtrlD(host: InteractiveHost): void {
	// Only called when editor is empty (enforced by CustomEditor)
	void shutdown(host);
}

/**
 * Gracefully shutdown the agent.
 * Stops the TUI before emitting shutdown events so extension UI cleanup cannot
 * repaint the final frame while the process is exiting.
 */
export async function shutdown(host: InteractiveHost, options?: { fromSignal?: boolean }): Promise<void> {
	if (host.isShuttingDown) return;
	host.isShuttingDown = true;
	// Keep signal handlers registered until terminal cleanup has completed.
	// `signal-exit` checks the listener list during the same SIGTERM/SIGHUP
	// dispatch and re-sends the signal if only its own listeners remain.

	if (options?.fromSignal) {
		// Signal-triggered shutdown (SIGTERM/SIGHUP). Emit extension cleanup
		// (session_shutdown) BEFORE touching the terminal. Extension teardown
		// such as removing sockets does not write to the tty, so it must not be
		// skipped if a later terminal-restore write fails on a dead or stalled
		// terminal. If the terminal is gone, the restore writes below emit EIO,
		// which the stdout/stderr error handler turns into emergencyTerminalExit;
		// the render loop is already idle, so host cannot hot-spin (see #4144).
		await host.runtimeHost.dispose();
		host.themeController.disableAutoSync();
		await host.ui.terminal.drainInput(1000);
		stop(host);
		process.exit(0);
	}

	// Interactive quit (Ctrl+D, Ctrl+C, /quit, extension shutdown()). Stop the
	// TUI before emitting shutdown events so extension UI cleanup cannot repaint
	// the final frame while the process is exiting.
	// Drain any in-flight Kitty key release events before stopping.
	// This prevents escape sequences from leaking to the parent shell over slow SSH.
	host.themeController.disableAutoSync();
	await host.ui.terminal.drainInput(1000);

	stop(host);
	await host.runtimeHost.dispose();

	const resumeCommand = formatResumeCommand(host.sessionManager);
	if (resumeCommand) {
		process.stdout.write(`${chalk.dim("To resume host session:")} ${resumeCommand}\n`);
	}

	process.exit(0);
}

export function emergencyTerminalExit(host: InteractiveHost): never {
	host.isShuttingDown = true;
	unregisterSignalHandlers(host);
	killTrackedDetachedChildren();
	// The terminal is gone. Do not run normal shutdown because TUI and
	// extension cleanup can write restore sequences and re-trigger EIO.
	process.exit(129);
}

/**
 * Last-resort handler for uncaught exceptions. The TUI puts stdin into raw
 * mode and hides the cursor; without host handler, an uncaught throw from
 * anywhere (e.g. an extension's async `ChildProcess.on("exit")` callback)
 * tears down the process while leaving the terminal in raw mode with no
 * cursor, requiring `stty sane && reset` to recover.
 *
 * Unlike emergencyTerminalExit, the terminal is still alive here, so we
 * call ui.stop() to restore cooked mode, the cursor, and disable bracketed
 * paste / Kitty / modifyOtherKeys sequences.
 */
export function uncaughtCrash(host: InteractiveHost, error: Error): never {
	// A dead terminal is not a pi crash. Do not try to restore it or record it.
	if (isDeadTerminalError(error)) {
		emergencyTerminalExit(host);
	}
	if (host.isShuttingDown) {
		process.exit(1);
	}
	host.isShuttingDown = true;
	try {
		unregisterSignalHandlers(host);
	} catch {}
	try {
		killTrackedDetachedChildren();
	} catch {}
	try {
		host.ui.stop();
	} catch {}
	console.error(`${APP_NAME} exiting due to uncaughtException:`);
	console.error(error);
	const extensionHint = getCrashExtensionHint(host, error);
	if (extensionHint) console.error(`\n${extensionHint}`);
	recordCrash(host, "uncaught_exception", error);
	process.exit(1);
}

/**
 * Check if shutdown was requested and perform shutdown if so.
 */
export async function checkShutdownRequested(host: InteractiveHost): Promise<void> {
	if (!host.shutdownRequested) return;
	await shutdown(host);
}

export function registerSignalHandlers(host: InteractiveHost): void {
	unregisterSignalHandlers(host);

	const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];

	for (const signal of signals) {
		const handler = () => {
			// SIGHUP no longer hard-exits: graceful shutdown emits session_shutdown
			// first, then attempts terminal restore. A genuinely dead terminal
			// surfaces as an EIO on the restore writes, which the stdout/stderr
			// error handler converts into emergencyTerminalExit (see #4144, #5080).
			killTrackedDetachedChildren();
			void shutdown(host, { fromSignal: true });
		};
		process.prependListener(signal, handler);
		host.signalCleanupHandlers.push(() => process.off(signal, handler));
	}

	const terminalErrorHandler = (error: Error) => {
		if (isDeadTerminalError(error)) {
			emergencyTerminalExit(host);
		}
		throw error;
	};
	// stdin needs the handler too: once the terminal is gone, reads and setRawMode
	// fail with EIO (orphaned background process group) or ENOTTY (revoked tty).
	// Node emits these as stream errors, which are uncaught without a listener.
	for (const stream of [process.stdin, process.stdout, process.stderr]) {
		stream.on("error", terminalErrorHandler);
		host.signalCleanupHandlers.push(() => stream.off("error", terminalErrorHandler));
	}

	// Restore the terminal before the process dies on any uncaught throw.
	// Without host, an unhandled exception from extension code (or anywhere
	// in pi) leaves the terminal in raw mode with no cursor.
	const uncaughtExceptionHandler = (error: Error) => uncaughtCrash(host, error);
	process.prependListener("uncaughtException", uncaughtExceptionHandler);
	host.signalCleanupHandlers.push(() => process.off("uncaughtException", uncaughtExceptionHandler));
}

export function unregisterSignalHandlers(host: InteractiveHost): void {
	for (const cleanup of host.signalCleanupHandlers) {
		cleanup();
	}
	host.signalCleanupHandlers = [];
}

export function handleCtrlZ(host: InteractiveHost): void {
	// Keep the event loop alive while suspended. Without host, stopping the TUI
	// can leave Node with no ref'ed handles, causing the process to exit on fg
	// before the SIGCONT handler gets a chance to restore the terminal.
	const suspendKeepAlive = setInterval(() => {}, 2 ** 30);

	// Ignore SIGINT while suspended so Ctrl+C in the terminal does not
	// kill the backgrounded process. The handler is removed on resume.
	const ignoreSigint = () => {};
	process.on("SIGINT", ignoreSigint);

	// Set up handler to restore TUI when resumed
	process.once("SIGCONT", () => {
		clearInterval(suspendKeepAlive);
		process.removeListener("SIGINT", ignoreSigint);
		host.ui.start();
		host.ui.requestRender(true);
	});

	try {
		// Stop the TUI (restore terminal to normal mode)
		host.ui.stop();

		// Send SIGTSTP to process group (pid=0 means all processes in group)
		process.kill(0, "SIGTSTP");
	} catch (error) {
		clearInterval(suspendKeepAlive);
		process.removeListener("SIGINT", ignoreSigint);
		throw error;
	}
}

export async function handleFollowUp(host: InteractiveHost): Promise<void> {
	const text = (host.editor.getExpandedText?.() ?? host.editor.getText()).trim();
	if (!text) return;

	// Queue input during compaction (extension commands execute immediately)
	if (host.session.isCompacting) {
		if (uiHelpers.isExtensionCommand(host, text)) {
			host.editor.addToHistory?.(text);
			host.editor.setText("");
			await host.session.prompt(text);
		} else {
			uiHelpers.queueCompactionMessage(host, text, "followUp");
		}
		return;
	}

	// Alt+Enter queues a follow-up message (waits until agent finishes)
	// This handles extension commands (execute immediately), prompt template expansion, and queueing
	if (host.session.isStreaming) {
		host.editor.addToHistory?.(text);
		host.editor.setText("");
		await host.session.prompt(text, { streamingBehavior: "followUp" });
		uiHelpers.updatePendingMessagesDisplay(host);
		host.ui.requestRender();
	}
	// If not streaming, Alt+Enter acts like regular Enter (trigger onSubmit)
	else if (host.editor.onSubmit) {
		host.editor.setText("");
		host.editor.onSubmit(text);
	}
}

export function handleDequeue(host: InteractiveHost): void {
	const restored = uiHelpers.restoreQueuedMessagesToEditor(host);
	if (restored === 0) {
		uiHelpers.showStatus(host, "No queued messages to restore");
	} else {
		uiHelpers.showStatus(host, `Restored ${restored} queued message${restored > 1 ? "s" : ""} to editor`);
	}
}

export function updateEditorBorderColor(host: InteractiveHost): void {
	if (host.isBashMode) {
		host.editor.borderColor = theme.getBashModeBorderColor();
	} else {
		const level = host.session.thinkingLevel || "off";
		host.editor.borderColor = theme.getThinkingBorderColor(level);
	}
	host.activeStatusIndicator?.invalidate();
	host.ui.requestRender();
}

export function cycleThinkingLevel(host: InteractiveHost): void {
	const newLevel = host.session.cycleThinkingLevel();
	if (newLevel === undefined) {
		uiHelpers.showStatus(host, "Current model does not support thinking");
	} else {
		invalidateActiveFooter(host);
		updateEditorBorderColor(host);
		uiHelpers.showStatus(host, `Thinking level: ${newLevel}`);
	}
}

export async function cycleModel(host: InteractiveHost, direction: "forward" | "backward"): Promise<void> {
	try {
		const result = await host.session.cycleModel(direction);
		if (result === undefined) {
			const msg = host.session.scopedModels.length > 0 ? "Only one model in scope" : "Only one model available";
			uiHelpers.showStatus(host, msg);
		} else {
			invalidateActiveFooter(host);
			updateEditorBorderColor(host);
			const thinkingStr =
				result.model.reasoning && result.thinkingLevel !== "off" ? ` (thinking: ${result.thinkingLevel})` : "";
			uiHelpers.showStatus(host, `Switched to ${result.model.name || result.model.id}${thinkingStr}`);
			void maybeWarnAboutAnthropicSubscriptionAuth(host, result.model);
		}
	} catch (error) {
		uiHelpers.showError(host, error instanceof Error ? error.message : String(error));
	}
}

export function toggleToolOutputExpansion(host: InteractiveHost): void {
	setToolsExpanded(host, !host.toolOutputExpanded);
}

export function setToolsExpanded(host: InteractiveHost, expanded: boolean): void {
	if (expanded === host.toolOutputExpanded) return;

	host.toolOutputExpanded = expanded;
	const activeHeader = host.customHeader ?? host.builtInHeader;
	if (isExpandable(activeHeader)) {
		activeHeader.setExpanded(expanded);
	}
	for (const container of [host.loadedResourcesContainer, host.chatContainer]) {
		for (const child of container.children) {
			if (isExpandable(child)) {
				child.setExpanded(expanded);
			}
		}
	}
	uiHelpers.showStatus(host, `Tool output: ${expanded ? "expanded" : "collapsed"}`);
}

/** Update rendered assistant messages without rebuilding live tool components. */
export function updateThinkingBlockVisibility(host: InteractiveHost): void {
	for (const child of host.chatContainer.children) {
		if (child instanceof AssistantMessageComponent) {
			child.setHideThinkingBlock(host.hideThinkingBlock);
		}
	}
	host.ui.requestRender();
}

export function toggleThinkingBlockVisibility(host: InteractiveHost): void {
	host.hideThinkingBlock = !host.hideThinkingBlock;
	host.settingsManager.setHideThinkingBlock(host.hideThinkingBlock);
	updateThinkingBlockVisibility(host);
	uiHelpers.showStatus(host, `Thinking blocks: ${host.hideThinkingBlock ? "hidden" : "visible"}`);
}

export async function handleOpenExternalEditor(host: InteractiveHost): Promise<void> {
	const editorCmd = host.settingsManager.getExternalEditorCommand();
	const content = host.editor.getExpandedText?.() ?? host.editor.getText();
	host.ui.stop();
	try {
		const result = await editInExternalEditor({
			command: editorCmd,
			content,
		});
		if (result.status === "complete") {
			host.editor.setText(result.content);
		}
	} finally {
		host.ui.start();
		host.ui.requestRender(true);
	}
}


// Selectors
// =========================================================================

/** Drop every editor-slot dialog (built-in or extension) without restoring the stack. */
export function clearEditorSlotDialogs(host: InteractiveHost): void {
	if (host.extensionDialogs.length === 0) return;
	for (const dialog of host.extensionDialogs) {
		dialog.dispose?.();
		dialog.component.dispose?.();
	}
	host.extensionDialogs = [];
	host.programStatus.setBlocked("extension-dialog", undefined);
}

/**
 * Shows a selector in the same editor-slot stack as extension dialogs.
 * Built-in resume/config/settings and extension UI share one mount/focus/dirty path.
 */
export function showSelector(host: InteractiveHost, 
	create: (done: () => void) => { component: Component; focus: Component; dispose?: () => void },
): void {
	let component: ExtensionDialogComponent | undefined;
	const done = () => {
		if (!component) return;
		const closing = component;
		component = undefined;
		removeExtensionDialog(host, closing);
	};
	const created = create(done);
	component = created.component;
	pushExtensionDialog(host, created.component, undefined, created.focus, created.dispose);
}

export function showSettingsSelector(host: InteractiveHost): void {
	showSelector(host, (done) => {
		let selector: SettingsSelectorComponent | undefined;
		const defaultProvider = host.settingsManager.getDefaultProvider();
		const defaultModelId = host.settingsManager.getDefaultModel();
		const defaultModel = defaultProvider && defaultModelId ? `${defaultProvider}/${defaultModelId}` : "not set";
		selector = new SettingsSelectorComponent(
			{
				autoCompact: host.session.autoCompactionEnabled,
				defaultModel,
				currentModel: host.session.model,
				availableDefaultModels: host.session.modelRuntime.getAvailableSnapshot(),
				showImages: host.settingsManager.getShowImages(),
				imageWidthCells: host.settingsManager.getImageWidthCells(),
				autoResizeImages: host.settingsManager.getImageAutoResize(),
				blockImages: host.settingsManager.getBlockImages(),
				enableSkillCommands: host.settingsManager.getEnableSkillCommands(),
				steeringMode: host.session.steeringMode,
				followUpMode: host.session.followUpMode,
				transport: host.settingsManager.getTransport(),
				httpIdleTimeoutMs: host.settingsManager.getHttpIdleTimeoutMs(),
				cacheWarmingMode: host.settingsManager.getCacheWarmingMode(),
				thinkingLevel: host.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
				availableThinkingLevels: [...THINKING_LEVEL_OPTIONS],
				modelThinkingLevels: host.settingsManager.getAllModelThinkingLevels(),
				currentTheme: host.themeController.getThemeSelection() || SYSTEM_THEME_NAME,
				terminalTheme: host.themeController.getTerminalTheme(),
				availableThemes: getAvailableThemes(),
				hideThinkingBlock: host.hideThinkingBlock,
				mermaidRenderingMode: host.settingsManager.getMermaidRenderingMode(),
				doubleEscapeAction: host.settingsManager.getDoubleEscapeAction(),
				treeFilterMode: host.settingsManager.getTreeFilterMode(),
				showHardwareCursor: host.settingsManager.getShowHardwareCursor(),
				showCacheMissNotices: host.settingsManager.getShowCacheMissNotices(),
				defaultProjectTrust: host.settingsManager.getDefaultProjectTrust(),
				editorPaddingX: host.settingsManager.getEditorPaddingX(),
				outputPad: host.settingsManager.getOutputPad(),
				autocompleteMaxVisible: host.settingsManager.getAutocompleteMaxVisible(),
				quietStartup: host.settingsManager.getQuietStartup(),
				clearOnShrink: host.settingsManager.getClearOnShrink(),
				showTerminalProgress: host.settingsManager.getShowTerminalProgress(),
				tuiMode: host.ui.mode,
				fullscreenExitOutput: host.settingsManager.getFullscreenExitOutput(),
				fullscreenScrollbar: host.settingsManager.getFullscreenScrollbar(),
				fullscreenCopyOnSelect: host.settingsManager.getFullscreenCopyOnSelect(),
				fullscreenWheelScrollLines: host.settingsManager.getFullscreenWheelScrollLines(),
				warnings: host.settingsManager.getWarnings(),
			},
			{
				onAutoCompactChange: (enabled) => {
					host.session.setAutoCompactionEnabled(enabled);
					host.footer.setAutoCompactEnabled(enabled);
				},
				onShowImagesChange: (enabled) => {
					host.settingsManager.setShowImages(enabled);
					for (const child of host.chatContainer.children) {
						if (child instanceof ToolExecutionComponent) {
							child.setShowImages(enabled);
						}
					}
				},
				onImageWidthCellsChange: (width) => {
					host.settingsManager.setImageWidthCells(width);
					for (const child of host.chatContainer.children) {
						if (child instanceof ToolExecutionComponent) {
							child.setImageWidthCells(width);
						}
					}
				},
				onAutoResizeImagesChange: (enabled) => {
					host.settingsManager.setImageAutoResize(enabled);
				},
				onBlockImagesChange: (blocked) => {
					host.settingsManager.setBlockImages(blocked);
				},
				onEnableSkillCommandsChange: (enabled) => {
					host.settingsManager.setEnableSkillCommands(enabled);
					host.setupAutocompleteProvider();
				},
				onSteeringModeChange: (mode) => {
					host.session.setSteeringMode(mode);
				},
				onFollowUpModeChange: (mode) => {
					host.session.setFollowUpMode(mode);
				},
				onTransportChange: (transport) => {
					host.settingsManager.setTransport(transport);
					host.session.agent.transport = transport;
				},
				onHttpIdleTimeoutMsChange: (timeoutMs) => {
					host.settingsManager.setHttpIdleTimeoutMs(timeoutMs);
					configureHttpDispatcher(timeoutMs);
					uiHelpers.showStatus(host, `HTTP idle timeout: ${formatHttpIdleTimeoutMs(timeoutMs)}`);
				},
				onCacheWarmingModeChange: (mode) => {
					host.session.setCacheWarmingMode(mode);
					uiHelpers.showStatus(host, `Cache warming: ${mode}`);
				},
				onModelThinkingLevelChange: (provider, modelId, level) => {
					host.settingsManager.setModelThinkingLevel(provider, modelId, level);
					// If the override is for the current model, apply it to the session too
					const current = host.session.model;
					if (current && current.provider === provider && current.id === modelId) {
						host.session.setThinkingLevel(level);
						invalidateActiveFooter(host);
						updateEditorBorderColor(host);
					}
				},
				onModelThinkingLevelRemove: (provider, modelId) => {
					host.settingsManager.removeModelThinkingLevel(provider, modelId);
					// If the override was for the current model, revert to global default
					const current = host.session.model;
					if (current && current.provider === provider && current.id === modelId) {
						const globalDefault = host.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
						host.session.setThinkingLevel(globalDefault);
						invalidateActiveFooter(host);
						updateEditorBorderColor(host);
					}
				},
				onThemeChange: (themeSetting) => {
					host.settingsManager.setTheme(themeSetting);
					host.themeController.setThemeSetting(themeSetting);
				},
				onThemePreview: (themeName) => host.themeController.preview(themeName),
				onHideThinkingBlockChange: (hidden) => {
					host.hideThinkingBlock = hidden;
					host.settingsManager.setHideThinkingBlock(hidden);
					updateThinkingBlockVisibility(host);
				},
				onMermaidRenderingModeChange: (mode) => {
					host.settingsManager.setMermaidRenderingMode(mode);
					host.ui.invalidate();
				},
				onShowCacheMissNoticesChange: (shown) => {
					host.settingsManager.setShowCacheMissNotices(shown);
					rebuildChatFromMessages(host);
				},
				onQuietStartupChange: (quiet) => {
					host.settingsManager.setQuietStartup(quiet);
				},
				onDefaultProjectTrustChange: (defaultProjectTrust) => {
					host.settingsManager.setDefaultProjectTrust(defaultProjectTrust);
				},
				onDoubleEscapeActionChange: (action) => {
					host.settingsManager.setDoubleEscapeAction(action);
				},
				onTreeFilterModeChange: (mode) => {
					host.settingsManager.setTreeFilterMode(mode);
				},
				onShowHardwareCursorChange: (enabled) => {
					host.settingsManager.setShowHardwareCursor(enabled);
					host.ui.setShowHardwareCursor(enabled);
				},
				onEditorPaddingXChange: (padding) => {
					host.settingsManager.setEditorPaddingX(padding);
					host.defaultEditor.setPaddingX(padding);
					if (host.editor !== host.defaultEditor && host.editor.setPaddingX !== undefined) {
						host.editor.setPaddingX(padding);
					}
				},
				onOutputPadChange: (padding) => {
					host.settingsManager.setOutputPad(padding);
					host.outputPad = padding;
					for (const container of [host.chatContainer, host.pendingMessagesContainer]) {
						for (const child of container.children) {
							if ("setOutputPad" in child && typeof child.setOutputPad === "function") {
								child.setOutputPad(padding);
							}
						}
					}
					host.ui.requestRender();
				},
				onAutocompleteMaxVisibleChange: (maxVisible) => {
					host.settingsManager.setAutocompleteMaxVisible(maxVisible);
					host.defaultEditor.setAutocompleteMaxVisible(maxVisible);
					if (host.editor !== host.defaultEditor && host.editor.setAutocompleteMaxVisible !== undefined) {
						host.editor.setAutocompleteMaxVisible(maxVisible);
					}
				},
				onClearOnShrinkChange: (enabled) => {
					host.settingsManager.setClearOnShrink(enabled);
					host.ui.setClearOnShrink(enabled);
					if (!enabled && !host.activeStatusIndicator) {
						host.statusContainer.clear();
					}
				},
				onShowTerminalProgressChange: (enabled) => {
					host.settingsManager.setShowTerminalProgress(enabled);
				},
				onTuiModeChange: (mode) => {
					if (!host.switchTuiMode(mode)) {
						selector?.getSettingsList().updateValue("tui-mode", host.ui.mode);
						uiHelpers.showStatus(host, "Close active overlays before changing TUI mode");
						return;
					}
					host.settingsManager.setTuiMode(mode);
					if (!host.activeStatusIndicator) host.statusContainer.clear();
					uiHelpers.showStatus(host, `TUI mode: ${mode}`);
				},
				onFullscreenExitOutputChange: (output) => {
					host.settingsManager.setFullscreenExitOutput(output);
				},
				onFullscreenScrollbarChange: (mode) => {
					host.settingsManager.setFullscreenScrollbar(mode);
					applyFullscreenScrollbarSetting(host);
				},
				onFullscreenCopyOnSelectChange: (enabled) => {
					host.settingsManager.setFullscreenCopyOnSelect(enabled);
					if (host.renderer instanceof TuiAltScreen) host.renderer.setCopyOnSelect(enabled);
				},
				onFullscreenWheelScrollLinesChange: (lines) => {
					host.settingsManager.setFullscreenWheelScrollLines(lines);
					if (host.renderer instanceof TuiAltScreen) host.renderer.setWheelScrollLines(lines);
				},
				onWarningsChange: (warnings) => {
					host.settingsManager.setWarnings(warnings);
				},
				onCancel: () => {
					done();
					host.ui.requestRender();
				},
			},
		);
		return { component: selector, focus: selector.getSettingsList() };
	});
}

export function handleThinkingCommand(host: InteractiveHost, searchTerm?: string): void {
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

export function selectThinkingLevel(host: InteractiveHost, level: ThinkingLevel, persist: boolean): void {
	try {
		host.session.setThinkingLevel(level, { persist });
		invalidateActiveFooter(host);
		updateEditorBorderColor(host);
		uiHelpers.showStatus(host, persist ? `Default thinking level: ${level}` : `Thinking level: ${level}`);
	} catch (error) {
		uiHelpers.showError(host, error instanceof Error ? error.message : String(error));
	}
}

export function showThinkingSelector(host: InteractiveHost): void {
	showSelector(host, (done) => {
		const selectLevel = (level: ThinkingLevel, persist: boolean) => {
			selectThinkingLevel(host, level, persist);
			done();
		};
		const selector = new ThinkingSelectorComponent(
			host.session.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
			host.session.getAvailableThinkingLevels(),
			(level) => selectLevel(level, false),
			() => {
				done();
				host.ui.requestRender();
			},
			(level) => selectLevel(level, true),
			host.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
		);
		return { component: selector, focus: selector };
	});
}

export async function handleModelCommand(host: InteractiveHost, searchTerm?: string): Promise<void> {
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

export async function findExactModelMatch(host: InteractiveHost, searchTerm: string): Promise<Model<any> | undefined> {
	const cachedModels =
		host.session.scopedModels.length > 0
			? host.session.scopedModels.map((scoped) => scoped.model)
			: [...host.session.modelRuntime.getAvailableSnapshot()];
	const cachedMatch = findExactModelReferenceMatch(searchTerm, cachedModels);
	if (cachedMatch || host.session.scopedModels.length > 0) return cachedMatch;

	uiHelpers.showStatus(host, "Refreshing model catalogs…");
	const controller = new AbortController();
	let timedOut = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, 15_000);
	try {
		const result = await refreshModelCatalogs(host.session.modelRuntime, controller.signal);
		if (result.aborted && timedOut) {
			uiHelpers.showWarning(host, "Model refresh timed out; searching cached models.");
		} else if (result.errors.size > 0) {
			uiHelpers.showWarning(host, `Could not refresh ${[...result.errors.keys()].join(", ")}; searching cached models.`);
		}
	} catch (error) {
		uiHelpers.showWarning(host, 
			timedOut
				? "Model refresh timed out; searching cached models."
				: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		clearTimeout(timeout);
	}
	return findExactModelReferenceMatch(searchTerm, [...host.session.modelRuntime.getAvailableSnapshot()]);
}

/** Update the footer's available provider count from the current snapshot without refreshing catalogs. */
export function updateAvailableProviderCount(host: InteractiveHost): void {
	const models =
		host.session.scopedModels.length > 0
			? host.session.scopedModels.map((scoped) => scoped.model)
			: host.session.modelRuntime.getAvailableSnapshot();
	const uniqueProviders = new Set(models.map((model) => model.provider));
	host.footerDataProvider.setAvailableProviderCount(uniqueProviders.size);
	invalidateActiveFooter(host);
}

export async function maybeWarnAboutAnthropicSubscriptionAuth(host: InteractiveHost, 
	model: Model<any> | undefined = host.session.model,
): Promise<void> {
	if (host.settingsManager.getWarnings().anthropicExtraUsage === false) {
		return;
	}
	if (host.anthropicSubscriptionWarningShown) {
		return;
	}
	if (!model || model.provider !== "anthropic") {
		return;
	}

	try {
		if ((await host.session.modelRuntime.checkAuth("anthropic"))?.type === "oauth") {
			host.anthropicSubscriptionWarningShown = true;
			uiHelpers.showWarning(host, ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
			return;
		}
		const apiKey = (await host.session.modelRuntime.getAuth(model.provider))?.auth.apiKey;
		if (!isAnthropicSubscriptionAuthKey(apiKey)) {
			return;
		}
		host.anthropicSubscriptionWarningShown = true;
		uiHelpers.showWarning(host, ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
	} catch {
		// Ignore auth lookup failures for warning-only checks.
	}
}

export function maybeSaveImplicitProjectTrustAfterReload(host: InteractiveHost): boolean {
	const cwd = host.sessionManager.getCwd();
	if (host.autoTrustOnReloadCwd !== cwd) {
		return false;
	}
	if (!host.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(cwd)) {
		return false;
	}

	const trustStore = new ProjectTrustStore(host.runtimeHost.services.agentDir);
	try {
		if (trustStore.get(cwd) !== null) {
			host.autoTrustOnReloadCwd = undefined;
			return false;
		}
		trustStore.set(cwd, true);
		host.autoTrustOnReloadCwd = undefined;
		return true;
	} catch (error) {
		uiHelpers.showWarning(host, 
			`Could not save project trust after reload: ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}

export function showTrustSelector(host: InteractiveHost): void {
	const cwd = host.sessionManager.getCwd();
	const trustStore = new ProjectTrustStore(host.runtimeHost.services.agentDir);
	const savedDecision = trustStore.getEntry(cwd);
	showSelector(host, (done) => {
		const selector = new TrustSelectorComponent({
			cwd,
			savedDecision,
			projectTrusted: host.settingsManager.isProjectTrusted(),
			onSelect: (selection) => {
				trustStore.setMany(selection.updates);
				done();
				uiHelpers.showStatus(host, 
					`Saved trust decision: ${selection.trusted ? "trusted" : "untrusted"}. Restart ${APP_NAME} for host to take effect.`,
				);
			},
			onCancel: () => {
				done();
				host.ui.requestRender();
			},
		});
		return { component: selector, focus: selector };
	});
}

export function showModelSelector(host: InteractiveHost, initialSearchInput?: string): void {
	showSelector(host, (done) => {
		const selectModel = async (model: Model<any>, persist: boolean) => {
			try {
				await host.session.setModel(model, { persist });
				updateAvailableProviderCount(host);
				invalidateActiveFooter(host);
				updateEditorBorderColor(host);
				done();
				uiHelpers.showStatus(host, persist ? `Default model: ${model.provider}/${model.id}` : `Model: ${model.id}`);
				void maybeWarnAboutAnthropicSubscriptionAuth(host, model);
			} catch (error) {
				done();
				uiHelpers.showError(host, error instanceof Error ? error.message : String(error));
			}
		};
		const defaultProvider = host.settingsManager.getDefaultProvider();
		const defaultModel = host.settingsManager.getDefaultModel();
		const selector = new ModelSelectorComponent(
			host.ui,
			host.session.model,
			host.session.modelRuntime,
			host.session.scopedModels,
			(model) => selectModel(model, false),
			() => {
				done();
				host.ui.requestRender();
			},
			initialSearchInput,
			(model) => selectModel(model, true),
			defaultProvider && defaultModel ? { provider: defaultProvider, id: defaultModel } : undefined,
		);
		return { component: selector, focus: selector, dispose: () => selector.dispose() };
	});
}

export function showModelsSelector(host: InteractiveHost): void {
	let availableModels = [...host.session.modelRuntime.getAvailableSnapshot()];
	let availableModelIds = new Set(availableModels.map((model) => `${model.provider}/${model.id}`));
	const configuredPatterns = host.settingsManager.getEnabledModels();
	const sessionScopedModels = host.session.scopedModels;
	const configuredEnabledIds = (models: readonly Model<any>[]): string[] | null => {
		if (!configuredPatterns?.length) return null;
		const resolved = resolveModelScopeFromModels(configuredPatterns, models);
		const ids = resolved.scopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`);
		for (const diagnostic of resolved.diagnostics) {
			if (diagnostic.code === "no-match" && !ids.includes(diagnostic.pattern)) ids.push(diagnostic.pattern);
		}
		return ids;
	};

	let currentEnabledIds =
		sessionScopedModels.length > 0
			? sessionScopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`)
			: configuredEnabledIds(availableModels);
	let selectionChanged = false;

	const updateSessionModels = (enabledIds: string[] | null): void => {
		currentEnabledIds = enabledIds === null ? null : [...enabledIds];
		const hasEnabledAvailableModel = enabledIds?.some((id) => availableModelIds.has(id)) ?? false;
		const allAvailableModelsEnabled =
			enabledIds !== null && [...availableModelIds].every((id) => enabledIds.includes(id));
		if (enabledIds && hasEnabledAvailableModel && !allAvailableModelsEnabled) {
			const newScopedModels = resolveModelScopeFromModels(enabledIds, availableModels).scopedModels;
			host.session.setScopedModels(
				newScopedModels.map((scoped) => ({
					model: scoped.model,
					thinkingLevel: scoped.thinkingLevel,
				})),
			);
		} else {
			host.session.setScopedModels([]);
		}
		updateAvailableProviderCount(host);
		host.ui.requestRender();
	};

	showSelector(host, (done) => {
		let disposed = false;
		let timedOut = false;
		const controller = new AbortController();
		const timeout = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, 15_000);
		const selector = new ScopedModelsSelectorComponent(
			{
				allModels: availableModels,
				enabledModelIds: currentEnabledIds,
				refreshStatus: "Refreshing model catalogs…",
			},
			{
				onChange: (enabledIds) => {
					selectionChanged = true;
					updateSessionModels(enabledIds);
				},
				onPersist: (enabledIds) => {
					const allEnabled =
						enabledIds !== null &&
						enabledIds.length === availableModels.length &&
						enabledIds.every((id) => availableModelIds.has(id));
					const newPatterns = enabledIds === null || allEnabled ? undefined : enabledIds;
					host.settingsManager.setEnabledModels(newPatterns ? [...newPatterns] : undefined);
					uiHelpers.showStatus(host, "Model selection saved to settings");
				},
				onCancel: () => {
					done();
					host.ui.requestRender();
				},
			},
		);
		void refreshModelCatalogs(host.session.modelRuntime, controller.signal)
			.then((result) => {
				if (disposed) return;
				availableModels = [...host.session.modelRuntime.getAvailableSnapshot()];
				availableModelIds = new Set(availableModels.map((model) => `${model.provider}/${model.id}`));
				if (!selectionChanged && sessionScopedModels.length === 0) {
					currentEnabledIds = configuredEnabledIds(availableModels);
					selector.updateModels(availableModels, currentEnabledIds);
				} else {
					selector.updateModels(availableModels);
				}
				if (currentEnabledIds !== null) updateSessionModels(currentEnabledIds);
				if (result.aborted && timedOut) {
					selector.setRefreshStatus("Model refresh timed out; showing cached models.", "warning");
				} else if (result.errors.size > 0) {
					selector.setRefreshStatus(
						`Could not refresh ${[...result.errors.keys()].join(", ")}; showing cached models.`,
						"warning",
					);
				} else {
					selector.setRefreshStatus("Model catalogs refreshed.", "success");
				}
				host.ui.requestRender();
			})
			.catch((error: unknown) => {
				if (disposed) return;
				selector.setRefreshStatus(
					timedOut
						? "Model refresh timed out; showing cached models."
						: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
				host.ui.requestRender();
			})
			.finally(() => clearTimeout(timeout));
		return {
			component: selector,
			focus: selector,
			dispose: () => {
				disposed = true;
				clearTimeout(timeout);
				controller.abort();
			},
		};
	});
}

export function showUserMessageSelector(host: InteractiveHost): void {
	const userMessages = host.session.getUserMessagesForForking();

	if (userMessages.length === 0) {
		uiHelpers.showStatus(host, "No messages to fork from");
		return;
	}

	const initialSelectedId = userMessages[userMessages.length - 1]?.entryId;

	showSelector(host, (done) => {
		const selector = new UserMessageSelectorComponent(
			userMessages.map((m) => ({ id: m.entryId, text: m.text })),
			async (entryId) => {
				done();
				try {
					const result = await host.runtimeHost.fork(entryId);
					if (result.cancelled) {
						host.ui.requestRender();
						return;
					}

					host.editor.setText(result.selectedText ?? "");
					uiHelpers.showStatus(host, "Forked to new session");
				} catch (error: unknown) {
					uiHelpers.showError(host, error instanceof Error ? error.message : String(error));
				}
			},
			() => {
				done();
				host.ui.requestRender();
			},
			initialSelectedId,
		);
		return { component: selector, focus: selector.getMessageList() };
	});
}

export async function handleCloneCommand(host: InteractiveHost): Promise<void> {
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

export function showTreeSelector(host: InteractiveHost, initialSelectedId?: string): void {
	const tree = host.sessionManager.getTree();
	const realLeafId = host.sessionManager.getLeafId();
	const initialFilterMode = host.settingsManager.getTreeFilterMode();

	if (tree.length === 0) {
		uiHelpers.showStatus(host, "No entries in session");
		return;
	}

	showSelector(host, (done) => {
		const selector = new TreeSelectorComponent(
			tree,
			realLeafId,
			host.ui.terminal.rows,
			async (entryId) => {
				// Selecting the current leaf is a no-op (already there)
				if (entryId === host.sessionManager.getLeafId()) {
					done();
					uiHelpers.showStatus(host, "Already at host point");
					return;
				}

				// Ask about summarization
				done(); // Close selector first

				// Loop until user makes a complete choice or cancels to tree
				let wantsSummary = false;
				let customInstructions: string | undefined;

				// Check if we should skip the prompt (user preference to always default to no summary)
				if (!host.settingsManager.getBranchSummarySkipPrompt()) {
					while (true) {
						const summaryChoice = await showExtensionSelector(host, "Summarize branch?", [
							"No summary",
							"Summarize",
							"Summarize with custom prompt",
						]);

						if (summaryChoice === undefined) {
							// User pressed escape - re-show tree selector with same selection
							showTreeSelector(host, entryId);
							return;
						}

						wantsSummary = summaryChoice !== "No summary";

						if (summaryChoice === "Summarize with custom prompt") {
							customInstructions = await showExtensionEditor(host, "Custom summarization instructions");
							if (customInstructions === undefined) {
								// User cancelled - loop back to summary selector
								continue;
							}
						}

						// User made a complete choice
						break;
					}
				}

				// The user committed to navigating: stop the active response first.
				if (host.session.isStreaming) {
					uiHelpers.restoreQueuedMessagesToEditor(host);
					await host.session.abort();
				}

				// Recheck after the dialogs and streaming abort, before replacing another operation's UI.
				if (host.session.isCompacting) {
					uiHelpers.showError(host, 
						"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
					);
					return;
				}

				// Set up escape handler and status indicator if summarizing
				let showingSummaryIndicator = false;
				const originalOnEscape = host.defaultEditor.onEscape;

				if (wantsSummary) {
					host.defaultEditor.onEscape = () => {
						host.session.abortBranchSummary();
					};
					host.chatContainer.addChild(new Spacer(1));
					showStatusIndicator(host, new BranchSummaryStatusIndicator(host.ui));
					showingSummaryIndicator = true;
					host.ui.requestRender();
				}

				try {
					const result = await host.session.navigateTree(entryId, {
						summarize: wantsSummary,
						customInstructions,
					});

					if (result.aborted) {
						// Summarization aborted - re-show tree selector with same selection
						uiHelpers.showStatus(host, "Branch summarization cancelled");
						showTreeSelector(host, entryId);
						return;
					}
					if (result.cancelled) {
						uiHelpers.showStatus(host, "Navigation cancelled");
						return;
					}

					// Update UI
					host.chatContainer.clear();
					renderInitialMessages(host);
					if (result.editorText && !host.editor.getText().trim()) {
						host.editor.setText(result.editorText);
					}
					uiHelpers.showStatus(host, "Navigated to selected point");
					void uiHelpers.flushCompactionQueue(host, { willRetry: false });
				} catch (error) {
					uiHelpers.showError(host, error instanceof Error ? error.message : String(error));
				} finally {
					if (showingSummaryIndicator) {
						clearStatusIndicator(host, "branchSummary");
					}
					host.defaultEditor.onEscape = originalOnEscape;
				}
			},
			() => {
				done();
				host.ui.requestRender();
			},
			(entryId, label) => {
				host.sessionManager.appendLabelChange(entryId, label);
				host.ui.requestRender();
			},
			initialSelectedId,
			initialFilterMode,
		);
		selector.onCopy = async (text) => {
			if (!text) {
				uiHelpers.showError(host, "Selected entry has no text to copy");
				return;
			}
			try {
				await copyToClipboard(text);
				uiHelpers.showStatus(host, "Copied selected message to clipboard");
			} catch (error) {
				uiHelpers.showError(host, error instanceof Error ? error.message : String(error));
			}
		};
		return { component: selector, focus: selector };
	});
}

export function showSessionSelector(host: InteractiveHost): void {
	showSelector(host, (done) => {
		const selector = new SessionSelectorComponent(
			(onProgress, signal) =>
				SessionManager.list(
					host.sessionManager.getCwd(),
					host.sessionManager.getSessionDir(),
					onProgress,
					signal,
				),
			(onProgress, signal) =>
				host.sessionManager.usesDefaultSessionDir()
					? SessionManager.listAll(onProgress, signal)
					: SessionManager.listAll(host.sessionManager.getSessionDir(), onProgress, signal),
			async (sessionPath) => {
				done();
				await handleResumeSession(host, sessionPath);
			},
			() => {
				done();
				host.ui.requestRender();
			},
			() => {
				void shutdown(host);
			},
			() => host.ui.requestRender(),
			{
				renameSession: async (sessionFilePath: string, nextName: string | undefined) => {
					const next = (nextName ?? "").trim();
					if (!next) return;
					const mgr = SessionManager.open(sessionFilePath);
					mgr.appendSessionInfo(next);
				},
				showRenameHint: true,
				keybindings: host.keybindings,
				// Same contract as settings/messages: focus the interactive list so handleInput
				// lands on SessionList (not the outer shell). Rename temporarily re-focuses the shell
				// and must update the stack entry so showTop restores the rename path.
				setFocus: (component) => setEditorSlotDialogFocus(host, selector, component),
			},

			host.sessionManager.getSessionFile(),
		);
		return { component: selector, focus: selector.getSessionList() };
	});
}

export async function handleResumeSession(host: InteractiveHost, 
	sessionPath: string,
	options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
): Promise<{ cancelled: boolean }> {
	clearStatusIndicator(host);
	try {
		const result = await host.runtimeHost.switchSession(sessionPath, {
			withSession: options?.withSession,
			projectTrustContextFactory: (cwd) => createProjectTrustContext(host, cwd),
		});
		if (result.cancelled) {
			return result;
		}
		uiHelpers.showStatus(host, "Resumed session");
		return result;
	} catch (error: unknown) {
		if (error instanceof MissingSessionCwdError) {
			const selectedCwd = await promptForMissingSessionCwd(host, error);
			if (!selectedCwd) {
				uiHelpers.showStatus(host, "Resume cancelled");
				return { cancelled: true };
			}
			const result = await host.runtimeHost.switchSession(sessionPath, {
				cwdOverride: selectedCwd,
				withSession: options?.withSession,
				projectTrustContextFactory: (cwd) => createProjectTrustContext(host, cwd),
			});
			if (result.cancelled) {
				return result;
			}
			uiHelpers.showStatus(host, "Resumed session in current cwd");
			return result;
		}
		return handleFatalRuntimeError(host, "Failed to resume session", error);
	}
}

export function getLoginProviderOptions(host: InteractiveHost, authType?: "oauth" | "api_key"): AuthSelectorProvider[] {
	const options: AuthSelectorProvider[] = [];
	for (const provider of host.session.modelRuntime.getProviders()) {
		const authStatus = host.session.modelRuntime.getProviderAuthStatus(provider.id);
		const status = authStatus.configured
			? {
					type: host.session.modelRuntime.isUsingOAuth(provider.id) ? ("oauth" as const) : ("api_key" as const),
					source: authStatus.label ?? authStatus.source,
				}
			: undefined;
		const subscription = provider.auth.oauth?.isSubscription === true;
		if ((!authType || authType === "oauth") && provider.auth.oauth) {
			options.push({
				id: provider.id,
				name: provider.name,
				authType: "oauth",
				method: provider.auth.oauth,
				status,
				subscription,
			});
		}
		if ((!authType || authType === "api_key") && provider.auth.apiKey) {
			options.push({
				id: provider.id,
				name: provider.name,
				authType: "api_key",
				method: provider.auth.apiKey,
				status,
				subscription,
			});
		}
	}
	return options.sort((a, b) => a.name.localeCompare(b.name));
}

export async function getLogoutProviderOptions(host: InteractiveHost): Promise<AuthSelectorProvider[]> {
	return (await host.session.modelRuntime.listCredentials({ signal: AbortSignal.timeout(15_000) }))
		.map(({ providerId, type }) => {
			const provider = host.session.modelRuntime.getProvider(providerId);
			return {
				id: providerId,
				name: provider?.name ?? providerId,
				authType: type,
				status: { type, source: "stored credential" },
				subscription: provider?.auth.oauth?.isSubscription === true,
			};
		})
		.sort((a, b) => a.name.localeCompare(b.name));
}

export function findLoginProviderOptions(host: InteractiveHost, providerRef: string): AuthSelectorProvider[] {
	const normalizedProviderRef = providerRef.trim().toLowerCase();
	if (!normalizedProviderRef) {
		return [];
	}

	return getLoginProviderOptions(host).filter(
		(provider) =>
			provider.id.toLowerCase() === normalizedProviderRef ||
			provider.name.toLowerCase() === normalizedProviderRef,
	);
}

export async function handleLoginCommand(host: InteractiveHost, providerRef?: string): Promise<void> {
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

/** `onBack` reopens the selector the login was started from when the user cancels it. */
export async function startProviderLogin(host: InteractiveHost, providerOption: AuthSelectorProvider, onBack?: () => void): Promise<void> {
	if (providerOption.authType === "oauth") {
		await showLoginDialog(host, providerOption.id, providerOption.name, onBack);
	} else if (providerOption.method?.login) {
		await showApiKeyLoginDialog(host, providerOption.id, providerOption.name, onBack);
	} else {
		showAmbientAuthDialog(host, providerOption, onBack);
	}
}

export function showLoginAuthTypeSelector(host: InteractiveHost, providerOptions?: AuthSelectorProvider[]): void {
	const oauthProvider = providerOptions?.find((provider) => provider.authType === "oauth");
	const oauthLoginLabel =
		oauthProvider?.method && "loginLabel" in oauthProvider.method ? oauthProvider.method.loginLabel : undefined;
	const subscriptionLabel = oauthLoginLabel ?? "Sign in with an account";
	const apiKeyLabel = "Sign in with an API key";
	const availableAuthTypes = providerOptions
		? new Set(providerOptions.map((provider) => provider.authType))
		: new Set<AuthSelectorProvider["authType"]>(["oauth", "api_key"]);
	const options: string[] = [];
	if (availableAuthTypes.has("oauth")) {
		options.push(subscriptionLabel);
	}
	if (availableAuthTypes.has("api_key")) {
		options.push(apiKeyLabel);
	}

	if (options.length === 0) {
		uiHelpers.showStatus(host, "No login methods available.");
		return;
	}

	if (providerOptions && options.length === 1) {
		const providerOption = providerOptions[0];
		if (providerOption) {
			void startProviderLogin(host, providerOption);
		}
		return;
	}

	const title = providerOptions?.[0]
		? `Select authentication method for ${providerOptions[0].name}:`
		: "Select authentication method:";
	showSelector(host, (done) => {
		const onSelect = (option: string) => {
			done();
			const authType = option === subscriptionLabel ? "oauth" : "api_key";
			if (providerOptions) {
				const providerOption = providerOptions.find((provider) => provider.authType === authType);
				if (providerOption) {
					void startProviderLogin(host, providerOption, () => showLoginAuthTypeSelector(host, providerOptions));
				}
				return;
			}
			showLoginProviderSelector(host, authType);
		};
		const onCancel = () => {
			done();
			host.ui.requestRender();
		};
		const selector = new ExtensionSelectorComponent(title, options, onSelect, onCancel);
		return { component: selector, focus: selector, dispose: () => selector.dispose() };
	});
}

export function showLoginProviderSelector(host: InteractiveHost, authType?: AuthSelectorProvider["authType"], initialSearchInput?: string): void {
	const providerOptions = getLoginProviderOptions(host, authType);
	if (providerOptions.length === 0) {
		const message =
			authType === "oauth"
				? "No account providers available."
				: authType === "api_key"
					? "No API key providers available."
					: "No login providers available.";
		uiHelpers.showStatus(host, message);
		return;
	}

	showSelector(host, (done) => {
		const selector = new OAuthSelectorComponent(
			"login",
			providerOptions,
			async (providerId, selectedAuthType) => {
				done();

				const providerOption = providerOptions.find(
					(provider) => provider.id === providerId && provider.authType === selectedAuthType,
				);
				if (!providerOption) {
					return;
				}

				await startProviderLogin(host, providerOption, () =>
					showLoginProviderSelector(host, authType, initialSearchInput),
				);
			},
			() => {
				done();
				if (authType) {
					showLoginAuthTypeSelector(host);
				} else {
					host.ui.requestRender();
				}
			},
			initialSearchInput,
		);
		return { component: selector, focus: selector };
	});
}

export async function showOAuthSelector(host: InteractiveHost, mode: "login" | "logout"): Promise<void> {
	if (mode === "login") {
		showLoginAuthTypeSelector(host);
		return;
	}

	let providerOptions: AuthSelectorProvider[];
	try {
		providerOptions = await getLogoutProviderOptions(host);
	} catch (error) {
		uiHelpers.showError(host, `Could not read stored credentials: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	if (providerOptions.length === 0) {
		uiHelpers.showStatus(host, 
			"No stored credentials to remove. /logout only removes credentials saved by /login; environment variables and models.json config are unchanged.",
		);
		return;
	}

	showSelector(host, (done) => {
		const selector = new OAuthSelectorComponent(
			mode,
			providerOptions,
			async (providerId: string) => {
				done();

				const providerOption = providerOptions.find((provider) => provider.id === providerId);
				if (!providerOption) {
					return;
				}

				try {
					await host.session.modelRuntime.logout(providerOption.id, {
						signal: AbortSignal.timeout(15_000),
					});
					await updateAvailableProviderCount(host);
					const message =
						providerOption.authType === "oauth"
							? `Logged out of ${providerOption.name}`
							: `Removed stored API key for ${providerOption.name}. Environment variables and models.json config are unchanged.`;
					uiHelpers.showStatus(host, message);
				} catch (error: unknown) {
					const message = error instanceof Error ? error.message : String(error);
					uiHelpers.showError(host, 
						error instanceof CredentialSynchronizationError
							? `Credentials removed for ${providerOption.name}, but local model state could not be synchronized: ${message}`
							: `Logout failed: ${message}`,
					);
				}
			},
			() => {
				done();
				host.ui.requestRender();
			},
		);
		return { component: selector, focus: selector };
	});
}

export async function completeProviderAuthentication(host: InteractiveHost, 
	providerId: string,
	providerName: string,
	authType: "oauth" | "api_key",
	previousModel: Model<any> | undefined,
): Promise<void> {
	const actionLabel = authType === "oauth" ? `Logged in to ${providerName}` : `Saved API key for ${providerName}`;

	const session = host.session;
	// Dynamic catalogs may be empty until the first authenticated network refresh.
	const deferSelection =
		isUnknownModel(previousModel) &&
		hasDefaultModelProvider(providerId) &&
		!session.modelRuntime
			.getAvailableSnapshot()
			.some((model) => model.provider === providerId && model.id === defaultModelPerProvider[providerId]);
	const finishAuthentication = async () => {
		let selectedModel: Model<any> | undefined;
		let selectionError: string | undefined;
		if (isUnknownModel(previousModel)) {
			const availableModels = host.session.modelRuntime.getAvailableSnapshot();
			const providerModels = availableModels.filter((model) => model.provider === providerId);
			if (!hasDefaultModelProvider(providerId)) {
				selectionError = `${actionLabel}, but no default model is configured for provider "${providerId}". Use /model to select a model.`;
			} else if (providerModels.length === 0) {
				selectionError = `${actionLabel}, but no models are available for that provider. Use /model to select a model.`;
			} else {
				const defaultModelId = defaultModelPerProvider[providerId];
				selectedModel = providerModels.find((model) => model.id === defaultModelId);
				if (!selectedModel) {
					selectionError = `${actionLabel}, but its default model "${defaultModelId}" is not available. Use /model to select a model.`;
				} else {
					try {
						await host.session.setModel(selectedModel, { persist: true });
					} catch (error: unknown) {
						selectedModel = undefined;
						const errorMessage = error instanceof Error ? error.message : String(error);
						selectionError = `${actionLabel}, but selecting its default model failed: ${errorMessage}. Use /model to select a model.`;
					}
				}
			}
		}

		await updateAvailableProviderCount(host);
		invalidateActiveFooter(host);
		updateEditorBorderColor(host);
		if (selectedModel) {
			uiHelpers.showStatus(host, `${actionLabel}. Selected ${selectedModel.id}. Credentials saved to ${getAuthPath()}`);
			void maybeWarnAboutAnthropicSubscriptionAuth(host, selectedModel);
		} else {
			uiHelpers.showStatus(host, `${actionLabel}. Credentials saved to ${getAuthPath()}`);
			if (selectionError) {
				uiHelpers.showError(host, selectionError);
			} else {
				void maybeWarnAboutAnthropicSubscriptionAuth(host);
			}
		}
	};
	if (deferSelection) {
		uiHelpers.showStatus(host, `${actionLabel}. Credentials saved to ${getAuthPath()}. Refreshing model catalog…`);
	} else {
		await finishAuthentication();
	}

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 15_000);
	void session.modelRuntime
		.refresh({ providers: [providerId], signal: controller.signal })
		.then(async (result) => {
			if (result.aborted) {
				uiHelpers.showWarning(host, `${actionLabel}, but its model catalog refresh timed out; using cached models.`);
			} else if (result.errors.size > 0) {
				uiHelpers.showWarning(host, `${actionLabel}, but its model catalog could not be refreshed; using cached models.`);
			}
			// Do not replace a model or session selected while the refresh was running.
			if (deferSelection && host.session === session && session.model === previousModel) {
				await finishAuthentication();
			}
			updateAvailableProviderCount(host);
			invalidateActiveFooter(host);
			host.ui.requestRender();
		})
		.catch((error: unknown) => {
			uiHelpers.showWarning(host, 
				`${actionLabel}, but its model catalog could not be refreshed: ${error instanceof Error ? error.message : String(error)}`,
			);
		})
		.finally(() => clearTimeout(timeout));
}

export function showAmbientAuthDialog(host: InteractiveHost, providerOption: AuthSelectorProvider, onBack?: () => void): void {
	const restoreEditor = () => {
		host.editorContainer.clear();
		host.editorContainer.addChild(host.editor);
		host.ui.setFocus(host.editor);
		host.ui.requestRender();
	};

	const dialog = new LoginDialogComponent(
		host.ui,
		providerOption.id,
		() => {
			restoreEditor();
			onBack?.();
		},
		providerOption.name,
		`${providerOption.name} setup`,
	);
	dialog.showInfo(
		`${providerOption.method?.name ?? "Authentication"} is configured outside ${APP_NAME}.`,
		[],
		true,
	);

	host.editorContainer.clear();
	host.editorContainer.addChild(dialog);
	host.ui.setFocus(dialog);
	host.ui.requestRender();
}

export async function showApiKeyLoginDialog(host: InteractiveHost, providerId: string, providerName: string, onBack?: () => void): Promise<void> {
	const previousModel = host.session.model;

	const dialog = new LoginDialogComponent(
		host.ui,
		providerId,
		(_success, _message) => {
			// Completion handled below
		},
		providerName,
	);

	if (providerId === "amazon-bedrock") {
		dialog.showDetails([
			theme.fg("text", "You can also use an AWS profile, IAM keys, or role-based credentials."),
			theme.fg("muted", "See:"),
			theme.fg("muted", "  Use /login for provider auth."),
		]);
	}

	host.editorContainer.clear();
	host.editorContainer.addChild(dialog);
	host.ui.setFocus(dialog);
	host.ui.requestRender();

	const restoreEditor = () => {
		host.editorContainer.clear();
		host.editorContainer.addChild(host.editor);
		host.ui.setFocus(host.editor);
		host.ui.requestRender();
	};

	try {
		await loginProvider(host, dialog, providerId, providerName, "api_key");
		restoreEditor();
		await completeProviderAuthentication(host, providerId, providerName, "api_key", previousModel);
	} catch (error: unknown) {
		restoreEditor();
		const errorMsg = error instanceof Error ? error.message : String(error);
		if (error instanceof CredentialSynchronizationError) {
			uiHelpers.showError(host, 
				`Saved API key for ${providerName}, but local model state could not be synchronized: ${errorMsg}`,
			);
		} else if (errorMsg === "Login cancelled") {
			onBack?.();
		} else {
			uiHelpers.showError(host, `Failed to save API key for ${providerName}: ${errorMsg}`);
		}
	}
}

export function showAuthSelect(host: InteractiveHost, 
	dialog: LoginDialogComponent,
	prompt: Extract<AuthPrompt, { type: "select" }>,
	_providerId: string,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const restoreDialog = () => {
			host.editorContainer.clear();
			host.editorContainer.addChild(dialog);
			host.ui.setFocus(dialog);
			host.ui.requestRender();
		};
		const labels = prompt.options.map((option) => option.label);
		const selector = new ExtensionSelectorComponent(
			prompt.message,
			labels,
			(optionLabel) => {
				restoreDialog();
				const id = prompt.options.find((option) => option.label === optionLabel)?.id;
				if (id) resolve(id);
				else reject(new Error("Login cancelled"));
			},
			() => {
				restoreDialog();
				reject(new Error("Login cancelled"));
			},
		);
		host.editorContainer.clear();
		host.editorContainer.addChild(selector);
		host.ui.setFocus(selector);
		host.ui.requestRender();
	});
}

export async function showAuthPrompt(host: InteractiveHost, dialog: LoginDialogComponent, prompt: AuthPrompt, providerId: string): Promise<string> {
	let response: Promise<string>;
	if (prompt.type === "select") {
		response = showAuthSelect(host, dialog, prompt, providerId);
	} else if (prompt.type === "manual_code") {
		response = dialog.showManualInput(prompt.message);
	} else {
		response = dialog.showPrompt(prompt.message, prompt.placeholder);
	}
	if (!prompt.signal) return response;
	if (prompt.signal.aborted) throw new Error("Login cancelled");
	const signal = prompt.signal;
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<string>((_resolve, reject) => {
		onAbort = () => reject(new Error("Login cancelled"));
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([response, aborted]);
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

export function notifyAuthDialog(host: InteractiveHost, dialog: LoginDialogComponent, event: AuthEvent): void {
	if (event.type === "auth_url") {
		dialog.showAuth(event.url, event.instructions);
	} else if (event.type === "device_code") {
		dialog.showDeviceCode(event);
		dialog.showWaiting("Waiting for authentication...");
	} else if (event.type === "info") {
		dialog.showInfo(event.message, event.links);
	} else {
		dialog.showProgress(event.message);
	}
}

export async function loginProvider(host: InteractiveHost, 
	dialog: LoginDialogComponent,
	providerId: string,
	providerName: string,
	method: "api_key" | "oauth",
): Promise<void> {
	host.programStatus.setBlocked("login", { kind: "auth", message: `Log in to ${providerName}` });
	try {
		await host.session.modelRuntime.login(
			providerId,
			method,
			{
				signal: dialog.signal,
				prompt: (prompt) => showAuthPrompt(host, dialog, prompt, providerId),
				notify: (event) => notifyAuthDialog(host, dialog, event),
			},
			{ getDeviceId: () => host.settingsManager.getOrCreateDeviceId() },
		);
	} finally {
		host.programStatus.setBlocked("login", undefined);
	}
}

export async function showLoginDialog(host: InteractiveHost, providerId: string, providerName: string, onBack?: () => void): Promise<void> {
	const previousModel = host.session.model;
	const dialog = new LoginDialogComponent(host.ui, providerId, (_success, _message) => {}, providerName);
	host.editorContainer.clear();
	host.editorContainer.addChild(dialog);
	host.ui.setFocus(dialog);
	host.ui.requestRender();

	const restoreEditor = () => {
		host.editorContainer.clear();
		host.editorContainer.addChild(host.editor);
		host.ui.setFocus(host.editor);
		host.ui.requestRender();
	};

	try {
		await loginProvider(host, dialog, providerId, providerName, "oauth");
		restoreEditor();
		await completeProviderAuthentication(host, providerId, providerName, "oauth", previousModel);
	} catch (error: unknown) {
		restoreEditor();
		const errorMsg = error instanceof Error ? error.message : String(error);
		if (error instanceof CredentialSynchronizationError) {
			uiHelpers.showError(host, 
				`Logged in to ${providerName}, but local model state could not be synchronized: ${errorMsg}`,
			);
		} else if (errorMsg === "Login cancelled") {
			onBack?.();
		} else {
			uiHelpers.showError(host, `Failed to login to ${providerName}: ${errorMsg}`);
		}
	}
}

