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
	recordCrash,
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
	ensurePngTranscoder,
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
	AgentSessionRuntimeDiagnostic,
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
import type { InteractiveMode } from "./interactive-mode.ts";

// UI helpers
// =========================================================================

export function clearEditor(this: InteractiveMode): void {
	this.editor.setText("");
	this.ui.requestRender();
}

export function showError(this: InteractiveMode, errorMessage: string): void {
	this.chatContainer.addChild(new Spacer(1));
	this.chatContainer.addChild(new ThemedText(() => theme.fg("error", `Error: ${errorMessage}`), this.outputPad, 0));
	this.ui.requestRender();
}

export function showWarning(this: InteractiveMode, warningMessage: string): void {
	this.chatContainer.addChild(new Spacer(1));
	this.chatContainer.addChild(new ThemedText(() => theme.fg("warning", `Warning: ${warningMessage}`), 1, 0));
	this.ui.requestRender();
}

export function showPackageUpdateNotification(this: InteractiveMode, packages: string[]): void {
	const updateInstruction = () =>
		theme.fg("muted", "Package updates are available. Run ") +
		theme.fg("accent", `${APP_NAME} update --extensions`);
	const packageLines = packages.map((pkg) => `- ${pkg}`).join("\n");

	this.chatContainer.addChild(new Spacer(1));
	this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
	this.chatContainer.addChild(
		new ThemedText(
			() =>
				`${theme.bold(theme.fg("warning", "Package Updates Available"))}\n${updateInstruction()}\n${theme.fg("muted", "Packages:")}\n${packageLines}`,
			1,
			0,
		),
	);
	this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
	this.ui.requestRender();
}

/**
 * Get all queued messages (read-only).
 * Combines session queue and compaction queue.
 */
export function getAllQueuedMessages(this: InteractiveMode): { steering: string[]; followUp: string[] } {
	return {
		steering: [
			...this.session.getSteeringMessages(),
			...this.compactionQueuedMessages.filter((msg) => msg.mode === "steer").map((msg) => msg.text),
		],
		followUp: [
			...this.session.getFollowUpMessages(),
			...this.compactionQueuedMessages.filter((msg) => msg.mode === "followUp").map((msg) => msg.text),
		],
	};
}

/**
 * Clear all queued messages and return their contents.
 * Clears both session queue and compaction queue.
 */
export function clearAllQueues(this: InteractiveMode): { steering: string[]; followUp: string[] } {
	const { steering, followUp } = this.session.clearQueue();
	const compactionSteering = this.compactionQueuedMessages
		.filter((msg) => msg.mode === "steer")
		.map((msg) => msg.text);
	const compactionFollowUp = this.compactionQueuedMessages
		.filter((msg) => msg.mode === "followUp")
		.map((msg) => msg.text);
	this.compactionQueuedMessages = [];
	return {
		steering: [...steering, ...compactionSteering],
		followUp: [...followUp, ...compactionFollowUp],
	};
}

export function updatePendingMessagesDisplay(this: InteractiveMode): void {
	this.pendingMessagesContainer.clear();
	const { steering: steeringMessages, followUp: followUpMessages } = this.getAllQueuedMessages();
	if (steeringMessages.length > 0 || followUpMessages.length > 0) {
		this.pendingMessagesContainer.addChild(new Spacer(1));
		for (const message of steeringMessages) {
			const text = theme.fg("dim", `Steering: ${message}`);
			this.pendingMessagesContainer.addChild(new Text(text, 1, 0, { overflow: "clip" }));
		}
		for (const message of followUpMessages) {
			const text = theme.fg("dim", `Follow-up: ${message}`);
			this.pendingMessagesContainer.addChild(new Text(text, 1, 0, { overflow: "clip" }));
		}
		const dequeueHint = this.getAppKeyDisplay("app.message.dequeue");
		const hintText = theme.fg("dim", `↳ ${dequeueHint} to edit all queued messages`);
		this.pendingMessagesContainer.addChild(new Text(hintText, 1, 0, { overflow: "clip" }));
	}
}

export function restoreQueuedMessagesToEditor(this: InteractiveMode, options?: { abort?: boolean; currentText?: string }): number {
	const { steering, followUp } = this.clearAllQueues();
	const allQueued = [...steering, ...followUp];
	if (allQueued.length === 0) {
		this.updatePendingMessagesDisplay();
		if (options?.abort) {
			void this.session.abort();
		}
		return 0;
	}
	const queuedText = allQueued.join("\n\n");
	const currentText = options?.currentText ?? this.editor.getText();
	const combinedText = [queuedText, currentText].filter((t) => t.trim()).join("\n\n");
	this.editor.setText(combinedText);
	this.updatePendingMessagesDisplay();
	if (options?.abort) {
		void this.session.abort();
	}
	return allQueued.length;
}

export function queueCompactionMessage(this: InteractiveMode, text: string, mode: "steer" | "followUp"): void {
	this.compactionQueuedMessages.push({ text, mode });
	this.editor.addToHistory?.(text);
	this.editor.setText("");
	this.updatePendingMessagesDisplay();
	this.showStatus("Queued message for after compaction");
}

export function isExtensionCommand(this: InteractiveMode, text: string): boolean {
	if (!text.startsWith("/")) return false;

	const extensionRunner = this.session.extensionRunner;

	const spaceIndex = text.indexOf(" ");
	const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
	return !!extensionRunner.getCommand(commandName);
}

export async function flushCompactionQueue(this: InteractiveMode, options?: { willRetry?: boolean }): Promise<void> {
	if (this.compactionQueuedMessages.length === 0) {
		return;
	}

	const queuedMessages = [...this.compactionQueuedMessages];
	this.compactionQueuedMessages = [];
	this.updatePendingMessagesDisplay();

	const restoreQueue = (error: unknown) => {
		this.session.clearQueue();
		this.compactionQueuedMessages = queuedMessages;
		this.updatePendingMessagesDisplay();
		this.showError(
			`Failed to send queued message${queuedMessages.length > 1 ? "s" : ""}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	};

	try {
		if (options?.willRetry) {
			// When retry is pending, queue messages for the retry turn
			for (const message of queuedMessages) {
				if (this.isExtensionCommand(message.text)) {
					await this.session.prompt(message.text);
				} else if (message.mode === "followUp") {
					await this.session.followUp(message.text);
				} else {
					await this.session.steer(message.text);
				}
			}
			this.updatePendingMessagesDisplay();
			return;
		}

		// Find first non-extension-command message to use as prompt
		const firstPromptIndex = queuedMessages.findIndex((message) => !this.isExtensionCommand(message.text));
		if (firstPromptIndex === -1) {
			// All extension commands - execute them all
			for (const message of queuedMessages) {
				await this.session.prompt(message.text);
			}
			return;
		}

		// Execute any extension commands before the first prompt
		const preCommands = queuedMessages.slice(0, firstPromptIndex);
		const firstPrompt = queuedMessages[firstPromptIndex];
		const rest = queuedMessages.slice(firstPromptIndex + 1);

		for (const message of preCommands) {
			await this.session.prompt(message.text);
		}

		// Start a prompt when idle, or queue it into a run still finishing compaction.
		const promptPromise = this.session
			.prompt(firstPrompt.text, { streamingBehavior: firstPrompt.mode })
			.catch((error) => {
				restoreQueue(error);
			});

		// Queue remaining messages
		for (const message of rest) {
			if (this.isExtensionCommand(message.text)) {
				await this.session.prompt(message.text);
			} else if (message.mode === "followUp") {
				await this.session.followUp(message.text);
			} else {
				await this.session.steer(message.text);
			}
		}
		this.updatePendingMessagesDisplay();
		void promptPromise;
	} catch (error) {
		restoreQueue(error);
	}
}

/** Move pending bash components from pending area to chat */
export function flushPendingBashComponents(this: InteractiveMode): void {
	for (const component of this.pendingBashComponents) {
		this.pendingMessagesContainer.removeChild(component);
		this.chatContainer.addChild(component);
	}
	this.pendingBashComponents = [];
}
