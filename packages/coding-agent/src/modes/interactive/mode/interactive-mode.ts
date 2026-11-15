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
} from "../../../utils/storage/config.ts";
import { type AgentSession, type AgentSessionEvent, parseSkillBlock } from "../../../session/agent/agent-session.ts";
import { type AgentSessionRuntime, SessionImportFileNotFoundError } from "../../../session/agent/runtime.ts";
import type { AgentSessionRuntimeDiagnostic } from "../../../session/agent/services.ts";
import {
	CACHE_TTL_MS,
	type CacheMiss,
	collectCacheMisses,
	computeCacheWaste,
	detectCacheMiss,
} from "../../../models/observability/cache-stats.ts";
import { formatCacheWarmingStatus, formatCacheWarmingUsage } from "../../../models/observability/cache-warmer.ts";
import { findExtensionStackMatches, recordCrash, takeUnnotifiedCrash } from "../../../core/extensions/host/crash-log.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "../../../shared/settings/defaults.ts";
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
} from "../../../core/extensions/index.ts";
import { FooterDataProvider, type ReadonlyFooterDataProvider } from "../../../shared/view/footer-data-provider.ts";
import { configureHttpDispatcher, formatHttpIdleTimeoutMs } from "../../../models/observability/http-dispatcher.ts";
import { type AppKeybinding, KeybindingsManager } from "../../../settings/keybindings.ts";
import { createCompactionSummaryMessage, createCustomMessage } from "../../../shared/schema/messages.ts";
import {
	defaultModelPerProvider,
	findExactModelReferenceMatch,
	resolveModelScopeFromModels,
} from "../../../models/catalog/model-resolver.ts";
import { CredentialSynchronizationError } from "../../../models/routing/model-runtime.ts";
import { DefaultPackageManager } from "../../../packages/package-manager.ts";
import type { ResourceDiagnostic } from "../../../resources/resource-loader.ts";
import { formatMissingSessionCwdPrompt, MissingSessionCwdError } from "../../../persistence/session-cwd.ts";
import {
	type SessionEntry,
	SessionManager,
	sessionEntryToContextMessages,
	type UsageEntry,
} from "../../../persistence/session-manager.ts";
import type { FullscreenExitOutput, TuiMode } from "../../../settings/settings-manager.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../../shared/view/slash-commands.ts";
import type { SourceInfo } from "../../../shared/view/source-info.ts";
import { withBuiltInRenderers } from "../../../tools/renderers/index.ts";
import type { TruncationResult } from "../../../tools/truncate.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../../settings/trust-manager.ts";
import { getUsageCostBreakdown } from "../../../session/usage-totals.ts";
import { copyToClipboard, readClipboardText } from "../../../utils/image/clipboard.ts";
import { extensionForImageMimeType, readClipboardImage } from "../../../utils/image/clipboard.ts";
import { parseGitUrl } from "../../../utils/git.ts";
import { ensurePngTranscoder } from "../../../utils/image/image-convert.ts";
import { getCwdRelativePath } from "../../../utils/storage/paths.ts";
import { killTrackedDetachedChildren } from "../../../utils/process/shell.ts";
import { createModeCommandActions } from "../../mode-command-actions.ts";
import { loadAllHighlightLanguages } from "../../../utils/render/syntax-highlight.ts";
import { ensureTool, type ToolStatus } from "../../../utils/tools-manager.ts";
import { createChatViewport } from "../view/chat-viewport.ts";
import { ArminComponent } from "../components/chrome/armin.ts";
import { AssistantMessageComponent } from "../components/messages/assistant-message.ts";
import { BashExecutionComponent } from "../components/messages/bash-execution.ts";
import { BranchSummaryMessageComponent } from "../components/messages/branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "../components/messages/compaction-summary-message.ts";
import { CustomEditor } from "../components/editors/custom-editor.ts";
import { CustomEntryComponent } from "../components/messages/custom-entry.ts";
import { CustomMessageComponent } from "../components/messages/custom-message.ts";
import { DynamicBorder } from "../components/chrome/dynamic-border.ts";
import { ExtensionEditorComponent } from "../components/editors/extension-editor.ts";
import { ExtensionInputComponent } from "../components/editors/extension-input.ts";
import { ExtensionSelectorComponent } from "../components/selectors/extension-selector.ts";
import { FooterComponent, formatTokens } from "../components/chrome/footer.ts";
import { formatKeyText, keyDisplayText, keyHint, keyText, rawKeyHint } from "../../../ui-kit/keybinding-hints.ts";
import { LoginDialogComponent } from "../components/chrome/login-dialog.ts";
import { createMermaidMarkdownTransformer } from "../components/render/mermaid.ts";
import { ModelSelectorComponent } from "../components/selectors/model-selector.ts";
import {
	type AuthSelectorProvider,
	formatAuthSelectorProviderType,
	OAuthSelectorComponent,
} from "../components/selectors/oauth-selector.ts";
import { piLogoLines, piWordmark, supportsPiLogo } from "../components/chrome/pi-logo.ts";
import { ScopedModelsSelectorComponent } from "../components/selectors/scoped-models-selector.ts";
import { SessionSelectorComponent } from "../components/selectors/session-selector.ts";
import { SettingsSelectorComponent } from "../components/selectors/settings-selector.ts";
import { SkillInvocationMessageComponent } from "../components/messages/skill-invocation-message.ts";
import {
	BranchSummaryStatusIndicator,
	CompactionStatusIndicator,
	IdleStatus,
	RetryStatusIndicator,
	type StatusIndicator,
	WorkingStatusIndicator,
} from "../components/chrome/status-indicator.ts";
import { ThemedText } from "../components/render/themed-text.ts";
import { ThinkingSelectorComponent } from "../components/selectors/thinking-selector.ts";
import { ToolExecutionComponent } from "../components/messages/tool-execution.ts";
import { TreeSelectorComponent } from "../components/selectors/tree-selector.ts";
import { TrustSelectorComponent } from "../components/selectors/trust-selector.ts";
import { UserMessageComponent } from "../components/messages/user-message.ts";
import { UserMessageSelectorComponent } from "../components/messages/user-message-selector.ts";
import { editInExternalEditor } from "../external-editor.ts";
import { refreshModelCatalogs } from "../view/model-catalog-refresh.ts";
import { getModelSearchText } from "../view/model-search.ts";
import { type BlockedStatus, ProgramStatusReporter } from "../program-status-reporter.ts";
import { StreamingContentCoalescer } from "../view/streaming-content-coalesce.ts";
import {
	DEFAULT_TRANSCRIPT_ROW_MEANS,
	type TranscriptRowMeans,
} from "../view/transcript-virtual-above.ts";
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
} from "../../../ui-kit/theme/theme.ts";
import { InteractiveThemeController } from "../theme-controller.ts";
import { createInteractiveTui, createInteractiveTuiReference } from "../view/tui-renderer.ts";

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

import * as hostOps from "./interactive-controller.ts";
import * as uiHelpers from "./interactive-ui-helpers.ts";
import type { InteractiveHost } from "./interactive-host.ts";

export { createInteractiveTui, createInteractiveTuiReference } from "../view/tui-renderer.ts";
export type { InteractiveModeOptions } from "./interactive-shared.ts";

export { formatCrashExtensionHint } from "./interactive-shared.ts";

export class InteractiveMode {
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
	contextUiRowMeans: TranscriptRowMeans = { ...DEFAULT_TRANSCRIPT_ROW_MEANS };
	transcriptVirtualAbove = 0;
	contextUiMeasuredWidth = 0;
	unsubscribeTranscriptDragEnd: (() => void) | undefined;
	static readonly CONTEXT_UI_INITIAL_ENTRIES = 48;
	static readonly CONTEXT_UI_PAGE_ENTRIES = 24;
	static readonly CONTEXT_UI_SCROLL_LOAD_LINES = 8;
	fullscreenLayoutRoot: Component | undefined;
	pendingMessagesContainer: Container;
	statusContainer: Container;
	defaultEditor: CustomEditor;
	editor: ActiveEditor;
	editorComponentFactory: EditorFactory | undefined;
	welcomeComponents: Component[] | undefined;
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
		hostOps.applyScheduledStreamingContent(this);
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
			hostOps.resetExtensionUI(this);
		});
		this.runtimeHost.setRebindSession(async () => {
			await hostOps.rebindCurrentSession(this, { renderBeforeBind: true });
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
			placeholderStyle: (text) => theme.fg("dim", text),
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
			showError: (message) => uiHelpers.showError(this, message),
			onChanged: () => hostOps.updateEditorBorderColor(this),
			initialThemeSetting: options.initialThemeSetting,
		});
	}

	getAutocompleteSourceTag(sourceInfo?: SourceInfo): string | undefined {
		// Built-in extension commands are untagged, like built-in slash commands.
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
				const providers = getLoginProviderCompletionOptions(hostOps.getLoginProviderOptions(this));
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
				...(cmd.argumentHint && { argumentHint: cmd.argumentHint }),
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
		hostOps.rebindExtensionTerminalInputListeners(this);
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

		hostOps.registerSignalHandlers(this);

		if (this.session.scopedModels.length > 0 && hostOps.shouldShowStartupDetails(this)) {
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
		hostOps.renderWidgets(this); // Initialize with default spacer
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
		viewport.transcript.virtualAbove = () => this.transcriptVirtualAbove;
		viewport.transcript.onContentLayout = () => hostOps.recalibrateTranscriptFromLayout(this);
		this.fullscreenLayoutRoot = viewport.root;
		this.unsubscribeTranscriptScroll?.();
		this.unsubscribeTranscriptScroll = viewport.transcript.onScroll((scrollTop: number) => {
			hostOps.onTranscriptScroll(this, scrollTop);
		});
		this.unsubscribeTranscriptDragEnd?.();
		this.unsubscribeTranscriptDragEnd = viewport.transcript.onScrollbarDragEnd(() => {
			hostOps.onTranscriptScrollbarDragEnd(this);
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
		this.defaultEditor.onAction("app.clear", () => hostOps.handleCtrlC(this));
		this.defaultEditor.onCtrlD = () => hostOps.handleCtrlD(this);
		this.defaultEditor.onSubmit = (text) => hostOps.handleStartupSubmit(this, text);
		this.ui.setFocus(this.editor);

		// Start the UI before initializing extensions so session_start handlers can use interactive dialogs
		this.ui.start();
		this.isInitialized = true;
		this.programStatus.report();
		hostOps.ensurePngTranscoder(this);

		this.themeController.applyFromSettings();
		// The header and startup notices bake theme colors into their text, so build them once the terminal
		// reported its colors. This ends at the terminal's DA1 reply, or after 100 ms if it answers nothing.
		await this.themeController.waitForTerminalColors();

		// Add header with keybindings from config (unless silenced)
		if (hostOps.shouldShowStartupHeader(this)) {
			const showDetails = hostOps.shouldShowStartupDetails(this);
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
				hostOps.getStartupExpansionState(this),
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
		hostOps.setupKeyHandlers(this);
		hostOps.setupEditorSubmitHandler(this);
		this.ui.requestRender();

		// Paint history before extension bind / session_start so interactive is ready earlier.
		// Same renderBeforeBind path as hot rebind; resources and dialogs land after the first paint.
		await hostOps.rebindCurrentSession(this, { renderBeforeBind: true });

		// Ensure fd and rg after first paint (download into getBinDir; bash env already prepends that dir)
		// so missing-bin downloads do not block first paint. fd: autocomplete; rg: grep tool and bash.
		const [fdPath] = await Promise.all([
			ensureTool("fd", (status) => hostOps.showManagedToolStatus(this, status)),
			ensureTool("rg", (status) => hostOps.showManagedToolStatus(this, status)),
		]);
		this.fdPath = fdPath;
		// rebind ran while fdPath was still undefined; rebuild so path fuzzy uses the resolved binary.
		this.setupAutocompleteProvider();

		// Set up theme file watcher
		onThemeChange(() => {
			this.ui.invalidate();
			hostOps.updateEditorBorderColor(this);
			this.ui.requestRender();
		});

		// Set up git branch watcher (uses provider instead of footer)
		this.footerDataProvider.onBranchChange(() => {
			hostOps.invalidateActiveFooter(this);
			this.ui.requestRender();
		});

		// Initialize available provider count for footer display
		await hostOps.updateAvailableProviderCount(this);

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
				.then(() => hostOps.updateAvailableProviderCount(this))
				.catch(() => {})
				.finally(() => clearTimeout(timeout));
		}

		// Start package update check asynchronously
		this.checkForPackageUpdates().then((updates) => {
			if (updates.length > 0) {
				uiHelpers.showPackageUpdateNotification(this, updates);
			}
		});

		// Check tmux keyboard setup asynchronously
		this.checkTmuxKeyboardSetup().then((warning) => {
			if (warning) {
				uiHelpers.showWarning(this, warning);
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
				uiHelpers.showError(this, diagnostic.message);
			} else if (diagnostic.type === "warning") {
				uiHelpers.showWarning(this, diagnostic.message);
			} else {
				uiHelpers.showStatus(this, diagnostic.message);
			}
		}

		if (migratedProviders && migratedProviders.length > 0) {
			uiHelpers.showWarning(this, `Migrated credentials to auth.json: ${migratedProviders.join(", ")}`);
		}

		const modelsJsonError = this.session.modelRuntime.getError();
		if (modelsJsonError) {
			uiHelpers.showError(this, `models.json error: ${modelsJsonError}`);
		}

		if (modelFallbackMessage) {
			uiHelpers.showWarning(this, modelFallbackMessage);
		}

		const crash = takeUnnotifiedCrash();
		if (crash) {
			const when = new Date(crash.timestamp).toLocaleString();
			uiHelpers.showWarning(this, `${APP_NAME} crashed on ${when} (${crash.message}).`);
		}

		void hostOps.maybeWarnAboutAnthropicSubscriptionAuth(this);

		// Process initial messages
		if (initialMessage) {
			try {
				await this.session.prompt(initialMessage, { images: initialImages });
			} catch (error: unknown) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				uiHelpers.showError(this, errorMessage);
			}
		}

		if (initialMessages) {
			for (const message of initialMessages) {
				try {
					await this.session.prompt(message);
				} catch (error: unknown) {
					const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
					uiHelpers.showError(this, errorMessage);
				}
			}
		}

		// Main interactive loop
		while (true) {
			const userInput = await hostOps.getUserInput(this);
			try {
				await this.session.prompt(userInput);
			} catch (error: unknown) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				uiHelpers.showError(this, errorMessage);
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


}
