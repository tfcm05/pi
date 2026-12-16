import { appendPaste, BRACKETED_PASTE_START } from "../../input/bracketed-paste.ts";
import { getKeybindings } from "../../input/keybindings.ts";
import { decodeKittyPrintable } from "../../input/keys.ts";
import { KillRing } from "../../input/kill-ring.ts";
import { findWordBackward, findWordForward } from "../../input/word-navigation.ts";
import { markComponentDirty } from "../../render/render-context.ts";
import { sliceByColumn, truncateToWidth } from "../../text/truncate.ts";
import { graphemeSegments, graphemeWidth, isPrintableAscii, isWhitespaceChar, visibleWidth } from "../../text/width.ts";
import {
	type Component,
	CURSOR_MARKER,
	type Focusable,
	renderFakeCursor,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "../../tui.ts";
import { graphemeAt } from "./text-layout.ts";

interface InputState {
	value: string;
	cursor: number;
}

interface InputLayout {
	// Parallel grapheme boundaries. Offsets are absolute; columns start at the first indexed grapheme.
	offsets: number[];
	columns: number[];
}

function lowerBound(values: number[], target: number): number {
	let low = 0;
	let high = values.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (values[mid] < target) low = mid + 1;
		else high = mid;
	}
	return low;
}

export interface InputOptions {
	prompt?: string;
	placeholder?: string;
	placeholderStyle?: (text: string) => string;
}

/**
 * Input component - single-line text input with horizontal scrolling
 */
export class Input implements Component, Focusable {
	private value: string = "";
	private cursor: number = 0; // Cursor position in the value
	private readonly prompt: string;
	private readonly placeholder: string;
	private readonly placeholderStyle: (text: string) => string;
	private renderedStartColumn = 0;
	private renderedPrefix = "";
	private layout?: InputLayout | "ascii" | "fallback";
	public onSubmit?: (value: string) => void;
	public onEscape?: () => void;

	/** Focusable interface - set by TUI when focus changes */
	focused: boolean = false;

	private pasteBuffer?: string[];
	private killRing = new KillRing();
	private lastAction: "kill" | "yank" | "type-word" | null = null;
	private undoStack: InputState[] = [];

	constructor(options: InputOptions = {}) {
		this.prompt = options.prompt ?? "> ";
		this.placeholder = options.placeholder ?? "";
		this.placeholderStyle = options.placeholderStyle ?? ((text) => text);
	}

	getValue(): string {
		return this.value;
	}

	setValue(value: string): void {
		this.value = value;
		this.layout = undefined;
		this.cursor = Math.min(this.cursor, value.length);
		this.invalidate();
	}

	handleInput(data: string): void {
		if (data.includes(BRACKETED_PASTE_START)) {
			this.pasteBuffer = [];
			data = data.replace(BRACKETED_PASTE_START, "");
		}
		if (this.pasteBuffer) {
			const paste = appendPaste(this.pasteBuffer, data);
			if (!paste) return;
			this.pasteBuffer = undefined;
			this.insert(paste.text.replace(/[\r\n]/g, "").replace(/\t/g, "    "), null);
			if (paste.remaining) this.handleInput(paste.remaining);
			return;
		}

		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) {
			this.onEscape?.();
			return;
		}
		if (kb.matches(data, "tui.editor.undo")) {
			const snapshot = this.undoStack.pop();
			if (snapshot) {
				this.value = snapshot.value;
				this.cursor = snapshot.cursor;
				this.layout = undefined;
				this.lastAction = null;
			}
			return;
		}
		if (kb.matches(data, "tui.input.submit") || data === "\n") {
			this.onSubmit?.(this.value);
			return;
		}

		if (kb.matches(data, "tui.editor.deleteCharBackward")) return this.deleteText("backward", "char");
		if (kb.matches(data, "tui.editor.deleteCharForward")) return this.deleteText("forward", "char");
		if (kb.matches(data, "tui.editor.deleteWordBackward")) return this.deleteText("backward", "word");
		if (kb.matches(data, "tui.editor.deleteWordForward")) return this.deleteText("forward", "word");
		if (kb.matches(data, "tui.editor.deleteToLineStart")) return this.deleteText("backward", "line");
		if (kb.matches(data, "tui.editor.deleteToLineEnd")) return this.deleteText("forward", "line");
		if (kb.matches(data, "tui.editor.yank")) {
			const text = this.killRing.peek();
			if (text) this.insert(text, "yank");
			return;
		}
		if (kb.matches(data, "tui.editor.yankPop")) {
			if (this.lastAction !== "yank" || this.killRing.length <= 1) return;
			const start = this.cursor - this.killRing.peek()!.length;
			this.killRing.rotate();
			this.insert(this.killRing.peek()!, "yank", start);
			return;
		}

		if (kb.matches(data, "tui.editor.cursorLeft")) this.cursor = this.charBoundary(true);
		else if (kb.matches(data, "tui.editor.cursorRight")) this.cursor = this.charBoundary(false);
		else if (kb.matches(data, "tui.editor.cursorLineStart")) this.cursor = 0;
		else if (kb.matches(data, "tui.editor.cursorLineEnd")) this.cursor = this.value.length;
		else if (kb.matches(data, "tui.editor.cursorWordLeft")) {
			if (this.cursor === 0) return;
			this.cursor = findWordBackward(this.value, this.cursor);
		} else if (kb.matches(data, "tui.editor.cursorWordRight")) {
			if (this.cursor >= this.value.length) return;
			this.cursor = findWordForward(this.value, this.cursor);
		} else {
			// Decode Kitty CSI-u before rejecting C0, DEL and C1 in raw text.
			const printable = decodeKittyPrintable(data) ?? (/[\x00-\x1f\x7f-\x9f]/.test(data) ? undefined : data);
			if (printable !== undefined) this.insert(printable, "type-word");
			return;
		}
		this.lastAction = null;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "press" || event.button !== "left" || event.y !== 0) return undefined;
		let target = this.renderedStartColumn + Math.max(0, event.x - 2);
		const layout = this.layout;
		if (layout === "ascii" && !this.renderedPrefix) {
			this.cursor = Math.min(target, this.value.length);
		} else if (
			typeof layout === "object" && layout.offsets[0] === this.renderedPrefix.length &&
			(target < layout.columns.at(-1)! || layout.offsets.at(-1) === this.value.length)
		) {
			this.cursor = layout.offsets[lowerBound(layout.columns, target + 1) - 1];
		} else {
			// The value may have changed since the last paint. Only then measure the hidden prefix.
			target += visibleWidth(this.renderedPrefix);
			let column = 0;
			this.cursor = 0;
			for (const segment of graphemeSegments(this.value)) {
				column += graphemeWidth(segment);
				if (target < column) break;
				this.cursor += segment.length;
			}
		}
		this.lastAction = null;
		return { handled: true, focus: true };
	}

	private charBoundary(backward: boolean): number {
		if (typeof this.layout === "object") {
			const { offsets } = this.layout;
			const i = lowerBound(offsets, this.cursor);
			const next = offsets[i + (backward ? -1 : 1)];
			if (offsets[i] === this.cursor && next !== undefined) return next;
		}
		// Slice at the cursor: inserting a base before a combining mark can split a cluster.
		if (backward) return graphemeAt(this.value.slice(0, this.cursor), "last")?.index ?? 0;
		return this.cursor + (graphemeAt(this.value.slice(this.cursor))?.segment.length ?? 0);
	}

	private deleteText(direction: "backward" | "forward", unit: "char" | "word" | "line"): void {
		const { cursor, value } = this;
		const backward = direction === "backward";
		if (unit === "char") this.lastAction = null;
		if (backward ? cursor === 0 : cursor >= value.length) return;

		let boundary = backward ? 0 : value.length;
		if (unit === "char") boundary = this.charBoundary(backward);
		if (unit === "word") boundary = backward ? findWordBackward(value, cursor) : findWordForward(value, cursor);
		const start = backward ? boundary : cursor;
		const end = backward ? cursor : boundary;
		if (unit !== "char") {
			this.killRing.push(value.slice(start, end), { prepend: backward, accumulate: this.lastAction === "kill" });
			this.lastAction = "kill";
		}
		this.undoStack.push({ value, cursor });
		this.replaceRange(start, end, "");
	}

	private insert(text: string, action: "type-word" | "yank" | null, start = this.cursor): void {
		// Consecutive word characters coalesce. A paste or yank always starts a new undo unit.
		if (action !== "type-word" || this.lastAction !== action || isWhitespaceChar(text)) {
			this.undoStack.push({ value: this.value, cursor: this.cursor });
		}
		this.lastAction = action;
		this.replaceRange(start, this.cursor, text);
	}

	private replaceRange(start: number, end: number, text: string): void {
		this.value = this.value.slice(0, start) + text + this.value.slice(end);
		this.cursor = start + text.length;
		if (this.layout === "ascii" && isPrintableAscii(text)) return;
		if (typeof this.layout === "object" && !/[\x1b\t]/.test(text)) {
			// Resume before the edit: a new mark, joiner or surrogate can change its neighbor.
			const keep = lowerBound(this.layout.offsets, start) - 1;
			if (keep > 0) {
				this.layout.offsets.length = this.layout.columns.length = keep;
				return;
			}
		}
		this.layout = undefined;
	}

	private getLayout(width: number): InputLayout | "ascii" | "fallback" {
		const { cursor, value } = this;
		if (!this.layout) {
			if (isPrintableAscii(value)) this.layout = "ascii";
			else if (/[\x1b\t]/.test(value)) this.layout = "fallback";
		}
		if (typeof this.layout === "string") return this.layout;

		// Index a neighborhood, not the entire paste. Leave headroom for cursor movement and resizes.
		const radius = Math.max(256, width * 8);
		const base = this.layout?.offsets[0] ?? 0;
		if (!this.layout || (base > 0 && cursor - base < radius / 2) || cursor - base > radius * 2) {
			const start = cursor > radius ? graphemeAt(value, cursor - radius)!.index : 0;
			this.layout = { offsets: [start], columns: [0] };
		}
		const { offsets, columns } = this.layout;
		let offset = offsets[offsets.length - 1];
		let column = columns[columns.length - 1];
		if (offset < Math.min(value.length, cursor + radius / 2)) {
			for (const segment of graphemeSegments(value.slice(offset))) {
				offset += segment.length;
				column += graphemeWidth(segment);
				offsets.push(offset);
				columns.push(column);
				if (offset >= cursor + radius) break;
			}
		}
		return this.layout;
	}

	invalidate(): void {
		markComponentDirty(this);
	}

	private visibleWindow(width: number): { text: string; cursor: number } {
		const { value, cursor } = this;
		this.renderedStartColumn = 0;
		this.renderedPrefix = "";
		let layout = this.getLayout(width);
		let total = value.length;
		let column = cursor;
		if (typeof layout === "object") {
			const { offsets, columns } = layout;
			const i = lowerBound(offsets, cursor);
			column = offsets[i] === cursor ? columns[i] : visibleWidth(value.slice(offsets[0], cursor));
			total = columns[columns.length - 1];
			// Very long clusters or runs of zero-width characters may not cover the whole window.
			if ((offsets[0] > 0 && column <= width) || (offsets.at(-1) !== value.length && total - column <= width)) {
				layout = "fallback";
			}
		}
		if (layout === "fallback") {
			total = visibleWidth(value);
			column = cursor === value.length ? total : visibleWidth(value.slice(0, cursor));
		}
		if (total < width) return { text: value, cursor };
		if (cursor === value.length) width--; // Leave room for the cursor after the last character.
		if (width <= 0) return { text: "", cursor: 0 };
		const half = Math.floor(width / 2);
		const start = column > total - half ? total - width : Math.max(0, column - half);
		this.renderedStartColumn = start;
		if (layout === "ascii") return { text: value.slice(start, start + width), cursor: cursor - start };
		if (layout === "fallback") {
			return {
				text: sliceByColumn(value, start, width, true),
				cursor: sliceByColumn(value, start, column - start, true).length,
			};
		}
		// Strict clipping skips any wide grapheme crossing either edge of the window.
		const { offsets, columns } = layout;
		this.renderedPrefix = value.slice(0, offsets[0]);
		const from = offsets[lowerBound(columns, start)];
		const endAt = (col: number) => {
			const i = lowerBound(columns, col);
			return offsets[columns[i] === col ? i : i - 1];
		};
		return { text: value.slice(from, endAt(start + width)), cursor: Math.max(0, endAt(column) - from) };
	}

	render(width: number): string[] {
		const available = width - visibleWidth(this.prompt);
		if (available <= 0) return [truncateToWidth(this.prompt, width, "")];

		const placeholder = !this.value && this.placeholder;
		const { text, cursor } = placeholder
			? { text: truncateToWidth(placeholder, available, ""), cursor: 0 }
			: this.visibleWindow(available);
		const before = text.slice(0, cursor);
		const at = graphemeAt(text.slice(cursor))?.segment ?? " ";
		const after = text.slice(cursor + at.length);
		const marker = this.focused ? CURSOR_MARKER : "";
		const line =
			before + marker + renderFakeCursor(placeholder ? this.placeholderStyle(at) : at) +
			(placeholder ? this.placeholderStyle(after) : after);
		return [this.prompt + line + " ".repeat(Math.max(0, available - visibleWidth(line)))];
	}
}
