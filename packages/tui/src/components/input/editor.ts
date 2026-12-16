import type { AutocompleteItem, AutocompleteProvider, AutocompleteSuggestions } from "../../input/autocomplete.ts";
import { appendPaste, BRACKETED_PASTE_START } from "../../input/bracketed-paste.ts";
import { getKeybindings } from "../../input/keybindings.ts";
import { decodePrintableKey, matchesKey } from "../../input/keys.ts";
import type { EditorComponent } from "../../input/editor-component.ts";
import { KillRing } from "../../input/kill-ring.ts";
import { markComponentDirty } from "../../render/render-context.ts";
import {
	type Component,
	CURSOR_MARKER,
	type Focusable,
	renderFakeCursor,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "../../tui.ts";
import {
	autocompleteBoundaryRegex,
	autocompleteSeparatorRegex,
	cjkBreakRegex,
	getGraphemeSegmenter,
	getWordSegmenter,
	graphemeSegments,
	isWhitespaceChar,
	visibleWidth,
} from "../../text/width.ts";
import {
	graphemeAt,
	isPasteMarker,
	PASTE_MARKER_REGEX,
	PASTE_MARKER_SINGLE,
	segmentWithMarkers,
	wordWrapLine,
} from "./text-layout.ts";
import { sliceByColumn, truncateToWidth } from "../../text/truncate.ts";
import { findWordBackward, findWordForward } from "../../input/word-navigation.ts";
import { SelectList, type SelectListLayoutOptions, type SelectListTheme } from "../lists/select-list.ts";

interface EditorState {
	lines: string[];
	cursorLine: number;
	cursorCol: number;
}

/** Consecutive edits on one line share a snapshot of all the other lines. */
interface EditorSnapshot extends EditorState {
	cursorText: string;
	pastes: readonly string[];
}

interface VisualLine {
	logicalLine: number;
	startCol: number;
	length: number;
	width?: number;
}

export interface EditorTheme {
	borderColor: (str: string) => string;
	selectList: SelectListTheme;
}

export interface EditorOptions {
	paddingX?: number;
	autocompleteMaxVisible?: number;
	/** Placeholder text rendered (via placeholderStyle) while the document is empty. */
	placeholder?: string;
	/** Style applied to placeholder text; defaults to identity. */
	placeholderStyle?: (text: string) => string;
}

const SLASH_COMMAND_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};

const ATTACHMENT_AUTOCOMPLETE_DEBOUNCE_MS = 20;
const DEFAULT_AUTOCOMPLETE_TRIGGER_CHARACTERS = ["@", "#"];
let defaultTriggerPattern: RegExp | undefined;

function buildTriggerPattern(triggerCharacters: string[]): RegExp {
	// Allow opening wrappers in prose. Only quoted paths can span whitespace or CJK punctuation.
	const start = `${autocompleteBoundaryRegex.source}[([{<\`]*`;
	const triggers = triggerCharacters.join("").replace(/[\\^$.*+?()[\]{}|-]/g, "\\$&");
	const suffix = `(?:(?!${autocompleteSeparatorRegex.source}).)*`;
	return new RegExp(`${start}(?:@"[^"]*|[${triggers}]${suffix})$`, "u");
}

interface AutocompleteRequest {
	force: boolean;
	accept?: "single" | "selected";
	timer?: ReturnType<typeof setTimeout>;
	controller?: AbortController;
}

function createScrollBorder(direction: "↑" | "↓", hiddenLineCount: number, width: number): string {
	const availableWidth = Math.max(0, width);
	const label = ` ${direction} ${hiddenLineCount} more `;
	const labelWidth = visibleWidth(label);
	if (labelWidth + 2 <= availableWidth) {
		const leftWidth = Math.floor((availableWidth - labelWidth) / 2);
		return "─".repeat(leftWidth) + label + "─".repeat(availableWidth - leftWidth - labelWidth);
	}

	const indicator = `─── ${direction} ${hiddenLineCount} more `;
	const remaining = availableWidth - visibleWidth(indicator);
	if (remaining >= 0) return indicator + "─".repeat(remaining);

	const ellipsis = "...".slice(0, availableWidth);
	const indicatorWidth = availableWidth - visibleWidth(ellipsis);
	return sliceByColumn(indicator, 0, indicatorWidth, true) + ellipsis;
}

type InitialCharacterHandler = (first: string | undefined) => void;
const initialCharacterHandlers = new WeakMap<(text: string) => void, InitialCharacterHandler>();

/** Internal host adapter. The same callback can be copied to a custom editor that only sends strings. */
export function onEditorInitialCharacter(handler: InitialCharacterHandler): (text: string) => void {
	const onChange = (text: string) => handler(text.trimStart()[0]);
	initialCharacterHandlers.set(onChange, handler);
	return onChange;
}

export class Editor implements Component, Focusable, EditorComponent {
	private state: EditorState = {
		lines: [""],
		cursorLine: 0,
		cursorCol: 0,
	};

	/** Focusable interface - set by TUI when focus changes */
	focused: boolean = false;

	/** The open autocomplete menu receives fullscreen viewport keys, such as PageUp/PageDown. */
	get capturesViewportInput(): boolean {
		return this.autocompleteMenu !== undefined;
	}

	protected tui: TUI;
	private theme: EditorTheme;
	private paddingX: number = 0;

	// Store last render geometry for cursor navigation and mouse hit-testing.
	private lastWidth: number = 80;
	private layoutCache?: {
		width: number;
		lines: string[];
		pasteCount: number;
		visualLines: VisualLine[];
		dirty?: number | "all";
	};
	private wrapCache?: { line: string; pasteCount: number; segments: Iterable<string | Intl.SegmentData> };
	// A provider can mutate its input or result after returning. Always compare those arrays by value.
	private providerLines?: WeakSet<string[]>;
	private renderedVisibleLineCount = 1;
	private renderedAutocompleteHeight = 0;

	// Vertical scrolling support
	private scrollOffset: number = 0;

	// Border color (can be changed dynamically)
	public borderColor: (str: string) => string;

	/** Placeholder text rendered (via placeholderStyle) while the document is empty. */
	public placeholder: string | undefined;
	/** Style applied to placeholder text; defaults to identity. */
	public placeholderStyle: (text: string) => string;

	// Autocomplete support
	private autocompleteProvider?: AutocompleteProvider;
	private autocompleteTriggerCharacters = DEFAULT_AUTOCOMPLETE_TRIGGER_CHARACTERS;
	private autocompleteTriggerPattern!: RegExp;
	private autocompleteMenu?: { list: SelectList; prefix: string; force: boolean; snapshot: EditorState };
	private autocompleteMaxVisible: number = 5;
	private autocompleteRequest?: AutocompleteRequest;

	// Paste IDs are 1-based. Replace the registry only on paste changes; undo shares the old version.
	private pastes: readonly string[] = [];
	private pasteBuffer?: string[];

	// Prompt history for up/down navigation
	private history: string[] = [];
	private historyIndex: number = -1; // -1 = not browsing, 0 = most recent, 1 = older, etc.
	private historyDraft: EditorState | null = null;

	// Kill ring for Emacs-style kill/yank operations
	private killRing = new KillRing();
	private lastAction: "kill" | "yank" | "type-word" | null = null;

	// Character jump mode
	private jumpMode: "forward" | "backward" | null = null;

	// Preferred visual column for vertical cursor movement (sticky column)
	private preferredVisualCol: number | null = null;

	// When the cursor is snapped to the start of an atomic segment, e.g. a
	// paste marker, cursorCol no longer reflects where the cursor would have
	// landed. This field stores the pre-snap cursorCol so that the next
	// vertical move can resolve it to a visual column on whatever VL it belongs
	// to.
	private snappedFromCursorCol: number | null = null;

	private undoStack: EditorSnapshot[] = [];
	private undoBase?: EditorSnapshot;

	public onSubmit?: (text: string) => void;
	public onChange?: (text: string) => void;
	public disableSubmit: boolean = false;

	constructor(tui: TUI, theme: EditorTheme, options: EditorOptions = {}) {
		this.tui = tui;
		this.theme = theme;
		this.borderColor = theme.borderColor;
		const paddingX = options.paddingX ?? 0;
		this.paddingX = Number.isFinite(paddingX) ? Math.max(0, Math.floor(paddingX)) : 0;
		const maxVisible = options.autocompleteMaxVisible ?? 5;
		this.autocompleteMaxVisible = Number.isFinite(maxVisible) ? Math.max(3, Math.min(20, Math.floor(maxVisible))) : 5;
		this.placeholder = options.placeholder;
		this.placeholderStyle = options.placeholderStyle ?? ((text) => text);
	}

	/** Segment text with paste-marker awareness, only merging markers with valid IDs. */
	private segment(text: string, mode: "word" | "grapheme"): Iterable<Intl.SegmentData> {
		const segmenter = mode === "word" ? getWordSegmenter() : getGraphemeSegmenter();
		return segmentWithMarkers(text, segmenter, this.pastes.length);
	}

	getPaddingX(): number {
		return this.paddingX;
	}

	setPaddingX(padding: number): void {
		const newPadding = Number.isFinite(padding) ? Math.max(0, Math.floor(padding)) : 0;
		if (this.paddingX !== newPadding) {
			this.paddingX = newPadding;
			this.invalidate();
			this.tui.requestRender();
		}
	}

	getAutocompleteMaxVisible(): number {
		return this.autocompleteMaxVisible;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		const newMaxVisible = Number.isFinite(maxVisible) ? Math.max(3, Math.min(20, Math.floor(maxVisible))) : 5;
		if (this.autocompleteMaxVisible !== newMaxVisible) {
			this.autocompleteMaxVisible = newMaxVisible;
			this.invalidate();
			this.tui.requestRender();
		}
	}

	setAutocompleteProvider(provider: AutocompleteProvider): void {
		this.cancelAutocomplete();
		this.autocompleteProvider = provider;
		this.setAutocompleteTriggerCharacters(provider.triggerCharacters ?? []);
	}

	/**
	 * Add a prompt to history for up/down arrow navigation.
	 * Called after successful submission.
	 */
	addToHistory(text: string): void {
		const trimmed = text.trim();
		if (!trimmed) return;
		// Don't add consecutive duplicates
		if (this.history.length > 0 && this.history[0] === trimmed) return;
		this.history.unshift(trimmed);
		// Limit history size
		if (this.history.length > 100) {
			this.history.pop();
		}
	}

	private isEditorEmpty(): boolean {
		return this.state.lines.length === 1 && this.state.lines[0] === "";
	}

	private navigateHistory(direction: 1 | -1): void {
		this.lastAction = null;
		if (this.history.length === 0) return;

		const newIndex = this.historyIndex - direction; // Up(-1) increases index, Down(1) decreases
		if (newIndex < -1 || newIndex >= this.history.length) return;

		// Capture state when first entering history browsing mode
		if (this.historyIndex === -1 && newIndex >= 0) {
			this.pushUndoSnapshot();
			this.historyDraft = { ...this.state, lines: this.state.lines.slice() };
		}

		this.historyIndex = newIndex;

		if (this.historyIndex === -1) {
			const draft = this.historyDraft;
			this.historyDraft = null;
			if (draft) {
				this.state = draft;
				this.preferredVisualCol = null;
				this.snappedFromCursorCol = null;
				this.scrollOffset = 0;
				this.textChanged();
			} else {
				this.setTextInternal("");
			}
		} else {
			this.setTextInternal(this.history[this.historyIndex] || "", direction === -1 ? "start" : "end");
		}
	}

	private exitHistoryBrowsing(): void {
		this.historyIndex = -1;
		this.historyDraft = null;
	}

	/** Internal setText that doesn't reset history state - used by navigateHistory */
	private setTextInternal(text: string, cursorPlacement: "start" | "end" = "end"): void {
		this.state.lines = text.split("\n");
		this.state.cursorLine = cursorPlacement === "start" ? 0 : this.state.lines.length - 1;
		this.setCursorCol(cursorPlacement === "start" ? 0 : this.state.lines[this.state.cursorLine].length);
		this.scrollOffset = 0;
		this.textChanged();
		this.invalidate();
	}

	invalidate(): void {
		markComponentDirty(this);
	}

	protected renderTopBorder(width: number, hiddenLineCount: number): string {
		const border = hiddenLineCount > 0 ? createScrollBorder("↑", hiddenLineCount, width) : "─".repeat(width);
		return this.borderColor(border);
	}

	protected renderBottomBorder(width: number, hiddenLineCount: number): string {
		const border = hiddenLineCount > 0 ? createScrollBorder("↓", hiddenLineCount, width) : "─".repeat(width);
		return this.borderColor(border);
	}

	render(width: number): string[] {
		const maxPadding = Math.max(0, Math.floor((width - 1) / 2));
		const paddingX = Math.min(this.paddingX, maxPadding);
		const contentWidth = Math.max(1, width - paddingX * 2);

		// Layout width: with padding the cursor can overflow into it,
		// without padding we reserve 1 column for the cursor.
		const layoutWidth = Math.max(1, contentWidth - (paddingX ? 0 : 1));

		// Store for cursor navigation (must match wrapping width)
		this.lastWidth = layoutWidth;

		const layoutLines = this.buildVisualLineMap();
		const cursorLineIndex = this.findVisualLineAt(layoutLines);
		const cursorLine = layoutLines[cursorLineIndex];

		// Calculate max visible lines: 30% of terminal height, minimum 5 lines
		const terminalRows = this.tui.terminal.rows;
		const maxVisibleLines = Math.max(5, Math.floor(terminalRows * 0.3));

		// Adjust scroll offset to keep cursor visible
		if (cursorLineIndex < this.scrollOffset) {
			this.scrollOffset = cursorLineIndex;
		} else if (cursorLineIndex >= this.scrollOffset + maxVisibleLines) {
			this.scrollOffset = cursorLineIndex - maxVisibleLines + 1;
		}

		// Clamp scroll offset to valid range
		const maxScrollOffset = Math.max(0, layoutLines.length - maxVisibleLines);
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScrollOffset));

		const end = Math.min(layoutLines.length, this.scrollOffset + maxVisibleLines);
		this.renderedVisibleLineCount = end - this.scrollOffset;
		const result: string[] = [];
		const leftPadding = " ".repeat(paddingX);

		// Render top border (with scroll indicator if scrolled down)
		result.push(this.renderTopBorder(width, this.scrollOffset));

		// Render each visible layout line
		// Emit hardware cursor marker when focused so TUI can position the
		// hardware cursor for IME candidate-window placement even while
		// autocomplete (e.g. slash-command menu) is visible.
		const emitCursorMarker = this.focused;

		// Empty document — show the placeholder, fake cursor on its first grapheme.
		const placeholderLine = this.placeholder && this.isEditorEmpty() ? this.placeholder : undefined;

		for (let i = this.scrollOffset; i < end; i++) {
			const layoutLine = layoutLines[i];
			let displayText = this.visualLineText(layoutLine);
			let lineVisibleWidth = (layoutLine.width ??= visibleWidth(displayText));
			let rightPadding = paddingX;

			// Add cursor if this line has it
			if (placeholderLine !== undefined && layoutLine === cursorLine) {
				const visible = truncateToWidth(placeholderLine, layoutWidth, "");
				const firstGrapheme = graphemeAt(visible, 0, this.pastes.length)?.segment ?? "";
				const marker = emitCursorMarker ? CURSOR_MARKER : "";
				displayText =
					marker +
					renderFakeCursor(this.placeholderStyle(firstGrapheme || " ")) +
					this.placeholderStyle(visible.slice(firstGrapheme.length));
				lineVisibleWidth = Math.max(1, visibleWidth(visible));
			} else if (layoutLine === cursorLine) {
				const cursorPos = this.state.cursorCol - layoutLine.startCol;
				const before = displayText.slice(0, cursorPos);
				const after = displayText.slice(cursorPos);

				// Hardware cursor marker (zero-width, emitted before fake cursor for IME positioning)
				const marker = emitCursorMarker ? CURSOR_MARKER : "";

				if (after.length > 0) {
					const firstGrapheme = graphemeAt(after, 0, this.pastes.length)?.segment ?? "";
					const restAfter = after.slice(firstGrapheme.length);
					const cursor = renderFakeCursor(firstGrapheme);
					displayText = before + marker + cursor + restAfter;
					// lineVisibleWidth stays the same - we're replacing, not adding
				} else {
					// Cursor is at the end - add highlighted space
					const cursor = renderFakeCursor(" ");
					displayText = before + marker + cursor;
					lineVisibleWidth++;
					if (lineVisibleWidth > contentWidth && paddingX > 0) rightPadding--;
				}
			}

			const padding = Math.max(0, contentWidth - lineVisibleWidth) + rightPadding;
			result.push(leftPadding + displayText + " ".repeat(padding));
		}

		result.push(this.renderBottomBorder(width, layoutLines.length - end));

		// Add autocomplete list if active
		this.renderedAutocompleteHeight = 0;
		if (this.autocompleteMenu) {
			const autocompleteResult = this.autocompleteMenu.list.render(contentWidth);
			this.renderedAutocompleteHeight = autocompleteResult.length;
			for (const line of autocompleteResult) {
				const padding = Math.max(0, contentWidth - visibleWidth(line)) + paddingX;
				result.push(leftPadding + line + " ".repeat(padding));
			}
		}

		return result;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const autocompleteStartRow = this.renderedVisibleLineCount + 2;
		if (
			this.autocompleteMenu &&
			event.y >= autocompleteStartRow &&
			event.y < autocompleteStartRow + this.renderedAutocompleteHeight
		) {
			const maxPadding = Math.max(0, Math.floor((event.width - 1) / 2));
			const paddingX = Math.min(this.paddingX, maxPadding);
			const contentWidth = Math.max(1, event.width - paddingX * 2);
			const result = this.autocompleteMenu.list.handleMouse({
				...event,
				x: event.x - paddingX,
				y: event.y - autocompleteStartRow,
				width: contentWidth,
				height: this.renderedAutocompleteHeight,
			});
			return result ? { ...result, focus: true } : undefined;
		}

		// Leave press/drag/release unhandled so the renderer's screen-level text
		// selection can run over the editor rows (drag to select, release to copy).
		// The renderer synthesizes a click when press and release land on the same
		// cell without movement, which is the gesture that positions the cursor.
		if (event.type !== "click" || event.button !== "left") return undefined;
		if (event.y <= 0 || event.y > this.renderedVisibleLineCount) return { handled: true, focus: true };

		const visualLines = this.buildVisualLineMap();
		const visualLineIndex = this.scrollOffset + event.y - 1;
		const visualLine = visualLines[visualLineIndex];
		if (!visualLine) return { handled: true, focus: true };
		const chunk = this.visualLineText(visualLine);
		const maxPadding = Math.max(0, Math.floor((event.width - 1) / 2));
		const paddingX = Math.min(this.paddingX, maxPadding);
		const targetColumn = Math.max(0, event.x - paddingX);
		let visibleColumn = 0;
		let targetIndex = chunk.length;
		let lastGraphemeIndex = 0;
		for (const grapheme of this.segment(chunk, "grapheme")) {
			const nextColumn = visibleColumn + visibleWidth(grapheme.segment);
			lastGraphemeIndex = grapheme.index;
			if (targetColumn < nextColumn) {
				targetIndex = grapheme.index;
				break;
			}
			visibleColumn = nextColumn;
		}
		const isLastSegment =
			visualLineIndex === visualLines.length - 1 ||
			visualLines[visualLineIndex + 1]?.logicalLine !== visualLine.logicalLine;
		if (!isLastSegment && targetIndex === chunk.length && chunk.length > 0) targetIndex = lastGraphemeIndex;

		this.state.cursorLine = visualLine.logicalLine;
		this.setCursorCol(visualLine.startCol + targetIndex);
		this.lastAction = null;
		this.exitHistoryBrowsing();
		if (this.autocompleteMenu) this.updateAutocomplete();
		return { handled: true, focus: true };
	}

	handleInput(data: string): void {
		const kb = getKeybindings();

		// Handle character jump mode (awaiting next character to jump to)
		if (this.jumpMode !== null) {
			// Cancel if the hotkey is pressed again
			if (kb.matches(data, "tui.editor.jumpForward") || kb.matches(data, "tui.editor.jumpBackward")) {
				this.jumpMode = null;
				return;
			}

			const printable = decodePrintableKey(data) ?? (data.charCodeAt(0) >= 32 ? data : undefined);
			if (printable !== undefined) {
				// Printable character - perform the jump
				const direction = this.jumpMode;
				this.jumpMode = null;
				this.jumpToChar(printable, direction);
				return;
			}

			// Control character - cancel and fall through to normal handling
			this.jumpMode = null;
		}

		if (data.includes(BRACKETED_PASTE_START)) {
			this.pasteBuffer = [];
			data = data.replace(BRACKETED_PASTE_START, "");
		}
		if (this.pasteBuffer) {
			const paste = appendPaste(this.pasteBuffer, data);
			if (!paste) return;
			this.pasteBuffer = undefined;
			if (paste.text) this.handlePaste(paste.text);
			if (paste.remaining) this.handleInput(paste.remaining);
			return;
		}

		// Ctrl+C - let parent handle (exit/clear)
		if (kb.matches(data, "tui.input.copy")) {
			return;
		}

		// Undo
		if (kb.matches(data, "tui.editor.undo")) {
			this.undo();
			return;
		}

		// Handle autocomplete mode
		if (this.autocompleteMenu) {
			const { list, prefix, snapshot } = this.autocompleteMenu;
			if (kb.matches(data, "tui.select.cancel")) {
				this.cancelAutocomplete();
				return;
			}

			if (
				kb.matches(data, "tui.select.up") ||
				kb.matches(data, "tui.select.down") ||
				kb.matches(data, "tui.select.pageUp") ||
				kb.matches(data, "tui.select.pageDown")
			) {
				list.handleInput(data);
				return;
			}

			const tab = kb.matches(data, "tui.input.tab");
			if (tab || kb.matches(data, "tui.select.confirm")) {
				// The previous menu stays visible during refresh. Never apply its prefix to newer input.
				if (!this.matchesAutocompleteSnapshot(snapshot)) {
					if (!this.autocompleteRequest) this.cancelAutocomplete();
					else if (tab) this.autocompleteRequest.accept = "selected";
					return;
				}
				const selected = list.getSelectedItem();
				if (!selected) return;
				// Only confirming a slash command falls through to the normal submit binding.
				const submit = !tab && prefix.startsWith("/");
				this.acceptCompletion(selected, prefix, submit);
				if (!submit) return;
			}
		}

		// Tab - trigger completion
		if (!this.autocompleteMenu && kb.matches(data, "tui.input.tab")) {
			this.handleTabCompletion();
			return;
		}

		// Deletion actions
		if (kb.matches(data, "tui.editor.deleteToLineEnd")) {
			this.deleteText("forward", "line");
			return;
		}
		if (kb.matches(data, "tui.editor.deleteToLineStart")) {
			this.deleteText("backward", "line");
			return;
		}
		if (kb.matches(data, "tui.editor.deleteWordBackward")) {
			this.deleteText("backward", "word");
			return;
		}
		if (kb.matches(data, "tui.editor.deleteWordForward")) {
			this.deleteText("forward", "word");
			return;
		}
		if (kb.matches(data, "tui.editor.deleteCharBackward") || matchesKey(data, "shift+backspace")) {
			this.deleteText("backward", "char");
			return;
		}
		if (kb.matches(data, "tui.editor.deleteCharForward") || matchesKey(data, "shift+delete")) {
			this.deleteText("forward", "char");
			return;
		}

		// Kill ring actions
		if (kb.matches(data, "tui.editor.yank")) {
			this.yank();
			return;
		}
		if (kb.matches(data, "tui.editor.yankPop")) {
			this.yankPop();
			return;
		}

		// Dedicated history actions always browse entries instead of moving the cursor.
		if (kb.matches(data, "tui.editor.historyPrevious")) {
			this.cancelAutocomplete();
			this.navigateHistory(-1);
			return;
		}
		if (kb.matches(data, "tui.editor.historyNext")) {
			this.cancelAutocomplete();
			this.navigateHistory(1);
			return;
		}

		// Cursor movement actions
		if (kb.matches(data, "tui.editor.cursorLineStart")) {
			this.moveToLineStart();
			return;
		}
		if (kb.matches(data, "tui.editor.cursorLineEnd")) {
			this.moveToLineEnd();
			return;
		}
		if (kb.matches(data, "tui.editor.cursorWordLeft")) {
			this.moveWord("backward");
			return;
		}
		if (kb.matches(data, "tui.editor.cursorWordRight")) {
			this.moveWord("forward");
			return;
		}

		// New line
		if (
			kb.matches(data, "tui.input.newLine") ||
			(data.charCodeAt(0) === 10 && data.length > 1) ||
			data === "\x1b\r" ||
			data === "\x1b[13;2~" ||
			(data.length > 1 && data.includes("\x1b") && data.includes("\r")) ||
			(data === "\n" && data.length === 1)
		) {
			if (this.shouldSubmitOnBackslashEnter(data, kb)) {
				this.deleteText("backward", "char");
				this.submitValue();
				return;
			}
			this.addNewLine();
			return;
		}

		// Submit (Enter)
		if (kb.matches(data, "tui.input.submit")) {
			if (this.disableSubmit) return;

			// Workaround for terminals without Shift+Enter support:
			// If char before cursor is \, delete it and insert newline instead of submitting.
			const currentLine = this.state.lines[this.state.cursorLine] || "";
			if (this.state.cursorCol > 0 && currentLine[this.state.cursorCol - 1] === "\\") {
				this.deleteText("backward", "char");
				this.addNewLine();
				return;
			}

			this.submitValue();
			return;
		}

		// Arrow key navigation (with history support)
		if (kb.matches(data, "tui.editor.cursorUp")) {
			this.moveCursor("up");
			return;
		}
		if (kb.matches(data, "tui.editor.cursorDown")) {
			this.moveCursor("down");
			return;
		}
		if (kb.matches(data, "tui.editor.cursorRight")) {
			this.moveCursor("right");
			return;
		}
		if (kb.matches(data, "tui.editor.cursorLeft")) {
			this.moveCursor("left");
			return;
		}

		// Page up/down - scroll by page and move cursor
		if (kb.matches(data, "tui.editor.pageUp")) {
			this.pageScroll(-1);
			return;
		}
		if (kb.matches(data, "tui.editor.pageDown")) {
			this.pageScroll(1);
			return;
		}

		// Character jump mode triggers
		if (kb.matches(data, "tui.editor.jumpForward")) {
			this.jumpMode = "forward";
			return;
		}
		if (kb.matches(data, "tui.editor.jumpBackward")) {
			this.jumpMode = "backward";
			return;
		}

		// Shift+Space - insert regular space
		if (matchesKey(data, "shift+space")) {
			this.insertCharacter(" ");
			return;
		}

		const printable = decodePrintableKey(data);
		if (printable !== undefined) {
			this.insertCharacter(printable);
			return;
		}

		// Regular characters
		if (data.charCodeAt(0) >= 32) {
			this.insertCharacter(data);
		}
	}

	getText(): string {
		return this.state.lines.join("\n");
	}

	private expandPasteMarkers(text: string): string {
		if (!this.pastes.length || !text.includes("[paste #")) return text;
		const expanded = text.replace(PASTE_MARKER_REGEX, (marker, id: string) =>
			id.startsWith("0") ? marker : this.pastes[Number(id) - 1] ?? marker,
		);
		if (this.pastes.length === 1 || !expanded.includes("[paste #")) return expanded;

		// A paste may itself introduce a later marker. In that case preserve ordered expansion.
		for (const [index, content] of this.pastes.entries()) {
			const marker = new RegExp(`\\[paste #${index + 1}( (\\+\\d+ lines|\\d+ chars))?\\]`, "g");
			text = text.replace(marker, () => content);
		}
		return text;
	}

	/**
	 * Get text with paste markers expanded to their actual content.
	 * Use this when you need the full content (e.g., for external editor).
	 */
	getExpandedText(): string {
		return this.expandPasteMarkers(this.state.lines.join("\n"));
	}

	getLines(): string[] {
		return [...this.state.lines];
	}

	getCursor(): { line: number; col: number } {
		return { line: this.state.cursorLine, col: this.state.cursorCol };
	}

	setText(text: string): void {
		this.cancelAutocomplete();
		this.lastAction = null;
		this.exitHistoryBrowsing();
		const normalized = this.normalizeText(text);
		// Push undo snapshot if content differs (makes programmatic changes undoable)
		if (this.getText() !== normalized) {
			this.pushUndoSnapshot();
		}
		this.pastes = [];
		this.setTextInternal(normalized);
	}

	/**
	 * Insert text at the current cursor position.
	 * Used for programmatic insertion (e.g., clipboard image markers).
	 * This is atomic for undo - single undo restores entire pre-insert state.
	 */
	insertTextAtCursor(text: string): void {
		if (!text) return;
		this.cancelAutocomplete();
		this.pushUndoSnapshot();
		this.lastAction = null;
		this.exitHistoryBrowsing();
		this.insertTextAtCursorInternal(this.normalizeText(text), "external");
	}

	/**
	 * Normalize text for editor storage:
	 * - Normalize line endings (\r\n and \r -> \n)
	 * - Expand tabs to 4 spaces
	 */
	private normalizeText(text: string): string {
		return text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
	}

	/** Insert prepared text once. Callers own normalization, undo and completion state. */
	private insertTextAtCursorInternal(text: string, source: "external" | "edit"): void {
		if (!text) return;
		const { lines, cursorLine, cursorCol } = this.state;
		const line = lines[cursorLine] || "";
		const before = line.slice(0, cursorCol);
		const after = line.slice(cursorCol);
		if (!text.includes("\n")) {
			lines[cursorLine] = before + text + after;
			this.setCursorCol(cursorCol + text.length);
		} else {
			const inserted = text.split("\n");
			const last = inserted.length - 1;
			const nextCol = inserted[last].length;
			inserted[0] = before + inserted[0];
			inserted[last] += after;
			if (source === "external") {
				this.state.lines = lines.slice(0, cursorLine).concat(inserted, lines.slice(cursorLine + 1));
			} else {
				// Newline and yank edit in place. Move the suffix once, without spreading an unbounded paste.
				lines.length += last;
				lines.copyWithin(cursorLine + inserted.length, cursorLine + 1);
				for (let i = 0; i <= last; i++) lines[cursorLine + i] = inserted[i];
			}
			this.state.cursorLine += last;
			this.setCursorCol(nextCol);
		}
		this.textChanged(this.state.cursorLine === cursorLine ? cursorLine : undefined);
		if (source === "external") this.invalidate();
	}

	private insertCharacter(char: string): void {
		this.exitHistoryBrowsing();
		// Consecutive word characters coalesce. Each space starts a new undo unit.
		if (isWhitespaceChar(char) || this.lastAction !== "type-word") this.pushUndoSnapshot();
		this.lastAction = "type-word";

		const { lines, cursorLine, cursorCol } = this.state;
		const line = lines[cursorLine] || "";
		lines[cursorLine] = line.slice(0, cursorCol) + char + line.slice(cursorCol);
		this.setCursorCol(cursorCol + char.length);
		this.textChanged(cursorLine);
		this.updateAutocomplete(char);
	}

	private handlePaste(pastedText: string): void {
		this.cancelAutocomplete();
		this.exitHistoryBrowsing();
		this.lastAction = null;

		this.pushUndoSnapshot();

		// Some terminals (e.g. tmux popups with extended-keys-format=csi-u) re-encode
		// control bytes inside bracketed paste as CSI-u Ctrl+<letter> sequences
		// (ESC [ <codepoint> ; 5 u). Decode those back to their literal byte so the
		// filter below preserves newlines instead of stripping ESC and
		// leaking the printable tail (e.g. "[106;5u") into the editor.
		const decodedText = pastedText.replace(/\x1b\[(\d+);5u/g, (match, code) => {
			const cp = Number(code);
			if (cp >= 97 && cp <= 122) return String.fromCharCode(cp - 96);
			if (cp >= 65 && cp <= 90) return String.fromCharCode(cp - 64);
			return match;
		});

		// Normalize before stripping C0 controls so tabs and newlines survive.
		let filteredText = this.normalizeText(decodedText).replace(/[\x00-\x09\x0b-\x1f]/g, "");

		// If pasting a file path (starts with /, ~, or .) and the character before
		// the cursor is a word character, prepend a space for better readability
		if (/^[/~.]/.test(filteredText)) {
			const currentLine = this.state.lines[this.state.cursorLine] || "";
			const charBeforeCursor = this.state.cursorCol > 0 ? currentLine[this.state.cursorCol - 1] : "";
			if (charBeforeCursor && /\w/.test(charBeforeCursor)) {
				filteredText = ` ${filteredText}`;
			}
		}

		// Large pastes are stored whole. Count lines without allocating substrings for the marker.
		let lineCount = 1;
		for (let i = filteredText.indexOf("\n"); i !== -1; i = filteredText.indexOf("\n", i + 1)) lineCount++;
		if (lineCount > 10 || filteredText.length > 1000) {
			this.pastes = [...this.pastes, filteredText];
			const size = lineCount > 10 ? `+${lineCount} lines` : `${filteredText.length} chars`;
			filteredText = `[paste #${this.pastes.length} ${size}]`;
		}
		this.insertTextAtCursorInternal(filteredText, "external");
	}

	private addNewLine(): void {
		this.cancelAutocomplete();
		this.exitHistoryBrowsing();
		this.lastAction = null;
		this.pushUndoSnapshot();
		this.insertTextAtCursorInternal("\n", "edit");
	}

	private shouldSubmitOnBackslashEnter(data: string, kb: ReturnType<typeof getKeybindings>): boolean {
		if (this.disableSubmit) return false;
		if (!matchesKey(data, "enter")) return false;
		const submitKeys = kb.getKeys("tui.input.submit");
		const hasShiftEnter = submitKeys.includes("shift+enter") || submitKeys.includes("shift+return");
		if (!hasShiftEnter) return false;

		const currentLine = this.state.lines[this.state.cursorLine] || "";
		return this.state.cursorCol > 0 && currentLine[this.state.cursorCol - 1] === "\\";
	}

	private submitValue(): void {
		this.cancelAutocomplete();
		const result = this.expandPasteMarkers(this.state.lines.join("\n")).trim();

		this.state = { lines: [""], cursorLine: 0, cursorCol: 0 };
		this.pastes = [];
		this.layoutCache = undefined;
		this.wrapCache = undefined;
		this.exitHistoryBrowsing();
		this.scrollOffset = 0;
		this.undoStack.length = 0;
		this.undoBase = undefined;
		this.lastAction = null;

		if (this.onChange) this.onChange("");
		if (this.onSubmit) this.onSubmit(result);
	}

	/**
	 * Set cursor column and clear preferredVisualCol.
	 * Use this for all non-vertical cursor movements to reset sticky column behavior.
	 */
	private setCursorCol(col: number): void {
		this.state.cursorCol = col;
		this.preferredVisualCol = null;
		this.snappedFromCursorCol = null;
	}

	/**
	 * Move cursor to a target visual line, applying sticky column logic.
	 * Shared by moveCursor() and pageScroll().
	 */
	private moveToVisualLine(visualLines: VisualLine[], currentVisualLine: number, targetVisualLine: number): void {
		const currentVL = visualLines[currentVisualLine];
		const targetVL = visualLines[targetVisualLine];
		if (!(currentVL && targetVL)) return;

		// Resolve the pre-snap position after a resize, unless deletion shortened the line past it.
		let currentVisualCol = this.state.cursorCol - currentVL.startCol;
		const snapped = this.snappedFromCursorCol;
		if (snapped !== null && snapped <= this.state.lines[currentVL.logicalLine].length) {
			const vlIndex = this.findVisualLineAt(visualLines, currentVL.logicalLine, snapped);
			currentVisualCol = snapped - visualLines[vlIndex].startCol;
		}

		// For non-last segments, clamp to length-1 to stay within the segment
		const isLastSourceSegment = visualLines[currentVisualLine + 1]?.logicalLine !== currentVL.logicalLine;
		const sourceMaxVisualCol = isLastSourceSegment ? currentVL.length : Math.max(0, currentVL.length - 1);

		const isLastTargetSegment = visualLines[targetVisualLine + 1]?.logicalLine !== targetVL.logicalLine;
		const targetMaxVisualCol = isLastTargetSegment ? targetVL.length : Math.max(0, targetVL.length - 1);

		const moveToVisualCol = this.computeVerticalMoveColumn(currentVisualCol, sourceMaxVisualCol, targetMaxVisualCol);

		// Set cursor position
		this.state.cursorLine = targetVL.logicalLine;
		const targetCol = targetVL.startCol + moveToVisualCol;
		const logicalLine = this.state.lines[targetVL.logicalLine] || "";
		this.state.cursorCol = Math.min(targetCol, logicalLine.length);

		const seg = graphemeAt(logicalLine, this.state.cursorCol, this.pastes.length);
		if (!seg || seg.segment.length <= 1) {
			this.snappedFromCursorCol = null;
			return;
		}

		// Moving down through a wrapped paste marker: skip its continuation lines.
		if (seg.index < targetVL.startCol && targetVisualLine > currentVisualLine) {
			const segEnd = seg.index + seg.segment.length;
			let next = targetVisualLine + 1;
			while (visualLines[next]?.logicalLine === targetVL.logicalLine && visualLines[next].startCol < segEnd) {
				next++;
			}
			if (next < visualLines.length) {
				this.moveToVisualLine(visualLines, currentVisualLine, next);
				return;
			}
		}

		// Snap to the atomic segment's start, preserving the intended column for the next move.
		this.snappedFromCursorCol = this.state.cursorCol;
		this.state.cursorCol = seg.index;
	}

	// A preferred column survives clamping to a short row, but not a reflow into the middle of a row.
	private computeVerticalMoveColumn(current: number, sourceMax: number, targetMax: number): number {
		const preferred = current < sourceMax ? current : this.preferredVisualCol ?? current;
		if (targetMax < current || targetMax < preferred) {
			this.preferredVisualCol = preferred;
			return targetMax;
		}
		this.preferredVisualCol = null;
		return preferred;
	}

	private moveToLineStart(): void {
		this.lastAction = null;
		this.setCursorCol(0);
	}

	private moveToLineEnd(): void {
		this.lastAction = null;
		const currentLine = this.state.lines[this.state.cursorLine] || "";
		this.setCursorCol(currentLine.length);
	}

	private wordBoundary(direction: "backward" | "forward"): number {
		const { lines, cursorLine, cursorCol } = this.state;
		const find = direction === "backward" ? findWordBackward : findWordForward;
		const line = lines[cursorLine] || "";
		if (!this.pastes.length) return find(line, cursorCol);
		return find(line, cursorCol, {
			segment: (text) => this.segment(text, "word"),
			isAtomicSegment: isPasteMarker,
		});
	}

	private moveWord(direction: "backward" | "forward"): void {
		this.lastAction = null;
		const { lines, cursorLine, cursorCol } = this.state;
		const backward = direction === "backward";
		if (backward ? cursorCol > 0 : cursorCol < (lines[cursorLine]?.length ?? 0)) {
			this.setCursorCol(this.wordBoundary(direction));
			return;
		}
		const next = cursorLine + (backward ? -1 : 1);
		if (next < 0 || next >= lines.length) return;
		this.state.cursorLine = next;
		this.setCursorCol(backward ? lines[next].length : 0);
	}

	private deleteText(direction: "backward" | "forward", unit: "char" | "word" | "line"): void {
		this.exitHistoryBrowsing();
		const { lines, cursorLine, cursorCol } = this.state;
		const line = lines[cursorLine] || "";
		const backward = direction === "backward";
		const kill = unit !== "char";
		if (!kill) this.lastAction = null;
		let deleted: string | undefined;
		let changedLine: number | undefined;
		if (backward ? cursorCol > 0 : cursorCol < line.length) {
			this.pushUndoSnapshot();
			changedLine = cursorLine;
			let boundary = backward ? 0 : line.length;
			if (unit === "word") boundary = this.wordBoundary(direction);
			if (unit === "char") {
				const part = backward
					? graphemeAt(line.slice(0, cursorCol), "last", this.pastes.length)
					: graphemeAt(line.slice(cursorCol), 0, this.pastes.length);
				// Only backspace retires a paste ID. Kills must remain yankable.
				const marker = backward && part && part.segment.length >= 10 && PASTE_MARKER_SINGLE.exec(part.segment);
				if (marker) {
					this.removePaste(Number(marker[1]));
					changedLine = undefined;
				}
				boundary = this.state.cursorCol + (backward ? -1 : 1) * (part?.segment.length ?? 1);
			}
			const start = backward ? boundary : cursorCol;
			const end = backward ? this.state.cursorCol : boundary;
			const current = this.state.lines[cursorLine];
			if (kill) deleted = current.slice(start, end);
			this.state.lines[cursorLine] = current.slice(0, start) + current.slice(end);
			if (backward || unit === "word") this.setCursorCol(start);
		} else if (backward ? cursorLine > 0 : cursorLine + 1 < lines.length) {
			this.pushUndoSnapshot();
			const first = backward ? cursorLine - 1 : cursorLine;
			const before = lines[first];
			lines.splice(first, 2, before + lines[first + 1]);
			if (backward) {
				this.state.cursorLine = first;
				this.setCursorCol(before.length);
			}
			deleted = "\n";
		}
		if (kill && deleted !== undefined) {
			this.killRing.push(deleted, { prepend: backward, accumulate: this.lastAction === "kill" });
			this.lastAction = "kill";
		}
		this.textChanged(changedLine);
		if (!kill) this.updateAutocomplete();
	}

	private removePaste(id: number): void {
		this.pastes = this.pastes.toSpliced(id - 1, 1);
		// IDs need not occur in numerical order. A preceding #10 becoming #9 also moves the cursor.
		const { lines, cursorLine, cursorCol } = this.state;
		this.state.lines = lines.map((line, i) =>
			line.replace(
				PASTE_MARKER_REGEX,
				(match, digits: string, suffix: string | undefined, _size: string | undefined, offset: number) => {
					if (Number(digits) <= id) return match;
					const marker = `[paste #${Number(digits) - 1}${suffix ?? ""}]`;
					if (i === cursorLine && offset < cursorCol) this.state.cursorCol += marker.length - match.length;
					return marker;
				},
			),
		);
	}

	/** Mark the layout before notifying extensions: an onChange callback can render synchronously. */
	private textChanged(line?: number): void {
		if (this.undoBase?.cursorLine !== line) this.undoBase = undefined;
		this.wrapCache = undefined;
		const cache = this.layoutCache;
		if (cache) {
			cache.dirty = line !== undefined && (cache.dirty === undefined || cache.dirty === line) ? line : "all";
		}
		// Only the host's own callback can skip joining lines. Respect wrapped callbacks and getText overrides.
		const onChange = this.onChange;
		if (!onChange) return;
		const initial = initialCharacterHandlers.get(onChange);
		if (!initial || this.getText !== Editor.prototype.getText) {
			onChange.call(this, this.getText());
			return;
		}
		for (const text of this.state.lines) {
			const first = text.trimStart()[0];
			if (first !== undefined) return initial(first);
		}
		initial(undefined);
	}

	// Store offsets, not substrings that keep older versions of a long edited line alive.
	private visualLineText({ logicalLine, startCol, length }: VisualLine): string {
		return (this.state.lines[logicalLine] ?? "").slice(startCol, startCol + length);
	}

	/** Keep ICU results across resizes for at most one long active line, never for partial reflows. */
	private wrapSegments(line: string, active: boolean): Iterable<string | Intl.SegmentData> | undefined {
		const pasteCount = this.pastes.length;
		if (this.wrapCache?.line === line && this.wrapCache.pasteCount === pasteCount) return this.wrapCache.segments;
		const marked = pasteCount && line.includes("[paste #") ? this.segment(line, "grapheme") : undefined;
		if (!active || line.length < 512 || line.length > 16_384) return marked;
		const parts = marked ?? graphemeSegments(line);
		if (typeof parts === "string") return undefined;
		const segments = Array.isArray(parts) ? parts : [...parts];
		this.wrapCache = { line, pasteCount, segments };
		return segments;
	}

	/** Share one cursor-independent layout between rendering, navigation and mouse hit-testing. */
	private buildVisualLineMap(): VisualLine[] {
		const { lines } = this.state;
		const width = this.lastWidth;
		const pasteCount = this.pastes.length;
		const cache = this.layoutCache?.width === width ? this.layoutCache : undefined;
		const rows = cache?.visualLines ?? [];
		let start = 0;
		let end = lines.length;
		let oldEnd = cache?.lines.length ?? 0;
		if (cache) {
			const sameIds = pasteCount === cache.pasteCount;
			if (sameIds && !this.providerLines?.has(lines) && cache.dirty !== "all") {
				if (cache.dirty === undefined) return rows;
				start = cache.dirty;
				end = oldEnd = start + 1;
			} else {
				// A changed paste count can reflow otherwise identical lines mentioning the affected IDs.
				const old = sameIds ? cache.lines : cache.lines.map((line) => line.includes("[paste #") ? undefined : line);
				while (start < end && start < oldEnd && lines[start] === old[start]) start++;
				if (start === end && start === oldEnd) {
					cache.pasteCount = pasteCount;
					cache.dirty = undefined;
					return rows;
				}
				while (end > start && oldEnd > start && lines[end - 1] === old[oldEnd - 1]) {
					end--;
					oldEnd--;
				}
			}
		}

		const tail = cache && oldEnd < cache.lines.length ? this.findVisualLineAt(rows, oldEnd, 0) : rows.length;
		let cut = start === 0 ? 0 : start === cache?.lines.length ? rows.length : this.findVisualLineAt(rows, start, 0);
		let offset = 0;
		const single = cache && end === start + 1 && end === oldEnd;
		if (single && tail - cut > 3 && pasteCount === cache.pasteCount) {
			// Reflow the last three rows: a changed final grapheme can join its neighbor, and a
			// word break can backtrack into the previous row. Never resume inside a marker or ANSI run.
			const prefix = cache.lines[start].slice(0, rows[tail - 1].startCol);
			const resume = rows[tail - 3].startCol;
			const crossesMarker = pasteCount && (
				prefix.lastIndexOf("[", resume - 1) > prefix.lastIndexOf("]", resume - 1) ||
				prefix.lastIndexOf("[") > prefix.lastIndexOf("]")
			);
			if (!crossesMarker && lines[start].startsWith(prefix) && !/[\x1b\t]/.test(lines[start])) {
				cut = tail - 3;
				offset = resume;
			}
		}
		// Append directly for tail edits. Elsewhere buffer just the changed rows, not the entire suffix.
		const updated: VisualLine[] = tail === rows.length ? rows : [];
		if (updated === rows) rows.length = cut;
		for (let i = start; i < end; i++) {
			const line = (lines[i] ?? "").slice(offset);
			const cells = line.length <= width ? visibleWidth(line) : Infinity;
			if (cells <= width) {
				updated.push({ logicalLine: i, startCol: offset, length: line.length, width: cells });
			} else {
				const segments = this.wrapSegments(line, offset === 0 && i === this.state.cursorLine);
				for (const chunk of wordWrapLine(line, width, segments)) {
					updated.push({ logicalLine: i, startCol: offset + chunk.startIndex, length: chunk.text.length });
				}
			}
		}
		if (updated !== rows) {
			// Move the suffix only when the row count changes. Avoid spreading an unbounded insert.
			const next = cut + updated.length;
			if (next > tail) rows.length += next - tail;
			if (next !== tail) rows.copyWithin(next, tail);
			if (next < tail) rows.length -= tail - next;
			for (let i = 0; i < updated.length; i++) rows[cut + i] = updated[i];
			if (end !== oldEnd) {
				for (let i = next; i < rows.length; i++) rows[i].logicalLine += end - oldEnd;
			}
		}
		if (single) {
			cache.lines[start] = lines[start];
			cache.pasteCount = pasteCount;
			cache.dirty = undefined;
		} else {
			this.layoutCache = { width, lines: lines.slice(), pasteCount, visualLines: rows };
		}
		if (!rows.length) rows.push({ logicalLine: 0, startCol: 0, length: 0 });
		return rows;
	}

	private findVisualLineAt(visualLines: VisualLine[], line = this.state.cursorLine, col = this.state.cursorCol): number {
		// Find the last row starting at or before (line, col). A wrap boundary belongs to the next row.
		let low = 0;
		let high = visualLines.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			const row = visualLines[mid];
			if (row.logicalLine < line || (row.logicalLine === line && row.startCol <= col)) low = mid + 1;
			else high = mid;
		}
		return visualLines[low - 1]?.logicalLine === line ? low - 1 : visualLines.length - 1;
	}

	private moveCursor(direction: "up" | "down" | "right" | "left"): void {
		this.lastAction = null;
		const { lines, cursorLine, cursorCol } = this.state;
		if (direction === "up" || direction === "down") {
			const visualLines = this.buildVisualLineMap();
			const current = this.findVisualLineAt(visualLines);
			if (direction === "up" && current === 0) {
				if (this.isEditorEmpty() || this.historyIndex > -1 || cursorCol === 0) this.navigateHistory(-1);
				else this.moveToLineStart();
				return;
			}
			if (direction === "down" && current === visualLines.length - 1) {
				if (this.historyIndex > -1) this.navigateHistory(1);
				else this.moveToLineEnd();
				return;
			}
			this.moveToVisualLine(visualLines, current, current + (direction === "up" ? -1 : 1));
		} else if (direction === "right") {
			const line = lines[cursorLine] || "";
			if (cursorCol < line.length) {
				const next = graphemeAt(line.slice(cursorCol), 0, this.pastes.length);
				this.setCursorCol(cursorCol + (next?.segment.length ?? 1));
			} else if (cursorLine < lines.length - 1) {
				this.state.cursorLine++;
				this.setCursorCol(0);
			} else {
				// Right at the document end fixes the preferred column for vertical movement.
				this.preferredVisualCol = cursorCol - this.buildVisualLineMap().at(-1)!.startCol;
			}
		} else if (cursorCol > 0) {
			const previous = graphemeAt((lines[cursorLine] || "").slice(0, cursorCol), "last", this.pastes.length);
			this.setCursorCol(cursorCol - (previous?.segment.length ?? 1));
		} else if (cursorLine > 0) {
			this.state.cursorLine--;
			this.setCursorCol(lines[cursorLine - 1]?.length ?? 0);
		}

		// Cursor movement can change the prefix of an open completion picker.
		if (this.autocompleteMenu) this.updateAutocomplete();
	}

	/**
	 * Scroll by a page (direction: -1 for up, 1 for down).
	 * Moves cursor by the page size while keeping it in bounds.
	 */
	private pageScroll(direction: -1 | 1): void {
		this.lastAction = null;
		const terminalRows = this.tui.terminal.rows;
		const pageSize = Math.max(5, Math.floor(terminalRows * 0.3));

		const visualLines = this.buildVisualLineMap();
		const currentVisualLine = this.findVisualLineAt(visualLines);
		const targetVisualLine = Math.max(0, Math.min(visualLines.length - 1, currentVisualLine + direction * pageSize));

		this.moveToVisualLine(visualLines, currentVisualLine, targetVisualLine);
	}

	/**
	 * Yank (paste) the most recent kill ring entry at cursor position.
	 */
	private yank(): void {
		if (this.killRing.length === 0) return;

		this.pushUndoSnapshot();
		this.insertYankedText();
	}

	/**
	 * Cycle through kill ring (only works immediately after yank or yank-pop).
	 * Replaces the last yanked text with the previous entry in the ring.
	 */
	private yankPop(): void {
		// Only works if we just yanked and have more than one entry
		if (this.lastAction !== "yank" || this.killRing.length <= 1) return;

		this.pushUndoSnapshot();

		// Delete the previously yanked text (still at end of ring before rotation)
		this.deleteYankedText();

		// Rotate the ring: move end to front
		this.killRing.rotate();

		this.insertYankedText();
	}

	private insertYankedText(): void {
		this.exitHistoryBrowsing();
		this.insertTextAtCursorInternal(this.killRing.peek()!, "edit");
		this.lastAction = "yank";
	}

	/**
	 * Delete the previously yanked text (used by yank-pop).
	 * The yanked text is derived from killRing[end] since it hasn't been rotated yet.
	 */
	private deleteYankedText(): void {
		const yankedText = this.killRing.peek();
		if (!yankedText) return;

		const { lines, cursorLine, cursorCol } = this.state;
		const yankLines = yankedText.split("\n");
		const start = cursorLine - yankLines.length + 1;
		const col = (start === cursorLine ? cursorCol : lines[start].length) - yankLines[0].length;
		lines.splice(start, yankLines.length, lines[start].slice(0, col) + lines[cursorLine].slice(cursorCol));
		this.state.cursorLine = start;
		this.setCursorCol(col);
		this.textChanged(start === cursorLine ? start : undefined);
	}

	private pushUndoSnapshot(): void {
		const { lines, cursorLine, cursorCol } = this.state;
		const base = this.undoBase;
		this.undoBase = {
			lines: base?.cursorLine === cursorLine && !this.providerLines?.has(lines) ? base.lines : lines.slice(),
			cursorLine,
			cursorCol,
			cursorText: lines[cursorLine],
			pastes: this.pastes,
		};
		this.undoStack.push(this.undoBase);
	}

	private undo(): void {
		this.exitHistoryBrowsing();
		const snapshot = this.undoStack.pop();
		if (!snapshot) return;
		const { lines, cursorLine, cursorCol, cursorText, pastes } = snapshot;
		this.state = { lines: lines.slice(), cursorLine, cursorCol };
		this.state.lines[cursorLine] = cursorText;
		this.pastes = pastes;
		this.lastAction = null;
		this.preferredVisualCol = null;
		this.textChanged();
	}

	/**
	 * Jump to the first occurrence of a character in the specified direction.
	 * Multi-line search. Case-sensitive. Skips the current cursor position.
	 */
	private jumpToChar(char: string, direction: "forward" | "backward"): void {
		this.lastAction = null;
		const isForward = direction === "forward";
		const lines = this.state.lines;

		const end = isForward ? lines.length : -1;
		const step = isForward ? 1 : -1;

		for (let lineIdx = this.state.cursorLine; lineIdx !== end; lineIdx += step) {
			const line = lines[lineIdx] || "";
			const isCurrentLine = lineIdx === this.state.cursorLine;

			// Current line: start after/before cursor; other lines: search full line
			const searchFrom = isCurrentLine
				? isForward
					? this.state.cursorCol + 1
					: this.state.cursorCol - 1
				: undefined;

			const idx = isForward ? line.indexOf(char, searchFrom) : line.lastIndexOf(char, searchFrom);

			if (idx !== -1) {
				this.state.cursorLine = lineIdx;
				this.setCursorCol(idx);
				return;
			}
		}
		// No match found - cursor stays in place
	}

	private acceptCompletion(item: AutocompleteItem, prefix: string, submit = false): void {
		if (!this.autocompleteProvider) return;
		this.pushUndoSnapshot();
		this.lastAction = null;
		const { lines, cursorLine, cursorCol } = this.state;
		(this.providerLines ??= new WeakSet()).add(lines);
		const result = this.autocompleteProvider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		this.state.lines = result.lines;
		this.providerLines.add(result.lines);
		this.state.cursorLine = result.cursorLine;
		this.setCursorCol(result.cursorCol);
		this.cancelAutocomplete();
		if (!submit) this.textChanged();
	}

	private handleTabCompletion(): void {
		if (!this.autocompleteProvider) return;
		const { lines, cursorLine, cursorCol } = this.state;
		const before = (lines[cursorLine] ?? "").slice(0, cursorCol).trimStart();
		const command = cursorLine === 0 && before.startsWith("/") && !before.includes(" ");
		this.requestAutocomplete(command ? { force: false } : { force: true, accept: "single" });
	}

	// Edits can reopen a dismissed menu. Cursor movement only refreshes an already open one.
	private updateAutocomplete(char?: string): void {
		if (!this.autocompleteProvider) return;
		if (char === undefined && this.autocompleteMenu && this.matchesAutocompleteSnapshot(this.autocompleteMenu.snapshot)) {
			// A click or movement against the end of the line must not reset the selected row.
			this.cancelAutocompleteRequest();
			return;
		}
		const { lines, cursorLine, cursorCol } = this.state;
		const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
		const force = this.autocompleteMenu?.force ?? false;
		const symbol =
			!force &&
			this.autocompleteTriggerCharacters.some((c) => before.includes(c)) &&
			this.autocompleteTriggerPattern.test(before);
		if (!this.autocompleteMenu) {
			const slash = cursorLine === 0 && before.trimStart().startsWith("/");
			if (char === "/") {
				if (!slash || before.trim() !== "/") return;
			} else if (char !== undefined && this.autocompleteTriggerCharacters.includes(char)) {
				if (!symbol) return;
			} else if (!slash && !symbol) {
				this.cancelAutocompleteRequest();
				return;
			} else if (char !== undefined && !/[a-zA-Z0-9.\-_]/.test(char) && !cjkBreakRegex.test(char)) {
				return;
			}
		}
		this.requestAutocomplete({ force }, symbol);
	}

	private requestAutocomplete(request: AutocompleteRequest, debounce = false): void {
		const { lines, cursorLine, cursorCol } = this.state;
		if (request.force && this.autocompleteProvider?.shouldTriggerFileCompletion) {
			(this.providerLines ??= new WeakSet()).add(lines);
			if (this.autocompleteProvider.shouldTriggerFileCompletion(lines, cursorLine, cursorCol) === false) return;
		}
		this.cancelAutocompleteRequest();
		this.autocompleteRequest = request;
		// Coalesce synchronous input without waiting for cancelled extension requests to settle.
		const start = () => {
			if (this.autocompleteRequest !== request) return;
			if (request.accept && (this.state.cursorLine !== cursorLine || this.state.cursorCol !== cursorCol)) {
				this.cancelAutocompleteRequest();
				return;
			}
			void this.runAutocompleteRequest(request);
		};
		if (debounce) request.timer = setTimeout(start, ATTACHMENT_AUTOCOMPLETE_DEBOUNCE_MS);
		else queueMicrotask(start);
	}

	private setAutocompleteTriggerCharacters(triggerCharacters: string[]): void {
		const next = [...DEFAULT_AUTOCOMPLETE_TRIGGER_CHARACTERS];
		for (const character of triggerCharacters) {
			if (character.length !== 1 || character === "/" || isWhitespaceChar(character) || next.includes(character)) {
				continue;
			}
			next.push(character);
		}
		this.autocompleteTriggerCharacters = next;
		this.autocompleteTriggerPattern = next.length === DEFAULT_AUTOCOMPLETE_TRIGGER_CHARACTERS.length
			? (defaultTriggerPattern ??= buildTriggerPattern(next))
			: buildTriggerPattern(next);
	}

	private matchesAutocompleteSnapshot({ lines, cursorLine, cursorCol }: EditorState): boolean {
		return (
			cursorLine === this.state.cursorLine &&
			cursorCol === this.state.cursorCol &&
			lines.length === this.state.lines.length &&
			lines.every((line, i) => line === this.state.lines[i])
		);
	}

	private async runAutocompleteRequest(request: AutocompleteRequest): Promise<void> {
		if (!this.autocompleteProvider) return;
		request.timer = undefined;
		request.controller = new AbortController();
		const { cursorLine, cursorCol } = this.state;
		// A provider may await I/O across later edits. Never expose the live line array to it.
		const lines = this.getLines();
		let suggestions: AutocompleteSuggestions | null;
		try {
			suggestions = await this.autocompleteProvider.getSuggestions(lines, cursorLine, cursorCol, {
				signal: request.controller.signal,
				force: request.force,
			});
		} catch {
			// A rejected completion (including AbortError) must not disable subsequent requests.
			suggestions = null;
		}
		if (this.autocompleteRequest !== request) return;
		this.autocompleteRequest = undefined;
		const snapshot = { lines, cursorLine, cursorCol };
		if (!this.matchesAutocompleteSnapshot(snapshot)) return;

		if (!suggestions || !Array.isArray(suggestions.items) || !suggestions.items.length) {
			if (!this.autocompleteMenu) return;
			this.cancelAutocomplete();
		} else {
			this.applyAutocompleteSuggestions(suggestions, request, snapshot);
		}
		this.invalidate();
		this.tui.requestRender();
	}

	private applyAutocompleteSuggestions(
		{ prefix, items }: AutocompleteSuggestions,
		request: AutocompleteRequest,
		snapshot: EditorState,
	): void {
		// Exact value wins over the first prefix match, both case-sensitive.
		let best = -1;
		if (prefix) {
			for (let i = 0; i < items.length; i++) {
				const { value } = items[i]!;
				if (value === prefix) {
					best = i;
					break;
				}
				if (best === -1 && value.startsWith(prefix)) best = i;
			}
		}
		if (request.accept === "selected" || (request.accept === "single" && items.length === 1)) {
			this.acceptCompletion(items[Math.max(0, best)]!, prefix);
			return;
		}
		const layout = prefix.startsWith("/") ? SLASH_COMMAND_SELECT_LIST_LAYOUT : undefined;
		const list = new SelectList(items, this.autocompleteMaxVisible, this.theme.selectList, layout);
		list.onSelect = (item) => {
			if (this.matchesAutocompleteSnapshot(snapshot)) this.acceptCompletion(item, prefix);
		};
		if (best > 0) list.setSelectedIndex(best);
		this.autocompleteMenu = { list, prefix, force: request.force, snapshot };
	}

	private cancelAutocompleteRequest(): void {
		const request = this.autocompleteRequest;
		if (!request) return;
		this.autocompleteRequest = undefined;
		if (request.timer !== undefined) clearTimeout(request.timer);
		request.controller?.abort();
	}

	private cancelAutocomplete(): void {
		this.cancelAutocompleteRequest();
		this.autocompleteMenu = undefined;
	}

	public isShowingAutocomplete(): boolean {
		return this.autocompleteMenu !== undefined;
	}
}
