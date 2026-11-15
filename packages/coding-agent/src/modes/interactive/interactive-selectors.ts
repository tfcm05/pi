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

// Selectors
// =========================================================================

/** Drop every editor-slot dialog (built-in or extension) without restoring the stack. */
export function clearEditorSlotDialogs(this: InteractiveMode): void {
	if (this.extensionDialogs.length === 0) return;
	for (const dialog of this.extensionDialogs) {
		dialog.dispose?.();
		dialog.component.dispose?.();
	}
	this.extensionDialogs = [];
	this.programStatus.setBlocked("extension-dialog", undefined);
}

/**
 * Shows a selector in the same editor-slot stack as extension dialogs.
 * Built-in resume/config/settings and extension UI share one mount/focus/dirty path.
 */
export function showSelector(this: InteractiveMode, 
	create: (done: () => void) => { component: Component; focus: Component; dispose?: () => void },
): void {
	let component: ExtensionDialogComponent | undefined;
	const done = () => {
		if (!component) return;
		const closing = component;
		component = undefined;
		this.removeExtensionDialog(closing);
	};
	const created = create(done);
	component = created.component;
	this.pushExtensionDialog(created.component, undefined, created.focus, created.dispose);
}

export function showSettingsSelector(this: InteractiveMode): void {
	this.showSelector((done) => {
		let selector: SettingsSelectorComponent | undefined;
		const defaultProvider = this.settingsManager.getDefaultProvider();
		const defaultModelId = this.settingsManager.getDefaultModel();
		const defaultModel = defaultProvider && defaultModelId ? `${defaultProvider}/${defaultModelId}` : "not set";
		selector = new SettingsSelectorComponent(
			{
				autoCompact: this.session.autoCompactionEnabled,
				defaultModel,
				currentModel: this.session.model,
				availableDefaultModels: this.session.modelRuntime.getAvailableSnapshot(),
				showImages: this.settingsManager.getShowImages(),
				imageWidthCells: this.settingsManager.getImageWidthCells(),
				autoResizeImages: this.settingsManager.getImageAutoResize(),
				blockImages: this.settingsManager.getBlockImages(),
				enableSkillCommands: this.settingsManager.getEnableSkillCommands(),
				steeringMode: this.session.steeringMode,
				followUpMode: this.session.followUpMode,
				transport: this.settingsManager.getTransport(),
				httpIdleTimeoutMs: this.settingsManager.getHttpIdleTimeoutMs(),
				cacheWarmingMode: this.settingsManager.getCacheWarmingMode(),
				thinkingLevel: this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
				availableThinkingLevels: [...THINKING_LEVEL_OPTIONS],
				modelThinkingLevels: this.settingsManager.getAllModelThinkingLevels(),
				currentTheme: this.themeController.getThemeSelection() || SYSTEM_THEME_NAME,
				terminalTheme: this.themeController.getTerminalTheme(),
				availableThemes: getAvailableThemes(),
				hideThinkingBlock: this.hideThinkingBlock,
				mermaidRenderingMode: this.settingsManager.getMermaidRenderingMode(),
				doubleEscapeAction: this.settingsManager.getDoubleEscapeAction(),
				treeFilterMode: this.settingsManager.getTreeFilterMode(),
				showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
				showCacheMissNotices: this.settingsManager.getShowCacheMissNotices(),
				defaultProjectTrust: this.settingsManager.getDefaultProjectTrust(),
				editorPaddingX: this.settingsManager.getEditorPaddingX(),
				outputPad: this.settingsManager.getOutputPad(),
				autocompleteMaxVisible: this.settingsManager.getAutocompleteMaxVisible(),
				quietStartup: this.settingsManager.getQuietStartup(),
				clearOnShrink: this.settingsManager.getClearOnShrink(),
				showTerminalProgress: this.settingsManager.getShowTerminalProgress(),
				tuiMode: this.ui.mode,
				fullscreenExitOutput: this.settingsManager.getFullscreenExitOutput(),
				fullscreenScrollbar: this.settingsManager.getFullscreenScrollbar(),
				fullscreenCopyOnSelect: this.settingsManager.getFullscreenCopyOnSelect(),
				fullscreenWheelScrollLines: this.settingsManager.getFullscreenWheelScrollLines(),
				warnings: this.settingsManager.getWarnings(),
			},
			{
				onAutoCompactChange: (enabled) => {
					this.session.setAutoCompactionEnabled(enabled);
					this.footer.setAutoCompactEnabled(enabled);
				},
				onShowImagesChange: (enabled) => {
					this.settingsManager.setShowImages(enabled);
					for (const child of this.chatContainer.children) {
						if (child instanceof ToolExecutionComponent) {
							child.setShowImages(enabled);
						}
					}
				},
				onImageWidthCellsChange: (width) => {
					this.settingsManager.setImageWidthCells(width);
					for (const child of this.chatContainer.children) {
						if (child instanceof ToolExecutionComponent) {
							child.setImageWidthCells(width);
						}
					}
				},
				onAutoResizeImagesChange: (enabled) => {
					this.settingsManager.setImageAutoResize(enabled);
				},
				onBlockImagesChange: (blocked) => {
					this.settingsManager.setBlockImages(blocked);
				},
				onEnableSkillCommandsChange: (enabled) => {
					this.settingsManager.setEnableSkillCommands(enabled);
					this.setupAutocompleteProvider();
				},
				onSteeringModeChange: (mode) => {
					this.session.setSteeringMode(mode);
				},
				onFollowUpModeChange: (mode) => {
					this.session.setFollowUpMode(mode);
				},
				onTransportChange: (transport) => {
					this.settingsManager.setTransport(transport);
					this.session.agent.transport = transport;
				},
				onHttpIdleTimeoutMsChange: (timeoutMs) => {
					this.settingsManager.setHttpIdleTimeoutMs(timeoutMs);
					configureHttpDispatcher(timeoutMs);
					this.showStatus(`HTTP idle timeout: ${formatHttpIdleTimeoutMs(timeoutMs)}`);
				},
				onCacheWarmingModeChange: (mode) => {
					this.session.setCacheWarmingMode(mode);
					this.showStatus(`Cache warming: ${mode}`);
				},
				onModelThinkingLevelChange: (provider, modelId, level) => {
					this.settingsManager.setModelThinkingLevel(provider, modelId, level);
					// If the override is for the current model, apply it to the session too
					const current = this.session.model;
					if (current && current.provider === provider && current.id === modelId) {
						this.session.setThinkingLevel(level);
						this.invalidateActiveFooter();
						this.updateEditorBorderColor();
					}
				},
				onModelThinkingLevelRemove: (provider, modelId) => {
					this.settingsManager.removeModelThinkingLevel(provider, modelId);
					// If the override was for the current model, revert to global default
					const current = this.session.model;
					if (current && current.provider === provider && current.id === modelId) {
						const globalDefault = this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
						this.session.setThinkingLevel(globalDefault);
						this.invalidateActiveFooter();
						this.updateEditorBorderColor();
					}
				},
				onThemeChange: (themeSetting) => {
					this.settingsManager.setTheme(themeSetting);
					this.themeController.setThemeSetting(themeSetting);
				},
				onThemePreview: (themeName) => this.themeController.preview(themeName),
				onHideThinkingBlockChange: (hidden) => {
					this.hideThinkingBlock = hidden;
					this.settingsManager.setHideThinkingBlock(hidden);
					this.updateThinkingBlockVisibility();
				},
				onMermaidRenderingModeChange: (mode) => {
					this.settingsManager.setMermaidRenderingMode(mode);
					this.ui.invalidate();
				},
				onShowCacheMissNoticesChange: (shown) => {
					this.settingsManager.setShowCacheMissNotices(shown);
					this.rebuildChatFromMessages();
				},
				onQuietStartupChange: (quiet) => {
					this.settingsManager.setQuietStartup(quiet);
				},
				onDefaultProjectTrustChange: (defaultProjectTrust) => {
					this.settingsManager.setDefaultProjectTrust(defaultProjectTrust);
				},
				onDoubleEscapeActionChange: (action) => {
					this.settingsManager.setDoubleEscapeAction(action);
				},
				onTreeFilterModeChange: (mode) => {
					this.settingsManager.setTreeFilterMode(mode);
				},
				onShowHardwareCursorChange: (enabled) => {
					this.settingsManager.setShowHardwareCursor(enabled);
					this.ui.setShowHardwareCursor(enabled);
				},
				onEditorPaddingXChange: (padding) => {
					this.settingsManager.setEditorPaddingX(padding);
					this.defaultEditor.setPaddingX(padding);
					if (this.editor !== this.defaultEditor && this.editor.setPaddingX !== undefined) {
						this.editor.setPaddingX(padding);
					}
				},
				onOutputPadChange: (padding) => {
					this.settingsManager.setOutputPad(padding);
					this.outputPad = padding;
					for (const container of [this.chatContainer, this.pendingMessagesContainer]) {
						for (const child of container.children) {
							if ("setOutputPad" in child && typeof child.setOutputPad === "function") {
								child.setOutputPad(padding);
							}
						}
					}
					this.ui.requestRender();
				},
				onAutocompleteMaxVisibleChange: (maxVisible) => {
					this.settingsManager.setAutocompleteMaxVisible(maxVisible);
					this.defaultEditor.setAutocompleteMaxVisible(maxVisible);
					if (this.editor !== this.defaultEditor && this.editor.setAutocompleteMaxVisible !== undefined) {
						this.editor.setAutocompleteMaxVisible(maxVisible);
					}
				},
				onClearOnShrinkChange: (enabled) => {
					this.settingsManager.setClearOnShrink(enabled);
					this.ui.setClearOnShrink(enabled);
					if (!enabled && !this.activeStatusIndicator) {
						this.statusContainer.clear();
					}
				},
				onShowTerminalProgressChange: (enabled) => {
					this.settingsManager.setShowTerminalProgress(enabled);
				},
				onTuiModeChange: (mode) => {
					if (!this.switchTuiMode(mode)) {
						selector?.getSettingsList().updateValue("tui-mode", this.ui.mode);
						this.showStatus("Close active overlays before changing TUI mode");
						return;
					}
					this.settingsManager.setTuiMode(mode);
					if (!this.activeStatusIndicator) this.statusContainer.clear();
					this.showStatus(`TUI mode: ${mode}`);
				},
				onFullscreenExitOutputChange: (output) => {
					this.settingsManager.setFullscreenExitOutput(output);
				},
				onFullscreenScrollbarChange: (mode) => {
					this.settingsManager.setFullscreenScrollbar(mode);
					this.applyFullscreenScrollbarSetting();
				},
				onFullscreenCopyOnSelectChange: (enabled) => {
					this.settingsManager.setFullscreenCopyOnSelect(enabled);
					if (this.renderer instanceof TuiAltScreen) this.renderer.setCopyOnSelect(enabled);
				},
				onFullscreenWheelScrollLinesChange: (lines) => {
					this.settingsManager.setFullscreenWheelScrollLines(lines);
					if (this.renderer instanceof TuiAltScreen) this.renderer.setWheelScrollLines(lines);
				},
				onWarningsChange: (warnings) => {
					this.settingsManager.setWarnings(warnings);
				},
				onCancel: () => {
					done();
					this.ui.requestRender();
				},
			},
		);
		return { component: selector, focus: selector.getSettingsList() };
	});
}

export function handleThinkingCommand(this: InteractiveMode, searchTerm?: string): void {
	const availableLevels = this.session.getAvailableThinkingLevels();
	if (!searchTerm) {
		this.showThinkingSelector();
		return;
	}

	const normalized = searchTerm.trim().toLowerCase();
	const level = availableLevels.find((candidate) => candidate.toLowerCase() === normalized);
	if (!level) {
		this.showError(`Unknown thinking level "${searchTerm}". Available levels: ${availableLevels.join(", ")}.`);
		return;
	}

	this.selectThinkingLevel(level, false);
}

export function selectThinkingLevel(this: InteractiveMode, level: ThinkingLevel, persist: boolean): void {
	try {
		this.session.setThinkingLevel(level, { persist });
		this.invalidateActiveFooter();
		this.updateEditorBorderColor();
		this.showStatus(persist ? `Default thinking level: ${level}` : `Thinking level: ${level}`);
	} catch (error) {
		this.showError(error instanceof Error ? error.message : String(error));
	}
}

export function showThinkingSelector(this: InteractiveMode): void {
	this.showSelector((done) => {
		const selectLevel = (level: ThinkingLevel, persist: boolean) => {
			this.selectThinkingLevel(level, persist);
			done();
		};
		const selector = new ThinkingSelectorComponent(
			this.session.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
			this.session.getAvailableThinkingLevels(),
			(level) => selectLevel(level, false),
			() => {
				done();
				this.ui.requestRender();
			},
			(level) => selectLevel(level, true),
			this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
		);
		return { component: selector, focus: selector };
	});
}

export async function handleModelCommand(this: InteractiveMode, searchTerm?: string): Promise<void> {
	if (!searchTerm) {
		this.showModelSelector();
		return;
	}

	const model = await this.findExactModelMatch(searchTerm);
	if (model) {
		try {
			await this.session.setModel(model, { persist: false });
			this.invalidateActiveFooter();
			this.updateEditorBorderColor();
			this.showStatus(`Model: ${model.id}`);
			void this.maybeWarnAboutAnthropicSubscriptionAuth(model);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
		return;
	}

	this.showModelSelector(searchTerm);
}

export async function findExactModelMatch(this: InteractiveMode, searchTerm: string): Promise<Model<any> | undefined> {
	const cachedModels =
		this.session.scopedModels.length > 0
			? this.session.scopedModels.map((scoped) => scoped.model)
			: [...this.session.modelRuntime.getAvailableSnapshot()];
	const cachedMatch = findExactModelReferenceMatch(searchTerm, cachedModels);
	if (cachedMatch || this.session.scopedModels.length > 0) return cachedMatch;

	this.showStatus("Refreshing model catalogs…");
	const controller = new AbortController();
	let timedOut = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, 15_000);
	try {
		const result = await refreshModelCatalogs(this.session.modelRuntime, controller.signal);
		if (result.aborted && timedOut) {
			this.showWarning("Model refresh timed out; searching cached models.");
		} else if (result.errors.size > 0) {
			this.showWarning(`Could not refresh ${[...result.errors.keys()].join(", ")}; searching cached models.`);
		}
	} catch (error) {
		this.showWarning(
			timedOut
				? "Model refresh timed out; searching cached models."
				: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		clearTimeout(timeout);
	}
	return findExactModelReferenceMatch(searchTerm, [...this.session.modelRuntime.getAvailableSnapshot()]);
}

/** Update the footer's available provider count from the current snapshot without refreshing catalogs. */
export function updateAvailableProviderCount(this: InteractiveMode): void {
	const models =
		this.session.scopedModels.length > 0
			? this.session.scopedModels.map((scoped) => scoped.model)
			: this.session.modelRuntime.getAvailableSnapshot();
	const uniqueProviders = new Set(models.map((model) => model.provider));
	this.footerDataProvider.setAvailableProviderCount(uniqueProviders.size);
	this.invalidateActiveFooter();
}

export async function maybeWarnAboutAnthropicSubscriptionAuth(this: InteractiveMode, 
	model: Model<any> | undefined = this.session.model,
): Promise<void> {
	if (this.settingsManager.getWarnings().anthropicExtraUsage === false) {
		return;
	}
	if (this.anthropicSubscriptionWarningShown) {
		return;
	}
	if (!model || model.provider !== "anthropic") {
		return;
	}

	try {
		if ((await this.session.modelRuntime.checkAuth("anthropic"))?.type === "oauth") {
			this.anthropicSubscriptionWarningShown = true;
			this.showWarning(ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
			return;
		}
		const apiKey = (await this.session.modelRuntime.getAuth(model.provider))?.auth.apiKey;
		if (!isAnthropicSubscriptionAuthKey(apiKey)) {
			return;
		}
		this.anthropicSubscriptionWarningShown = true;
		this.showWarning(ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
	} catch {
		// Ignore auth lookup failures for warning-only checks.
	}
}

export function maybeSaveImplicitProjectTrustAfterReload(this: InteractiveMode): boolean {
	const cwd = this.sessionManager.getCwd();
	if (this.autoTrustOnReloadCwd !== cwd) {
		return false;
	}
	if (!this.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(cwd)) {
		return false;
	}

	const trustStore = new ProjectTrustStore(this.runtimeHost.services.agentDir);
	try {
		if (trustStore.get(cwd) !== null) {
			this.autoTrustOnReloadCwd = undefined;
			return false;
		}
		trustStore.set(cwd, true);
		this.autoTrustOnReloadCwd = undefined;
		return true;
	} catch (error) {
		this.showWarning(
			`Could not save project trust after reload: ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}

export function showTrustSelector(this: InteractiveMode): void {
	const cwd = this.sessionManager.getCwd();
	const trustStore = new ProjectTrustStore(this.runtimeHost.services.agentDir);
	const savedDecision = trustStore.getEntry(cwd);
	this.showSelector((done) => {
		const selector = new TrustSelectorComponent({
			cwd,
			savedDecision,
			projectTrusted: this.settingsManager.isProjectTrusted(),
			onSelect: (selection) => {
				trustStore.setMany(selection.updates);
				done();
				this.showStatus(
					`Saved trust decision: ${selection.trusted ? "trusted" : "untrusted"}. Restart ${APP_NAME} for this to take effect.`,
				);
			},
			onCancel: () => {
				done();
				this.ui.requestRender();
			},
		});
		return { component: selector, focus: selector };
	});
}

export function showModelSelector(this: InteractiveMode, initialSearchInput?: string): void {
	this.showSelector((done) => {
		const selectModel = async (model: Model<any>, persist: boolean) => {
			try {
				await this.session.setModel(model, { persist });
				this.updateAvailableProviderCount();
				this.invalidateActiveFooter();
				this.updateEditorBorderColor();
				done();
				this.showStatus(persist ? `Default model: ${model.provider}/${model.id}` : `Model: ${model.id}`);
				void this.maybeWarnAboutAnthropicSubscriptionAuth(model);
			} catch (error) {
				done();
				this.showError(error instanceof Error ? error.message : String(error));
			}
		};
		const defaultProvider = this.settingsManager.getDefaultProvider();
		const defaultModel = this.settingsManager.getDefaultModel();
		const selector = new ModelSelectorComponent(
			this.ui,
			this.session.model,
			this.session.modelRuntime,
			this.session.scopedModels,
			(model) => selectModel(model, false),
			() => {
				done();
				this.ui.requestRender();
			},
			initialSearchInput,
			(model) => selectModel(model, true),
			defaultProvider && defaultModel ? { provider: defaultProvider, id: defaultModel } : undefined,
		);
		return { component: selector, focus: selector, dispose: () => selector.dispose() };
	});
}

export function showModelsSelector(this: InteractiveMode): void {
	let availableModels = [...this.session.modelRuntime.getAvailableSnapshot()];
	let availableModelIds = new Set(availableModels.map((model) => `${model.provider}/${model.id}`));
	const configuredPatterns = this.settingsManager.getEnabledModels();
	const sessionScopedModels = this.session.scopedModels;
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
			this.session.setScopedModels(
				newScopedModels.map((scoped) => ({
					model: scoped.model,
					thinkingLevel: scoped.thinkingLevel,
				})),
			);
		} else {
			this.session.setScopedModels([]);
		}
		this.updateAvailableProviderCount();
		this.ui.requestRender();
	};

	this.showSelector((done) => {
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
					this.settingsManager.setEnabledModels(newPatterns ? [...newPatterns] : undefined);
					this.showStatus("Model selection saved to settings");
				},
				onCancel: () => {
					done();
					this.ui.requestRender();
				},
			},
		);
		void refreshModelCatalogs(this.session.modelRuntime, controller.signal)
			.then((result) => {
				if (disposed) return;
				availableModels = [...this.session.modelRuntime.getAvailableSnapshot()];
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
				this.ui.requestRender();
			})
			.catch((error: unknown) => {
				if (disposed) return;
				selector.setRefreshStatus(
					timedOut
						? "Model refresh timed out; showing cached models."
						: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
				this.ui.requestRender();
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

export function showUserMessageSelector(this: InteractiveMode): void {
	const userMessages = this.session.getUserMessagesForForking();

	if (userMessages.length === 0) {
		this.showStatus("No messages to fork from");
		return;
	}

	const initialSelectedId = userMessages[userMessages.length - 1]?.entryId;

	this.showSelector((done) => {
		const selector = new UserMessageSelectorComponent(
			userMessages.map((m) => ({ id: m.entryId, text: m.text })),
			async (entryId) => {
				done();
				try {
					const result = await this.runtimeHost.fork(entryId);
					if (result.cancelled) {
						this.ui.requestRender();
						return;
					}

					this.editor.setText(result.selectedText ?? "");
					this.showStatus("Forked to new session");
				} catch (error: unknown) {
					this.showError(error instanceof Error ? error.message : String(error));
				}
			},
			() => {
				done();
				this.ui.requestRender();
			},
			initialSelectedId,
		);
		return { component: selector, focus: selector.getMessageList() };
	});
}

export async function handleCloneCommand(this: InteractiveMode): Promise<void> {
	const leafId = this.sessionManager.getLeafId();
	if (!leafId) {
		this.showStatus("Nothing to clone yet");
		return;
	}

	try {
		const result = await this.runtimeHost.fork(leafId, { position: "at" });
		if (result.cancelled) {
			this.ui.requestRender();
			return;
		}

		this.editor.setText("");
		this.showStatus("Cloned to new session");
	} catch (error: unknown) {
		this.showError(error instanceof Error ? error.message : String(error));
	}
}

export function showTreeSelector(this: InteractiveMode, initialSelectedId?: string): void {
	const tree = this.sessionManager.getTree();
	const realLeafId = this.sessionManager.getLeafId();
	const initialFilterMode = this.settingsManager.getTreeFilterMode();

	if (tree.length === 0) {
		this.showStatus("No entries in session");
		return;
	}

	this.showSelector((done) => {
		const selector = new TreeSelectorComponent(
			tree,
			realLeafId,
			this.ui.terminal.rows,
			async (entryId) => {
				// Selecting the current leaf is a no-op (already there)
				if (entryId === this.sessionManager.getLeafId()) {
					done();
					this.showStatus("Already at this point");
					return;
				}

				// Ask about summarization
				done(); // Close selector first

				// Loop until user makes a complete choice or cancels to tree
				let wantsSummary = false;
				let customInstructions: string | undefined;

				// Check if we should skip the prompt (user preference to always default to no summary)
				if (!this.settingsManager.getBranchSummarySkipPrompt()) {
					while (true) {
						const summaryChoice = await this.showExtensionSelector("Summarize branch?", [
							"No summary",
							"Summarize",
							"Summarize with custom prompt",
						]);

						if (summaryChoice === undefined) {
							// User pressed escape - re-show tree selector with same selection
							this.showTreeSelector(entryId);
							return;
						}

						wantsSummary = summaryChoice !== "No summary";

						if (summaryChoice === "Summarize with custom prompt") {
							customInstructions = await this.showExtensionEditor("Custom summarization instructions");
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
				if (this.session.isStreaming) {
					this.restoreQueuedMessagesToEditor();
					await this.session.abort();
				}

				// Recheck after the dialogs and streaming abort, before replacing another operation's UI.
				if (this.session.isCompacting) {
					this.showError(
						"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
					);
					return;
				}

				// Set up escape handler and status indicator if summarizing
				let showingSummaryIndicator = false;
				const originalOnEscape = this.defaultEditor.onEscape;

				if (wantsSummary) {
					this.defaultEditor.onEscape = () => {
						this.session.abortBranchSummary();
					};
					this.chatContainer.addChild(new Spacer(1));
					this.showStatusIndicator(new BranchSummaryStatusIndicator(this.ui));
					showingSummaryIndicator = true;
					this.ui.requestRender();
				}

				try {
					const result = await this.session.navigateTree(entryId, {
						summarize: wantsSummary,
						customInstructions,
					});

					if (result.aborted) {
						// Summarization aborted - re-show tree selector with same selection
						this.showStatus("Branch summarization cancelled");
						this.showTreeSelector(entryId);
						return;
					}
					if (result.cancelled) {
						this.showStatus("Navigation cancelled");
						return;
					}

					// Update UI
					this.chatContainer.clear();
					this.renderInitialMessages();
					if (result.editorText && !this.editor.getText().trim()) {
						this.editor.setText(result.editorText);
					}
					this.showStatus("Navigated to selected point");
					void this.flushCompactionQueue({ willRetry: false });
				} catch (error) {
					this.showError(error instanceof Error ? error.message : String(error));
				} finally {
					if (showingSummaryIndicator) {
						this.clearStatusIndicator("branchSummary");
					}
					this.defaultEditor.onEscape = originalOnEscape;
				}
			},
			() => {
				done();
				this.ui.requestRender();
			},
			(entryId, label) => {
				this.sessionManager.appendLabelChange(entryId, label);
				this.ui.requestRender();
			},
			initialSelectedId,
			initialFilterMode,
		);
		selector.onCopy = async (text) => {
			if (!text) {
				this.showError("Selected entry has no text to copy");
				return;
			}
			try {
				await copyToClipboard(text);
				this.showStatus("Copied selected message to clipboard");
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
		};
		return { component: selector, focus: selector };
	});
}

export function showSessionSelector(this: InteractiveMode): void {
	this.showSelector((done) => {
		const selector = new SessionSelectorComponent(
			(onProgress, signal) =>
				SessionManager.list(
					this.sessionManager.getCwd(),
					this.sessionManager.getSessionDir(),
					onProgress,
					signal,
				),
			(onProgress, signal) =>
				this.sessionManager.usesDefaultSessionDir()
					? SessionManager.listAll(onProgress, signal)
					: SessionManager.listAll(this.sessionManager.getSessionDir(), onProgress, signal),
			async (sessionPath) => {
				done();
				await this.handleResumeSession(sessionPath);
			},
			() => {
				done();
				this.ui.requestRender();
			},
			() => {
				void this.shutdown();
			},
			() => this.ui.requestRender(),
			{
				renameSession: async (sessionFilePath: string, nextName: string | undefined) => {
					const next = (nextName ?? "").trim();
					if (!next) return;
					const mgr = SessionManager.open(sessionFilePath);
					mgr.appendSessionInfo(next);
				},
				showRenameHint: true,
				keybindings: this.keybindings,
				// Same contract as settings/messages: focus the interactive list so handleInput
				// lands on SessionList (not the outer shell). Rename temporarily re-focuses the shell
				// and must update the stack entry so showTop restores the rename path.
				setFocus: (component) => this.setEditorSlotDialogFocus(selector, component),
			},

			this.sessionManager.getSessionFile(),
		);
		return { component: selector, focus: selector.getSessionList() };
	});
}

export async function handleResumeSession(this: InteractiveMode, 
	sessionPath: string,
	options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
): Promise<{ cancelled: boolean }> {
	this.clearStatusIndicator();
	try {
		const result = await this.runtimeHost.switchSession(sessionPath, {
			withSession: options?.withSession,
			projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
		});
		if (result.cancelled) {
			return result;
		}
		this.showStatus("Resumed session");
		return result;
	} catch (error: unknown) {
		if (error instanceof MissingSessionCwdError) {
			const selectedCwd = await this.promptForMissingSessionCwd(error);
			if (!selectedCwd) {
				this.showStatus("Resume cancelled");
				return { cancelled: true };
			}
			const result = await this.runtimeHost.switchSession(sessionPath, {
				cwdOverride: selectedCwd,
				withSession: options?.withSession,
				projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
			});
			if (result.cancelled) {
				return result;
			}
			this.showStatus("Resumed session in current cwd");
			return result;
		}
		return this.handleFatalRuntimeError("Failed to resume session", error);
	}
}

export function getLoginProviderOptions(this: InteractiveMode, authType?: "oauth" | "api_key"): AuthSelectorProvider[] {
	const options: AuthSelectorProvider[] = [];
	for (const provider of this.session.modelRuntime.getProviders()) {
		const authStatus = this.session.modelRuntime.getProviderAuthStatus(provider.id);
		const status = authStatus.configured
			? {
					type: this.session.modelRuntime.isUsingOAuth(provider.id) ? ("oauth" as const) : ("api_key" as const),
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

export async function getLogoutProviderOptions(this: InteractiveMode): Promise<AuthSelectorProvider[]> {
	return (await this.session.modelRuntime.listCredentials({ signal: AbortSignal.timeout(15_000) }))
		.map(({ providerId, type }) => {
			const provider = this.session.modelRuntime.getProvider(providerId);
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

export function findLoginProviderOptions(this: InteractiveMode, providerRef: string): AuthSelectorProvider[] {
	const normalizedProviderRef = providerRef.trim().toLowerCase();
	if (!normalizedProviderRef) {
		return [];
	}

	return this.getLoginProviderOptions().filter(
		(provider) =>
			provider.id.toLowerCase() === normalizedProviderRef ||
			provider.name.toLowerCase() === normalizedProviderRef,
	);
}

export async function handleLoginCommand(this: InteractiveMode, providerRef?: string): Promise<void> {
	if (!providerRef) {
		this.showLoginAuthTypeSelector();
		return;
	}

	const providerOptions = this.findLoginProviderOptions(providerRef);
	if (providerOptions.length === 1) {
		await this.startProviderLogin(providerOptions[0]!);
		return;
	}

	if (providerOptions.length > 1) {
		const providerIds = new Set(providerOptions.map((provider) => provider.id));
		if (providerIds.size === 1) {
			this.showLoginAuthTypeSelector(providerOptions);
			return;
		}
	}

	this.showLoginProviderSelector(undefined, providerRef);
}

/** `onBack` reopens the selector the login was started from when the user cancels it. */
export async function startProviderLogin(this: InteractiveMode, providerOption: AuthSelectorProvider, onBack?: () => void): Promise<void> {
	if (providerOption.authType === "oauth") {
		await this.showLoginDialog(providerOption.id, providerOption.name, onBack);
	} else if (providerOption.method?.login) {
		await this.showApiKeyLoginDialog(providerOption.id, providerOption.name, onBack);
	} else {
		this.showAmbientAuthDialog(providerOption, onBack);
	}
}

export function showLoginAuthTypeSelector(this: InteractiveMode, providerOptions?: AuthSelectorProvider[]): void {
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
		this.showStatus("No login methods available.");
		return;
	}

	if (providerOptions && options.length === 1) {
		const providerOption = providerOptions[0];
		if (providerOption) {
			void this.startProviderLogin(providerOption);
		}
		return;
	}

	const title = providerOptions?.[0]
		? `Select authentication method for ${providerOptions[0].name}:`
		: "Select authentication method:";
	this.showSelector((done) => {
		const onSelect = (option: string) => {
			done();
			const authType = option === subscriptionLabel ? "oauth" : "api_key";
			if (providerOptions) {
				const providerOption = providerOptions.find((provider) => provider.authType === authType);
				if (providerOption) {
					void this.startProviderLogin(providerOption, () => this.showLoginAuthTypeSelector(providerOptions));
				}
				return;
			}
			this.showLoginProviderSelector(authType);
		};
		const onCancel = () => {
			done();
			this.ui.requestRender();
		};
		const selector = new ExtensionSelectorComponent(title, options, onSelect, onCancel);
		return { component: selector, focus: selector, dispose: () => selector.dispose() };
	});
}

export function showLoginProviderSelector(this: InteractiveMode, authType?: AuthSelectorProvider["authType"], initialSearchInput?: string): void {
	const providerOptions = this.getLoginProviderOptions(authType);
	if (providerOptions.length === 0) {
		const message =
			authType === "oauth"
				? "No account providers available."
				: authType === "api_key"
					? "No API key providers available."
					: "No login providers available.";
		this.showStatus(message);
		return;
	}

	this.showSelector((done) => {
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

				await this.startProviderLogin(providerOption, () =>
					this.showLoginProviderSelector(authType, initialSearchInput),
				);
			},
			() => {
				done();
				if (authType) {
					this.showLoginAuthTypeSelector();
				} else {
					this.ui.requestRender();
				}
			},
			initialSearchInput,
		);
		return { component: selector, focus: selector };
	});
}

export async function showOAuthSelector(this: InteractiveMode, mode: "login" | "logout"): Promise<void> {
	if (mode === "login") {
		this.showLoginAuthTypeSelector();
		return;
	}

	let providerOptions: AuthSelectorProvider[];
	try {
		providerOptions = await this.getLogoutProviderOptions();
	} catch (error) {
		this.showError(`Could not read stored credentials: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	if (providerOptions.length === 0) {
		this.showStatus(
			"No stored credentials to remove. /logout only removes credentials saved by /login; environment variables and models.json config are unchanged.",
		);
		return;
	}

	this.showSelector((done) => {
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
					await this.session.modelRuntime.logout(providerOption.id, {
						signal: AbortSignal.timeout(15_000),
					});
					await this.updateAvailableProviderCount();
					const message =
						providerOption.authType === "oauth"
							? `Logged out of ${providerOption.name}`
							: `Removed stored API key for ${providerOption.name}. Environment variables and models.json config are unchanged.`;
					this.showStatus(message);
				} catch (error: unknown) {
					const message = error instanceof Error ? error.message : String(error);
					this.showError(
						error instanceof CredentialSynchronizationError
							? `Credentials removed for ${providerOption.name}, but local model state could not be synchronized: ${message}`
							: `Logout failed: ${message}`,
					);
				}
			},
			() => {
				done();
				this.ui.requestRender();
			},
		);
		return { component: selector, focus: selector };
	});
}

export async function completeProviderAuthentication(this: InteractiveMode, 
	providerId: string,
	providerName: string,
	authType: "oauth" | "api_key",
	previousModel: Model<any> | undefined,
): Promise<void> {
	const actionLabel = authType === "oauth" ? `Logged in to ${providerName}` : `Saved API key for ${providerName}`;

	const session = this.session;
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
			const availableModels = this.session.modelRuntime.getAvailableSnapshot();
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
						await this.session.setModel(selectedModel, { persist: true });
					} catch (error: unknown) {
						selectedModel = undefined;
						const errorMessage = error instanceof Error ? error.message : String(error);
						selectionError = `${actionLabel}, but selecting its default model failed: ${errorMessage}. Use /model to select a model.`;
					}
				}
			}
		}

		await this.updateAvailableProviderCount();
		this.invalidateActiveFooter();
		this.updateEditorBorderColor();
		if (selectedModel) {
			this.showStatus(`${actionLabel}. Selected ${selectedModel.id}. Credentials saved to ${getAuthPath()}`);
			void this.maybeWarnAboutAnthropicSubscriptionAuth(selectedModel);
		} else {
			this.showStatus(`${actionLabel}. Credentials saved to ${getAuthPath()}`);
			if (selectionError) {
				this.showError(selectionError);
			} else {
				void this.maybeWarnAboutAnthropicSubscriptionAuth();
			}
		}
	};
	if (deferSelection) {
		this.showStatus(`${actionLabel}. Credentials saved to ${getAuthPath()}. Refreshing model catalog…`);
	} else {
		await finishAuthentication();
	}

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 15_000);
	void session.modelRuntime
		.refresh({ providers: [providerId], signal: controller.signal })
		.then(async (result) => {
			if (result.aborted) {
				this.showWarning(`${actionLabel}, but its model catalog refresh timed out; using cached models.`);
			} else if (result.errors.size > 0) {
				this.showWarning(`${actionLabel}, but its model catalog could not be refreshed; using cached models.`);
			}
			// Do not replace a model or session selected while the refresh was running.
			if (deferSelection && this.session === session && session.model === previousModel) {
				await finishAuthentication();
			}
			this.updateAvailableProviderCount();
			this.invalidateActiveFooter();
			this.ui.requestRender();
		})
		.catch((error: unknown) => {
			this.showWarning(
				`${actionLabel}, but its model catalog could not be refreshed: ${error instanceof Error ? error.message : String(error)}`,
			);
		})
		.finally(() => clearTimeout(timeout));
}

export function showAmbientAuthDialog(this: InteractiveMode, providerOption: AuthSelectorProvider, onBack?: () => void): void {
	const restoreEditor = () => {
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	};

	const dialog = new LoginDialogComponent(
		this.ui,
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

	this.editorContainer.clear();
	this.editorContainer.addChild(dialog);
	this.ui.setFocus(dialog);
	this.ui.requestRender();
}

export async function showApiKeyLoginDialog(this: InteractiveMode, providerId: string, providerName: string, onBack?: () => void): Promise<void> {
	const previousModel = this.session.model;

	const dialog = new LoginDialogComponent(
		this.ui,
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

	this.editorContainer.clear();
	this.editorContainer.addChild(dialog);
	this.ui.setFocus(dialog);
	this.ui.requestRender();

	const restoreEditor = () => {
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	};

	try {
		await this.loginProvider(dialog, providerId, providerName, "api_key");
		restoreEditor();
		await this.completeProviderAuthentication(providerId, providerName, "api_key", previousModel);
	} catch (error: unknown) {
		restoreEditor();
		const errorMsg = error instanceof Error ? error.message : String(error);
		if (error instanceof CredentialSynchronizationError) {
			this.showError(
				`Saved API key for ${providerName}, but local model state could not be synchronized: ${errorMsg}`,
			);
		} else if (errorMsg === "Login cancelled") {
			onBack?.();
		} else {
			this.showError(`Failed to save API key for ${providerName}: ${errorMsg}`);
		}
	}
}

export function showAuthSelect(this: InteractiveMode, 
	dialog: LoginDialogComponent,
	prompt: Extract<AuthPrompt, { type: "select" }>,
	_providerId: string,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const restoreDialog = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(dialog);
			this.ui.setFocus(dialog);
			this.ui.requestRender();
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
		this.editorContainer.clear();
		this.editorContainer.addChild(selector);
		this.ui.setFocus(selector);
		this.ui.requestRender();
	});
}

export async function showAuthPrompt(this: InteractiveMode, dialog: LoginDialogComponent, prompt: AuthPrompt, providerId: string): Promise<string> {
	let response: Promise<string>;
	if (prompt.type === "select") {
		response = this.showAuthSelect(dialog, prompt, providerId);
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

export function notifyAuthDialog(this: InteractiveMode, dialog: LoginDialogComponent, event: AuthEvent): void {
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

export async function loginProvider(this: InteractiveMode, 
	dialog: LoginDialogComponent,
	providerId: string,
	providerName: string,
	method: "api_key" | "oauth",
): Promise<void> {
	this.programStatus.setBlocked("login", { kind: "auth", message: `Log in to ${providerName}` });
	try {
		await this.session.modelRuntime.login(
			providerId,
			method,
			{
				signal: dialog.signal,
				prompt: (prompt) => this.showAuthPrompt(dialog, prompt, providerId),
				notify: (event) => this.notifyAuthDialog(dialog, event),
			},
			{ getDeviceId: () => this.settingsManager.getOrCreateDeviceId() },
		);
	} finally {
		this.programStatus.setBlocked("login", undefined);
	}
}

export async function showLoginDialog(this: InteractiveMode, providerId: string, providerName: string, onBack?: () => void): Promise<void> {
	const previousModel = this.session.model;
	const dialog = new LoginDialogComponent(this.ui, providerId, (_success, _message) => {}, providerName);
	this.editorContainer.clear();
	this.editorContainer.addChild(dialog);
	this.ui.setFocus(dialog);
	this.ui.requestRender();

	const restoreEditor = () => {
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	};

	try {
		await this.loginProvider(dialog, providerId, providerName, "oauth");
		restoreEditor();
		await this.completeProviderAuthentication(providerId, providerName, "oauth", previousModel);
	} catch (error: unknown) {
		restoreEditor();
		const errorMsg = error instanceof Error ? error.message : String(error);
		if (error instanceof CredentialSynchronizationError) {
			this.showError(
				`Logged in to ${providerName}, but local model state could not be synchronized: ${errorMsg}`,
			);
		} else if (errorMsg === "Login cancelled") {
			onBack?.();
		} else {
			this.showError(`Failed to login to ${providerName}: ${errorMsg}`);
		}
	}
}
