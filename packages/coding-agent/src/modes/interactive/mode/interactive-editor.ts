/**
 * Key bindings and editor submit handling.
 * Does not import the controller.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { onEditorInitialCharacter } from "pi-tui/dist/components/input/editor.js";
import { extensionForImageMimeType, readClipboardImage, readClipboardText } from "../../../utils/image/clipboard.ts";
import { editInExternalEditor } from "../external-editor.ts";
import {
	cycleThinkingLevel,
	invalidateActiveFooter,
	toggleThinkingBlockVisibility,
	toggleToolOutputExpansion,
	updateEditorBorderColor,
} from "./interactive-status.ts";
import {
	handleArminSaysHi,
	handleBashCommand,
	handleClearCommand,
	handleCloneCommand,
	handleCompactCommand,
	handleContinueCommand,
	handleCopyCommand,
	handleDebugCommand,
	handleExportCommand,
	handleHotkeysCommand,
	handleImportCommand,
	handleLoginCommand,
	handleModelCommand,
	handleNameCommand,
	handleReloadCommand,
	handleSessionCommand,
	handleThinkingCommand,
} from "./interactive-commands.ts";
import {
	handleCtrlC,
	handleCtrlD,
	handleCtrlZ,
	shutdown,
} from "./interactive-lifecycle.ts";
import {
	maybeWarnAboutAnthropicSubscriptionAuth,
	showModelSelector,
	showModelsSelector,
	showOAuthSelector,
	showSessionSelector,
	showSettingsSelector,
	showTreeSelector,
	showTrustSelector,
	showUserMessageSelector,
} from "./interactive-selectors.ts";
import * as uiHelpers from "./interactive-ui-helpers.ts";
import type { InteractiveEditorHost } from "./interactive-host.ts";


// Key Handlers
// =========================================================================

export function setupKeyHandlers(host: InteractiveEditorHost): void {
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

	host.defaultEditor.onChange = onEditorInitialCharacter((first) => {
		const bashMode = first === "!";
		if (host.isBashMode === bashMode) return;
		host.isBashMode = bashMode;
		updateEditorBorderColor(host);
	});

	// Handle clipboard paste (triggered on Ctrl+V). Images are attached via temporary files,
	// and plain text is the fallback.
	host.defaultEditor.onPasteImage = () => {
		void handleClipboardPaste(host);
	};
}

export async function handleClipboardPaste(host: InteractiveEditorHost): Promise<void> {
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

export function handleStartupSubmit(host: InteractiveEditorHost, text: string): void {
	host.editor.setText(text);
	uiHelpers.showStatus(host, "Startup is still in progress");
}

export function setupEditorSubmitHandler(host: InteractiveEditorHost): void {
	host.defaultEditor.onSubmit = async (text: string) => {
		text = text.trim();
		if (!text) return;

		// Handle commands
		if (text === "/continue") {
			host.editor.setText("");
			await handleContinueCommand(host);
			return;
		}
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
				// The user can already be editing the next command when this one finishes.
				host.isBashMode = false;
				updateEditorBorderColor(host);
				return handleBashCommand(host, command, isExcluded);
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

export async function handleFollowUp(host: InteractiveEditorHost): Promise<void> {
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

export function handleDequeue(host: InteractiveEditorHost): void {
	const restored = uiHelpers.restoreQueuedMessagesToEditor(host);
	if (restored === 0) {
		uiHelpers.showStatus(host, "No queued messages to restore");
	} else {
		uiHelpers.showStatus(host, `Restored ${restored} queued message${restored > 1 ? "s" : ""} to editor`);
	}
}

export async function cycleModel(host: InteractiveEditorHost, direction: "forward" | "backward"): Promise<void> {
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

export async function handleOpenExternalEditor(host: InteractiveEditorHost): Promise<void> {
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
		} else {
			uiHelpers.showError(host, result.message);
		}
	} finally {
		host.ui.start();
		host.ui.requestRender(true);
	}
}
