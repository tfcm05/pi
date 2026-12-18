/**
 * Component for displaying bash command execution with streaming output.
 */

import { Container, Loader, markComponentDirty, Spacer, Text, type TUI } from "pi-tui";
import type { BashResult } from "../../../../tools/bash/bash-executor.ts";
import { DEFAULT_MAX_BYTES, type TruncationResult, truncateTail } from "../../../../tools/truncate.ts";
import { stripAnsi } from "../../../../utils/render/ansi.ts";
import { DeferredDisplay } from "../../view/streaming-content-coalesce.ts";
import { bashTruncationNote } from "../../../../shared/schema/messages.ts";
import { theme } from "../../../../ui-kit/theme/theme.ts";
import { DynamicBorder } from "../chrome/dynamic-border.ts";
import { keyHint, keyText } from "../../../../ui-kit/keybinding-hints.ts";
import { VisualLinePreview } from "../../../../ui-kit/visual-truncate.ts";

// Preview line limit when not expanded (matches tool execution behavior)
const PREVIEW_LINES = 20;

/** Persisted messages and extension results carry the truncation flag, not a second copy of the output. */
export function finishBashExecution(row: BashExecutionComponent, result: BashResult): void {
	row.setComplete(
		result.exitCode,
		result.cancelled,
		result.truncated ? ({ truncated: true } as TruncationResult) : undefined,
		result.fullOutputPath,
		result.fullOutputError,
	);
}

export class BashExecutionComponent extends Container {
	private command: string;
	private readonly outputChunks: string[] = [];
	private outputTail = "";
	private status: "running" | "complete" | "cancelled" | "error" = "running";
	private exitCode: number | undefined = undefined;
	private loader?: Loader;
	#truncated = false;
	private fullOutputPath?: string;
	private fullOutputError?: string;
	private expanded = false;
	private contentContainer: Container;
	/** `dim` marks `!!` commands, whose output is excluded from the model context. */
	private readonly colorKey: "dim" | "bashMode";
	private outputPad: number;
	readonly #ui: TUI;
	private deferredDisplay?: DeferredDisplay;
	// Before the first render, remember explicit flushes without building a row or starting timers.
	#initialTail = "";
	#initialDirty = false;

	constructor(command: string, ui: TUI, excludeFromContext = false, outputPad = 1) {
		super();
		this.command = command;
		this.colorKey = excludeFromContext ? "dim" : "bashMode";
		this.outputPad = outputPad;
		this.#ui = ui;
		const borderColor = (str: string) => theme.fg(this.colorKey, str);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder(borderColor));
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);
		this.addChild(new DynamicBorder(borderColor));
		ui.requestRender();
	}

	#flush(): void {
		if (this.deferredDisplay) this.deferredDisplay.flush();
		else {
			this.#initialTail = this.outputTail;
			this.#initialDirty = false;
		}
	}

	/**
	 * Set whether the output is expanded (shows full output) or collapsed (preview only).
	 */
	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.#flush();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.#flush();
	}

	override invalidate(): void {
		super.invalidate();
		this.#flush();
	}

	appendOutput(chunk: string): void {
		const text = stripAnsi(chunk).replace(/\r\n?/g, "\n");
		this.outputChunks.push(text);
		this.outputTail += text;
		// Keep enough UTF-16 units to exceed the byte limit even after a final newline.
		// Only getOutput() needs to join the full stream.
		if (this.outputTail.length > 2 * DEFAULT_MAX_BYTES) {
			const cut = this.outputTail.length - DEFAULT_MAX_BYTES - 2;
			const tail = this.outputTail.slice(cut);
			// truncateTail keeps a clipped line before blanks only if it contained text.
			// Preserve that fact outside the byte window, not a potentially huge line.
			const start = this.outputTail.lastIndexOf("\n", cut - 1) + 1;
			const prefix = tail.trim() ? "" : this.outputTail.slice(start, cut).trimEnd().slice(-1);
			this.outputTail = prefix + tail;
		}
		if (this.deferredDisplay) this.deferredDisplay.defer();
		else this.#initialDirty = true;
	}

	setComplete(
		exitCode: number | undefined,
		cancelled: boolean,
		truncationResult?: TruncationResult,
		fullOutputPath?: string,
		fullOutputError?: string,
	): void {
		this.exitCode = exitCode;
		this.status = cancelled
			? "cancelled"
			: exitCode !== 0 && exitCode !== undefined && exitCode !== null
				? "error"
				: "complete";
		this.#truncated = truncationResult?.truncated ?? false;
		this.fullOutputPath = fullOutputPath;
		this.fullOutputError = fullOutputError;
		this.loader?.stop();
		this.loader = undefined;
		this.#flush();
	}

	private updateDisplay(tail = this.outputTail): void {
		const { content, outputLines, truncated } = truncateTail(tail);
		// Only untruncated output keeps its terminating LF as an extra display row.
		const hiddenLineCount = outputLines + Number(!truncated && content.endsWith("\n")) - PREVIEW_LINES;
		this.contentContainer.clear();
		this.contentContainer.addChild(new Text(theme.fg(this.colorKey, theme.bold(`$ ${this.command}`)), this.outputPad, 0));

		if (content) {
			const styleLine = (line: string) => theme.fg("muted", line);
			let separator = -1;
			if (!this.expanded && hiddenLineCount > 0) {
				separator = content.length;
				for (let i = 0; i < PREVIEW_LINES; i++) separator = content.lastIndexOf("\n", separator - 1);
			}
			this.contentContainer.addChild(
				this.expanded
					? new Text(`\n${content.split("\n").map(styleLine).join("\n")}`, this.outputPad, 0)
					: new VisualLinePreview({
							text: content.slice(separator + 1),
							styleLine,
							leadingBlank: true,
							maxVisualLines: PREVIEW_LINES,
							keep: "end",
							paddingX: this.outputPad,
						}),
			);
		}

		// Loader or status
		if (this.status === "running") {
			this.loader ??= new Loader(
				this.#ui,
				(spinner) => theme.fg(this.colorKey, spinner),
				(text) => theme.fg("muted", text),
				`Running... (${keyText("tui.select.cancel")} to cancel)`,
			);
			this.contentContainer.addChild(this.loader);
		} else {
			const statusParts: string[] = [];

			// Show how many lines are hidden (collapsed preview)
			if (hiddenLineCount > 0) {
				if (this.expanded) {
					statusParts.push(
						`${theme.fg("muted", "(")}${keyHint("app.tools.expand", "to collapse")}${theme.fg("muted", ")")}`,
					);
				} else {
					statusParts.push(
						`${theme.fg("muted", `... ${hiddenLineCount} more lines (`)}${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
					);
				}
			}

			if (this.status === "cancelled") {
				statusParts.push(theme.fg("warning", "(cancelled)"));
			} else if (this.status === "error") {
				statusParts.push(theme.fg("error", `(exit ${this.exitCode})`));
			}

			// Add truncation warning (context truncation, not preview truncation)
			if (this.#truncated || truncated) {
				statusParts.push(
					theme.fg(
						"warning",
						bashTruncationNote({ fullOutputPath: this.fullOutputPath, fullOutputError: this.fullOutputError }),
					),
				);
			}

			if (statusParts.length > 0) {
				this.contentContainer.addChild(new Text(`\n${statusParts.join("\n")}`, this.outputPad, 0));
			}
		}
	}

	override render(width: number): string[] {
		this.flushPendingPaint();
		// History and intercepted commands finish before their first paint. Neither needs a live timer.
		if (!this.deferredDisplay) {
			this.deferredDisplay = new DeferredDisplay(
				() => this.#ui.requestRender(),
				() => this.updateDisplay(),
				() => markComponentDirty(this),
			);
			this.updateDisplay(this.#initialTail);
			this.#initialTail = "";
		}
		return super.render(width);
	}

	/** Paint a deferred streaming frame now. */
	flushPendingPaint(): void {
		if (this.#initialDirty) this.#flush();
		else this.deferredDisplay?.applyIfDirty();
	}

	/** Drop only the pending frame, not the command or its buffered output. */
	cancelPendingPaint(): void {
		this.deferredDisplay?.drop();
		this.#initialDirty = false;
	}

	/**
	 * Get the raw output for creating BashExecutionMessage.
	 */
	getOutput(): string {
		return this.outputChunks.join("");
	}

	/**
	 * Get the command that was executed.
	 */
	getCommand(): string {
		return this.command;
	}
}
