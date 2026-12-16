/**
 * Component for displaying bash command execution with streaming output.
 */

import { Container, Loader, markComponentDirty, Spacer, Text, type TUI } from "pi-tui";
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

export class BashExecutionComponent extends Container {
	private command: string;
	private readonly outputChunks: string[] = [];
	private outputTail = "";
	private status: "running" | "complete" | "cancelled" | "error" = "running";
	private exitCode: number | undefined = undefined;
	private loader: Loader;
	private truncationResult?: TruncationResult;
	private fullOutputPath?: string;
	private fullOutputError?: string;
	private expanded = false;
	private contentContainer: Container;
	/** `dim` marks `!!` commands, whose output is excluded from the model context. */
	private readonly colorKey: "dim" | "bashMode";
	private outputPad: number;
	private deferredDisplay: DeferredDisplay;

	constructor(command: string, ui: TUI, excludeFromContext = false, outputPad = 1) {
		super();
		this.command = command;
		this.colorKey = excludeFromContext ? "dim" : "bashMode";
		this.outputPad = outputPad;
		this.deferredDisplay = new DeferredDisplay(
			() => ui.requestRender(),
			() => this.updateDisplay(),
			() => markComponentDirty(this),
		);
		const borderColor = (str: string) => theme.fg(this.colorKey, str);

		// Add spacer
		this.addChild(new Spacer(1));

		// Top border
		this.addChild(new DynamicBorder(borderColor));

		// Content container (holds dynamic content between borders)
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		this.loader = new Loader(
			ui,
			(spinner) => theme.fg(this.colorKey, spinner),
			(text) => theme.fg("muted", text),
			`Running... (${keyText("tui.select.cancel")} to cancel)`, // Plain text for loader
		);

		// Bottom border
		this.addChild(new DynamicBorder(borderColor));

		this.updateDisplay();
	}

	/**
	 * Set whether the output is expanded (shows full output) or collapsed (preview only).
	 */
	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.deferredDisplay.flush();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.deferredDisplay.flush();
	}

	override invalidate(): void {
		super.invalidate();
		this.deferredDisplay.flush();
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
		this.deferredDisplay.defer();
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
		this.truncationResult = truncationResult;
		this.fullOutputPath = fullOutputPath;
		this.fullOutputError = fullOutputError;

		// Stop loader
		this.loader.stop();

		this.deferredDisplay.flush();
	}

	private updateDisplay(): void {
		const { content, outputLines, truncated } = truncateTail(this.outputTail);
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
			if (this.truncationResult?.truncated || truncated) {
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
		this.deferredDisplay.applyIfDirty();
		return super.render(width);
	}

	/** Paint a deferred streaming frame now. */
	flushPendingPaint(): void {
		this.deferredDisplay.applyIfDirty();
	}

	/** Drop a deferred frame. Used when the row is about to be discarded. */
	cancelPendingPaint(): void {
		this.deferredDisplay.drop();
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
