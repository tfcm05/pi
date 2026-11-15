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
import type { InteractiveUiHelpersHost } from "./interactive-host.ts";

// UI helpers
// =========================================================================

export function clearEditor(host: InteractiveUiHelpersHost): void {
	host.editor.setText("");
	host.ui.requestRender();
}

/**
 * Show a status message in the chat.
 *
 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
 * we update the previous status line instead of appending new ones to avoid log spam.
 */
export function showStatus(host: InteractiveUiHelpersHost, message: string): void {
	const children = host.chatContainer.children;
	const last = children.length > 0 ? children[children.length - 1] : undefined;
	const secondLast = children.length > 1 ? children[children.length - 2] : undefined;

	if (last && secondLast && last === host.lastStatusText && secondLast === host.lastStatusSpacer) {
		host.lastStatusMessage = message;
		host.lastStatusText.invalidate();
		host.ui.requestRender();
		return;
	}

	const spacer = new Spacer(1);
	host.lastStatusMessage = message;
	const text = new ThemedText(() => theme.fg("dim", host.lastStatusMessage), 1, 0);
	host.chatContainer.addChild(spacer);
	host.chatContainer.addChild(text);
	host.lastStatusSpacer = spacer;
	host.lastStatusText = text;
	host.ui.requestRender();
}

export function showError(host: InteractiveUiHelpersHost, errorMessage: string): void {
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(new ThemedText(() => theme.fg("error", `Error: ${errorMessage}`), host.outputPad, 0));
	host.ui.requestRender();
}

export function showWarning(host: InteractiveUiHelpersHost, warningMessage: string): void {
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(new ThemedText(() => theme.fg("warning", `Warning: ${warningMessage}`), 1, 0));
	host.ui.requestRender();
}

export function showPackageUpdateNotification(host: InteractiveUiHelpersHost, packages: string[]): void {
	const updateInstruction = () =>
		theme.fg("muted", "Package updates are available. Run ") +
		theme.fg("accent", `${APP_NAME} update --extensions`);
	const packageLines = packages.map((pkg) => `- ${pkg}`).join("\n");

	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
	host.chatContainer.addChild(
		new ThemedText(
			() =>
				`${theme.bold(theme.fg("warning", "Package Updates Available"))}\n${updateInstruction()}\n${theme.fg("muted", "Packages:")}\n${packageLines}`,
			1,
			0,
		),
	);
	host.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
	host.ui.requestRender();
}

/**
 * Get all queued messages (read-only).
 * Combines session queue and compaction queue.
 */
export function getAllQueuedMessages(host: InteractiveUiHelpersHost): { steering: string[]; followUp: string[] } {
	return {
		steering: [
			...host.session.getSteeringMessages(),
			...host.compactionQueuedMessages.filter((msg) => msg.mode === "steer").map((msg) => msg.text),
		],
		followUp: [
			...host.session.getFollowUpMessages(),
			...host.compactionQueuedMessages.filter((msg) => msg.mode === "followUp").map((msg) => msg.text),
		],
	};
}

/**
 * Clear all queued messages and return their contents.
 * Clears both session queue and compaction queue.
 */
export function clearAllQueues(host: InteractiveUiHelpersHost): { steering: string[]; followUp: string[] } {
	const { steering, followUp } = host.session.clearQueue();
	const compactionSteering = host.compactionQueuedMessages
		.filter((msg) => msg.mode === "steer")
		.map((msg) => msg.text);
	const compactionFollowUp = host.compactionQueuedMessages
		.filter((msg) => msg.mode === "followUp")
		.map((msg) => msg.text);
	host.compactionQueuedMessages = [];
	return {
		steering: [...steering, ...compactionSteering],
		followUp: [...followUp, ...compactionFollowUp],
	};
}

export function updatePendingMessagesDisplay(host: InteractiveUiHelpersHost): void {
	host.pendingMessagesContainer.clear();
	const { steering: steeringMessages, followUp: followUpMessages } = getAllQueuedMessages(host);
	if (steeringMessages.length > 0 || followUpMessages.length > 0) {
		host.pendingMessagesContainer.addChild(new Spacer(1));
		for (const message of steeringMessages) {
			const text = theme.fg("dim", `Steering: ${message}`);
			host.pendingMessagesContainer.addChild(new Text(text, 1, 0, { overflow: "clip" }));
		}
		for (const message of followUpMessages) {
			const text = theme.fg("dim", `Follow-up: ${message}`);
			host.pendingMessagesContainer.addChild(new Text(text, 1, 0, { overflow: "clip" }));
		}
		const dequeueHint = keyDisplayText("app.message.dequeue");
		const hintText = theme.fg("dim", `↳ ${dequeueHint} to edit all queued messages`);
		host.pendingMessagesContainer.addChild(new Text(hintText, 1, 0, { overflow: "clip" }));
	}
}

export function restoreQueuedMessagesToEditor(host: InteractiveUiHelpersHost, options?: { abort?: boolean; currentText?: string }): number {
	const { steering, followUp } = clearAllQueues(host);
	const allQueued = [...steering, ...followUp];
	if (allQueued.length === 0) {
		updatePendingMessagesDisplay(host);
		if (options?.abort) {
			void host.session.abort();
		}
		return 0;
	}
	const queuedText = allQueued.join("\n\n");
	const currentText = options?.currentText ?? host.editor.getText();
	const combinedText = [queuedText, currentText].filter((t) => t.trim()).join("\n\n");
	host.editor.setText(combinedText);
	updatePendingMessagesDisplay(host);
	if (options?.abort) {
		void host.session.abort();
	}
	return allQueued.length;
}

export function queueCompactionMessage(host: InteractiveUiHelpersHost, text: string, mode: "steer" | "followUp"): void {
	host.compactionQueuedMessages.push({ text, mode });
	host.editor.addToHistory?.(text);
	host.editor.setText("");
	updatePendingMessagesDisplay(host);
	showStatus(host, "Queued message for after compaction");
}

export function isExtensionCommand(host: InteractiveUiHelpersHost, text: string): boolean {
	if (!text.startsWith("/")) return false;

	const extensionRunner = host.session.extensionRunner;

	const spaceIndex = text.indexOf(" ");
	const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
	return !!extensionRunner.getCommand(commandName);
}

export async function flushCompactionQueue(host: InteractiveUiHelpersHost, options?: { willRetry?: boolean }): Promise<void> {
	if (host.compactionQueuedMessages.length === 0) {
		return;
	}

	const queuedMessages = [...host.compactionQueuedMessages];
	host.compactionQueuedMessages = [];
	updatePendingMessagesDisplay(host);

	const restoreQueue = (error: unknown) => {
		host.session.clearQueue();
		host.compactionQueuedMessages = queuedMessages;
		updatePendingMessagesDisplay(host);
		showError(host, 
			`Failed to send queued message${queuedMessages.length > 1 ? "s" : ""}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	};

	try {
		if (options?.willRetry) {
			// When retry is pending, queue messages for the retry turn
			for (const message of queuedMessages) {
				if (isExtensionCommand(host, message.text)) {
					await host.session.prompt(message.text);
				} else if (message.mode === "followUp") {
					await host.session.followUp(message.text);
				} else {
					await host.session.steer(message.text);
				}
			}
			updatePendingMessagesDisplay(host);
			return;
		}

		// Find first non-extension-command message to use as prompt
		const firstPromptIndex = queuedMessages.findIndex((message) => !isExtensionCommand(host, message.text));
		if (firstPromptIndex === -1) {
			// All extension commands - execute them all
			for (const message of queuedMessages) {
				await host.session.prompt(message.text);
			}
			return;
		}

		// Execute any extension commands before the first prompt
		const preCommands = queuedMessages.slice(0, firstPromptIndex);
		const firstPrompt = queuedMessages[firstPromptIndex];
		const rest = queuedMessages.slice(firstPromptIndex + 1);

		for (const message of preCommands) {
			await host.session.prompt(message.text);
		}

		// Start a prompt when idle, or queue it into a run still finishing compaction.
		const promptPromise = host.session
			.prompt(firstPrompt.text, { streamingBehavior: firstPrompt.mode })
			.catch((error) => {
				restoreQueue(error);
			});

		// Queue remaining messages
		for (const message of rest) {
			if (isExtensionCommand(host, message.text)) {
				await host.session.prompt(message.text);
			} else if (message.mode === "followUp") {
				await host.session.followUp(message.text);
			} else {
				await host.session.steer(message.text);
			}
		}
		updatePendingMessagesDisplay(host);
		void promptPromise;
	} catch (error) {
		restoreQueue(error);
	}
}

/** Move pending bash components from pending area to chat */
export function flushPendingBashComponents(host: InteractiveUiHelpersHost): void {
	for (const component of host.pendingBashComponents) {
		host.pendingMessagesContainer.removeChild(component);
		host.chatContainer.addChild(component);
	}
	host.pendingBashComponents = [];
}
