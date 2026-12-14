/**
 * Bash command execution with streaming support and cancellation.
 *
 * This module provides a unified bash execution implementation used by:
 * - AgentSession.executeBash() for interactive and RPC modes
 * - Direct calls from modes that need bash execution
 */

import { splitIncompleteAnsiSuffix, stripAnsi } from "../../utils/render/ansi.ts";
import { createOutputFileStream, type OutputFileStream } from "../../utils/storage/output-files.ts";
import { sanitizeBinaryOutput } from "../../utils/process/shell.ts";
import type { BashOperations } from "./bash.ts";
import { DEFAULT_MAX_BYTES, sliceTail, truncateTail } from "../truncate.ts";

// ============================================================================
// Types
// ============================================================================

export interface BashExecutorOptions {
	/** Callback for streaming output chunks (already sanitized) */
	onChunk?: (chunk: string) => void;
	/** AbortSignal for cancellation */
	signal?: AbortSignal;
}

export interface BashResult {
	/** Combined stdout + stderr output (sanitized, possibly truncated) */
	output: string;
	/** Process exit code (undefined if killed/cancelled) */
	exitCode: number | undefined;
	/** Whether the command was cancelled via signal */
	cancelled: boolean;
	/** Whether the output was truncated */
	truncated: boolean;
	/** Path to temp file containing full output (if output exceeded truncation threshold and the file could be saved) */
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file (if output exceeded truncation threshold) */
	fullOutputError?: string;
}

// ============================================================================
// Implementation
// ============================================================================

/**
 * Execute a bash command using custom BashOperations.
 * Used for remote execution (SSH, containers, etc.).
 */
export async function executeBashWithOperations(
	command: string,
	cwd: string,
	operations: BashOperations,
	options?: BashExecutorOptions,
): Promise<BashResult> {
	let retained = "";
	let currentWindow = "";
	let tempFile: OutputFileStream | undefined;
	let totalBytes = 0;
	// Output after the command ended (from processes it left running) is not part of its result.
	let acceptingOutput = true;

	const ensureTempFile = () => {
		if (tempFile) return;
		tempFile = createOutputFileStream("pi-bash", ".log");
		if (currentWindow) tempFile.write(currentWindow);
	};

	const decoder = new TextDecoder();
	// Unfinished escape sequence at the end of the previous chunk, completed by the next chunk.
	let pendingAnsi = "";

	const appendText = (rawText: string) => {
		// Sanitize: strip ANSI, replace binary garbage, normalize newlines
		const text = sanitizeBinaryOutput(stripAnsi(rawText)).replace(/\r/g, "");
		if (!text) return;
		if (totalBytes > DEFAULT_MAX_BYTES) ensureTempFile();
		tempFile?.write(text);

		// Rotate complete windows, not individual chunks: one chunk can contain the entire useful tail.
		// Leave room for the final LF so the clipped first line can never look complete.
		currentWindow += text;
		if (currentWindow.length > DEFAULT_MAX_BYTES + 1) {
			let tail = sliceTail(currentWindow, DEFAULT_MAX_BYTES * 2);
			if (/^\s/.test(tail)) {
				// truncateTail distinguishes long blank lines from text followed by blanks. Keep that
				// distinction for the clipped line with a marker strictly outside the visible byte cap.
				const before = retained + currentWindow.slice(0, currentWindow.length - tail.length);
				if (/\S/.test(before.slice(before.lastIndexOf("\n") + 1))) tail = `...${tail}`;
			}
			retained = tail;
			currentWindow = "";
		}
		options?.onChunk?.(text);
	};

	const onData = (data: Buffer) => {
		if (!acceptingOutput) {
			return;
		}
		totalBytes += data.length;
		const { complete, pending } = splitIncompleteAnsiSuffix(pendingAnsi + decoder.decode(data, { stream: true }));
		pendingAnsi = pending;
		appendText(complete);
	};

	let exitCode: number | null = null;
	try {
		({ exitCode } = await operations.exec(command, cwd, { onData, signal: options?.signal }));
	} catch (err) {
		// An aborted command still returns the output it produced so far
		if (!options?.signal?.aborted) {
			acceptingOutput = false;
			await tempFile?.close();
			throw err;
		}
	}
	// The result is decided when the command ends: closing the file below takes time, and an abort or
	// output during it must not change the result.
	acceptingOutput = false;
	const cancelled = options?.signal?.aborted ?? false;

	appendText(pendingAnsi + decoder.decode());
	const { content: output, truncated } = truncateTail(retained + currentWindow);
	if (truncated) ensureTempFile();
	const saved = await tempFile?.close();

	return {
		output,
		exitCode: cancelled ? undefined : (exitCode ?? undefined),
		cancelled,
		truncated,
		fullOutputPath: saved?.kind === "saved" ? saved.path : undefined,
		// The file opens on raw bytes, before ANSI codes and carriage returns are stripped, so it can fail
		// for output that turns out not to be truncated; nothing is missing then.
		...(truncated && saved?.kind === "failed" ? { fullOutputError: saved.error } : {}),
	};
}
