/**
 * Editor-slot selectors and login dialogs.
 * Does not import the controller.
 */

import type { ThinkingLevel } from "pi-agent-core";
import type { AuthEvent, AuthPrompt, Model } from "pi-ai";
import { Spacer, TuiAltScreen } from "pi-tui";
import type { Component } from "pi-tui";
import type { ExtensionCommandContext } from "../../../core/extensions/index.ts";
import { defaultModelPerProvider, findExactModelReferenceMatch, resolveModelScopeFromModels } from "../../../models/catalog/model-resolver.ts";
import { configureHttpDispatcher, formatHttpIdleTimeoutMs } from "../../../models/observability/http-dispatcher.ts";
import { CredentialSynchronizationError } from "../../../models/routing/model-runtime.ts";
import { MissingSessionCwdError } from "../../../persistence/session-cwd.ts";
import { SessionManager } from "../../../persistence/session-manager.ts";
import { ProjectTrustStore, hasTrustRequiringProjectResources } from "../../../settings/trust-manager.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "../../../shared/settings/defaults.ts";
import { SYSTEM_THEME_NAME, getAvailableThemes, onThemeChange, theme } from "../../../ui-kit/theme/theme.ts";
import { copyToClipboard } from "../../../utils/image/clipboard.ts";
import { APP_NAME, getAuthPath } from "../../../utils/storage/config.ts";
import { LoginDialogComponent } from "../components/chrome/login-dialog.ts";
import { BranchSummaryStatusIndicator } from "../components/chrome/status-indicator.ts";
import { ToolExecutionComponent } from "../components/messages/tool-execution.ts";
import { UserMessageSelectorComponent } from "../components/messages/user-message-selector.ts";
import { ExtensionSelectorComponent } from "../components/selectors/extension-selector.ts";
import { ModelSelectorComponent } from "../components/selectors/model-selector.ts";
import { OAuthSelectorComponent } from "../components/selectors/oauth-selector.ts";
import type { AuthSelectorProvider } from "../components/selectors/oauth-selector.ts";
import { ScopedModelsSelectorComponent } from "../components/selectors/scoped-models-selector.ts";
import { SessionSelectorComponent } from "../components/selectors/session-selector.ts";
import { SettingsSelectorComponent } from "../components/selectors/settings-selector.ts";
import { ThinkingSelectorComponent } from "../components/selectors/thinking-selector.ts";
import { TreeSelectorComponent } from "../components/selectors/tree-selector.ts";
import { TrustSelectorComponent } from "../components/selectors/trust-selector.ts";
import { refreshModelCatalogs } from "../view/model-catalog-refresh.ts";
import {
	ANTHROPIC_SUBSCRIPTION_AUTH_WARNING,
	hasDefaultModelProvider,
	isAnthropicSubscriptionAuthKey,
	isUnknownModel,
} from "./interactive-shared.ts";
import type {
	ExtensionDialogComponent,
} from "./interactive-shared.ts";
import {
	applyFullscreenScrollbarSetting,
	clearStatusIndicator,
	invalidateActiveFooter,
	showStatusIndicator,
	updateEditorBorderColor,
	updateThinkingBlockVisibility,
} from "./interactive-status.ts";
import {
	createProjectTrustContext,
	promptForMissingSessionCwd,
	pushExtensionDialog,
	removeExtensionDialog,
	setEditorSlotDialogFocus,
	showExtensionEditor,
	showExtensionSelector,
} from "./interactive-extension-ui.ts";
import {
	rebuildChatFromMessages,
	renderInitialMessages,
} from "./interactive-render.ts";
import {
	handleFatalRuntimeError,
	shutdown,
} from "./interactive-lifecycle.ts";
import * as uiHelpers from "./interactive-ui-helpers.ts";
import type { InteractiveSelectorsHost } from "./interactive-host.ts";


/**
 * Shows a selector in the same editor-slot stack as extension dialogs.
 * Built-in resume/config/settings and extension UI share one mount/focus/dirty path.
 */
export function showSelector(host: InteractiveSelectorsHost, 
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

export function showSettingsSelector(host: InteractiveSelectorsHost): void {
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
				notices: host.settingsManager.getNotices(),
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
				onNoticeChange: (key, shown) => {
					host.settingsManager.setNotice(key, shown);
					// Cache miss, cache warming and compaction notices are derived when the transcript renders.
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

export function selectThinkingLevel(host: InteractiveSelectorsHost, level: ThinkingLevel, persist: boolean): void {
	try {
		host.session.setThinkingLevel(level, { persist });
		invalidateActiveFooter(host);
		updateEditorBorderColor(host);
		uiHelpers.showStatus(host, persist ? `Default thinking level: ${level}` : `Thinking level: ${level}`);
	} catch (error) {
		uiHelpers.showError(host, error instanceof Error ? error.message : String(error));
	}
}

export function showThinkingSelector(host: InteractiveSelectorsHost): void {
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

export async function findExactModelMatch(host: InteractiveSelectorsHost, searchTerm: string): Promise<Model<any> | undefined> {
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
export function updateAvailableProviderCount(host: InteractiveSelectorsHost): void {
	const models =
		host.session.scopedModels.length > 0
			? host.session.scopedModels.map((scoped) => scoped.model)
			: host.session.modelRuntime.getAvailableSnapshot();
	const uniqueProviders = new Set(models.map((model) => model.provider));
	host.footerDataProvider.setAvailableProviderCount(uniqueProviders.size);
	invalidateActiveFooter(host);
}

export async function maybeWarnAboutAnthropicSubscriptionAuth(host: InteractiveSelectorsHost, 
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

export function maybeSaveImplicitProjectTrustAfterReload(host: InteractiveSelectorsHost): boolean {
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

export function showTrustSelector(host: InteractiveSelectorsHost): void {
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

export function showModelSelector(host: InteractiveSelectorsHost, initialSearchInput?: string): void {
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

export function showModelsSelector(host: InteractiveSelectorsHost): void {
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

export function showUserMessageSelector(host: InteractiveSelectorsHost): void {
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

export function showTreeSelector(host: InteractiveSelectorsHost, initialSelectedId?: string): void {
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

export function showSessionSelector(host: InteractiveSelectorsHost): void {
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

export async function handleResumeSession(host: InteractiveSelectorsHost, 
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
			switch (await promptForMissingSessionCwd(host, error)) {
				case "continue": {
					const result = await host.runtimeHost.switchSession(sessionPath, {
						cwdOverride: error.issue.fallbackCwd,
						withSession: options?.withSession,
						projectTrustContextFactory: (cwd) => createProjectTrustContext(host, cwd),
					});
					if (!result.cancelled) uiHelpers.showStatus(host, `Resumed session in ${error.issue.fallbackCwd}`);
					return result;
				}
				case "fork":
					return switchToForkedSession(host, sessionPath, error.issue.fallbackCwd, options);
				case undefined:
					uiHelpers.showStatus(host, "Resume cancelled");
					return { cancelled: true };
			}
		}
		return handleFatalRuntimeError(host, "Failed to resume session", error);
	}
}

/**
 * Fork a session whose stored cwd is gone into `cwd` and switch to the fork, like `--session <id>` from
 * another project: the choice sticks without rewriting the original's history.
 */
export async function switchToForkedSession(host: InteractiveSelectorsHost,
	sourcePath: string,
	cwd: string,
	options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
): Promise<{ cancelled: boolean }> {
	const fork = SessionManager.forkFrom(sourcePath, cwd, host.sessionManager.getSessionDir());
	const forkPath = fork.getSessionFile()!;
	const result = await host.runtimeHost.switchSession(forkPath, {
		withSession: options?.withSession,
		projectTrustContextFactory: (nextCwd) => createProjectTrustContext(host, nextCwd),
	});
	if (!result.cancelled) uiHelpers.showStatus(host, `Forked session into ${cwd}`);
	return result;
}

export function getLoginProviderOptions(host: InteractiveSelectorsHost, authType?: "oauth" | "api_key"): AuthSelectorProvider[] {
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

export async function getLogoutProviderOptions(host: InteractiveSelectorsHost): Promise<AuthSelectorProvider[]> {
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

export function findLoginProviderOptions(host: InteractiveSelectorsHost, providerRef: string): AuthSelectorProvider[] {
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

/** `onBack` reopens the selector the login was started from when the user cancels it. */
export async function startProviderLogin(host: InteractiveSelectorsHost, providerOption: AuthSelectorProvider, onBack?: () => void): Promise<void> {
	if (providerOption.authType === "oauth") {
		await showLoginDialog(host, providerOption.id, providerOption.name, onBack);
	} else if (providerOption.method?.login) {
		await showApiKeyLoginDialog(host, providerOption.id, providerOption.name, onBack);
	} else {
		showAmbientAuthDialog(host, providerOption, onBack);
	}
}

export function showLoginAuthTypeSelector(host: InteractiveSelectorsHost, providerOptions?: AuthSelectorProvider[]): void {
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

export function showLoginProviderSelector(host: InteractiveSelectorsHost, authType?: AuthSelectorProvider["authType"], initialSearchInput?: string): void {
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

export async function showOAuthSelector(host: InteractiveSelectorsHost, mode: "login" | "logout"): Promise<void> {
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

export async function completeProviderAuthentication(host: InteractiveSelectorsHost, 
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

function withEditorFocusRestore(host: InteractiveSelectorsHost): () => void {
	return () => {
		host.editorContainer.clear();
		host.editorContainer.addChild(host.editor);
		host.ui.setFocus(host.editor);
		host.ui.requestRender();
	};
}

export function showAmbientAuthDialog(host: InteractiveSelectorsHost, providerOption: AuthSelectorProvider, onBack?: () => void): void {
	const restoreEditor = withEditorFocusRestore(host);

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

export async function showApiKeyLoginDialog(host: InteractiveSelectorsHost, providerId: string, providerName: string, onBack?: () => void): Promise<void> {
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

	const restoreEditor = withEditorFocusRestore(host);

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

export function showAuthSelect(host: InteractiveSelectorsHost, 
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

export async function showAuthPrompt(host: InteractiveSelectorsHost, dialog: LoginDialogComponent, prompt: AuthPrompt, providerId: string): Promise<string> {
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

export function notifyAuthDialog(host: InteractiveSelectorsHost, dialog: LoginDialogComponent, event: AuthEvent): void {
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

export async function loginProvider(host: InteractiveSelectorsHost, 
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

export async function showLoginDialog(host: InteractiveSelectorsHost, providerId: string, providerName: string, onBack?: () => void): Promise<void> {
	const previousModel = host.session.model;
	const dialog = new LoginDialogComponent(host.ui, providerId, (_success, _message) => {}, providerName);
	host.editorContainer.clear();
	host.editorContainer.addChild(dialog);
	host.ui.setFocus(dialog);
	host.ui.requestRender();

	const restoreEditor = withEditorFocusRestore(host);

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
