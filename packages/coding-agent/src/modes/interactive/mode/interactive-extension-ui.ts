/**
 * Extension dialogs, widgets, footer/header, and the extension UI context.
 * Does not import the controller.
 */

import { Container, Spacer, Text, markAlwaysDirty } from "pi-tui";
import type { AutocompleteProvider, Component, OverlayHandle, OverlayOptions, TUI } from "pi-tui";
import type {
	AutocompleteProviderFactory,
	EditorFactory,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	ProjectTrustContext,
} from "../../../core/extensions/index.ts";
import {
	type MissingSessionCwdChoice,
	MissingSessionCwdError,
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdOptions,
} from "../../../persistence/session-cwd.ts";
import { KeybindingsManager } from "../../../settings/keybindings.ts";
import type { ReadonlyFooterDataProvider } from "../../../shared/view/footer-data-provider.ts";
import { keyText } from "../../../ui-kit/keybinding-hints.ts";
import { Theme, getAvailableThemesWithPaths, getEditorTheme, getThemeByName, theme } from "../../../ui-kit/theme/theme.ts";
import { ExtensionEditorComponent } from "../components/editors/extension-editor.ts";
import { ExtensionInputComponent } from "../components/editors/extension-input.ts";
import { ThemedText } from "../components/render/themed-text.ts";
import { ExtensionSelectorComponent } from "../components/selectors/extension-selector.ts";
import { type BlockedStatus, dialogBlockedStatus } from "../program-status-reporter.ts";
import {
	isExpandable,
} from "./interactive-shared.ts";
import type {
	ExtensionDialogComponent,
} from "./interactive-shared.ts";
import {
	invalidateActiveFooter,
	setEditorWorkingStatusIndicator,
	setHiddenThinkingLabel,
	setToolsExpanded,
	setWorkingIndicator,
	setWorkingVisible,
	toggleToolOutputExpansion,
} from "./interactive-status.ts";
import * as uiHelpers from "./interactive-ui-helpers.ts";
import type { InteractiveExtensionUiHost } from "./interactive-host.ts";


/**
 * Set extension status text in the footer.
 */
interface OpenExtensionOverlay {
	hide: () => void;
	/** Program status source of this overlay's "blocked" state, numbered so closing one keeps the others. */
	statusSource: string | undefined;
}

/**
 * Open extension overlays (ctx.ui.custom with overlay: true), newest last, per host.
 * Reload and session switches replace every extension without calling done(), so the host has to
 * remove them itself; ui.hideOverlay() alone would only drop the topmost one.
 */
const extensionOverlaysByHost = new WeakMap<InteractiveExtensionUiHost, OpenExtensionOverlay[]>();
let nextBlockingOverlayId = 0;

function extensionOverlays(host: InteractiveExtensionUiHost): OpenExtensionOverlay[] {
	let overlays = extensionOverlaysByHost.get(host);
	if (!overlays) {
		overlays = [];
		extensionOverlaysByHost.set(host, overlays);
	}
	return overlays;
}

export function setExtensionStatus(host: InteractiveExtensionUiHost, key: string, text: string | undefined): void {
	host.footerDataProvider.setExtensionStatus(key, text);
	invalidateActiveFooter(host);
	host.ui.requestRender();
}

/**
 * Plain {render, invalidate} shells are not in the component parent map, so
 * retained cache would keep their first paint after a bare requestRender.
 * Tree-shaped Containers stay on the normal dirty path.
 */
function markPlainExtensionComponentAlwaysDirty(component: Component): void {
	const treeShaped =
		typeof (component as Container).addChild === "function" && Array.isArray((component as Container).children);
	if (!treeShaped) {
		markAlwaysDirty(component);
	}
}

/**
 * Set an extension widget (string array or custom component).
 */
export function setExtensionWidget(host: InteractiveExtensionUiHost, 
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
		markPlainExtensionComponentAlwaysDirty(component);
	}

	const targetMap = placement === "belowEditor" ? host.extensionWidgetsBelow : host.extensionWidgetsAbove;
	targetMap.set(key, component);
	renderWidgets(host);
}

export function clearExtensionWidgets(host: InteractiveExtensionUiHost): void {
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

export function resetExtensionUI(host: InteractiveExtensionUiHost): void {
	if (host.extensionDialogs.length > 0) {
		for (const dialog of host.extensionDialogs) {
			dialog.dispose?.();
			dialog.component.dispose?.();
		}
		host.extensionDialogs = [];
		showTopExtensionDialog(host);
	}
	// Newest first, the same way done() removes one; the promises stay pending like inline dialogs.
	for (const overlay of [...extensionOverlays(host)].reverse()) overlay.hide();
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
export function renderWidgets(host: InteractiveExtensionUiHost): void {
	if (!host.widgetContainerAbove || !host.widgetContainerBelow) return;
	renderWidgetContainer(host, host.widgetContainerAbove, host.extensionWidgetsAbove, true, true);
	renderWidgetContainer(host, host.widgetContainerBelow, host.extensionWidgetsBelow, false, false);
	host.ui.requestRender();
}

export function renderWidgetContainer(host: InteractiveExtensionUiHost, 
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
export function setExtensionFooter(host: InteractiveExtensionUiHost, 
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
export function setExtensionHeader(host: InteractiveExtensionUiHost, factory: ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined): void {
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

export function addExtensionTerminalInputListener(host: InteractiveExtensionUiHost, 
	handler: (data: string) => { consume?: boolean; data?: string } | undefined,
): () => void {
	const subscription = { handler, unsubscribe: host.ui.addInputListener(handler) };
	host.extensionTerminalInputSubscriptions.add(subscription);
	return () => {
		subscription.unsubscribe();
		host.extensionTerminalInputSubscriptions.delete(subscription);
	};
}

export function rebindExtensionTerminalInputListeners(host: InteractiveExtensionUiHost): void {
	for (const subscription of host.extensionTerminalInputSubscriptions) {
		subscription.unsubscribe();
		subscription.unsubscribe = host.ui.addInputListener(subscription.handler);
	}
}

export function clearExtensionTerminalInputListeners(host: InteractiveExtensionUiHost): void {
	for (const subscription of host.extensionTerminalInputSubscriptions) subscription.unsubscribe();
	host.extensionTerminalInputSubscriptions.clear();
}

/**
 * Create the ExtensionUIContext for extensions.
 */
export function createProjectTrustContext(host: InteractiveExtensionUiHost, cwd: string): ProjectTrustContext {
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

// Only the editor sees the union of trigger characters. The next factory must receive
// the original provider, including its own triggers, prototype and private state.
const autocompleteSources = new WeakMap<AutocompleteProvider, AutocompleteProvider>();

export function setupAutocompleteProvider(host: InteractiveExtensionUiHost, append?: AutocompleteProviderFactory): void {
	const wrappers = host.autocompleteProviderWrappers;
	// The first registration can follow a session switch. Explicit command, skill and
	// fd refreshes also need a fresh snapshot and a replay in registration order.
	const previous = append && wrappers.length ? host.autocompleteProvider : undefined;
	let provider = previous ? (autocompleteSources.get(previous) ?? previous) : host.createBaseAutocompleteProvider();
	const triggers = new Set(previous?.triggerCharacters);
	let ownTriggers: string[] | undefined;
	for (const wrap of append ? [append] : wrappers) {
		provider = wrap(provider);
		ownTriggers = provider.triggerCharacters;
		for (const character of ownTriggers ?? []) triggers.add(character);
	}

	// Pass through unchanged when the outer provider already advertises all triggers.
	const merged = [...triggers];
	if (merged.length && (merged.length !== ownTriggers?.length || merged.some((char, i) => char !== ownTriggers[i]))) {
		const source = provider;
		provider = {
			triggerCharacters: merged,
			getSuggestions: (...args) => source.getSuggestions(...args),
			applyCompletion: (...args) => source.applyCompletion(...args),
			shouldTriggerFileCompletion: source.shouldTriggerFileCompletion?.bind(source),
		};
		autocompleteSources.set(provider, source);
	}

	// A factory that throws during registration must not poison future refreshes.
	if (append) wrappers.push(append);
	host.autocompleteProvider = provider;
	host.defaultEditor.setAutocompleteProvider(provider);
	if (host.editor !== host.defaultEditor) host.editor.setAutocompleteProvider?.(provider);
}

export function createExtensionUIContext(host: InteractiveExtensionUiHost): ExtensionUIContext {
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
		addAutocompleteProvider: (factory) => setupAutocompleteProvider(host, factory),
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
export function setEditorSlotDialogFocus(host: InteractiveExtensionUiHost, dialog: ExtensionDialogComponent, focus: Component): void {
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
export function pushExtensionDialog(host: InteractiveExtensionUiHost, 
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
export function removeExtensionDialog(host: InteractiveExtensionUiHost, component: ExtensionDialogComponent): void {
	const index = host.extensionDialogs.findIndex((dialog) => dialog.component === component);
	if (index === -1) return;
	const [removed] = host.extensionDialogs.splice(index, 1);
	removed?.dispose?.();
	if (index === host.extensionDialogs.length) showTopExtensionDialog(host);
}

export function showTopExtensionDialog(host: InteractiveExtensionUiHost): void {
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
export function showExtensionSelector(host: InteractiveExtensionUiHost, 
	title: string,
	options: string[],
	opts?: ExtensionUIDialogOptions,
	blocked: BlockedStatus = dialogBlockedStatus(opts?.blockedKind ?? "question", title),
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
export async function showExtensionConfirm(host: InteractiveExtensionUiHost, 
	title: string,
	message: string,
	opts?: ExtensionUIDialogOptions,
): Promise<boolean> {
	const result = await showExtensionSelector(
		host,
		`${title}\n${message}`,
		["Yes", "No"],
		opts,
		dialogBlockedStatus(opts?.blockedKind ?? "permission", title),
	);
	return result === "Yes";
}

export async function promptForMissingSessionCwd(
	host: InteractiveExtensionUiHost,
	error: MissingSessionCwdError,
): Promise<MissingSessionCwdChoice | undefined> {
	const options = getMissingSessionCwdOptions(error.issue);
	const label = await showExtensionSelector(
		host,
		formatMissingSessionCwdPrompt(error.issue),
		options.map((option) => option.label),
	);
	return options.find((option) => option.label === label)?.value;
}

/**
 * Show a text input for extensions.
 */
export function showExtensionInput(host: InteractiveExtensionUiHost, 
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
		pushExtensionDialog(host, input, dialogBlockedStatus(opts?.blockedKind ?? "question", title));
	});
}

/**
 * Show a multi-line editor for extensions (with Ctrl+G support).
 */
export function showExtensionEditor(host: InteractiveExtensionUiHost, title: string, prefill?: string): Promise<string | undefined> {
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
		pushExtensionDialog(host, editor, dialogBlockedStatus("question", title));
	});
}

/**
 * Set a custom editor component from an extension.
 * Pass undefined to restore the default editor.
 */
export function setCustomEditorComponent(host: InteractiveExtensionUiHost, factory: EditorFactory | undefined): void {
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
export function showExtensionNotify(host: InteractiveExtensionUiHost, message: string, type?: "info" | "warning" | "error"): void {
	if (type === "error") {
		uiHelpers.showError(host, message);
	} else if (type === "warning") {
		uiHelpers.showWarning(host, message);
	} else {
		uiHelpers.showStatus(host, message);
	}
}

/** Show a custom component with keyboard focus. Overlay mode renders on top of existing content. */
export async function showExtensionCustom<T>(host: InteractiveExtensionUiHost, 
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
		blocked?: BlockedStatus;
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

		// Shared by done() and resetExtensionUI(). Dropping the registry entry first makes a second call a no-op.
		const removeOverlay = () => {
			if (!overlayHandle) return;
			const overlays = extensionOverlays(host);
			const index = overlays.findIndex((entry) => entry.hide === hideThisOverlay);
			if (index < 0) return;
			const [entry] = overlays.splice(index, 1);
			// Hide this overlay, not the topmost one: another overlay may have opened above it.
			overlayHandle.hide();
			if (entry?.statusSource) host.programStatus.setBlocked(entry.statusSource, undefined);
			try {
				component?.dispose?.();
			} catch {
				/* ignore dispose errors */
			}
		};
		const hideThisOverlay = () => removeOverlay();

		const close = (result: T) => {
			if (closed) return;
			closed = true;
			// Note: both branches above already call requestRender
			if (isOverlay) {
				removeOverlay();
				resolve(result);
			} else {
				restoreEditor();
				resolve(result);
				try {
					component?.dispose?.();
				} catch {
					/* ignore dispose errors */
				}
			}
		};

		Promise.resolve(factory(host.ui, theme, host.keybindings, close))
			.then((c) => {
				if (closed) return;
				markPlainExtensionComponentAlwaysDirty(c);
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
					// An overlay stays blocked until its interaction ends, also while setHidden() hides it.
					const statusSource = options?.blocked ? `extension-overlay:${nextBlockingOverlayId++}` : undefined;
					extensionOverlays(host).push({ hide: hideThisOverlay, statusSource });
					if (statusSource) host.programStatus.setBlocked(statusSource, options?.blocked);
					// Expose handle to caller for visibility control
					options?.onHandle?.(overlayHandle);
				} else {
					pushExtensionDialog(host, c, options?.blocked);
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
export function showExtensionError(host: InteractiveExtensionUiHost, extensionPath: string, error: string, stack?: string): void {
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


// Selectors
// =========================================================================

/** Drop every editor-slot dialog (built-in or extension) without restoring the stack. */
export function clearEditorSlotDialogs(host: InteractiveExtensionUiHost): void {
	if (host.extensionDialogs.length === 0) return;
	for (const dialog of host.extensionDialogs) {
		dialog.dispose?.();
		dialog.component.dispose?.();
	}
	host.extensionDialogs = [];
	host.programStatus.setBlocked("extension-dialog", undefined);
}
