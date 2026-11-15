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

// Key Handlers
// =========================================================================

export function setupKeyHandlers(this: InteractiveMode): void {
	// Set up handlers on defaultEditor - they use this.editor for text access
	// so they work correctly regardless of which editor is active
	this.defaultEditor.onEscape = () => {
		if (this.session.isStreaming) {
			this.restoreQueuedMessagesToEditor({ abort: true });
		} else if (this.session.isBashRunning) {
			this.session.abortBash();
		} else if (this.isBashMode) {
			this.editor.setText("");
			this.isBashMode = false;
			this.updateEditorBorderColor();
		} else if (!this.editor.getText().trim()) {
			// Double-escape with empty editor triggers /tree, /fork, or nothing based on setting
			const action = this.settingsManager.getDoubleEscapeAction();
			if (action !== "none") {
				const now = Date.now();
				if (now - this.lastEscapeTime < 500) {
					if (action === "tree") {
						this.showTreeSelector();
					} else {
						this.showUserMessageSelector();
					}
					this.lastEscapeTime = 0;
				} else {
					this.lastEscapeTime = now;
				}
			}
		}
	};

	// Register app action handlers
	this.defaultEditor.onAction("app.clear", () => this.handleCtrlC());
	this.defaultEditor.onCtrlD = () => this.handleCtrlD();
	this.defaultEditor.onAction("app.suspend", () => this.handleCtrlZ());
	this.defaultEditor.onAction("app.thinking.cycle", () => this.cycleThinkingLevel());
	this.defaultEditor.onAction("app.model.cycleForward", () => this.cycleModel("forward"));
	this.defaultEditor.onAction("app.model.cycleBackward", () => this.cycleModel("backward"));

	// Global debug handler on TUI (works regardless of focus)
	this.ui.onDebug = () => this.handleDebugCommand();
	this.defaultEditor.onAction("app.model.select", () => this.showModelSelector());
	this.defaultEditor.onAction("app.tools.expand", () => this.toggleToolOutputExpansion());
	this.defaultEditor.onAction("app.thinking.toggle", () => this.toggleThinkingBlockVisibility());
	this.defaultEditor.onAction("app.editor.external", () => void this.handleOpenExternalEditor());
	this.defaultEditor.onAction(
		"app.message.copy",
		() => void this.handleCopyCommand({ flashConfirmation: true, preferSelection: true }),
	);
	this.defaultEditor.onAction("app.message.followUp", () => this.handleFollowUp());
	this.defaultEditor.onAction("app.message.dequeue", () => this.handleDequeue());
	this.defaultEditor.onAction("app.session.new", () => this.handleClearCommand());
	this.defaultEditor.onAction("app.session.tree", () => this.showTreeSelector());
	this.defaultEditor.onAction("app.session.fork", () => this.showUserMessageSelector());
	this.defaultEditor.onAction("app.session.resume", () => this.showSessionSelector());

	this.defaultEditor.onChange = (text: string) => {
		const wasBashMode = this.isBashMode;
		this.isBashMode = text.trimStart().startsWith("!");
		if (wasBashMode !== this.isBashMode) {
			this.updateEditorBorderColor();
		}
	};

	// Handle clipboard paste (triggered on Ctrl+V). Images are attached via temporary files,
	// and plain text is the fallback.
	this.defaultEditor.onPasteImage = () => {
		void this.handleClipboardPaste();
	};
}

export async function handleClipboardPaste(this: InteractiveMode): Promise<void> {
	try {
		const image = await readClipboardImage();
		if (image) {
			const tmpDir = os.tmpdir();
			const ext = extensionForImageMimeType(image.mimeType) ?? "png";
			const fileName = `pi-clipboard-${crypto.randomUUID()}.${ext}`;
			const filePath = path.join(tmpDir, fileName);
			fs.writeFileSync(filePath, Buffer.from(image.bytes));

			this.editor.insertTextAtCursor?.(filePath);
			this.ui.requestRender();
			return;
		}

		const text = await readClipboardText();
		if (text) {
			this.editor.insertTextAtCursor?.(text);
			this.ui.requestRender();
		}
	} catch (error) {
		this.showError(`Failed to paste from clipboard: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export function handleStartupSubmit(this: InteractiveMode, text: string): void {
	this.editor.setText(text);
	this.showStatus("Startup is still in progress");
}

export function setupEditorSubmitHandler(this: InteractiveMode): void {
	this.defaultEditor.onSubmit = async (text: string) => {
		text = text.trim();
		if (!text) return;

		// Handle commands
		if (text === "/settings") {
			this.showSettingsSelector();
			this.editor.setText("");
			return;
		}
		if (text === "/scoped-models") {
			this.editor.setText("");
			await this.showModelsSelector();
			return;
		}
		if (text === "/model" || text.startsWith("/model ")) {
			const searchTerm = text.startsWith("/model ") ? text.slice(7).trim() : undefined;
			this.editor.setText("");
			await this.handleModelCommand(searchTerm);
			return;
		}
		if (text === "/thinking" || text.startsWith("/thinking ")) {
			const searchTerm = text.startsWith("/thinking ") ? text.slice(10).trim() : undefined;
			this.editor.setText("");
			this.handleThinkingCommand(searchTerm);
			return;
		}
		if (text === "/export" || text.startsWith("/export ")) {
			await this.handleExportCommand(text);
			this.editor.setText("");
			return;
		}
		if (text === "/import" || text.startsWith("/import ")) {
			await this.handleImportCommand(text);
			this.editor.setText("");
			return;
		}
		if (text === "/copy") {
			await this.handleCopyCommand();
			this.editor.setText("");
			return;
		}
		if (text === "/name" || text.startsWith("/name ")) {
			this.handleNameCommand(text);
			this.editor.setText("");
			return;
		}
		if (text === "/session") {
			this.handleSessionCommand();
			this.editor.setText("");
			return;
		}
		if (text === "/hotkeys") {
			this.handleHotkeysCommand();
			this.editor.setText("");
			return;
		}
		if (text === "/fork") {
			this.showUserMessageSelector();
			this.editor.setText("");
			return;
		}
		if (text === "/clone") {
			this.editor.setText("");
			await this.handleCloneCommand();
			return;
		}
		if (text === "/tree") {
			this.showTreeSelector();
			this.editor.setText("");
			return;
		}
		if (text === "/trust") {
			this.showTrustSelector();
			this.editor.setText("");
			return;
		}
		if (text === "/login" || text.startsWith("/login ")) {
			const providerRef = text.startsWith("/login ") ? text.slice(7).trim() : undefined;
			this.editor.setText("");
			await this.handleLoginCommand(providerRef);
			return;
		}
		if (text === "/logout") {
			this.showOAuthSelector("logout");
			this.editor.setText("");
			return;
		}
		if (text === "/new") {
			this.editor.setText("");
			await this.handleClearCommand();
			return;
		}
		if (text === "/compact" || text.startsWith("/compact ")) {
			const customInstructions = text.startsWith("/compact ") ? text.slice(9).trim() : undefined;
			this.editor.setText("");
			await this.handleCompactCommand(customInstructions);
			return;
		}
		if (text === "/reload") {
			this.editor.setText("");
			await this.handleReloadCommand();
			return;
		}
		if (text === "/debug") {
			this.handleDebugCommand();
			this.editor.setText("");
			return;
		}
		if (text === "/arminsayshi") {
			this.handleArminSaysHi();
			this.editor.setText("");
			return;
		}
		if (text === "/resume") {
			this.showSessionSelector();
			this.editor.setText("");
			return;
		}
		if (text === "/quit") {
			this.editor.setText("");
			await this.shutdown();
			return;
		}

		// Handle bash command (! for normal, !! for excluded from context)
		if (text.startsWith("!")) {
			const isExcluded = text.startsWith("!!");
			const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
			if (command) {
				if (this.session.isBashRunning) {
					this.showWarning("A bash command is already running. Press Esc to cancel it first.");
					this.editor.setText(text);
					return;
				}
				this.editor.addToHistory?.(text);
				await this.handleBashCommand(command, isExcluded);
				this.isBashMode = false;
				this.updateEditorBorderColor();
				return;
			}
		}

		// Queue input during compaction (extension commands execute immediately)
		if (this.session.isCompacting) {
			if (this.isExtensionCommand(text)) {
				this.editor.addToHistory?.(text);
				this.editor.setText("");
				await this.session.prompt(text);
			} else {
				this.queueCompactionMessage(text, "steer");
			}
			return;
		}

		// If streaming, use prompt() with steer behavior
		// This handles extension commands (execute immediately), prompt template expansion, and queueing
		if (this.session.isStreaming) {
			this.editor.addToHistory?.(text);
			this.editor.setText("");
			await this.session.prompt(text, { streamingBehavior: "steer" });
			this.updatePendingMessagesDisplay();
			this.ui.requestRender();
			return;
		}

		// Normal message submission
		// First, move any pending bash components to chat
		this.flushPendingBashComponents();

		if (this.onInputCallback) {
			this.onInputCallback(text);
		} else {
			this.pendingUserInputs.push(text);
		}
		this.editor.addToHistory?.(text);
	};
}

export function subscribeToAgent(this: InteractiveMode): void {
	this.unsubscribe = this.session.subscribe(async (event) => {
		await this.handleEvent(event);
	});
}

export async function handleEvent(this: InteractiveMode, event: AgentSessionEvent): Promise<void> {
	if (!this.isInitialized) {
		await this.init();
	}

	this.invalidateActiveFooter();
	this.programStatus.handleEvent(event);

	switch (event.type) {
		case "agent_start":
			this.pendingTools.clear();
			// Restore main escape handler if retry handler is still active
			// (retry success event fires later, but we need main handler now)
			if (this.retryEscapeHandler) {
				this.defaultEditor.onEscape = this.retryEscapeHandler;
				this.retryEscapeHandler = undefined;
			}
			break;

		case "turn_start":
			if (this.settingsManager.getShowTerminalProgress()) {
				this.ui.terminal.setProgress(true);
			}
			if (this.workingVisible) {
				if (this.activeStatusIndicator?.kind !== "working") {
					this.showWorkingStatusIndicator();
				}
			} else {
				this.clearStatusIndicator();
			}
			this.ui.requestRender();
			break;

		case "queue_update":
			this.updatePendingMessagesDisplay();
			this.ui.requestRender();
			break;

		case "entry_appended":
			if (this.entriesRenderedByBoundaryCompaction.delete(event.entry.id)) break;
			if (event.entry.type === "custom") {
				this.addCustomEntryToChat(event.entry);
				this.ui.requestRender();
			} else if (event.entry.type === "usage" && event.entry.kind === "cache_warm") {
				this.addCacheWarmingUsage(event.entry);
				this.ui.requestRender();
			} else if (event.entry.type === "custom_message" && event.entry.display) {
				this.addMessageToChat(
					createCustomMessage(
						event.entry.customType,
						event.entry.content,
						event.entry.display,
						event.entry.details,
						event.entry.timestamp,
					),
				);
				this.ui.requestRender();
			} else if (event.entry.type === "compaction") {
				const entries = this.sessionManager.buildContextEntries();
				if (entries[0]?.id !== event.entry.id) break;
				this.chatContainer.clear();
				const branch = this.sessionManager.getBranch();
				const compactionIndex = branch.findIndex((entry) => entry.id === event.entry.id);
				const entriesAfterCompaction = new Set(branch.slice(compactionIndex + 1).map((entry) => entry.id));
				const retainedEntries = entries.slice(1);
				this.renderSessionEntries(retainedEntries.filter((entry) => !entriesAfterCompaction.has(entry.id)));
				this.addMessageToChat(
					createCompactionSummaryMessage(event.entry.summary, event.entry.tokensBefore, event.entry.timestamp),
				);
				if (event.entry.usage) {
					this.addCompactionCostNotice({
						type: "compaction_cost",
						kind: "compaction",
						usage: event.entry.usage,
					});
				}
				this.renderSessionEntries(retainedEntries.filter((entry) => entriesAfterCompaction.has(entry.id)));
				for (const entryId of entriesAfterCompaction) this.entriesRenderedByBoundaryCompaction.add(entryId);
				this.syncContextUiState(entries, true);
				this.invalidateActiveFooter();
				this.ui.requestRender();
			}
			break;

		case "session_info_changed":
			this.updateTerminalTitle();
			this.invalidateActiveFooter();
			this.ui.requestRender();
			break;

		case "thinking_level_changed":
			this.invalidateActiveFooter();
			this.updateEditorBorderColor();
			break;

		case "message_start":
			if (event.message.role === "custom") {
				this.addMessageToChat(event.message);
				this.ui.requestRender();
			} else if (event.message.role === "user") {
				this.addMessageToChat(event.message);
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
			} else if (event.message.role === "assistant") {
				this.streamingContentCoalescer.cancel();
				this.streamingComponent = new AssistantMessageComponent(
					undefined,
					this.hideThinkingBlock,
					this.getMarkdownThemeWithSettings(),
					this.hiddenThinkingLabel,
					this.outputPad,
					this.getMarkdownTransformers(),
				);
				this.streamingMessage = event.message;
				this.chatContainer.addChild(this.streamingComponent);
				this.streamingComponent.updateContent(this.streamingMessage, true);
				this.ui.requestRender();
			}
			break;

		case "message_update":
			if (this.streamingComponent && event.message.role === "assistant") {
				this.streamingMessage = event.message;
				// Markdown rebuild is coalesced. Tool-argument rebuilds are coalesced inside the row.
				this.streamingContentCoalescer.schedule();

				let addedToolRow = false;
				for (const content of this.streamingMessage.content) {
					if (content.type === "toolCall") {
						if (!this.pendingTools.has(content.id)) {
							const component = new ToolExecutionComponent(
								content.name,
								content.id,
								content.arguments,
								{
									showImages: this.settingsManager.getShowImages(),
									imageWidthCells: this.settingsManager.getImageWidthCells(),
									outputPad: this.outputPad,
								},
								this.getRegisteredToolDefinition(content.name),
								this.ui,
								this.sessionManager.getCwd(),
							);
							component.setExpanded(this.toolOutputExpanded);
							this.chatContainer.addChild(component);
							this.pendingTools.set(content.id, component);
							addedToolRow = true;
						} else {
							const component = this.pendingTools.get(content.id);
							if (component) {
								component.updateArgs(content.arguments);
							}
						}
					}
				}
				// The new row is already built. Later argument deltas repaint on the coalesced frame.
				if (addedToolRow) this.ui.requestRender();
			}
			break;

		case "message_end":
			if (event.message.role === "user") break;
			if (this.streamingComponent && event.message.role === "assistant") {
				this.streamingMessage = event.message;
				this.streamingContentCoalescer.cancel();
				let errorMessage: string | undefined;
				if (this.streamingMessage.stopReason === "aborted") {
					const retryAttempt = this.session.retryAttempt;
					errorMessage =
						retryAttempt > 0
							? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
							: "Operation aborted";
					this.streamingMessage.errorMessage = errorMessage;
				}
				this.streamingComponent.updateContent(this.streamingMessage, false);

				if (this.streamingMessage.stopReason === "aborted" || this.streamingMessage.stopReason === "error") {
					if (!errorMessage) {
						errorMessage = this.streamingMessage.errorMessage || "Error";
					}
					for (const [, component] of this.pendingTools.entries()) {
						component.updateResult({
							content: [{ type: "text", text: errorMessage }],
							isError: true,
						});
					}
					this.pendingTools.clear();
					this.maybeWarnInstallChanged(this.streamingMessage);
				} else {
					// Args are now complete - trigger diff computation for edit tools
					for (const [, component] of this.pendingTools.entries()) {
						component.setArgsComplete();
					}
					this.maybeShowThinkingDropNotice(this.streamingMessage);
					this.maybeShowCacheMissNotice(this.streamingMessage);
				}
				this.streamingComponent = undefined;
				this.streamingMessage = undefined;
				this.invalidateActiveFooter();
			}
			this.ui.requestRender();
			break;

		case "bash_execution_update":
			// The bash execution callback handles TUI output rendering.
			break;

		case "tool_execution_start": {
			// Nested calls (from codemode scripts) are shown inside their parent's row.
			if (event.parentToolCallId) break;
			let component = this.pendingTools.get(event.toolCallId);
			if (!component) {
				component = new ToolExecutionComponent(
					event.toolName,
					event.toolCallId,
					event.args,
					{
						showImages: this.settingsManager.getShowImages(),
						imageWidthCells: this.settingsManager.getImageWidthCells(),
						outputPad: this.outputPad,
					},
					this.getRegisteredToolDefinition(event.toolName),
					this.ui,
					this.sessionManager.getCwd(),
				);
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
				this.pendingTools.set(event.toolCallId, component);
			}
			component.markExecutionStarted();
			this.ui.requestRender();
			break;
		}

		case "tool_execution_update": {
			const component = this.pendingTools.get(event.toolCallId);
			if (component) {
				component.updateResult({ ...event.partialResult, isError: false }, true);
			}
			break;
		}

		case "tool_execution_end": {
			if (event.isError) this.maybeShowInstallChangeWarning();
			const component = this.pendingTools.get(event.toolCallId);
			if (component) {
				component.updateResult({ ...event.result, isError: event.isError, durationMs: event.durationMs });
				this.pendingTools.delete(event.toolCallId);
				this.ui.requestRender();
			}
			break;
		}

		case "agent_end":
			if (this.settingsManager.getShowTerminalProgress()) {
				this.ui.terminal.setProgress(false);
			}
			this.clearStatusIndicator("working");
			if (this.streamingComponent) {
				this.streamingContentCoalescer.cancel();
				this.chatContainer.removeChild(this.streamingComponent);
				this.streamingComponent = undefined;
				this.streamingMessage = undefined;
			}
			this.settleStreamingOutputPaints();
			this.pendingTools.clear();

			this.ui.requestRender();
			break;

		case "agent_settled":
			await this.checkShutdownRequested();
			break;

		case "compaction_start": {
			if (this.settingsManager.getShowTerminalProgress()) {
				this.ui.terminal.setProgress(true);
			}
			// Keep editor active; submissions are queued during compaction.
			this.autoCompactionEscapeHandler = this.defaultEditor.onEscape;
			this.defaultEditor.onEscape = () => {
				this.session.abortCompaction();
			};
			const colorFn = isEmbeddedStatus(this.editor)
				? (text: string) =>
						(this.editor.borderColor ?? theme.getThinkingBorderColor(this.session.thinkingLevel || "off"))(
							text,
						)
				: undefined;
			this.showStatusIndicator(new CompactionStatusIndicator(this.ui, event.reason, colorFn));
			this.ui.requestRender();
			break;
		}

		case "compaction_end": {
			if (this.settingsManager.getShowTerminalProgress()) {
				this.ui.terminal.setProgress(false);
			}
			if (this.autoCompactionEscapeHandler) {
				this.defaultEditor.onEscape = this.autoCompactionEscapeHandler;
				this.autoCompactionEscapeHandler = undefined;
			}
			this.clearStatusIndicator("compaction");
			if (event.aborted) {
				if (event.reason === "manual") {
					this.showError("Compaction cancelled");
				} else {
					this.showStatus("Auto-compaction cancelled");
				}
			} else if (event.result) {
				const entries = this.sessionManager.buildContextEntries();
				if (entries[0]?.type !== "compaction") {
					throw new Error("Completed compaction is missing from the session context");
				}
				this.chatContainer.clear();
				// The latest compaction is prepended for model context; append it below at its chronological position.
				this.renderSessionEntries(entries.slice(1));
				this.addMessageToChat(
					createCompactionSummaryMessage(
						event.result.summary,
						event.result.tokensBefore,
						new Date().toISOString(),
					),
				);
				if (event.result.usage) {
					this.addCompactionCostNotice({
						type: "compaction_cost",
						kind: "compaction",
						usage: event.result.usage,
					});
				}
				this.syncContextUiState(entries, true);
				this.invalidateActiveFooter();
			} else if (event.errorMessage) {
				if (event.reason === "manual") {
					this.showError(event.errorMessage);
				} else {
					this.chatContainer.addChild(new Spacer(1));
					const errorMessage = event.errorMessage;
					this.chatContainer.addChild(new ThemedText(() => theme.fg("error", errorMessage), 1, 0));
				}
			}
			void this.flushCompactionQueue({ willRetry: event.willRetry });
			this.ui.requestRender();
			break;
		}

		case "auto_retry_start": {
			// Set up escape to abort retry
			this.retryEscapeHandler = this.defaultEditor.onEscape;
			this.defaultEditor.onEscape = () => {
				this.session.abortRetry();
			};
			this.showStatusIndicator(
				new RetryStatusIndicator(this.ui, event.attempt, event.maxAttempts, event.delayMs),
			);
			this.ui.requestRender();
			break;
		}

		case "auto_retry_end": {
			// Restore escape handler
			if (this.retryEscapeHandler) {
				this.defaultEditor.onEscape = this.retryEscapeHandler;
				this.retryEscapeHandler = undefined;
			}
			this.clearStatusIndicator("retry");
			// Show error only on final failure (success shows normal response)
			if (!event.success) {
				this.showError(`Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`);
			}
			this.ui.requestRender();
			break;
		}

		case "summarization_retry_scheduled": {
			this.showError(event.errorMessage);
			this.showStatusIndicator(
				new RetryStatusIndicator(this.ui, event.attempt, event.maxAttempts, event.delayMs),
			);
			this.ui.requestRender();
			break;
		}

		case "summarization_retry_attempt_start": {
			this.clearStatusIndicator("retry");
			if (event.source === "branchSummary") {
				this.showStatusIndicator(new BranchSummaryStatusIndicator(this.ui));
			} else {
				const colorFn = isEmbeddedStatus(this.editor)
					? (text: string) =>
							(this.editor.borderColor ?? theme.getThinkingBorderColor(this.session.thinkingLevel || "off"))(
								text,
							)
					: undefined;
				this.showStatusIndicator(new CompactionStatusIndicator(this.ui, event.reason, colorFn));
			}
			this.ui.requestRender();
			break;
		}

		case "summarization_retry_finished": {
			this.clearStatusIndicator("retry");
			this.ui.requestRender();
			break;
		}
	}
}

/** Extract text content from a user message */
export function getUserMessageText(this: InteractiveMode, message: Message): string {
	if (message.role !== "user") return "";
	const textBlocks =
		typeof message.content === "string"
			? [{ type: "text", text: message.content }]
			: message.content.filter((c: { type: string }) => c.type === "text");
	return textBlocks.map((c) => (c as { text: string }).text).join("");
}

/** Show a managed-tool status update in the chat. */
export function showManagedToolStatus(this: InteractiveMode, status: ToolStatus): void {
	if (!this.managedToolStatusStarted) {
		this.chatContainer.addChild(new Spacer(1));
		this.managedToolStatusStarted = true;
	}
	const message = status.type === "warning" ? `Warning: ${status.message}` : status.message;
	const color = status.type === "warning" ? "warning" : "dim";
	this.chatContainer.addChild(new ThemedText(() => theme.fg(color, message), 1, 0));
	this.lastStatusSpacer = undefined;
	this.lastStatusText = undefined;
	this.ui.requestRender();
}

/**
 * Show a status message in the chat.
 *
 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
 * we update the previous status line instead of appending new ones to avoid log spam.
 */
export function showStatus(this: InteractiveMode, message: string): void {
	const children = this.chatContainer.children;
	const last = children.length > 0 ? children[children.length - 1] : undefined;
	const secondLast = children.length > 1 ? children[children.length - 2] : undefined;

	if (last && secondLast && last === this.lastStatusText && secondLast === this.lastStatusSpacer) {
		this.lastStatusMessage = message;
		this.lastStatusText.invalidate();
		this.ui.requestRender();
		return;
	}

	const spacer = new Spacer(1);
	this.lastStatusMessage = message;
	const text = new ThemedText(() => theme.fg("dim", this.lastStatusMessage), 1, 0);
	this.chatContainer.addChild(spacer);
	this.chatContainer.addChild(text);
	this.lastStatusSpacer = spacer;
	this.lastStatusText = text;
	this.ui.requestRender();
}

export function addCustomEntryToChat(this: InteractiveMode, entry: Extract<SessionEntry, { type: "custom" }>): void {
	const renderer = this.session.extensionRunner.getEntryRenderer(entry.customType);
	if (!renderer) {
		return;
	}
	const component = new CustomEntryComponent(entry, renderer, this.outputPad);
	component.setExpanded(this.toolOutputExpanded);
	if (!component.hasContent()) {
		return;
	}

	if (this.streamingComponent) {
		const streamingIndex = this.chatContainer.children.indexOf(this.streamingComponent);
		if (streamingIndex >= 0) {
			this.chatContainer.insertChild(streamingIndex, component);
			return;
		}
	}

	this.chatContainer.addChild(component);
}

export function addMessageToChat(this: InteractiveMode, message: AgentMessage, options?: { populateHistory?: boolean }): void {
	switch (message.role) {
		case "bashExecution": {
			const component = new BashExecutionComponent(
				message.command,
				this.ui,
				message.excludeFromContext,
				this.outputPad,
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
			this.chatContainer.addChild(component);
			break;
		}
		case "custom": {
			if (message.display) {
				const renderer = this.session.extensionRunner.getMessageRenderer(message.customType);
				const component = new CustomMessageComponent(
					message,
					renderer,
					this.getMarkdownThemeWithSettings(),
					this.outputPad,
				);
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
			}
			break;
		}
		case "compactionSummary": {
			this.chatContainer.addChild(new Spacer(1));
			const component = new CompactionSummaryMessageComponent(
				message,
				this.getMarkdownThemeWithSettings(),
				this.outputPad,
			);
			component.setExpanded(this.toolOutputExpanded);
			this.chatContainer.addChild(component);
			break;
		}
		case "branchSummary": {
			this.chatContainer.addChild(new Spacer(1));
			const component = new BranchSummaryMessageComponent(
				message,
				this.getMarkdownThemeWithSettings(),
				this.outputPad,
			);
			component.setExpanded(this.toolOutputExpanded);
			this.chatContainer.addChild(component);
			break;
		}
		case "system":
			break;
		case "user": {
			const textContent = this.getUserMessageText(message);
			if (textContent) {
				if (this.chatContainer.children.length > 0) {
					this.chatContainer.addChild(new Spacer(1));
				}
				const skillBlock = parseSkillBlock(textContent);
				if (skillBlock) {
					// Render skill block (collapsible)
					const component = new SkillInvocationMessageComponent(
						skillBlock,
						this.getMarkdownThemeWithSettings(),
						this.outputPad,
					);
					component.setExpanded(this.toolOutputExpanded);
					this.chatContainer.addChild(component);
					// Render user message separately if present
					if (skillBlock.userMessage) {
						this.chatContainer.addChild(new Spacer(1));
						const userComponent = new UserMessageComponent(
							skillBlock.userMessage,
							this.getMarkdownThemeWithSettings(),
							this.outputPad,
							this.getMarkdownTransformers(),
						);
						this.chatContainer.addChild(userComponent);
					}
				} else {
					const userComponent = new UserMessageComponent(
						textContent,
						this.getMarkdownThemeWithSettings(),
						this.outputPad,
						this.getMarkdownTransformers(),
					);
					this.chatContainer.addChild(userComponent);
				}
				if (options?.populateHistory) {
					this.editor.addToHistory?.(textContent);
				}
			}
			break;
		}
		case "assistant": {
			const assistantComponent = new AssistantMessageComponent(
				message,
				this.hideThinkingBlock,
				this.getMarkdownThemeWithSettings(),
				this.hiddenThinkingLabel,
				this.outputPad,
				this.getMarkdownTransformers(),
			);
			this.chatContainer.addChild(assistantComponent);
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

export function renderSessionItems(this: InteractiveMode, 
	items: readonly RenderSessionItem[],
	options: { updateFooter?: boolean; populateHistory?: boolean } = {},
): void {
	this.pendingTools.clear();
	const renderedPendingTools = new Map<string, ToolExecutionComponent>();
	// Cache misses are not persisted, unlike successful cache-warming usage.
	// Re-derive them and inject them after the assistant messages that paid for them.
	const cacheMisses = this.settingsManager.getShowCacheMissNotices()
		? collectCacheMisses(this.sessionManager.getEntries(), this.session.modelRuntime)
		: new Map<AssistantMessage, CacheMiss>();

	if (options.updateFooter) {
		this.invalidateActiveFooter();
		this.updateEditorBorderColor();
	}

	for (const item of items) {
		if (isCustomSessionEntry(item)) {
			this.addCustomEntryToChat(item);
			continue;
		}
		if (isUsageSessionEntry(item)) {
			this.addCacheWarmingUsage(item);
			continue;
		}
		if (isCompactionCostNotice(item)) {
			this.addCompactionCostNotice(item);
			continue;
		}

		const message = item;
		// Assistant messages need special handling for tool calls
		if (message.role === "assistant") {
			this.addMessageToChat(message);
			// Render tool call components
			for (const content of message.content) {
				if (content.type === "toolCall") {
					const component = new ToolExecutionComponent(
						content.name,
						content.id,
						content.arguments,
						{
							showImages: this.settingsManager.getShowImages(),
							imageWidthCells: this.settingsManager.getImageWidthCells(),
							outputPad: this.outputPad,
						},
						this.getRegisteredToolDefinition(content.name),
						this.ui,
						this.sessionManager.getCwd(),
					);
					component.setExpanded(this.toolOutputExpanded);
					this.chatContainer.addChild(component);

					if (message.stopReason === "aborted" || message.stopReason === "error") {
						let errorMessage: string;
						if (message.stopReason === "aborted") {
							const retryAttempt = this.session.retryAttempt;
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
				if (miss) this.addCacheMissNotice(miss);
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
			this.addMessageToChat(message, options);
		}
	}

	for (const [toolCallId, component] of renderedPendingTools) {
		this.pendingTools.set(toolCallId, component);
	}
	this.ui.requestRender();
}

/**
 * Render session entries to chat. Used for initial load and rebuild after compaction.
 * @param entries Compaction-aware session entries to render
 * @param options.updateFooter Update footer state
 * @param options.populateHistory Add user messages to editor history
 */
export function entriesToRenderItems(this: InteractiveMode, entries: readonly SessionEntry[]): RenderSessionItem[] {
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

export function renderSessionEntries(this: InteractiveMode, 
	entries: SessionEntry[],
	options: { updateFooter?: boolean; populateHistory?: boolean } = {},
): void {
	// Selection coordinates point into the transcript being replaced (#9311).
	if (this.renderer instanceof TuiAltScreen) this.renderer.resetTextSelection();
	this.renderSessionItems(this.entriesToRenderItems(entries), options);
}

/** Keep scroll-up window state aligned after a full or partial chat remount. */
export function syncContextUiState(this: InteractiveMode, entries: SessionEntry[], mountedFromStart: boolean): void {
	this.contextUiEntries = entries;
	this.contextUiStart = mountedFromStart
		? 0
		: Math.max(0, entries.length - 48);
}

/** First paint / rebuild: mount only the recent context window. */
export function mountContextUiWindow(this: InteractiveMode, options: { updateFooter?: boolean; populateHistory?: boolean } = {}): void {
	const slice = this.contextUiEntries.slice(this.contextUiStart);
	this.renderSessionEntries(slice, options);
	if (this.contextUiStart > 0 && this.chatContainer.children.length > 0) {
		this.chatContainer.insertChild(
			0,
			new ThemedText(() => theme.fg("dim", "↑ scroll for earlier messages"), 1, 0),
		);
		this.chatContainer.insertChild(1, new Spacer(1));
	}
}

export function onTranscriptScroll(this: InteractiveMode, scrollTop: number): void {
	if (scrollTop > 8) return;
	void this.loadOlderContextUi();
}

/**
 * Prepend an older page of compaction-aware context when the user scrolls near the top.
 * Does not change model context (buildContextEntries / SessionManager working set).
 */
export function loadOlderContextUi(this: InteractiveMode): void {
	if (this.contextUiLoadingOlder || this.contextUiStart <= 0) return;
	this.contextUiLoadingOlder = true;
	try {
		const sv = this.transcriptScrollView;
		const prevScrollTop = sv?.scrollTop ?? 0;
		const prevStart = this.contextUiStart;
		const hadHint = prevStart > 0;
		this.contextUiStart = Math.max(0, this.contextUiStart - 24);
		const prefixEntries = this.contextUiEntries.slice(this.contextUiStart, prevStart);
		if (prefixEntries.length === 0) return;

		let existing = [...this.chatContainer.children];
		if (hadHint && existing.length >= 2) {
			existing = existing.slice(2); // drop prior "scroll for earlier" hint + spacer
		}
		this.chatContainer.clear();

		const prefixItems = this.entriesToRenderItems(prefixEntries);
		this.renderSessionItems(prefixItems, {});
		const prefixCount = this.chatContainer.children.length;
		for (const child of existing) {
			this.chatContainer.addChild(child);
		}

		let hintCount = 0;
		if (this.contextUiStart > 0) {
			this.chatContainer.insertChild(
				0,
				new ThemedText(() => theme.fg("dim", "↑ scroll for earlier messages"), 1, 0),
			);
			this.chatContainer.insertChild(1, new Spacer(1));
			hintCount = 2;
		}

		const terminalWidth = Math.max(1, this.ui.terminal.columns);
		const contentWidth = sv?.getContentWidth(terminalWidth) ?? terminalWidth;
		let prefixHeight = 0;
		for (let i = 0; i < prefixCount + hintCount; i++) {
			const child = this.chatContainer.children[i];
			if (!child) break;
			prefixHeight += child.render(contentWidth).length;
		}

		// contentHeightField only updates in updateLayout; bump it before scrollTo
		// so the anchor is not clamped to the pre-prepend maxScrollTop.
		if (sv) {
			sv.updateLayout(
				sv.contentHeight + prefixHeight,
				sv.viewportHeight,
				() => this.ui.requestRender(),
			);
			sv.scrollTo(prevScrollTop + prefixHeight, { disableFollow: true });
		}
		this.ui.requestRender();
	} finally {
		this.contextUiLoadingOlder = false;
	}
}

export function addCacheWarmingUsage(this: InteractiveMode, entry: UsageEntry): void {
	if (!this.settingsManager.getShowCacheMissNotices()) return;
	this.chatContainer.addChild(new Spacer(1));
	const usage = formatCacheWarmingUsage(entry);
	this.chatContainer.addChild(new ThemedText(() => theme.fg("dim", usage), 1, 0));
}

/**
 * Render billing usage for a compaction or branch summary. The notice is derived
 * from persisted summary usage and is not stored as a separate session entry.
 */
export function addCompactionCostNotice(this: InteractiveMode, notice: CompactionCostNotice): void {
	if (!this.settingsManager.getShowCacheMissNotices()) return;

	const { usage } = notice;
	const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	const cost = usage.cost.total >= 0.01 ? ` (~$${usage.cost.total.toFixed(2)})` : "";
	const label = notice.kind === "compaction" ? "Compaction" : "Branch summary";
	this.chatContainer.addChild(new Spacer(1));
	this.chatContainer.addChild(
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

export function maybeShowThinkingDropNotice(this: InteractiveMode, message: AssistantMessage): void {
	if (!this.settingsManager.getShowCacheMissNotices()) return;

	const droppedCount = countDroppedThinkingBlocks(message);
	if (droppedCount === 0) return;

	let previousDroppedCount = 0;
	// message_end reaches the UI before the current message is persisted,
	// so the branch's last assistant message is the previous response.
	const branch = this.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "message" && entry.message.role === "assistant") {
			previousDroppedCount = countDroppedThinkingBlocks(entry.message);
			break;
		}
	}
	if (droppedCount <= previousDroppedCount) return;

	const noun = droppedCount === 1 ? "thinking block" : "thinking blocks";
	this.chatContainer.addChild(new Spacer(1));
	this.chatContainer.addChild(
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
export function maybeShowCacheMissNotice(this: InteractiveMode, message: AssistantMessage): void {
	if (!this.settingsManager.getShowCacheMissNotices()) return;

	// Entries don't contain `message` yet: message_end fires before persistence.
	const miss = detectCacheMiss(this.sessionManager.getEntries(), message, this.session.modelRuntime);
	if (miss) this.addCacheMissNotice(miss);
}

export function addCacheMissNotice(this: InteractiveMode, miss: CacheMiss): void {
	if (miss.missedTokens < 20_000 && miss.missedCost < 0.1) return;

	const cost = miss.missedCost >= 0.01 ? ` (~$${miss.missedCost.toFixed(2)})` : "";
	const reBilled = `${formatTokens(miss.missedTokens)} tokens re-billed${cost}`;
	let label = "Cache miss";
	if (miss.modelChanged) {
		label = "Cache miss after model switch";
	} else if (miss.idleMs >= CACHE_TTL_MS) {
		label = `Cache miss after ${Math.round(miss.idleMs / 60_000)}m idle`;
	}
	this.chatContainer.addChild(new Spacer(1));
	this.chatContainer.addChild(new ThemedText(() => theme.fg("warning", `${label}: ${reBilled}`), 1, 0));
}

export function renderInitialMessages(this: InteractiveMode): void {
	this.contextUiEntries = this.sessionManager.buildContextEntries();
	this.contextUiStart = Math.max(
		0,
		this.contextUiEntries.length - 48,
	);
	this.mountContextUiWindow({
		updateFooter: true,
		populateHistory: true,
	});
	this.renderProjectTrustWarningIfNeeded();

	// Show compaction info if session was compacted (type check works on cold stubs).
	let compactionCount = 0;
	for (const entry of this.sessionManager.getEntries()) {
		if (entry.type === "compaction") compactionCount++;
	}
	if (compactionCount > 0) {
		const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
		this.showStatus(`Session compacted ${times}`);
	}
}

export function renderProjectTrustWarningIfNeeded(this: InteractiveMode): void {
	if (this.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(this.sessionManager.getCwd())) {
		return;
	}

	if (this.chatContainer.children.length > 0) {
		this.chatContainer.addChild(new Spacer(1));
	}
	this.chatContainer.addChild(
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

export async function getUserInput(this: InteractiveMode): Promise<string> {
	const queuedInput = this.pendingUserInputs.shift();
	if (queuedInput !== undefined) {
		return queuedInput;
	}

	return new Promise((resolve) => {
		this.onInputCallback = (text: string) => {
			this.onInputCallback = undefined;
			resolve(text);
		};
	});
}

export function rebuildChatFromMessages(this: InteractiveMode): void {
	this.chatContainer.clear();
	this.contextUiEntries = this.sessionManager.buildContextEntries();
	this.contextUiStart = Math.max(
		0,
		this.contextUiEntries.length - 48,
	);
	this.mountContextUiWindow();
}

// =========================================================================
// Key handlers
// =========================================================================

export function handleCtrlC(this: InteractiveMode): void {
	const now = Date.now();
	if (now - this.lastSigintTime < 500) {
		void this.shutdown();
	} else {
		this.clearEditor();
		this.lastSigintTime = now;
	}
}

export function handleCtrlD(this: InteractiveMode): void {
	// Only called when editor is empty (enforced by CustomEditor)
	void this.shutdown();
}

/**
 * Gracefully shutdown the agent.
 * Stops the TUI before emitting shutdown events so extension UI cleanup cannot
 * repaint the final frame while the process is exiting.
 */
export async function shutdown(this: InteractiveMode, options?: { fromSignal?: boolean }): Promise<void> {
	if (this.isShuttingDown) return;
	this.isShuttingDown = true;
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
		// the render loop is already idle, so this cannot hot-spin (see #4144).
		await this.runtimeHost.dispose();
		this.themeController.disableAutoSync();
		await this.ui.terminal.drainInput(1000);
		this.stop();
		process.exit(0);
	}

	// Interactive quit (Ctrl+D, Ctrl+C, /quit, extension shutdown()). Stop the
	// TUI before emitting shutdown events so extension UI cleanup cannot repaint
	// the final frame while the process is exiting.
	// Drain any in-flight Kitty key release events before stopping.
	// This prevents escape sequences from leaking to the parent shell over slow SSH.
	this.themeController.disableAutoSync();
	await this.ui.terminal.drainInput(1000);

	this.stop();
	await this.runtimeHost.dispose();

	const resumeCommand = formatResumeCommand(this.sessionManager);
	if (resumeCommand) {
		process.stdout.write(`${chalk.dim("To resume this session:")} ${resumeCommand}\n`);
	}

	process.exit(0);
}

export function emergencyTerminalExit(this: InteractiveMode): never {
	this.isShuttingDown = true;
	this.unregisterSignalHandlers();
	killTrackedDetachedChildren();
	// The terminal is gone. Do not run normal shutdown because TUI and
	// extension cleanup can write restore sequences and re-trigger EIO.
	process.exit(129);
}

/**
 * Last-resort handler for uncaught exceptions. The TUI puts stdin into raw
 * mode and hides the cursor; without this handler, an uncaught throw from
 * anywhere (e.g. an extension's async `ChildProcess.on("exit")` callback)
 * tears down the process while leaving the terminal in raw mode with no
 * cursor, requiring `stty sane && reset` to recover.
 *
 * Unlike emergencyTerminalExit, the terminal is still alive here, so we
 * call ui.stop() to restore cooked mode, the cursor, and disable bracketed
 * paste / Kitty / modifyOtherKeys sequences.
 */
export function uncaughtCrash(this: InteractiveMode, error: Error): never {
	// A dead terminal is not a pi crash. Do not try to restore it or record it.
	if (isDeadTerminalError(error)) {
		this.emergencyTerminalExit();
	}
	if (this.isShuttingDown) {
		process.exit(1);
	}
	this.isShuttingDown = true;
	try {
		this.unregisterSignalHandlers();
	} catch {}
	try {
		killTrackedDetachedChildren();
	} catch {}
	try {
		this.ui.stop();
	} catch {}
	console.error(`${APP_NAME} exiting due to uncaughtException:`);
	console.error(error);
	const extensionHint = this.getCrashExtensionHint(error);
	if (extensionHint) console.error(`\n${extensionHint}`);
	this.recordCrash("uncaught_exception", error);
	process.exit(1);
}

/**
 * Check if shutdown was requested and perform shutdown if so.
 */
export async function checkShutdownRequested(this: InteractiveMode): Promise<void> {
	if (!this.shutdownRequested) return;
	await this.shutdown();
}

export function registerSignalHandlers(this: InteractiveMode): void {
	this.unregisterSignalHandlers();

	const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];

	for (const signal of signals) {
		const handler = () => {
			// SIGHUP no longer hard-exits: graceful shutdown emits session_shutdown
			// first, then attempts terminal restore. A genuinely dead terminal
			// surfaces as an EIO on the restore writes, which the stdout/stderr
			// error handler converts into emergencyTerminalExit (see #4144, #5080).
			killTrackedDetachedChildren();
			void this.shutdown({ fromSignal: true });
		};
		process.prependListener(signal, handler);
		this.signalCleanupHandlers.push(() => process.off(signal, handler));
	}

	const terminalErrorHandler = (error: Error) => {
		if (isDeadTerminalError(error)) {
			this.emergencyTerminalExit();
		}
		throw error;
	};
	// stdin needs the handler too: once the terminal is gone, reads and setRawMode
	// fail with EIO (orphaned background process group) or ENOTTY (revoked tty).
	// Node emits these as stream errors, which are uncaught without a listener.
	for (const stream of [process.stdin, process.stdout, process.stderr]) {
		stream.on("error", terminalErrorHandler);
		this.signalCleanupHandlers.push(() => stream.off("error", terminalErrorHandler));
	}

	// Restore the terminal before the process dies on any uncaught throw.
	// Without this, an unhandled exception from extension code (or anywhere
	// in pi) leaves the terminal in raw mode with no cursor.
	const uncaughtExceptionHandler = (error: Error) => this.uncaughtCrash(error);
	process.prependListener("uncaughtException", uncaughtExceptionHandler);
	this.signalCleanupHandlers.push(() => process.off("uncaughtException", uncaughtExceptionHandler));
}

export function unregisterSignalHandlers(this: InteractiveMode): void {
	for (const cleanup of this.signalCleanupHandlers) {
		cleanup();
	}
	this.signalCleanupHandlers = [];
}

export function handleCtrlZ(this: InteractiveMode): void {
	// Keep the event loop alive while suspended. Without this, stopping the TUI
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
		this.ui.start();
		this.ui.requestRender(true);
	});

	try {
		// Stop the TUI (restore terminal to normal mode)
		this.ui.stop();

		// Send SIGTSTP to process group (pid=0 means all processes in group)
		process.kill(0, "SIGTSTP");
	} catch (error) {
		clearInterval(suspendKeepAlive);
		process.removeListener("SIGINT", ignoreSigint);
		throw error;
	}
}

export async function handleFollowUp(this: InteractiveMode): Promise<void> {
	const text = (this.editor.getExpandedText?.() ?? this.editor.getText()).trim();
	if (!text) return;

	// Queue input during compaction (extension commands execute immediately)
	if (this.session.isCompacting) {
		if (this.isExtensionCommand(text)) {
			this.editor.addToHistory?.(text);
			this.editor.setText("");
			await this.session.prompt(text);
		} else {
			this.queueCompactionMessage(text, "followUp");
		}
		return;
	}

	// Alt+Enter queues a follow-up message (waits until agent finishes)
	// This handles extension commands (execute immediately), prompt template expansion, and queueing
	if (this.session.isStreaming) {
		this.editor.addToHistory?.(text);
		this.editor.setText("");
		await this.session.prompt(text, { streamingBehavior: "followUp" });
		this.updatePendingMessagesDisplay();
		this.ui.requestRender();
	}
	// If not streaming, Alt+Enter acts like regular Enter (trigger onSubmit)
	else if (this.editor.onSubmit) {
		this.editor.setText("");
		this.editor.onSubmit(text);
	}
}

export function handleDequeue(this: InteractiveMode): void {
	const restored = this.restoreQueuedMessagesToEditor();
	if (restored === 0) {
		this.showStatus("No queued messages to restore");
	} else {
		this.showStatus(`Restored ${restored} queued message${restored > 1 ? "s" : ""} to editor`);
	}
}

export function updateEditorBorderColor(this: InteractiveMode): void {
	if (this.isBashMode) {
		this.editor.borderColor = theme.getBashModeBorderColor();
	} else {
		const level = this.session.thinkingLevel || "off";
		this.editor.borderColor = theme.getThinkingBorderColor(level);
	}
	this.activeStatusIndicator?.invalidate();
	this.ui.requestRender();
}

export function cycleThinkingLevel(this: InteractiveMode): void {
	const newLevel = this.session.cycleThinkingLevel();
	if (newLevel === undefined) {
		this.showStatus("Current model does not support thinking");
	} else {
		this.invalidateActiveFooter();
		this.updateEditorBorderColor();
		this.showStatus(`Thinking level: ${newLevel}`);
	}
}

export async function cycleModel(this: InteractiveMode, direction: "forward" | "backward"): Promise<void> {
	try {
		const result = await this.session.cycleModel(direction);
		if (result === undefined) {
			const msg = this.session.scopedModels.length > 0 ? "Only one model in scope" : "Only one model available";
			this.showStatus(msg);
		} else {
			this.invalidateActiveFooter();
			this.updateEditorBorderColor();
			const thinkingStr =
				result.model.reasoning && result.thinkingLevel !== "off" ? ` (thinking: ${result.thinkingLevel})` : "";
			this.showStatus(`Switched to ${result.model.name || result.model.id}${thinkingStr}`);
			void this.maybeWarnAboutAnthropicSubscriptionAuth(result.model);
		}
	} catch (error) {
		this.showError(error instanceof Error ? error.message : String(error));
	}
}

export function toggleToolOutputExpansion(this: InteractiveMode): void {
	this.setToolsExpanded(!this.toolOutputExpanded);
}

export function setToolsExpanded(this: InteractiveMode, expanded: boolean): void {
	if (expanded === this.toolOutputExpanded) return;

	this.toolOutputExpanded = expanded;
	const activeHeader = this.customHeader ?? this.builtInHeader;
	if (isExpandable(activeHeader)) {
		activeHeader.setExpanded(expanded);
	}
	for (const container of [this.loadedResourcesContainer, this.chatContainer]) {
		for (const child of container.children) {
			if (isExpandable(child)) {
				child.setExpanded(expanded);
			}
		}
	}
	this.showStatus(`Tool output: ${expanded ? "expanded" : "collapsed"}`);
}

/** Update rendered assistant messages without rebuilding live tool components. */
export function updateThinkingBlockVisibility(this: InteractiveMode): void {
	for (const child of this.chatContainer.children) {
		if (child instanceof AssistantMessageComponent) {
			child.setHideThinkingBlock(this.hideThinkingBlock);
		}
	}
	this.ui.requestRender();
}

export function toggleThinkingBlockVisibility(this: InteractiveMode): void {
	this.hideThinkingBlock = !this.hideThinkingBlock;
	this.settingsManager.setHideThinkingBlock(this.hideThinkingBlock);
	this.updateThinkingBlockVisibility();
	this.showStatus(`Thinking blocks: ${this.hideThinkingBlock ? "hidden" : "visible"}`);
}

export async function handleOpenExternalEditor(this: InteractiveMode): Promise<void> {
	const editorCmd = this.settingsManager.getExternalEditorCommand();
	const content = this.editor.getExpandedText?.() ?? this.editor.getText();
	this.ui.stop();
	try {
		const result = await editInExternalEditor({
			command: editorCmd,
			content,
		});
		if (result.status === "complete") {
			this.editor.setText(result.content);
		}
	} finally {
		this.ui.start();
		this.ui.requestRender(true);
	}
}
