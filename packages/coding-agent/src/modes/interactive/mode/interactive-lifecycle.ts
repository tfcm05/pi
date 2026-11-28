/**
 * Shutdown, signal handlers, and crash recording.
 * Does not import the controller.
 */

import chalk from "chalk";
import { findExtensionStackMatches, recordCrash as recordCrashToLog } from "../../../core/extensions/host/crash-log.ts";
import { stopThemeWatcher, theme } from "../../../ui-kit/theme/theme.ts";
import { killTrackedDetachedChildren } from "../../../utils/process/shell.ts";
import { APP_NAME } from "../../../utils/storage/config.ts";
import { ThemedText } from "../components/render/themed-text.ts";
import {
	formatCrashExtensionHint,
	formatResumeCommand,
	isDeadTerminalError,
} from "./interactive-shared.ts";
import {
	clearStatusIndicator,
} from "./interactive-status.ts";
import {
	clearEditorSlotDialogs,
	clearExtensionTerminalInputListeners,
} from "./interactive-extension-ui.ts";
import {
	dropStreamingOutputPaints,
	releaseUserInput,
} from "./interactive-render.ts";
import * as uiHelpers from "./interactive-ui-helpers.ts";
import type { InteractiveLifecycleHost } from "./interactive-host.ts";


export function stop(host: InteractiveLifecycleHost, fullscreenExitOutput = host.settingsManager.getFullscreenExitOutput()): void {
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

/** Marks the session as shutting down and unblocks the interactive input loop. */
export function beginShutdown(host: InteractiveLifecycleHost): boolean {
	if (host.isShuttingDown) return false;
	host.isShuttingDown = true;
	releaseUserInput(host);
	return true;
}

export async function handleFatalRuntimeError(host: InteractiveLifecycleHost, prefix: string, error: unknown): Promise<never> {
	beginShutdown(host);
	const message = error instanceof Error ? error.message : String(error);
	uiHelpers.showError(host, `${prefix}: ${message}`);
	const extensionHint = getCrashExtensionHint(host, error);
	if (extensionHint) {
		host.chatContainer.addChild(new ThemedText(() => theme.fg("warning", extensionHint), host.outputPad, 0));
	}
	recordCrash(host, "fatal_error", error);
	stopThemeWatcher();
	stop(host, "transcript");
	host.markTerminalRestored?.();
	process.exit(1);
}

export function getCrashExtensionHint(host: InteractiveLifecycleHost, error: unknown): string | undefined {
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
export function recordCrash(host: InteractiveLifecycleHost, kind: "uncaught_exception" | "fatal_error", error: unknown): boolean {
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

// =========================================================================
// Key handlers
// =========================================================================

export function handleCtrlC(host: InteractiveLifecycleHost): void {
	const now = Date.now();
	if (now - host.lastSigintTime < 500) {
		void shutdown(host);
	} else {
		uiHelpers.clearEditor(host);
		host.lastSigintTime = now;
	}
}

export function handleCtrlD(host: InteractiveLifecycleHost): void {
	// Only called when editor is empty (enforced by CustomEditor)
	void shutdown(host);
}

/**
 * Gracefully shutdown the agent.
 * Stops the TUI before emitting shutdown events so extension UI cleanup cannot
 * repaint the final frame while the process is exiting.
 */
export async function shutdown(host: InteractiveLifecycleHost, options?: { fromSignal?: boolean }): Promise<void> {
	if (!beginShutdown(host)) return;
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
		// the render loop is already idle, so host cannot hot-spin.
		await host.runtimeHost.dispose();
		host.themeController.disableAutoSync();
		await host.ui.terminal.drainInput(1000);
		stop(host);
		host.markTerminalRestored?.();
		process.exit(0);
	}

	// Interactive quit (Ctrl+D, Ctrl+C, /quit, extension shutdown()). Stop the
	// TUI before emitting shutdown events so extension UI cleanup cannot repaint
	// the final frame while the process is exiting.
	// Drain any in-flight Kitty key release events before stopping.
	// This prevents escape sequences from leaking to the parent shell over slow SSH.
	host.themeController.disableAutoSync();
	await host.ui.terminal.drainInput(1000);
	// The user ended host, so the terminal must not bring it back. Signal shutdowns above keep the command.
	host.programResume?.clear();

	stop(host);
	// Key handlers start this function without awaiting it; the interactive loop waits
	// on this mark so a daemon worker cannot swap stdio before the restore write lands.
	host.markTerminalRestored?.();
	await host.runtimeHost.dispose();

	const resumeCommand = formatResumeCommand(host.sessionManager);
	if (resumeCommand) {
		process.stdout.write(`${chalk.dim("To resume host session:")} ${resumeCommand}\n`);
	}

	process.exit(0);
}

export function emergencyTerminalExit(host: InteractiveLifecycleHost): never {
	beginShutdown(host);
	host.markTerminalRestored?.();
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
export function uncaughtCrash(host: InteractiveLifecycleHost, error: Error): never {
	// A dead terminal is not a pi crash. Do not try to restore it or record it.
	if (isDeadTerminalError(error)) {
		emergencyTerminalExit(host);
	}
	if (host.isShuttingDown) {
		process.exit(1);
	}
	beginShutdown(host);
	try {
		unregisterSignalHandlers(host);
	} catch {}
	try {
		killTrackedDetachedChildren();
	} catch {}
	try {
		host.ui.stop();
		host.markTerminalRestored?.();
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
export async function checkShutdownRequested(host: InteractiveLifecycleHost): Promise<void> {
	if (!host.shutdownRequested) return;
	await shutdown(host);
}

export function registerSignalHandlers(host: InteractiveLifecycleHost): void {
	unregisterSignalHandlers(host);

	const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];

	for (const signal of signals) {
		const handler = () => {
			// SIGHUP no longer hard-exits: graceful shutdown emits session_shutdown
			// first, then attempts terminal restore. A genuinely dead terminal
			// surfaces as an EIO on the restore writes, which the stdout/stderr
			// error handler converts into emergencyTerminalExit.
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

export function unregisterSignalHandlers(host: InteractiveLifecycleHost): void {
	for (const cleanup of host.signalCleanupHandlers) {
		cleanup();
	}
	host.signalCleanupHandlers = [];
}

export function handleCtrlZ(host: InteractiveLifecycleHost): void {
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
		host.programResume?.reportAgain();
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
