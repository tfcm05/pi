/**
 * Interactive mode for the coding agent.
 * Handles TUI rendering and user interaction, delegating business logic to AgentSession.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, ThinkingLevel } from "pi-agent-core";
import type { AuthEvent, AuthPrompt } from "pi-ai";
import {
	type AssistantMessage,
	type ImageContent,
	isRetryableAssistantError,
	type Message,
	type Model,
	type Usage,
} from "pi-ai";
import type {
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
} from "pi-tui";
import * as TuiLayouts from "pi-tui";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	fuzzyFilter,
	Markdown,
	matchesKey,
	Spacer,
	setCapabilityOverrides,
	setKeybindings,
	type Terminal,
	Text,
	TranscriptContainer,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
	markAlwaysDirty,
	markComponentDirty,
	visibleWidth,
} from "pi-tui";
import chalk from "chalk";
import { spawn } from "child_process";
import {
	APP_NAME,
	APP_TITLE,
	CONFIG_DIR_NAME,
	detectInstallChange,
	getAgentDir,
	getAuthPath,
	getDebugLogPath,
	VERSION,
} from "../../utils/config.ts";
import { type AgentSession, type AgentSessionEvent, parseSkillBlock } from "../../session/agent-session.ts";
import { type AgentSessionRuntime, SessionImportFileNotFoundError } from "../../session/agent-session-runtime.ts";
import type { AgentSessionRuntimeDiagnostic } from "../../session/agent-session-services.ts";
import {
	CACHE_TTL_MS,
	type CacheMiss,
	collectCacheMisses,
	computeCacheWaste,
	detectCacheMiss,
} from "../../models/observability/cache-stats.ts";
import { formatCacheWarmingStatus, formatCacheWarmingUsage } from "../../models/observability/cache-warmer.ts";
import { findExtensionStackMatches, recordCrash, takeUnnotifiedCrash } from "../../core/extensions/crash-log.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "../../shared/defaults.ts";
import type {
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
} from "../../core/extensions/index.ts";
import { FooterDataProvider, type ReadonlyFooterDataProvider } from "../../shared/footer-data-provider.ts";
import { configureHttpDispatcher, formatHttpIdleTimeoutMs } from "../../models/observability/http-dispatcher.ts";
import { type AppKeybinding, KeybindingsManager } from "../../settings/keybindings.ts";
import { createCompactionSummaryMessage, createCustomMessage } from "../../shared/messages.ts";
import {
	defaultModelPerProvider,
	findExactModelReferenceMatch,
	resolveModelScopeFromModels,
} from "../../models/model-resolver.ts";
import { CredentialSynchronizationError } from "../../models/model-runtime.ts";
import { DefaultPackageManager } from "../../packages/package-manager.ts";
import type { ResourceDiagnostic } from "../../resources/resource-loader.ts";
import { formatMissingSessionCwdPrompt, MissingSessionCwdError } from "../../persistence/session-cwd.ts";
import {
	type SessionEntry,
	SessionManager,
	sessionEntryToContextMessages,
	type UsageEntry,
} from "../../persistence/session-manager.ts";
import type { FullscreenExitOutput, TuiMode } from "../../settings/settings-manager.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../shared/slash-commands.ts";
import type { SourceInfo } from "../../shared/source-info.ts";
import { withBuiltInRenderers } from "../../tools/renderers/index.ts";
import type { TruncationResult } from "../../tools/truncate.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../settings/trust-manager.ts";
import { getUsageCostBreakdown } from "../../session/usage-totals.ts";
import { copyToClipboard, readClipboardText } from "../../utils/clipboard.ts";
import { extensionForImageMimeType, readClipboardImage } from "../../utils/clipboard-image.ts";
import { parseGitUrl } from "../../utils/git.ts";
import { ensurePngTranscoder } from "../../utils/image-convert.ts";
import { getCwdRelativePath } from "../../utils/paths.ts";
import { killTrackedDetachedChildren } from "../../utils/shell.ts";
import { createModeCommandActions } from "../mode-command-actions.ts";
import { loadAllHighlightLanguages } from "../../utils/syntax-highlight.ts";
import { ensureTool, type ToolStatus } from "../../utils/tools-manager.ts";
import { createChatViewport } from "./chat-viewport.ts";
import { ArminComponent } from "./components/armin.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import { BashExecutionComponent } from "./components/bash-execution.ts";
import { BranchSummaryMessageComponent } from "./components/branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "./components/compaction-summary-message.ts";
import { CustomEditor } from "./components/custom-editor.ts";
import { CustomEntryComponent } from "./components/custom-entry.ts";
import { CustomMessageComponent } from "./components/custom-message.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { ExtensionEditorComponent } from "./components/extension-editor.ts";
import { ExtensionInputComponent } from "./components/extension-input.ts";
import { ExtensionSelectorComponent } from "./components/extension-selector.ts";
import { FooterComponent, formatTokens } from "./components/footer.ts";
import { formatKeyText, keyDisplayText, keyHint, keyText, rawKeyHint } from "../../ui-kit/keybinding-hints.ts";
import { LoginDialogComponent } from "./components/login-dialog.ts";
import { createMermaidMarkdownTransformer } from "./components/mermaid.ts";
import { ModelSelectorComponent } from "./components/model-selector.ts";
import {
	type AuthSelectorProvider,
	formatAuthSelectorProviderType,
	OAuthSelectorComponent,
} from "./components/oauth-selector.ts";
import { piLogoLines, piWordmark, supportsPiLogo } from "./components/pi-logo.ts";
import { ScopedModelsSelectorComponent } from "./components/scoped-models-selector.ts";
import { SessionSelectorComponent } from "./components/session-selector.ts";
import { SettingsSelectorComponent } from "./components/settings-selector.ts";
import { SkillInvocationMessageComponent } from "./components/skill-invocation-message.ts";
import {
	BranchSummaryStatusIndicator,
	CompactionStatusIndicator,
	IdleStatus,
	RetryStatusIndicator,
	type StatusIndicator,
	WorkingStatusIndicator,
} from "./components/status-indicator.ts";
import { ThemedText } from "./components/themed-text.ts";
import { ThinkingSelectorComponent } from "./components/thinking-selector.ts";
import { ToolExecutionComponent } from "./components/tool-execution.ts";
import { TreeSelectorComponent } from "./components/tree-selector.ts";
import { TrustSelectorComponent } from "./components/trust-selector.ts";
import { UserMessageComponent } from "./components/user-message.ts";
import { UserMessageSelectorComponent } from "./components/user-message-selector.ts";
import { editInExternalEditor } from "./external-editor.ts";
import { refreshModelCatalogs } from "./model-catalog-refresh.ts";
import { getModelSearchText } from "./model-search.ts";
import { type BlockedStatus, ProgramStatusReporter } from "./program-status-reporter.ts";
import { StreamingContentCoalescer } from "./streaming-content-coalesce.ts";
import {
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
	type ThemeColor,
	theme,
} from "../../ui-kit/theme/theme.ts";
import { InteractiveThemeController } from "./theme-controller.ts";
import { createInteractiveTui, createInteractiveTuiReference } from "./tui-renderer.ts";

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

import * as extensionHost from "./interactive-extension-host.ts";
import * as keyHandlers from "./interactive-key-handlers.ts";
import * as uiHelpers from "./interactive-ui-helpers.ts";
import * as selectors from "./interactive-selectors.ts";
import * as commands from "./interactive-commands.ts";
import type { InteractiveHost } from "./interactive-host.ts";

export { createInteractiveTui, createInteractiveTuiReference } from "./tui-renderer.ts";
export type { InteractiveModeOptions } from "./interactive-shared.ts";

export { formatCrashExtensionHint } from "./interactive-shared.ts";

/**
 * `implements InteractiveHost`: the helper modules read this instance through that interface, so
 * any member they need must exist here with a compatible signature.
 */
export class InteractiveMode implements InteractiveHost {
	isShuttingDown = false;
	runtimeHost: AgentSessionRuntime;
	renderer: TuiMainScreen | TuiAltScreen;
	ui: TUI;
	mainScreenRenderState: TuiMainScreenRenderState | undefined;
	loadedResourcesContainer: Container;
	chatContainer: Container;
	documentContainer: Container;
	transcriptScrollView: TuiLayouts.ScrollView | undefined;
	unsubscribeTranscriptScroll: (() => void) | undefined;
	/** Full compaction-aware context; UI mounts a tail window and prepends on scroll-up. */
	contextUiEntries: SessionEntry[] = [];
	contextUiStart = 0;
	contextUiLoadingOlder = false;
	static readonly CONTEXT_UI_INITIAL_ENTRIES = 48;
	static readonly CONTEXT_UI_PAGE_ENTRIES = 24;
	static readonly CONTEXT_UI_SCROLL_LOAD_LINES = 8;
	fullscreenLayoutRoot: Component | undefined;
	pendingMessagesContainer: Container;
	statusContainer: Container;
	defaultEditor: CustomEditor;
	editor: ActiveEditor;
	editorComponentFactory: EditorFactory | undefined;
	autocompleteProvider: AutocompleteProvider | undefined;
	autocompleteProviderWrappers: AutocompleteProviderFactory[] = [];
	fdPath: string | undefined;
	editorContainer: Container;
	footer: FooterComponent;
	footerContainer: Container;
	footerDataProvider: FooterDataProvider;
	// Stored so the same manager can be injected into custom editors, selectors, and extension UI.
	keybindings: KeybindingsManager;
	version: string;
	isInitialized = false;
	onInputCallback?: (text: string) => void;
	pendingUserInputs: string[] = [];
	activeStatusIndicator: StatusIndicator | undefined = undefined;
	activeWorkingIndicatorEmbedded = false;
	readonly idleStatus = new IdleStatus();
	workingMessage: string | undefined = undefined;
	workingVisible = true;
	workingIndicatorOptions: WorkingIndicatorOptions | undefined = undefined;
	readonly defaultWorkingMessage = "Working";
	readonly defaultHiddenThinkingLabel = "Thinking...";
	hiddenThinkingLabel = this.defaultHiddenThinkingLabel;

	lastSigintTime = 0;
	lastEscapeTime = 0;
	anthropicSubscriptionWarningShown = false;

	// Status line tracking (for mutating immediately-sequential status updates)
	lastStatusSpacer: Spacer | undefined = undefined;
	lastStatusText: ThemedText | undefined = undefined;
	lastStatusMessage = "";
	managedToolStatusStarted = false;

	// Streaming message tracking
	streamingComponent: AssistantMessageComponent | undefined = undefined;
	readonly entriesRenderedByBoundaryCompaction = new Set<string>();
	streamingMessage: AssistantMessage | undefined = undefined;
	readonly streamingContentCoalescer = new StreamingContentCoalescer(() => {
		this.applyScheduledStreamingContent();
	});

	// Tool execution tracking: toolCallId -> component
	pendingTools = new Map<string, ToolExecutionComponent>();

	// Tool output expansion state
	toolOutputExpanded = false;

	// Thinking block visibility state
	hideThinkingBlock = false;
	outputPad = 1;
	readonly mermaidMarkdownTransformer: MarkdownTransformer = createMermaidMarkdownTransformer({
		getMode: () => this.settingsManager.getMermaidRenderingMode(),
		theme,
		onReady: () => this.ui?.requestRender(),
	});

	// Skill commands: command name -> skill file path
	skillCommands = new Map<string, string>();

	// Agent subscription unsubscribe function
	unsubscribe?: () => void;
	signalCleanupHandlers: Array<() => void> = [];

	// Track if editor is in bash mode (text starts with !)
	isBashMode = false;

	// Track current bash execution component
	bashComponent: BashExecutionComponent | undefined = undefined;

	// Track pending bash components (shown in pending area, moved to chat on submit)
	pendingBashComponents: BashExecutionComponent[] = [];

	// Auto-compaction state
	autoCompactionEscapeHandler?: () => void;

	// Auto-retry state
	retryEscapeHandler?: () => void;

	// Messages queued while compaction is running
	compactionQueuedMessages: CompactionQueuedMessage[] = [];

	// Shutdown state
	shutdownRequested = false;

	/** Reports working, blocked, done, and error states to terminals that support OSC 7501. */
	readonly programStatus = new ProgramStatusReporter(
		() => this.ui.terminal,
		() => this.sessionManager.getSessionName(),
	);

	installChangeWarningShown = false;

	// Extension UI state
	// Extension dialogs shown in the editor slot (select, confirm, input, editor, inline custom).
	// The last entry is visible; see pushExtensionDialog().
	extensionDialogs: EditorSlotDialog[] = [];
	extensionTerminalInputSubscriptions = new Set<{
		handler: (data: string) => { consume?: boolean; data?: string } | undefined;
		unsubscribe: () => void;
	}>();

	// Extension widgets (components rendered above/below the editor)
	extensionWidgetsAbove = new Map<string, Component & { dispose?(): void }>();
	extensionWidgetsBelow = new Map<string, Component & { dispose?(): void }>();
	widgetContainerAbove!: Container;
	widgetContainerBelow!: Container;

	// Custom footer from extension (undefined = use built-in footer)
	customFooter: (Component & { dispose?(): void }) | undefined = undefined;

	// Header container that holds the built-in or custom header
	headerContainer: Container;

	// Built-in header (logo + keybinding hints)
	builtInHeader: Component | undefined = undefined;

	// Custom header from extension (undefined = use built-in header)
	customHeader: (Component & { dispose?(): void }) | undefined = undefined;

	options: InteractiveModeOptions;
	autoTrustOnReloadCwd: string | undefined;
	themeController: InteractiveThemeController;

	// Convenience accessors
	get session(): AgentSession {
		return this.runtimeHost.session;
	}
	get agent() {
		return this.session.agent;
	}
	get sessionManager() {
		return this.session.sessionManager;
	}
	get settingsManager() {
		return this.session.settingsManager;
	}

	constructor(runtimeHost: AgentSessionRuntime, options: InteractiveModeOptions = {}) {
		this.runtimeHost = runtimeHost;
		setCapabilityOverrides(this.settingsManager.getTerminalCapabilityOverrides());
		const tuiMode = options.tuiMode ?? this.settingsManager.getTuiMode();
		this.options = { ...options, tuiMode };
		this.autoTrustOnReloadCwd = options.autoTrustOnReloadCwd;
		this.runtimeHost.setBeforeSessionInvalidate(() => {
			this.resetExtensionUI();
		});
		this.runtimeHost.setRebindSession(async () => {
			await this.rebindCurrentSession({ renderBeforeBind: true });
			this.themeController.applyFromSettings();
		});
		this.version = VERSION;
		this.renderer = createInteractiveTui({
			tuiMode,
			showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
			logDirectory: getAgentDir(),
			terminal: options.terminal,
			fullscreenCopyOnSelect: this.settingsManager.getFullscreenCopyOnSelect(),
			fullscreenWheelScrollLines: this.settingsManager.getFullscreenWheelScrollLines(),
		});
		this.ui = createInteractiveTuiReference(() => this.renderer);
		this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
		this.headerContainer = new Container();
		this.loadedResourcesContainer = new Container();
		this.chatContainer = new TranscriptContainer();
		this.documentContainer = new Container();
		this.documentContainer.addChild(this.headerContainer);
		this.documentContainer.addChild(this.loadedResourcesContainer);
		this.documentContainer.addChild(this.chatContainer);
		this.pendingMessagesContainer = new Container();
		this.statusContainer = new Container();
		this.widgetContainerAbove = new Container();
		this.widgetContainerBelow = new Container();
		this.keybindings = KeybindingsManager.create();
		setKeybindings(this.keybindings);
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor = new CustomEditor(this.ui, getEditorTheme(), this.keybindings, {
			paddingX: editorPaddingX,
			autocompleteMaxVisible,
			embedWorkingStatus: true,
		});
		this.editor = this.defaultEditor;
		this.editorContainer = new Container();
		this.editorContainer.addChild(this.editor as Component);
		this.footerDataProvider = new FooterDataProvider(this.sessionManager.getCwd());
		this.footer = new FooterComponent(this.session, this.footerDataProvider);
		this.footer.setAutoCompactEnabled(this.session.autoCompactionEnabled);
		this.footerContainer = new Container();
		this.footerContainer.addChild(this.footer);

		// Load hide thinking block setting
		this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
		this.outputPad = this.settingsManager.getOutputPad();

		// Register themes from resource loader and initialize
		setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
		this.themeController = new InteractiveThemeController(this.ui, {
			getSettingsManager: () => this.settingsManager,
			showError: (message) => this.showError(message),
			onChanged: () => this.updateEditorBorderColor(),
			initialThemeSetting: options.initialThemeSetting,
		});
	}

	getAutocompleteSourceTag(sourceInfo?: SourceInfo): string | undefined {
		// Built-in extension commands are untagged, like built-in commands.
		if (!sourceInfo || sourceInfo.source === "builtin") {
			return undefined;
		}

		const scopePrefix = sourceInfo.scope === "user" ? "u" : sourceInfo.scope === "project" ? "p" : "t";
		const source = sourceInfo.source.trim();

		if (source === "auto" || source === "local" || source === "cli") {
			return scopePrefix;
		}

		if (source.startsWith("npm:")) {
			return `${scopePrefix}:${source}`;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			const ref = gitSource.ref ? `@${gitSource.ref}` : "";
			return `${scopePrefix}:git:${gitSource.host}/${gitSource.path}${ref}`;
		}

		return scopePrefix;
	}

	prefixAutocompleteDescription(description: string | undefined, sourceInfo?: SourceInfo): string | undefined {
		const sourceTag = this.getAutocompleteSourceTag(sourceInfo);
		if (!sourceTag) {
			return description;
		}
		return description ? `[${sourceTag}] ${description}` : `[${sourceTag}]`;
	}

	getBuiltInCommandConflictDiagnostics(extensionRunner: ExtensionRunner): ResourceDiagnostic[] {
		const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));
		return extensionRunner
			.getRegisteredCommands()
			.filter((command) => builtinNames.has(command.name))
			.map((command) => ({
				type: "warning" as const,
				message:
					command.invocationName === command.name
						? `Extension command '/${command.name}' conflicts with built-in interactive command. Skipping in autocomplete.`
						: `Extension command '/${command.name}' conflicts with built-in interactive command. Available as '/${command.invocationName}'.`,
				path: command.sourceInfo.path,
			}));
	}

	createBaseAutocompleteProvider(): AutocompleteProvider {
		// Define commands for autocomplete
		const slashCommands: SlashCommand[] = BUILTIN_SLASH_COMMANDS.map((command) => ({
			name: command.name,
			description: command.description,
			...(command.argumentHint && { argumentHint: command.argumentHint }),
		}));

		const modelCommand = slashCommands.find((command) => command.name === "model");
		if (modelCommand) {
			modelCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				const models =
					this.session.scopedModels.length > 0
						? this.session.scopedModels.map((s) => s.model)
						: this.session.modelRuntime.getAvailableSnapshot();

				if (models.length === 0) return null;

				// Create items with provider/id format
				const items = models.map((m) => ({
					id: m.id,
					provider: m.provider,
					name: m.name,
					label: `${m.provider}/${m.id}`,
				}));

				return createFuzzyAutocompleteItems(items, prefix, getModelSearchText, (item) => ({
					value: item.label,
					label: item.id,
					description: item.provider,
				}));
			};
		}

		const thinkingCommand = slashCommands.find((command) => command.name === "thinking");
		if (thinkingCommand) {
			thinkingCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				return createFuzzyAutocompleteItems(
					this.session.getAvailableThinkingLevels(),
					prefix,
					(level) => level,
					(level) => ({
						value: level,
						label: level,
					}),
				);
			};
		}

		const loginCommand = slashCommands.find((command) => command.name === "login");
		if (loginCommand) {
			loginCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				const providers = getLoginProviderCompletionOptions(this.getLoginProviderOptions());
				return createFuzzyAutocompleteItems(providers, prefix, getLoginProviderSearchText, (provider) => ({
					value: provider.id,
					label: provider.id,
					description: formatLoginProviderCompletionDescription(provider),
				}));
			};
		}

		// Convert prompt templates to SlashCommand format for autocomplete
		const templateCommands: SlashCommand[] = this.session.promptTemplates.map((cmd) => ({
			name: cmd.name,
			description: this.prefixAutocompleteDescription(cmd.description, cmd.sourceInfo),
			...(cmd.argumentHint && { argumentHint: cmd.argumentHint }),
		}));

		// Convert extension commands to SlashCommand format
		const builtinCommandNames = new Set(slashCommands.map((c) => c.name));
		const extensionCommands: SlashCommand[] = this.session.extensionRunner
			.getRegisteredCommands()
			.filter((cmd) => !builtinCommandNames.has(cmd.name))
			.map((cmd) => ({
				name: cmd.invocationName,
				description: this.prefixAutocompleteDescription(cmd.description, cmd.sourceInfo),
				getArgumentCompletions: cmd.getArgumentCompletions,
			}));

		// Build skill commands from session.skills (if enabled)
		this.skillCommands.clear();
		const skillCommandList: SlashCommand[] = [];
		if (this.settingsManager.getEnableSkillCommands()) {
			for (const skill of this.session.resourceLoader.getSkills().skills) {
				const commandName = `skill:${skill.name}`;
				this.skillCommands.set(commandName, skill.filePath);
				skillCommandList.push({
					name: commandName,
					description: this.prefixAutocompleteDescription(skill.description, skill.sourceInfo),
				});
			}
		}

		return new CombinedAutocompleteProvider(
			[...slashCommands, ...templateCommands, ...extensionCommands, ...skillCommandList],
			this.sessionManager.getCwd(),
			this.fdPath,
		);
	}

	setupAutocompleteProvider(): void {
		let provider = this.createBaseAutocompleteProvider();
		const triggerCharacters: string[] = [];
		for (const wrapProvider of this.autocompleteProviderWrappers) {
			provider = wrapProvider(provider);
			triggerCharacters.push(...(provider.triggerCharacters ?? []));
		}
		if (triggerCharacters.length > 0) {
			provider.triggerCharacters = [...new Set(triggerCharacters)];
		}

		this.autocompleteProvider = provider;
		this.defaultEditor.setAutocompleteProvider(provider);
		if (this.editor !== this.defaultEditor) {
			this.editor.setAutocompleteProvider?.(provider);
		}
	}

	mountInteractiveTui(tui: TuiMainScreen | TuiAltScreen, components: readonly Component[]): void {
		if (TuiLayouts.isViewportTUI(tui)) {
			if (!this.fullscreenLayoutRoot) throw new Error("Fullscreen layout is not initialized");
			// Fullscreen paints through layoutRoot. Do not addChild the same nodes onto the TUI:
			// that reparents them off the VStack and breaks retained dirty bubbling (typed text
			// never redraws). setLayoutRoot relinks the layout tree onto the TUI root.
			tui.setLayoutRoot(this.fullscreenLayoutRoot);
			return;
		}
		for (const component of components) tui.addChild(component);
	}

	stopInteractiveTui(fullscreenExitOutput: FullscreenExitOutput): void {
		if (this.renderer.mode === "fullscreen" && fullscreenExitOutput === "transcript") {
			while (this.renderer.hasOverlayEntries) this.renderer.hideOverlay();
			this.switchTuiMode("regular", false, false);
			this.renderer.renderNow();
		}
		this.ui.stop({ preserveScreen: this.renderer.mode === "fullscreen" });
	}

	switchTuiMode(mode: TuiMode, restoreProgress = true, startRenderer = true): boolean {
		const previousUi = this.renderer;
		if (mode === previousUi.mode) return true;
		if (previousUi.hasOverlayEntries) return false;

		// Fullscreen keeps nodes under layoutRoot, so previousUi.children may be empty.
		const components =
			previousUi.children.length > 0
				? [...previousUi.children]
				: [
						this.documentContainer,
						this.pendingMessagesContainer,
						this.statusContainer,
						this.widgetContainerAbove,
						this.editorContainer,
						this.widgetContainerBelow,
						this.footerContainer,
					];
		const focus = previousUi.getFocusedComponent();
		const terminal = previousUi.terminal;
		const showHardwareCursor = previousUi.getShowHardwareCursor();
		const clearOnShrink = previousUi.getClearOnShrink();
		const onDebug = previousUi.onDebug;
		if (previousUi instanceof TuiMainScreen) {
			this.mainScreenRenderState = previousUi.captureRenderState();
		}

		previousUi.stop({ preserveScreen: true });
		previousUi.setFocus(null);
		previousUi.clear();
		if (TuiLayouts.isViewportTUI(previousUi)) previousUi.setLayoutRoot(undefined);

		const nextUi = createInteractiveTui({
			tuiMode: mode,
			showHardwareCursor,
			logDirectory: getAgentDir(),
			terminal,
			fullscreenCopyOnSelect: this.settingsManager.getFullscreenCopyOnSelect(),
			fullscreenWheelScrollLines: this.settingsManager.getFullscreenWheelScrollLines(),
		});
		nextUi.setClearOnShrink(clearOnShrink);
		nextUi.onDebug = onDebug;
		if (nextUi instanceof TuiMainScreen && this.mainScreenRenderState) {
			nextUi.restoreRenderState(this.mainScreenRenderState);
		}
		this.renderer = nextUi;
		this.options.tuiMode = mode;
		this.mountInteractiveTui(nextUi, components);
		nextUi.invalidate();
		nextUi.setFocus(focus);
		if (!startRenderer) return true;
		nextUi.start();
		this.themeController.rebindTui();
		this.rebindExtensionTerminalInputListeners();
		if (
			restoreProgress &&
			this.settingsManager.getShowTerminalProgress() &&
			(this.session.isStreaming || this.session.isCompacting)
		) {
			terminal.setProgress(true);
		}
		return true;
	}

	async init(): Promise<void> {
		if (this.isInitialized) return;

		this.registerSignalHandlers();

		if (this.session.scopedModels.length > 0 && this.shouldShowStartupDetails()) {
			const modelList = this.session.scopedModels
				.map((sm) => {
					const thinkingStr = sm.thinkingLevel ? `:${sm.thinkingLevel}` : "";
					return `${sm.model.id}${thinkingStr}`;
				})
				.join(", ");
			const cycleKeys = this.keybindings.getKeys("app.model.cycleForward");
			const cycleHint =
				cycleKeys.length > 0
					? theme.fg("muted", ` (${formatKeyText(cycleKeys.join("/"), { capitalize: true })} to cycle)`)
					: "";
			console.log(theme.fg("dim", `Model scope: ${modelList}${cycleHint}`));
		}

		// Keep one component tree and remount it when changing renderers.
		this.renderWidgets(); // Initialize with default spacer
		const viewport = createChatViewport({
			document: this.documentContainer,
			pendingMessages: this.pendingMessagesContainer,
			status: this.statusContainer,
			widgetsAbove: this.widgetContainerAbove,
			editor: this.editorContainer,
			widgetsBelow: this.widgetContainerBelow,
			footer: this.footerContainer,
			scrollbar: this.settingsManager.getFullscreenScrollbar(),
			scrollbarTrackStyle: (text) => theme.fg("scrollbarTrack", text),
			scrollbarThumbStyle: (text) => theme.fg("scrollbarThumb", text),
		});
		this.transcriptScrollView = viewport.transcript;
		this.fullscreenLayoutRoot = viewport.root;
		this.unsubscribeTranscriptScroll?.();
		this.unsubscribeTranscriptScroll = viewport.transcript.onScroll((scrollTop: number) => {
			this.onTranscriptScroll(scrollTop);
		});
		this.mountInteractiveTui(this.renderer, [
			this.documentContainer,
			this.pendingMessagesContainer,
			this.statusContainer,
			this.widgetContainerAbove,
			this.editorContainer,
			this.widgetContainerBelow,
			this.footerContainer,
		]);
		// Accept text while startup completes, but only enable interrupt, exit, and submission feedback.
		this.defaultEditor.onAction("app.clear", () => this.handleCtrlC());
		this.defaultEditor.onCtrlD = () => this.handleCtrlD();
		this.defaultEditor.onSubmit = (text) => this.handleStartupSubmit(text);
		this.ui.setFocus(this.editor);

		// Start the UI before initializing extensions so session_start handlers can use interactive dialogs
		this.ui.start();
		this.isInitialized = true;
		this.programStatus.report();
		this.ensurePngTranscoder();

		this.themeController.applyFromSettings();
		// The header and startup notices bake theme colors into their text, so build them once the terminal
		// reported its colors. This ends at the terminal's DA1 reply, or after 100 ms if it answers nothing.
		await this.themeController.waitForTerminalColors();

		// Add header with keybindings from config (unless silenced)
		if (this.shouldShowStartupHeader()) {
			const showDetails = this.shouldShowStartupDetails();
			// Built on demand so the header follows theme changes. The logo's first line carries the version,
			// its second line the first line of key hints. Terminals that cannot render the logo get a
			// "Pi vX" line instead, with the key hints below it.
			const showLogo = supportsPiLogo();
			const withLogo = (hints: string) => {
				if (!showLogo) return `${piWordmark()} ${theme.fg("dim", `v${this.version}`)}\n${hints}`;
				const [top, bottom] = piLogoLines();
				return `${top} ${theme.fg("dim", `v${this.version}`)}\n${bottom} ${hints}`;
			};

			// Build startup instructions using keybinding hint helpers
			const hint = (keybinding: AppKeybinding, description: string) => keyHint(keybinding, description);

			const expandedInstructions = () =>
				[
					hint("app.interrupt", "to interrupt"),
					hint("app.clear", "to clear"),
					rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
					hint("app.exit", "to exit (empty)"),
					hint("app.suspend", "to suspend"),
					keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
					hint("app.thinking.cycle", "to cycle thinking level"),
					rawKeyHint(
						`${keyText("app.model.cycleForward")}/${keyText("app.model.cycleBackward")}`,
						"to cycle models",
					),
					hint("app.model.select", "to select model"),
					hint("app.tools.expand", "to expand tools"),
					hint("app.thinking.toggle", "to expand thinking"),
					hint("app.editor.external", "for external editor"),
					rawKeyHint("/", "for commands"),
					rawKeyHint("!", "to run bash"),
					rawKeyHint("!!", "to run bash (no context)"),
					hint("app.message.followUp", "to queue follow-up"),
					hint("app.message.dequeue", "to edit all queued messages"),
					hint("app.clipboard.pasteImage", "to paste images or text"),
					rawKeyHint("drop files", "to attach"),
				].join("\n");
			const compactInstructions = () =>
				[
					hint("app.interrupt", "interrupt"),
					rawKeyHint(`${keyText("app.clear")}/${keyText("app.exit")}`, "clear/exit"),
					rawKeyHint("/", "commands"),
					rawKeyHint("!", "bash"),
					hint("app.tools.expand", "more"),
				].join(theme.fg("muted", " · "));
			const compactOnboarding = () =>
				theme.fg(
					"dim",
					`Press ${keyText("app.tools.expand")} to show full startup help${showDetails ? " and loaded resources" : ""}.`,
				);
			const onboarding = () =>
				theme.fg("dim", `Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.`);
			const header = new BuiltInHeader(
				() => `${withLogo(compactInstructions())}\n${compactOnboarding()}\n\n${onboarding()}`,
				() => `${withLogo(expandedInstructions())}\n\n${onboarding()}`,
				this.getStartupExpansionState(),
				1,
				0,
			);
			this.builtInHeader = header;

			// Setup UI layout
			this.headerContainer.addChild(new Spacer(1));
			this.headerContainer.addChild(this.builtInHeader);
			this.headerContainer.addChild(new Spacer(1));
		} else {
			// Minimal header when silenced
			this.builtInHeader = new Text("", 0, 0);
			this.headerContainer.addChild(this.builtInHeader);
		}
		this.ui.requestRender();

		// Enable input handlers before the first paint; managed tools are ensured after that.
		this.setupKeyHandlers();
		this.setupEditorSubmitHandler();
		this.ui.requestRender();

		// Paint history before extension bind / session_start so interactive is ready earlier.
		// Same renderBeforeBind path as hot rebind; resources and dialogs land after the first paint.
		await this.rebindCurrentSession({ renderBeforeBind: true });

		// Ensure fd and rg after first paint (download into getBinDir; bash env already prepends that dir)
		// so missing-bin downloads do not block first paint. fd: autocomplete; rg: grep tool and bash.
		const [fdPath] = await Promise.all([
			ensureTool("fd", (status) => this.showManagedToolStatus(status)),
			ensureTool("rg", (status) => this.showManagedToolStatus(status)),
		]);
		this.fdPath = fdPath;
		// rebind ran while fdPath was still undefined; rebuild so path fuzzy uses the resolved binary.
		this.setupAutocompleteProvider();

		// Set up theme file watcher
		onThemeChange(() => {
			this.ui.invalidate();
			this.updateEditorBorderColor();
			this.ui.requestRender();
		});

		// Set up git branch watcher (uses provider instead of footer)
		this.footerDataProvider.onBranchChange(() => {
			this.invalidateActiveFooter();
			this.ui.requestRender();
		});

		// Initialize available provider count for footer display
		await this.updateAvailableProviderCount();

		// Flush the completed startup state before loading the remaining syntax grammars.
		this.ui.renderNow();
		void loadAllHighlightLanguages().then(() => {
			if (!this.isInitialized) return;
			this.ui.invalidate();
			this.ui.requestRender();
		});
	}

	/**
	 * Update terminal title with session name and cwd.
	 */
	updateTerminalTitle(): void {
		const cwdBasename = path.basename(this.sessionManager.getCwd());
		const sessionName = this.sessionManager.getSessionName();
		if (sessionName) {
			this.ui.terminal.setTitle(`${APP_TITLE} - ${sessionName} - ${cwdBasename}`);
		} else {
			this.ui.terminal.setTitle(`${APP_TITLE} - ${cwdBasename}`);
		}
	}

	/**
	 * Run the interactive mode. This is the main entry point.
	 * Initializes the UI, shows warnings, processes initial messages, and starts the interactive loop.
	 */
	async run(): Promise<void> {
		await this.init();

		if (!process.env.PI_OFFLINE) {
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 15_000);
			void refreshModelCatalogs(this.session.modelRuntime, controller.signal)
				.then(() => this.updateAvailableProviderCount())
				.catch(() => {})
				.finally(() => clearTimeout(timeout));
		}

		// Start package update check asynchronously
		this.checkForPackageUpdates().then((updates) => {
			if (updates.length > 0) {
				this.showPackageUpdateNotification(updates);
			}
		});

		// Check tmux keyboard setup asynchronously
		this.checkTmuxKeyboardSetup().then((warning) => {
			if (warning) {
				this.showWarning(warning);
			}
		});

		// Show startup warnings
		const {
			migratedProviders,
			startupDiagnostics,
			modelFallbackMessage,
			initialMessage,
			initialImages,
			initialMessages,
		} = this.options;

		for (const diagnostic of startupDiagnostics ?? []) {
			if (diagnostic.type === "error") {
				this.showError(diagnostic.message);
			} else if (diagnostic.type === "warning") {
				this.showWarning(diagnostic.message);
			} else {
				this.showStatus(diagnostic.message);
			}
		}

		if (migratedProviders && migratedProviders.length > 0) {
			this.showWarning(`Migrated credentials to auth.json: ${migratedProviders.join(", ")}`);
		}

		const modelsJsonError = this.session.modelRuntime.getError();
		if (modelsJsonError) {
			this.showError(`models.json error: ${modelsJsonError}`);
		}

		if (modelFallbackMessage) {
			this.showWarning(modelFallbackMessage);
		}

		const crash = takeUnnotifiedCrash();
		if (crash) {
			const when = new Date(crash.timestamp).toLocaleString();
			this.showWarning(`${APP_NAME} crashed on ${when} (${crash.message}).`);
		}

		void this.maybeWarnAboutAnthropicSubscriptionAuth();

		// Process initial messages
		if (initialMessage) {
			try {
				await this.session.prompt(initialMessage, { images: initialImages });
			} catch (error: unknown) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				this.showError(errorMessage);
			}
		}

		if (initialMessages) {
			for (const message of initialMessages) {
				try {
					await this.session.prompt(message);
				} catch (error: unknown) {
					const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
					this.showError(errorMessage);
				}
			}
		}

		// Main interactive loop
		while (true) {
			const userInput = await this.getUserInput();
			try {
				await this.session.prompt(userInput);
			} catch (error: unknown) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				this.showError(errorMessage);
			}
		}
	}

	async checkForPackageUpdates(): Promise<string[]> {
		if (process.env.PI_OFFLINE) {
			return [];
		}

		try {
			const packageManager = new DefaultPackageManager({
				cwd: this.sessionManager.getCwd(),
				agentDir: getAgentDir(),
				settingsManager: this.settingsManager,
			});
			const updates = await packageManager.checkForAvailableUpdates();
			return updates.map((update) => update.displayName);
		} catch {
			return [];
		}
	}

	async checkTmuxKeyboardSetup(): Promise<string | undefined> {
		if (!process.env.TMUX) return undefined;

		const runTmuxShow = (option: string): Promise<string | undefined> => {
			return new Promise((resolve) => {
				const proc = spawn("tmux", ["show", "-gv", option], {
					stdio: ["ignore", "pipe", "ignore"],
				});
				let stdout = "";
				const timer = setTimeout(() => {
					proc.kill();
					resolve(undefined);
				}, 2000);

				proc.stdout?.on("data", (data) => {
					stdout += data.toString();
				});
				proc.on("error", () => {
					clearTimeout(timer);
					resolve(undefined);
				});
				proc.on("close", (code) => {
					clearTimeout(timer);
					resolve(code === 0 ? stdout.trim() : undefined);
				});
			});
		};

		const [extendedKeys, extendedKeysFormat] = await Promise.all([
			runTmuxShow("extended-keys"),
			runTmuxShow("extended-keys-format"),
		]);

		// If we couldn't query tmux (timeout, sandbox, etc.), don't warn
		if (extendedKeys === undefined) return undefined;

		if (extendedKeys !== "on" && extendedKeys !== "always") {
			return "tmux extended-keys is off. Modified Enter keys may not work. Add `set -g extended-keys on` to ~/.tmux.conf and restart tmux.";
		}

		if (extendedKeysFormat === "xterm") {
			return "tmux extended-keys-format is xterm. Pi works best with csi-u. Add `set -g extended-keys-format csi-u` to ~/.tmux.conf and restart tmux.";
		}

		return undefined;
	}

	getMarkdownThemeWithSettings(): MarkdownTheme {
		return {
			...getMarkdownTheme(),
			codeBlockIndent: this.settingsManager.getCodeBlockIndent(),
		};
	}

	// =========================================================================
	// Extension System

	// =========================================================================
	// Key Handlers

	// =========================================================================
	// UI helpers

	// =========================================================================
	// Selectors

	// =========================================================================
	// Command handlers


	// --- Partition delegates ---
	formatDisplayPath(...args: Parameters<typeof extensionHost.formatDisplayPath>): ReturnType<typeof extensionHost.formatDisplayPath> {
		return extensionHost.formatDisplayPath.call(this, ...args) as ReturnType<typeof extensionHost.formatDisplayPath>;
	}
	formatExtensionDisplayPath(...args: Parameters<typeof extensionHost.formatExtensionDisplayPath>): ReturnType<typeof extensionHost.formatExtensionDisplayPath> {
		return extensionHost.formatExtensionDisplayPath.call(this, ...args) as ReturnType<typeof extensionHost.formatExtensionDisplayPath>;
	}
	formatContextPath(...args: Parameters<typeof extensionHost.formatContextPath>): ReturnType<typeof extensionHost.formatContextPath> {
		return extensionHost.formatContextPath.call(this, ...args) as ReturnType<typeof extensionHost.formatContextPath>;
	}
	getStartupExpansionState(...args: Parameters<typeof extensionHost.getStartupExpansionState>): ReturnType<typeof extensionHost.getStartupExpansionState> {
		return extensionHost.getStartupExpansionState.call(this, ...args) as ReturnType<typeof extensionHost.getStartupExpansionState>;
	}
	shouldShowStartupHeader(...args: Parameters<typeof extensionHost.shouldShowStartupHeader>): ReturnType<typeof extensionHost.shouldShowStartupHeader> {
		return extensionHost.shouldShowStartupHeader.call(this, ...args) as ReturnType<typeof extensionHost.shouldShowStartupHeader>;
	}
	shouldShowStartupDetails(...args: Parameters<typeof extensionHost.shouldShowStartupDetails>): ReturnType<typeof extensionHost.shouldShowStartupDetails> {
		return extensionHost.shouldShowStartupDetails.call(this, ...args) as ReturnType<typeof extensionHost.shouldShowStartupDetails>;
	}
	getShortPath(...args: Parameters<typeof extensionHost.getShortPath>): ReturnType<typeof extensionHost.getShortPath> {
		return extensionHost.getShortPath.call(this, ...args) as ReturnType<typeof extensionHost.getShortPath>;
	}
	getCompactPathLabel(...args: Parameters<typeof extensionHost.getCompactPathLabel>): ReturnType<typeof extensionHost.getCompactPathLabel> {
		return extensionHost.getCompactPathLabel.call(this, ...args) as ReturnType<typeof extensionHost.getCompactPathLabel>;
	}
	getCompactPackageSourceLabel(...args: Parameters<typeof extensionHost.getCompactPackageSourceLabel>): ReturnType<typeof extensionHost.getCompactPackageSourceLabel> {
		return extensionHost.getCompactPackageSourceLabel.call(this, ...args) as ReturnType<typeof extensionHost.getCompactPackageSourceLabel>;
	}
	getCompactExtensionLabel(...args: Parameters<typeof extensionHost.getCompactExtensionLabel>): ReturnType<typeof extensionHost.getCompactExtensionLabel> {
		return extensionHost.getCompactExtensionLabel.call(this, ...args) as ReturnType<typeof extensionHost.getCompactExtensionLabel>;
	}
	getCompactDisplayPathSegments(...args: Parameters<typeof extensionHost.getCompactDisplayPathSegments>): ReturnType<typeof extensionHost.getCompactDisplayPathSegments> {
		return extensionHost.getCompactDisplayPathSegments.call(this, ...args) as ReturnType<typeof extensionHost.getCompactDisplayPathSegments>;
	}
	getCompactNonPackageExtensionLabel(...args: Parameters<typeof extensionHost.getCompactNonPackageExtensionLabel>): ReturnType<typeof extensionHost.getCompactNonPackageExtensionLabel> {
		return extensionHost.getCompactNonPackageExtensionLabel.call(this, ...args) as ReturnType<typeof extensionHost.getCompactNonPackageExtensionLabel>;
	}
	getCompactExtensionLabels(...args: Parameters<typeof extensionHost.getCompactExtensionLabels>): ReturnType<typeof extensionHost.getCompactExtensionLabels> {
		return extensionHost.getCompactExtensionLabels.call(this, ...args) as ReturnType<typeof extensionHost.getCompactExtensionLabels>;
	}
	getDisplaySourceInfo(...args: Parameters<typeof extensionHost.getDisplaySourceInfo>): ReturnType<typeof extensionHost.getDisplaySourceInfo> {
		return extensionHost.getDisplaySourceInfo.call(this, ...args) as ReturnType<typeof extensionHost.getDisplaySourceInfo>;
	}
	getScopeGroup(...args: Parameters<typeof extensionHost.getScopeGroup>): ReturnType<typeof extensionHost.getScopeGroup> {
		return extensionHost.getScopeGroup.call(this, ...args) as ReturnType<typeof extensionHost.getScopeGroup>;
	}
	isPackageSource(...args: Parameters<typeof extensionHost.isPackageSource>): ReturnType<typeof extensionHost.isPackageSource> {
		return extensionHost.isPackageSource.call(this, ...args) as ReturnType<typeof extensionHost.isPackageSource>;
	}
	buildScopeGroups(...args: Parameters<typeof extensionHost.buildScopeGroups>): ReturnType<typeof extensionHost.buildScopeGroups> {
		return extensionHost.buildScopeGroups.call(this, ...args) as ReturnType<typeof extensionHost.buildScopeGroups>;
	}
	formatScopeGroups(...args: Parameters<typeof extensionHost.formatScopeGroups>): ReturnType<typeof extensionHost.formatScopeGroups> {
		return extensionHost.formatScopeGroups.call(this, ...args) as ReturnType<typeof extensionHost.formatScopeGroups>;
	}
	findSourceInfoForPath(...args: Parameters<typeof extensionHost.findSourceInfoForPath>): ReturnType<typeof extensionHost.findSourceInfoForPath> {
		return extensionHost.findSourceInfoForPath.call(this, ...args) as ReturnType<typeof extensionHost.findSourceInfoForPath>;
	}
	formatPathWithSource(...args: Parameters<typeof extensionHost.formatPathWithSource>): ReturnType<typeof extensionHost.formatPathWithSource> {
		return extensionHost.formatPathWithSource.call(this, ...args) as ReturnType<typeof extensionHost.formatPathWithSource>;
	}
	formatDiagnostics(...args: Parameters<typeof extensionHost.formatDiagnostics>): ReturnType<typeof extensionHost.formatDiagnostics> {
		return extensionHost.formatDiagnostics.call(this, ...args) as ReturnType<typeof extensionHost.formatDiagnostics>;
	}
	showLoadedResources(...args: Parameters<typeof extensionHost.showLoadedResources>): ReturnType<typeof extensionHost.showLoadedResources> {
		return extensionHost.showLoadedResources.call(this, ...args) as ReturnType<typeof extensionHost.showLoadedResources>;
	}
	bindCurrentSessionExtensions(...args: Parameters<typeof extensionHost.bindCurrentSessionExtensions>): ReturnType<typeof extensionHost.bindCurrentSessionExtensions> {
		return extensionHost.bindCurrentSessionExtensions.call(this, ...args) as ReturnType<typeof extensionHost.bindCurrentSessionExtensions>;
	}
	applyFullscreenScrollbarSetting(...args: Parameters<typeof extensionHost.applyFullscreenScrollbarSetting>): ReturnType<typeof extensionHost.applyFullscreenScrollbarSetting> {
		return extensionHost.applyFullscreenScrollbarSetting.call(this, ...args) as ReturnType<typeof extensionHost.applyFullscreenScrollbarSetting>;
	}
	ensurePngTranscoder(...args: Parameters<typeof extensionHost.ensurePngTranscoder>): ReturnType<typeof extensionHost.ensurePngTranscoder> {
		return extensionHost.ensurePngTranscoder.call(this, ...args) as ReturnType<typeof extensionHost.ensurePngTranscoder>;
	}
	applyRuntimeSettings(...args: Parameters<typeof extensionHost.applyRuntimeSettings>): ReturnType<typeof extensionHost.applyRuntimeSettings> {
		return extensionHost.applyRuntimeSettings.call(this, ...args) as ReturnType<typeof extensionHost.applyRuntimeSettings>;
	}
	rebindCurrentSession(...args: Parameters<typeof extensionHost.rebindCurrentSession>): ReturnType<typeof extensionHost.rebindCurrentSession> {
		return extensionHost.rebindCurrentSession.call(this, ...args) as ReturnType<typeof extensionHost.rebindCurrentSession>;
	}
	handleFatalRuntimeError(...args: Parameters<typeof extensionHost.handleFatalRuntimeError>): ReturnType<typeof extensionHost.handleFatalRuntimeError> {
		return extensionHost.handleFatalRuntimeError.call(this, ...args) as ReturnType<typeof extensionHost.handleFatalRuntimeError>;
	}
	getCrashExtensionHint(...args: Parameters<typeof extensionHost.getCrashExtensionHint>): ReturnType<typeof extensionHost.getCrashExtensionHint> {
		return extensionHost.getCrashExtensionHint.call(this, ...args) as ReturnType<typeof extensionHost.getCrashExtensionHint>;
	}
	recordCrash(...args: Parameters<typeof extensionHost.recordCrash>): ReturnType<typeof extensionHost.recordCrash> {
		return extensionHost.recordCrash.call(this, ...args) as ReturnType<typeof extensionHost.recordCrash>;
	}
	maybeWarnInstallChanged(...args: Parameters<typeof extensionHost.maybeWarnInstallChanged>): ReturnType<typeof extensionHost.maybeWarnInstallChanged> {
		return extensionHost.maybeWarnInstallChanged.call(this, ...args) as ReturnType<typeof extensionHost.maybeWarnInstallChanged>;
	}
	maybeShowInstallChangeWarning(...args: Parameters<typeof extensionHost.maybeShowInstallChangeWarning>): ReturnType<typeof extensionHost.maybeShowInstallChangeWarning> {
		return extensionHost.maybeShowInstallChangeWarning.call(this, ...args) as ReturnType<typeof extensionHost.maybeShowInstallChangeWarning>;
	}
	applyScheduledStreamingContent(...args: Parameters<typeof extensionHost.applyScheduledStreamingContent>): ReturnType<typeof extensionHost.applyScheduledStreamingContent> {
		return extensionHost.applyScheduledStreamingContent.call(this, ...args) as ReturnType<typeof extensionHost.applyScheduledStreamingContent>;
	}
	settleStreamingOutputPaints(...args: Parameters<typeof extensionHost.settleStreamingOutputPaints>): ReturnType<typeof extensionHost.settleStreamingOutputPaints> {
		return extensionHost.settleStreamingOutputPaints.call(this, ...args) as ReturnType<typeof extensionHost.settleStreamingOutputPaints>;
	}
	dropStreamingOutputPaints(...args: Parameters<typeof extensionHost.dropStreamingOutputPaints>): ReturnType<typeof extensionHost.dropStreamingOutputPaints> {
		return extensionHost.dropStreamingOutputPaints.call(this, ...args) as ReturnType<typeof extensionHost.dropStreamingOutputPaints>;
	}
	renderCurrentSessionState(...args: Parameters<typeof extensionHost.renderCurrentSessionState>): ReturnType<typeof extensionHost.renderCurrentSessionState> {
		return extensionHost.renderCurrentSessionState.call(this, ...args) as ReturnType<typeof extensionHost.renderCurrentSessionState>;
	}
	getRegisteredToolDefinition(...args: Parameters<typeof extensionHost.getRegisteredToolDefinition>): ReturnType<typeof extensionHost.getRegisteredToolDefinition> {
		return extensionHost.getRegisteredToolDefinition.call(this, ...args) as ReturnType<typeof extensionHost.getRegisteredToolDefinition>;
	}
	getMarkdownTransformers(...args: Parameters<typeof extensionHost.getMarkdownTransformers>): ReturnType<typeof extensionHost.getMarkdownTransformers> {
		return extensionHost.getMarkdownTransformers.call(this, ...args) as ReturnType<typeof extensionHost.getMarkdownTransformers>;
	}
	setupExtensionShortcuts(...args: Parameters<typeof extensionHost.setupExtensionShortcuts>): ReturnType<typeof extensionHost.setupExtensionShortcuts> {
		return extensionHost.setupExtensionShortcuts.call(this, ...args) as ReturnType<typeof extensionHost.setupExtensionShortcuts>;
	}
	invalidateActiveFooter(...args: Parameters<typeof extensionHost.invalidateActiveFooter>): ReturnType<typeof extensionHost.invalidateActiveFooter> {
		return extensionHost.invalidateActiveFooter.call(this, ...args) as ReturnType<typeof extensionHost.invalidateActiveFooter>;
	}
	setExtensionStatus(...args: Parameters<typeof extensionHost.setExtensionStatus>): ReturnType<typeof extensionHost.setExtensionStatus> {
		return extensionHost.setExtensionStatus.call(this, ...args) as ReturnType<typeof extensionHost.setExtensionStatus>;
	}
	setEditorWorkingStatusIndicator(...args: Parameters<typeof extensionHost.setEditorWorkingStatusIndicator>): ReturnType<typeof extensionHost.setEditorWorkingStatusIndicator> {
		return extensionHost.setEditorWorkingStatusIndicator.call(this, ...args) as ReturnType<typeof extensionHost.setEditorWorkingStatusIndicator>;
	}
	showStatusIndicator(...args: Parameters<typeof extensionHost.showStatusIndicator>): ReturnType<typeof extensionHost.showStatusIndicator> {
		return extensionHost.showStatusIndicator.call(this, ...args) as ReturnType<typeof extensionHost.showStatusIndicator>;
	}
	clearStatusIndicator(...args: Parameters<typeof extensionHost.clearStatusIndicator>): ReturnType<typeof extensionHost.clearStatusIndicator> {
		return extensionHost.clearStatusIndicator.call(this, ...args) as ReturnType<typeof extensionHost.clearStatusIndicator>;
	}
	showWorkingStatusIndicator(...args: Parameters<typeof extensionHost.showWorkingStatusIndicator>): ReturnType<typeof extensionHost.showWorkingStatusIndicator> {
		return extensionHost.showWorkingStatusIndicator.call(this, ...args) as ReturnType<typeof extensionHost.showWorkingStatusIndicator>;
	}
	setWorkingVisible(...args: Parameters<typeof extensionHost.setWorkingVisible>): ReturnType<typeof extensionHost.setWorkingVisible> {
		return extensionHost.setWorkingVisible.call(this, ...args) as ReturnType<typeof extensionHost.setWorkingVisible>;
	}
	setWorkingIndicator(...args: Parameters<typeof extensionHost.setWorkingIndicator>): ReturnType<typeof extensionHost.setWorkingIndicator> {
		return extensionHost.setWorkingIndicator.call(this, ...args) as ReturnType<typeof extensionHost.setWorkingIndicator>;
	}
	setHiddenThinkingLabel(...args: Parameters<typeof extensionHost.setHiddenThinkingLabel>): ReturnType<typeof extensionHost.setHiddenThinkingLabel> {
		return extensionHost.setHiddenThinkingLabel.call(this, ...args) as ReturnType<typeof extensionHost.setHiddenThinkingLabel>;
	}
	setExtensionWidget(...args: Parameters<typeof extensionHost.setExtensionWidget>): ReturnType<typeof extensionHost.setExtensionWidget> {
		return extensionHost.setExtensionWidget.call(this, ...args) as ReturnType<typeof extensionHost.setExtensionWidget>;
	}
	clearExtensionWidgets(...args: Parameters<typeof extensionHost.clearExtensionWidgets>): ReturnType<typeof extensionHost.clearExtensionWidgets> {
		return extensionHost.clearExtensionWidgets.call(this, ...args) as ReturnType<typeof extensionHost.clearExtensionWidgets>;
	}
	resetExtensionUI(...args: Parameters<typeof extensionHost.resetExtensionUI>): ReturnType<typeof extensionHost.resetExtensionUI> {
		return extensionHost.resetExtensionUI.call(this, ...args) as ReturnType<typeof extensionHost.resetExtensionUI>;
	}
	renderWidgets(...args: Parameters<typeof extensionHost.renderWidgets>): ReturnType<typeof extensionHost.renderWidgets> {
		return extensionHost.renderWidgets.call(this, ...args) as ReturnType<typeof extensionHost.renderWidgets>;
	}
	renderWidgetContainer(...args: Parameters<typeof extensionHost.renderWidgetContainer>): ReturnType<typeof extensionHost.renderWidgetContainer> {
		return extensionHost.renderWidgetContainer.call(this, ...args) as ReturnType<typeof extensionHost.renderWidgetContainer>;
	}
	setExtensionFooter(...args: Parameters<typeof extensionHost.setExtensionFooter>): ReturnType<typeof extensionHost.setExtensionFooter> {
		return extensionHost.setExtensionFooter.call(this, ...args) as ReturnType<typeof extensionHost.setExtensionFooter>;
	}
	setExtensionHeader(...args: Parameters<typeof extensionHost.setExtensionHeader>): ReturnType<typeof extensionHost.setExtensionHeader> {
		return extensionHost.setExtensionHeader.call(this, ...args) as ReturnType<typeof extensionHost.setExtensionHeader>;
	}
	addExtensionTerminalInputListener(...args: Parameters<typeof extensionHost.addExtensionTerminalInputListener>): ReturnType<typeof extensionHost.addExtensionTerminalInputListener> {
		return extensionHost.addExtensionTerminalInputListener.call(this, ...args) as ReturnType<typeof extensionHost.addExtensionTerminalInputListener>;
	}
	rebindExtensionTerminalInputListeners(...args: Parameters<typeof extensionHost.rebindExtensionTerminalInputListeners>): ReturnType<typeof extensionHost.rebindExtensionTerminalInputListeners> {
		return extensionHost.rebindExtensionTerminalInputListeners.call(this, ...args) as ReturnType<typeof extensionHost.rebindExtensionTerminalInputListeners>;
	}
	clearExtensionTerminalInputListeners(...args: Parameters<typeof extensionHost.clearExtensionTerminalInputListeners>): ReturnType<typeof extensionHost.clearExtensionTerminalInputListeners> {
		return extensionHost.clearExtensionTerminalInputListeners.call(this, ...args) as ReturnType<typeof extensionHost.clearExtensionTerminalInputListeners>;
	}
	createProjectTrustContext(...args: Parameters<typeof extensionHost.createProjectTrustContext>): ReturnType<typeof extensionHost.createProjectTrustContext> {
		return extensionHost.createProjectTrustContext.call(this, ...args) as ReturnType<typeof extensionHost.createProjectTrustContext>;
	}
	createExtensionUIContext(...args: Parameters<typeof extensionHost.createExtensionUIContext>): ReturnType<typeof extensionHost.createExtensionUIContext> {
		return extensionHost.createExtensionUIContext.call(this, ...args) as ReturnType<typeof extensionHost.createExtensionUIContext>;
	}
	setEditorSlotDialogFocus(...args: Parameters<typeof extensionHost.setEditorSlotDialogFocus>): ReturnType<typeof extensionHost.setEditorSlotDialogFocus> {
		return extensionHost.setEditorSlotDialogFocus.call(this, ...args) as ReturnType<typeof extensionHost.setEditorSlotDialogFocus>;
	}
	pushExtensionDialog(...args: Parameters<typeof extensionHost.pushExtensionDialog>): ReturnType<typeof extensionHost.pushExtensionDialog> {
		return extensionHost.pushExtensionDialog.call(this, ...args) as ReturnType<typeof extensionHost.pushExtensionDialog>;
	}
	removeExtensionDialog(...args: Parameters<typeof extensionHost.removeExtensionDialog>): ReturnType<typeof extensionHost.removeExtensionDialog> {
		return extensionHost.removeExtensionDialog.call(this, ...args) as ReturnType<typeof extensionHost.removeExtensionDialog>;
	}
	showTopExtensionDialog(...args: Parameters<typeof extensionHost.showTopExtensionDialog>): ReturnType<typeof extensionHost.showTopExtensionDialog> {
		return extensionHost.showTopExtensionDialog.call(this, ...args) as ReturnType<typeof extensionHost.showTopExtensionDialog>;
	}
	showExtensionSelector(...args: Parameters<typeof extensionHost.showExtensionSelector>): ReturnType<typeof extensionHost.showExtensionSelector> {
		return extensionHost.showExtensionSelector.call(this, ...args) as ReturnType<typeof extensionHost.showExtensionSelector>;
	}
	showExtensionConfirm(...args: Parameters<typeof extensionHost.showExtensionConfirm>): ReturnType<typeof extensionHost.showExtensionConfirm> {
		return extensionHost.showExtensionConfirm.call(this, ...args) as ReturnType<typeof extensionHost.showExtensionConfirm>;
	}
	promptForMissingSessionCwd(...args: Parameters<typeof extensionHost.promptForMissingSessionCwd>): ReturnType<typeof extensionHost.promptForMissingSessionCwd> {
		return extensionHost.promptForMissingSessionCwd.call(this, ...args) as ReturnType<typeof extensionHost.promptForMissingSessionCwd>;
	}
	showExtensionInput(...args: Parameters<typeof extensionHost.showExtensionInput>): ReturnType<typeof extensionHost.showExtensionInput> {
		return extensionHost.showExtensionInput.call(this, ...args) as ReturnType<typeof extensionHost.showExtensionInput>;
	}
	showExtensionEditor(...args: Parameters<typeof extensionHost.showExtensionEditor>): ReturnType<typeof extensionHost.showExtensionEditor> {
		return extensionHost.showExtensionEditor.call(this, ...args) as ReturnType<typeof extensionHost.showExtensionEditor>;
	}
	setCustomEditorComponent(...args: Parameters<typeof extensionHost.setCustomEditorComponent>): ReturnType<typeof extensionHost.setCustomEditorComponent> {
		return extensionHost.setCustomEditorComponent.call(this, ...args) as ReturnType<typeof extensionHost.setCustomEditorComponent>;
	}
	showExtensionNotify(...args: Parameters<typeof extensionHost.showExtensionNotify>): ReturnType<typeof extensionHost.showExtensionNotify> {
		return extensionHost.showExtensionNotify.call(this, ...args) as ReturnType<typeof extensionHost.showExtensionNotify>;
	}
	showExtensionError(...args: Parameters<typeof extensionHost.showExtensionError>): ReturnType<typeof extensionHost.showExtensionError> {
		return extensionHost.showExtensionError.call(this, ...args) as ReturnType<typeof extensionHost.showExtensionError>;
	}
	setupKeyHandlers(...args: Parameters<typeof keyHandlers.setupKeyHandlers>): ReturnType<typeof keyHandlers.setupKeyHandlers> {
		return keyHandlers.setupKeyHandlers.call(this, ...args) as ReturnType<typeof keyHandlers.setupKeyHandlers>;
	}
	handleClipboardPaste(...args: Parameters<typeof keyHandlers.handleClipboardPaste>): ReturnType<typeof keyHandlers.handleClipboardPaste> {
		return keyHandlers.handleClipboardPaste.call(this, ...args) as ReturnType<typeof keyHandlers.handleClipboardPaste>;
	}
	handleStartupSubmit(...args: Parameters<typeof keyHandlers.handleStartupSubmit>): ReturnType<typeof keyHandlers.handleStartupSubmit> {
		return keyHandlers.handleStartupSubmit.call(this, ...args) as ReturnType<typeof keyHandlers.handleStartupSubmit>;
	}
	setupEditorSubmitHandler(...args: Parameters<typeof keyHandlers.setupEditorSubmitHandler>): ReturnType<typeof keyHandlers.setupEditorSubmitHandler> {
		return keyHandlers.setupEditorSubmitHandler.call(this, ...args) as ReturnType<typeof keyHandlers.setupEditorSubmitHandler>;
	}
	subscribeToAgent(...args: Parameters<typeof keyHandlers.subscribeToAgent>): ReturnType<typeof keyHandlers.subscribeToAgent> {
		return keyHandlers.subscribeToAgent.call(this, ...args) as ReturnType<typeof keyHandlers.subscribeToAgent>;
	}
	handleEvent(...args: Parameters<typeof keyHandlers.handleEvent>): ReturnType<typeof keyHandlers.handleEvent> {
		return keyHandlers.handleEvent.call(this, ...args) as ReturnType<typeof keyHandlers.handleEvent>;
	}
	getUserMessageText(...args: Parameters<typeof keyHandlers.getUserMessageText>): ReturnType<typeof keyHandlers.getUserMessageText> {
		return keyHandlers.getUserMessageText.call(this, ...args) as ReturnType<typeof keyHandlers.getUserMessageText>;
	}
	showManagedToolStatus(...args: Parameters<typeof keyHandlers.showManagedToolStatus>): ReturnType<typeof keyHandlers.showManagedToolStatus> {
		return keyHandlers.showManagedToolStatus.call(this, ...args) as ReturnType<typeof keyHandlers.showManagedToolStatus>;
	}
	showStatus(...args: Parameters<typeof keyHandlers.showStatus>): ReturnType<typeof keyHandlers.showStatus> {
		return keyHandlers.showStatus.call(this, ...args) as ReturnType<typeof keyHandlers.showStatus>;
	}
	addCustomEntryToChat(...args: Parameters<typeof keyHandlers.addCustomEntryToChat>): ReturnType<typeof keyHandlers.addCustomEntryToChat> {
		return keyHandlers.addCustomEntryToChat.call(this, ...args) as ReturnType<typeof keyHandlers.addCustomEntryToChat>;
	}
	addMessageToChat(...args: Parameters<typeof keyHandlers.addMessageToChat>): ReturnType<typeof keyHandlers.addMessageToChat> {
		return keyHandlers.addMessageToChat.call(this, ...args) as ReturnType<typeof keyHandlers.addMessageToChat>;
	}
	renderSessionItems(...args: Parameters<typeof keyHandlers.renderSessionItems>): ReturnType<typeof keyHandlers.renderSessionItems> {
		return keyHandlers.renderSessionItems.call(this, ...args) as ReturnType<typeof keyHandlers.renderSessionItems>;
	}
	entriesToRenderItems(...args: Parameters<typeof keyHandlers.entriesToRenderItems>): ReturnType<typeof keyHandlers.entriesToRenderItems> {
		return keyHandlers.entriesToRenderItems.call(this, ...args) as ReturnType<typeof keyHandlers.entriesToRenderItems>;
	}
	renderSessionEntries(...args: Parameters<typeof keyHandlers.renderSessionEntries>): ReturnType<typeof keyHandlers.renderSessionEntries> {
		return keyHandlers.renderSessionEntries.call(this, ...args) as ReturnType<typeof keyHandlers.renderSessionEntries>;
	}
	syncContextUiState(...args: Parameters<typeof keyHandlers.syncContextUiState>): ReturnType<typeof keyHandlers.syncContextUiState> {
		return keyHandlers.syncContextUiState.call(this, ...args) as ReturnType<typeof keyHandlers.syncContextUiState>;
	}
	mountContextUiWindow(...args: Parameters<typeof keyHandlers.mountContextUiWindow>): ReturnType<typeof keyHandlers.mountContextUiWindow> {
		return keyHandlers.mountContextUiWindow.call(this, ...args) as ReturnType<typeof keyHandlers.mountContextUiWindow>;
	}
	onTranscriptScroll(...args: Parameters<typeof keyHandlers.onTranscriptScroll>): ReturnType<typeof keyHandlers.onTranscriptScroll> {
		return keyHandlers.onTranscriptScroll.call(this, ...args) as ReturnType<typeof keyHandlers.onTranscriptScroll>;
	}
	loadOlderContextUi(...args: Parameters<typeof keyHandlers.loadOlderContextUi>): ReturnType<typeof keyHandlers.loadOlderContextUi> {
		return keyHandlers.loadOlderContextUi.call(this, ...args) as ReturnType<typeof keyHandlers.loadOlderContextUi>;
	}
	addCacheWarmingUsage(...args: Parameters<typeof keyHandlers.addCacheWarmingUsage>): ReturnType<typeof keyHandlers.addCacheWarmingUsage> {
		return keyHandlers.addCacheWarmingUsage.call(this, ...args) as ReturnType<typeof keyHandlers.addCacheWarmingUsage>;
	}
	addCompactionCostNotice(...args: Parameters<typeof keyHandlers.addCompactionCostNotice>): ReturnType<typeof keyHandlers.addCompactionCostNotice> {
		return keyHandlers.addCompactionCostNotice.call(this, ...args) as ReturnType<typeof keyHandlers.addCompactionCostNotice>;
	}
	maybeShowThinkingDropNotice(...args: Parameters<typeof keyHandlers.maybeShowThinkingDropNotice>): ReturnType<typeof keyHandlers.maybeShowThinkingDropNotice> {
		return keyHandlers.maybeShowThinkingDropNotice.call(this, ...args) as ReturnType<typeof keyHandlers.maybeShowThinkingDropNotice>;
	}
	maybeShowCacheMissNotice(...args: Parameters<typeof keyHandlers.maybeShowCacheMissNotice>): ReturnType<typeof keyHandlers.maybeShowCacheMissNotice> {
		return keyHandlers.maybeShowCacheMissNotice.call(this, ...args) as ReturnType<typeof keyHandlers.maybeShowCacheMissNotice>;
	}
	addCacheMissNotice(...args: Parameters<typeof keyHandlers.addCacheMissNotice>): ReturnType<typeof keyHandlers.addCacheMissNotice> {
		return keyHandlers.addCacheMissNotice.call(this, ...args) as ReturnType<typeof keyHandlers.addCacheMissNotice>;
	}
	renderInitialMessages(...args: Parameters<typeof keyHandlers.renderInitialMessages>): ReturnType<typeof keyHandlers.renderInitialMessages> {
		return keyHandlers.renderInitialMessages.call(this, ...args) as ReturnType<typeof keyHandlers.renderInitialMessages>;
	}
	renderProjectTrustWarningIfNeeded(...args: Parameters<typeof keyHandlers.renderProjectTrustWarningIfNeeded>): ReturnType<typeof keyHandlers.renderProjectTrustWarningIfNeeded> {
		return keyHandlers.renderProjectTrustWarningIfNeeded.call(this, ...args) as ReturnType<typeof keyHandlers.renderProjectTrustWarningIfNeeded>;
	}
	getUserInput(...args: Parameters<typeof keyHandlers.getUserInput>): ReturnType<typeof keyHandlers.getUserInput> {
		return keyHandlers.getUserInput.call(this, ...args) as ReturnType<typeof keyHandlers.getUserInput>;
	}
	rebuildChatFromMessages(...args: Parameters<typeof keyHandlers.rebuildChatFromMessages>): ReturnType<typeof keyHandlers.rebuildChatFromMessages> {
		return keyHandlers.rebuildChatFromMessages.call(this, ...args) as ReturnType<typeof keyHandlers.rebuildChatFromMessages>;
	}
	handleCtrlC(...args: Parameters<typeof keyHandlers.handleCtrlC>): ReturnType<typeof keyHandlers.handleCtrlC> {
		return keyHandlers.handleCtrlC.call(this, ...args) as ReturnType<typeof keyHandlers.handleCtrlC>;
	}
	handleCtrlD(...args: Parameters<typeof keyHandlers.handleCtrlD>): ReturnType<typeof keyHandlers.handleCtrlD> {
		return keyHandlers.handleCtrlD.call(this, ...args) as ReturnType<typeof keyHandlers.handleCtrlD>;
	}
	shutdown(...args: Parameters<typeof keyHandlers.shutdown>): ReturnType<typeof keyHandlers.shutdown> {
		return keyHandlers.shutdown.call(this, ...args) as ReturnType<typeof keyHandlers.shutdown>;
	}
	emergencyTerminalExit(...args: Parameters<typeof keyHandlers.emergencyTerminalExit>): ReturnType<typeof keyHandlers.emergencyTerminalExit> {
		return keyHandlers.emergencyTerminalExit.call(this, ...args) as ReturnType<typeof keyHandlers.emergencyTerminalExit>;
	}
	uncaughtCrash(...args: Parameters<typeof keyHandlers.uncaughtCrash>): ReturnType<typeof keyHandlers.uncaughtCrash> {
		return keyHandlers.uncaughtCrash.call(this, ...args) as ReturnType<typeof keyHandlers.uncaughtCrash>;
	}
	checkShutdownRequested(...args: Parameters<typeof keyHandlers.checkShutdownRequested>): ReturnType<typeof keyHandlers.checkShutdownRequested> {
		return keyHandlers.checkShutdownRequested.call(this, ...args) as ReturnType<typeof keyHandlers.checkShutdownRequested>;
	}
	registerSignalHandlers(...args: Parameters<typeof keyHandlers.registerSignalHandlers>): ReturnType<typeof keyHandlers.registerSignalHandlers> {
		return keyHandlers.registerSignalHandlers.call(this, ...args) as ReturnType<typeof keyHandlers.registerSignalHandlers>;
	}
	unregisterSignalHandlers(...args: Parameters<typeof keyHandlers.unregisterSignalHandlers>): ReturnType<typeof keyHandlers.unregisterSignalHandlers> {
		return keyHandlers.unregisterSignalHandlers.call(this, ...args) as ReturnType<typeof keyHandlers.unregisterSignalHandlers>;
	}
	handleCtrlZ(...args: Parameters<typeof keyHandlers.handleCtrlZ>): ReturnType<typeof keyHandlers.handleCtrlZ> {
		return keyHandlers.handleCtrlZ.call(this, ...args) as ReturnType<typeof keyHandlers.handleCtrlZ>;
	}
	handleFollowUp(...args: Parameters<typeof keyHandlers.handleFollowUp>): ReturnType<typeof keyHandlers.handleFollowUp> {
		return keyHandlers.handleFollowUp.call(this, ...args) as ReturnType<typeof keyHandlers.handleFollowUp>;
	}
	handleDequeue(...args: Parameters<typeof keyHandlers.handleDequeue>): ReturnType<typeof keyHandlers.handleDequeue> {
		return keyHandlers.handleDequeue.call(this, ...args) as ReturnType<typeof keyHandlers.handleDequeue>;
	}
	updateEditorBorderColor(...args: Parameters<typeof keyHandlers.updateEditorBorderColor>): ReturnType<typeof keyHandlers.updateEditorBorderColor> {
		return keyHandlers.updateEditorBorderColor.call(this, ...args) as ReturnType<typeof keyHandlers.updateEditorBorderColor>;
	}
	cycleThinkingLevel(...args: Parameters<typeof keyHandlers.cycleThinkingLevel>): ReturnType<typeof keyHandlers.cycleThinkingLevel> {
		return keyHandlers.cycleThinkingLevel.call(this, ...args) as ReturnType<typeof keyHandlers.cycleThinkingLevel>;
	}
	cycleModel(...args: Parameters<typeof keyHandlers.cycleModel>): ReturnType<typeof keyHandlers.cycleModel> {
		return keyHandlers.cycleModel.call(this, ...args) as ReturnType<typeof keyHandlers.cycleModel>;
	}
	toggleToolOutputExpansion(...args: Parameters<typeof keyHandlers.toggleToolOutputExpansion>): ReturnType<typeof keyHandlers.toggleToolOutputExpansion> {
		return keyHandlers.toggleToolOutputExpansion.call(this, ...args) as ReturnType<typeof keyHandlers.toggleToolOutputExpansion>;
	}
	setToolsExpanded(...args: Parameters<typeof keyHandlers.setToolsExpanded>): ReturnType<typeof keyHandlers.setToolsExpanded> {
		return keyHandlers.setToolsExpanded.call(this, ...args) as ReturnType<typeof keyHandlers.setToolsExpanded>;
	}
	updateThinkingBlockVisibility(...args: Parameters<typeof keyHandlers.updateThinkingBlockVisibility>): ReturnType<typeof keyHandlers.updateThinkingBlockVisibility> {
		return keyHandlers.updateThinkingBlockVisibility.call(this, ...args) as ReturnType<typeof keyHandlers.updateThinkingBlockVisibility>;
	}
	toggleThinkingBlockVisibility(...args: Parameters<typeof keyHandlers.toggleThinkingBlockVisibility>): ReturnType<typeof keyHandlers.toggleThinkingBlockVisibility> {
		return keyHandlers.toggleThinkingBlockVisibility.call(this, ...args) as ReturnType<typeof keyHandlers.toggleThinkingBlockVisibility>;
	}
	handleOpenExternalEditor(...args: Parameters<typeof keyHandlers.handleOpenExternalEditor>): ReturnType<typeof keyHandlers.handleOpenExternalEditor> {
		return keyHandlers.handleOpenExternalEditor.call(this, ...args) as ReturnType<typeof keyHandlers.handleOpenExternalEditor>;
	}
	clearEditor(...args: Parameters<typeof uiHelpers.clearEditor>): ReturnType<typeof uiHelpers.clearEditor> {
		return uiHelpers.clearEditor.call(this, ...args) as ReturnType<typeof uiHelpers.clearEditor>;
	}
	showError(...args: Parameters<typeof uiHelpers.showError>): ReturnType<typeof uiHelpers.showError> {
		return uiHelpers.showError.call(this, ...args) as ReturnType<typeof uiHelpers.showError>;
	}
	showWarning(...args: Parameters<typeof uiHelpers.showWarning>): ReturnType<typeof uiHelpers.showWarning> {
		return uiHelpers.showWarning.call(this, ...args) as ReturnType<typeof uiHelpers.showWarning>;
	}
	showPackageUpdateNotification(...args: Parameters<typeof uiHelpers.showPackageUpdateNotification>): ReturnType<typeof uiHelpers.showPackageUpdateNotification> {
		return uiHelpers.showPackageUpdateNotification.call(this, ...args) as ReturnType<typeof uiHelpers.showPackageUpdateNotification>;
	}
	getAllQueuedMessages(...args: Parameters<typeof uiHelpers.getAllQueuedMessages>): ReturnType<typeof uiHelpers.getAllQueuedMessages> {
		return uiHelpers.getAllQueuedMessages.call(this, ...args) as ReturnType<typeof uiHelpers.getAllQueuedMessages>;
	}
	clearAllQueues(...args: Parameters<typeof uiHelpers.clearAllQueues>): ReturnType<typeof uiHelpers.clearAllQueues> {
		return uiHelpers.clearAllQueues.call(this, ...args) as ReturnType<typeof uiHelpers.clearAllQueues>;
	}
	updatePendingMessagesDisplay(...args: Parameters<typeof uiHelpers.updatePendingMessagesDisplay>): ReturnType<typeof uiHelpers.updatePendingMessagesDisplay> {
		return uiHelpers.updatePendingMessagesDisplay.call(this, ...args) as ReturnType<typeof uiHelpers.updatePendingMessagesDisplay>;
	}
	restoreQueuedMessagesToEditor(...args: Parameters<typeof uiHelpers.restoreQueuedMessagesToEditor>): ReturnType<typeof uiHelpers.restoreQueuedMessagesToEditor> {
		return uiHelpers.restoreQueuedMessagesToEditor.call(this, ...args) as ReturnType<typeof uiHelpers.restoreQueuedMessagesToEditor>;
	}
	queueCompactionMessage(...args: Parameters<typeof uiHelpers.queueCompactionMessage>): ReturnType<typeof uiHelpers.queueCompactionMessage> {
		return uiHelpers.queueCompactionMessage.call(this, ...args) as ReturnType<typeof uiHelpers.queueCompactionMessage>;
	}
	isExtensionCommand(...args: Parameters<typeof uiHelpers.isExtensionCommand>): ReturnType<typeof uiHelpers.isExtensionCommand> {
		return uiHelpers.isExtensionCommand.call(this, ...args) as ReturnType<typeof uiHelpers.isExtensionCommand>;
	}
	flushCompactionQueue(...args: Parameters<typeof uiHelpers.flushCompactionQueue>): ReturnType<typeof uiHelpers.flushCompactionQueue> {
		return uiHelpers.flushCompactionQueue.call(this, ...args) as ReturnType<typeof uiHelpers.flushCompactionQueue>;
	}
	flushPendingBashComponents(...args: Parameters<typeof uiHelpers.flushPendingBashComponents>): ReturnType<typeof uiHelpers.flushPendingBashComponents> {
		return uiHelpers.flushPendingBashComponents.call(this, ...args) as ReturnType<typeof uiHelpers.flushPendingBashComponents>;
	}
	clearEditorSlotDialogs(...args: Parameters<typeof selectors.clearEditorSlotDialogs>): ReturnType<typeof selectors.clearEditorSlotDialogs> {
		return selectors.clearEditorSlotDialogs.call(this, ...args) as ReturnType<typeof selectors.clearEditorSlotDialogs>;
	}
	showSelector(...args: Parameters<typeof selectors.showSelector>): ReturnType<typeof selectors.showSelector> {
		return selectors.showSelector.call(this, ...args) as ReturnType<typeof selectors.showSelector>;
	}
	showSettingsSelector(...args: Parameters<typeof selectors.showSettingsSelector>): ReturnType<typeof selectors.showSettingsSelector> {
		return selectors.showSettingsSelector.call(this, ...args) as ReturnType<typeof selectors.showSettingsSelector>;
	}
	handleThinkingCommand(...args: Parameters<typeof selectors.handleThinkingCommand>): ReturnType<typeof selectors.handleThinkingCommand> {
		return selectors.handleThinkingCommand.call(this, ...args) as ReturnType<typeof selectors.handleThinkingCommand>;
	}
	selectThinkingLevel(...args: Parameters<typeof selectors.selectThinkingLevel>): ReturnType<typeof selectors.selectThinkingLevel> {
		return selectors.selectThinkingLevel.call(this, ...args) as ReturnType<typeof selectors.selectThinkingLevel>;
	}
	showThinkingSelector(...args: Parameters<typeof selectors.showThinkingSelector>): ReturnType<typeof selectors.showThinkingSelector> {
		return selectors.showThinkingSelector.call(this, ...args) as ReturnType<typeof selectors.showThinkingSelector>;
	}
	handleModelCommand(...args: Parameters<typeof selectors.handleModelCommand>): ReturnType<typeof selectors.handleModelCommand> {
		return selectors.handleModelCommand.call(this, ...args) as ReturnType<typeof selectors.handleModelCommand>;
	}
	findExactModelMatch(...args: Parameters<typeof selectors.findExactModelMatch>): ReturnType<typeof selectors.findExactModelMatch> {
		return selectors.findExactModelMatch.call(this, ...args) as ReturnType<typeof selectors.findExactModelMatch>;
	}
	updateAvailableProviderCount(...args: Parameters<typeof selectors.updateAvailableProviderCount>): ReturnType<typeof selectors.updateAvailableProviderCount> {
		return selectors.updateAvailableProviderCount.call(this, ...args) as ReturnType<typeof selectors.updateAvailableProviderCount>;
	}
	maybeWarnAboutAnthropicSubscriptionAuth(...args: Parameters<typeof selectors.maybeWarnAboutAnthropicSubscriptionAuth>): ReturnType<typeof selectors.maybeWarnAboutAnthropicSubscriptionAuth> {
		return selectors.maybeWarnAboutAnthropicSubscriptionAuth.call(this, ...args) as ReturnType<typeof selectors.maybeWarnAboutAnthropicSubscriptionAuth>;
	}
	maybeSaveImplicitProjectTrustAfterReload(...args: Parameters<typeof selectors.maybeSaveImplicitProjectTrustAfterReload>): ReturnType<typeof selectors.maybeSaveImplicitProjectTrustAfterReload> {
		return selectors.maybeSaveImplicitProjectTrustAfterReload.call(this, ...args) as ReturnType<typeof selectors.maybeSaveImplicitProjectTrustAfterReload>;
	}
	showTrustSelector(...args: Parameters<typeof selectors.showTrustSelector>): ReturnType<typeof selectors.showTrustSelector> {
		return selectors.showTrustSelector.call(this, ...args) as ReturnType<typeof selectors.showTrustSelector>;
	}
	showModelSelector(...args: Parameters<typeof selectors.showModelSelector>): ReturnType<typeof selectors.showModelSelector> {
		return selectors.showModelSelector.call(this, ...args) as ReturnType<typeof selectors.showModelSelector>;
	}
	showModelsSelector(...args: Parameters<typeof selectors.showModelsSelector>): ReturnType<typeof selectors.showModelsSelector> {
		return selectors.showModelsSelector.call(this, ...args) as ReturnType<typeof selectors.showModelsSelector>;
	}
	showUserMessageSelector(...args: Parameters<typeof selectors.showUserMessageSelector>): ReturnType<typeof selectors.showUserMessageSelector> {
		return selectors.showUserMessageSelector.call(this, ...args) as ReturnType<typeof selectors.showUserMessageSelector>;
	}
	handleCloneCommand(...args: Parameters<typeof selectors.handleCloneCommand>): ReturnType<typeof selectors.handleCloneCommand> {
		return selectors.handleCloneCommand.call(this, ...args) as ReturnType<typeof selectors.handleCloneCommand>;
	}
	showTreeSelector(...args: Parameters<typeof selectors.showTreeSelector>): ReturnType<typeof selectors.showTreeSelector> {
		return selectors.showTreeSelector.call(this, ...args) as ReturnType<typeof selectors.showTreeSelector>;
	}
	showSessionSelector(...args: Parameters<typeof selectors.showSessionSelector>): ReturnType<typeof selectors.showSessionSelector> {
		return selectors.showSessionSelector.call(this, ...args) as ReturnType<typeof selectors.showSessionSelector>;
	}
	handleResumeSession(...args: Parameters<typeof selectors.handleResumeSession>): ReturnType<typeof selectors.handleResumeSession> {
		return selectors.handleResumeSession.call(this, ...args) as ReturnType<typeof selectors.handleResumeSession>;
	}
	getLoginProviderOptions(...args: Parameters<typeof selectors.getLoginProviderOptions>): ReturnType<typeof selectors.getLoginProviderOptions> {
		return selectors.getLoginProviderOptions.call(this, ...args) as ReturnType<typeof selectors.getLoginProviderOptions>;
	}
	getLogoutProviderOptions(...args: Parameters<typeof selectors.getLogoutProviderOptions>): ReturnType<typeof selectors.getLogoutProviderOptions> {
		return selectors.getLogoutProviderOptions.call(this, ...args) as ReturnType<typeof selectors.getLogoutProviderOptions>;
	}
	findLoginProviderOptions(...args: Parameters<typeof selectors.findLoginProviderOptions>): ReturnType<typeof selectors.findLoginProviderOptions> {
		return selectors.findLoginProviderOptions.call(this, ...args) as ReturnType<typeof selectors.findLoginProviderOptions>;
	}
	handleLoginCommand(...args: Parameters<typeof selectors.handleLoginCommand>): ReturnType<typeof selectors.handleLoginCommand> {
		return selectors.handleLoginCommand.call(this, ...args) as ReturnType<typeof selectors.handleLoginCommand>;
	}
	startProviderLogin(...args: Parameters<typeof selectors.startProviderLogin>): ReturnType<typeof selectors.startProviderLogin> {
		return selectors.startProviderLogin.call(this, ...args) as ReturnType<typeof selectors.startProviderLogin>;
	}
	showLoginAuthTypeSelector(...args: Parameters<typeof selectors.showLoginAuthTypeSelector>): ReturnType<typeof selectors.showLoginAuthTypeSelector> {
		return selectors.showLoginAuthTypeSelector.call(this, ...args) as ReturnType<typeof selectors.showLoginAuthTypeSelector>;
	}
	showLoginProviderSelector(...args: Parameters<typeof selectors.showLoginProviderSelector>): ReturnType<typeof selectors.showLoginProviderSelector> {
		return selectors.showLoginProviderSelector.call(this, ...args) as ReturnType<typeof selectors.showLoginProviderSelector>;
	}
	showOAuthSelector(...args: Parameters<typeof selectors.showOAuthSelector>): ReturnType<typeof selectors.showOAuthSelector> {
		return selectors.showOAuthSelector.call(this, ...args) as ReturnType<typeof selectors.showOAuthSelector>;
	}
	completeProviderAuthentication(...args: Parameters<typeof selectors.completeProviderAuthentication>): ReturnType<typeof selectors.completeProviderAuthentication> {
		return selectors.completeProviderAuthentication.call(this, ...args) as ReturnType<typeof selectors.completeProviderAuthentication>;
	}
	showAmbientAuthDialog(...args: Parameters<typeof selectors.showAmbientAuthDialog>): ReturnType<typeof selectors.showAmbientAuthDialog> {
		return selectors.showAmbientAuthDialog.call(this, ...args) as ReturnType<typeof selectors.showAmbientAuthDialog>;
	}
	showApiKeyLoginDialog(...args: Parameters<typeof selectors.showApiKeyLoginDialog>): ReturnType<typeof selectors.showApiKeyLoginDialog> {
		return selectors.showApiKeyLoginDialog.call(this, ...args) as ReturnType<typeof selectors.showApiKeyLoginDialog>;
	}
	showAuthSelect(...args: Parameters<typeof selectors.showAuthSelect>): ReturnType<typeof selectors.showAuthSelect> {
		return selectors.showAuthSelect.call(this, ...args) as ReturnType<typeof selectors.showAuthSelect>;
	}
	showAuthPrompt(...args: Parameters<typeof selectors.showAuthPrompt>): ReturnType<typeof selectors.showAuthPrompt> {
		return selectors.showAuthPrompt.call(this, ...args) as ReturnType<typeof selectors.showAuthPrompt>;
	}
	notifyAuthDialog(...args: Parameters<typeof selectors.notifyAuthDialog>): ReturnType<typeof selectors.notifyAuthDialog> {
		return selectors.notifyAuthDialog.call(this, ...args) as ReturnType<typeof selectors.notifyAuthDialog>;
	}
	loginProvider(...args: Parameters<typeof selectors.loginProvider>): ReturnType<typeof selectors.loginProvider> {
		return selectors.loginProvider.call(this, ...args) as ReturnType<typeof selectors.loginProvider>;
	}
	showLoginDialog(...args: Parameters<typeof selectors.showLoginDialog>): ReturnType<typeof selectors.showLoginDialog> {
		return selectors.showLoginDialog.call(this, ...args) as ReturnType<typeof selectors.showLoginDialog>;
	}
	handleReloadCommand(...args: Parameters<typeof commands.handleReloadCommand>): ReturnType<typeof commands.handleReloadCommand> {
		return commands.handleReloadCommand.call(this, ...args) as ReturnType<typeof commands.handleReloadCommand>;
	}
	handleExportCommand(...args: Parameters<typeof commands.handleExportCommand>): ReturnType<typeof commands.handleExportCommand> {
		return commands.handleExportCommand.call(this, ...args) as ReturnType<typeof commands.handleExportCommand>;
	}
	getPathCommandArgument(...args: Parameters<typeof commands.getPathCommandArgument>): ReturnType<typeof commands.getPathCommandArgument> {
		return commands.getPathCommandArgument.call(this, ...args) as ReturnType<typeof commands.getPathCommandArgument>;
	}
	handleImportCommand(...args: Parameters<typeof commands.handleImportCommand>): ReturnType<typeof commands.handleImportCommand> {
		return commands.handleImportCommand.call(this, ...args) as ReturnType<typeof commands.handleImportCommand>;
	}
	handleCopyCommand(...args: Parameters<typeof commands.handleCopyCommand>): ReturnType<typeof commands.handleCopyCommand> {
		return commands.handleCopyCommand.call(this, ...args) as ReturnType<typeof commands.handleCopyCommand>;
	}
	handleNameCommand(...args: Parameters<typeof commands.handleNameCommand>): ReturnType<typeof commands.handleNameCommand> {
		return commands.handleNameCommand.call(this, ...args) as ReturnType<typeof commands.handleNameCommand>;
	}
	handleSessionCommand(...args: Parameters<typeof commands.handleSessionCommand>): ReturnType<typeof commands.handleSessionCommand> {
		return commands.handleSessionCommand.call(this, ...args) as ReturnType<typeof commands.handleSessionCommand>;
	}
	getAppKeyDisplay(...args: Parameters<typeof commands.getAppKeyDisplay>): ReturnType<typeof commands.getAppKeyDisplay> {
		return commands.getAppKeyDisplay.call(this, ...args) as ReturnType<typeof commands.getAppKeyDisplay>;
	}
	getEditorKeyDisplay(...args: Parameters<typeof commands.getEditorKeyDisplay>): ReturnType<typeof commands.getEditorKeyDisplay> {
		return commands.getEditorKeyDisplay.call(this, ...args) as ReturnType<typeof commands.getEditorKeyDisplay>;
	}
	handleHotkeysCommand(...args: Parameters<typeof commands.handleHotkeysCommand>): ReturnType<typeof commands.handleHotkeysCommand> {
		return commands.handleHotkeysCommand.call(this, ...args) as ReturnType<typeof commands.handleHotkeysCommand>;
	}
	handleClearCommand(...args: Parameters<typeof commands.handleClearCommand>): ReturnType<typeof commands.handleClearCommand> {
		return commands.handleClearCommand.call(this, ...args) as ReturnType<typeof commands.handleClearCommand>;
	}
	handleDebugCommand(...args: Parameters<typeof commands.handleDebugCommand>): ReturnType<typeof commands.handleDebugCommand> {
		return commands.handleDebugCommand.call(this, ...args) as ReturnType<typeof commands.handleDebugCommand>;
	}
	handleArminSaysHi(...args: Parameters<typeof commands.handleArminSaysHi>): ReturnType<typeof commands.handleArminSaysHi> {
		return commands.handleArminSaysHi.call(this, ...args) as ReturnType<typeof commands.handleArminSaysHi>;
	}
	handleBashCommand(...args: Parameters<typeof commands.handleBashCommand>): ReturnType<typeof commands.handleBashCommand> {
		return commands.handleBashCommand.call(this, ...args) as ReturnType<typeof commands.handleBashCommand>;
	}
	handleCompactCommand(...args: Parameters<typeof commands.handleCompactCommand>): ReturnType<typeof commands.handleCompactCommand> {
		return commands.handleCompactCommand.call(this, ...args) as ReturnType<typeof commands.handleCompactCommand>;
	}
	stop(...args: Parameters<typeof commands.stop>): ReturnType<typeof commands.stop> {
		return commands.stop.call(this, ...args) as ReturnType<typeof commands.stop>;
	}
	showExtensionCustom<T>(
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
		return extensionHost.showExtensionCustom.call(this, factory, options) as Promise<T>;
	}
	countDroppedThinkingBlocks(...args: Parameters<typeof keyHandlers.countDroppedThinkingBlocks>): ReturnType<typeof keyHandlers.countDroppedThinkingBlocks> {
		return keyHandlers.countDroppedThinkingBlocks.call(this, ...args) as ReturnType<typeof keyHandlers.countDroppedThinkingBlocks>;
	}
}

