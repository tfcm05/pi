/** Soft wrapping of ANSI-styled text. */
import { AnsiCodeTracker, scanAnsi, stripTerminalSequences, updateTrackerFromText } from "./ansi.ts";
import {
	cjkBreakRegex,
	detachText,
	graphemeSegments,
	graphemeWidth,
	isPrintableAscii,
	measureVisibleWidth,
	scanCells,
	visibleWidth,
} from "./width.ts";

/** Emit words, runs of ordinary spaces and individual CJK graphemes directly to
 * the wrapper. Between tokens ANSI belongs to the next one, except at line end.
 */
function forEachToken(
	text: string,
	visit: (token: string, width: number, whitespace: boolean, stableStart: number) => void,
): void {
	type Kind = "space" | "word" | "cjk";
	let kind: Kind | undefined;
	let tokenStart = 0;
	let lastEnd = 0;
	let width = 0;
	let whitespace = true;
	const append = (next: Kind, end: number, cells: number, space: boolean): void => {
		if (kind && (next !== kind || kind === "cjk")) {
			// An append can extend the last grapheme, changing a space into part of a word.
			// Require a stable following grapheme, even with a trailing high surrogate.
			visit(text.slice(tokenStart, lastEnd), width, whitespace, end + 1 < text.length ? tokenStart : -1);
			tokenStart = lastEnd;
			width = 0;
			whitespace = true;
		}
		kind = next;
		lastEnd = end;
		width += cells;
		whitespace &&= space;
	};

	scanAnsi(text, undefined, (start, end) => {
		const run = text.slice(start, end);
		if (isPrintableAscii(run)) {
			// Process whole words even in syntax-highlighted ASCII lines.
			while (start < end) {
				const space = text[start] === " ";
				let next = start + 1;
				while (next < end && (text[next] === " ") === space) next++;
				append(space ? "space" : "word", next, next - start, space);
				start = next;
			}
			return;
		}
		for (const segment of graphemeSegments(run)) {
			// Only U+0020 separates words; other whitespace still trims at a wrap.
			const next = segment === " " ? "space" : cjkBreakRegex.test(segment) ? "cjk" : "word";
			start += segment.length;
			append(next, start, graphemeWidth(segment), !/\S/.test(segment));
		}
	});
	visit(text.slice(tokenStart), width, whitespace, -1);
}

/**
 * Flatten cached lines. V8 keeps a string built by concatenation as a tree of its parts until something reads it
 * whole, and a cached line kept as such a tree retains several times its own size. Converting a string to a number
 * reads it whole, so V8 flattens it in place; the strings' values do not change.
 */
export function flattenLines(lines: readonly string[]): void {
	for (const line of lines) Number(line);
}

/** Wrap ANSI-styled text without padding, carrying active codes over line breaks. */
export function wrapTextWithAnsi(text: string, width: number): string[] {
	return wrapTextWithWidths(text, width).lines;
}

/**
 * Accumulates wrapped lines plus their visible widths.
 */
interface WrapOutput {
	lines: string[];
	widths: number[];
}

export interface CachedWrap extends WrapOutput {
	text: string;
	width: number;
	/** Stable prefix: resume at this UTF-16 offset after retaining this many rows. */
	offset: number;
	rows: number;
}

/** Trim before appending zero-width style resets, and only count the cells we keep. */
function pushWrapped(out: WrapOutput, line: string, knownWidth: number, suffix = ""): void {
	const trimmed = line.trimEnd();
	if (trimmed.length !== line.length) {
		const dropped = line.slice(trimmed.length);
		// Tabs and Unicode whitespace need not be one cell per code unit.
		knownWidth = /^ +$/.test(dropped) ? Math.max(0, knownWidth - dropped.length) : visibleWidth(trimmed);
	}
	out.lines.push(trimmed + suffix);
	out.widths.push(knownWidth);
}

function wrapSingleLineInto(line: string, width: number, out: WrapOutput | CachedWrap): void {
	const cache = "offset" in out ? out : undefined;
	const offset = cache?.offset ?? 0;
	// A resumed soft row must still trim its trailing spaces, even if the tail now fits.
	if (!offset || cache?.text[offset - 1] === "\n") {
		const lineWidth = measureVisibleWidth(line, width);
		if (!line || lineWidth <= width) {
			out.lines.push(line);
			out.widths.push(lineWidth);
			return;
		}
	}

	const tracker = new AnsiCodeTracker();
	const hasTab = line.includes("\t") && stripTerminalSequences(line).includes("\t");
	let currentLine = "";
	let currentWidth = 0;

	forEachToken(line, (token, measured, isWhitespace, stableStart) => {
		// Preserve normalization across grapheme boundaries when tabs expand.
		const tokenVisibleLength = hasTab ? visibleWidth(token) : measured;

		// Token itself is too long - break it character by character
		if (tokenVisibleLength > width && !isWhitespace) {
			if (currentLine) pushWrapped(out, currentLine, currentWidth, tracker.getLineEndReset());

			currentLine = breakLongWord(token, width, tracker, out);
			currentWidth = visibleWidth(currentLine);
			return;
		}

		const overflow = currentWidth + tokenVisibleLength > width;
		if (overflow && currentWidth > 0) {
			// Dropped whitespace may carry codes closing a styled word.
			const codes = isWhitespace ? updateTrackerFromText(token, tracker, true) : "";
			pushWrapped(out, currentLine, currentWidth, codes + tracker.getLineEndReset());
			currentLine = tracker.getActiveCodes();
			currentWidth = 0;
			// Resume at a whole token, skipping only whitespace dropped at this break.
			if (cache && stableStart >= 0) {
				cache.offset = offset + stableStart + (isWhitespace ? token.length : 0);
				cache.rows = out.lines.length;
			}
			if (isWhitespace) return;
		} else if (isWhitespace && overflow && token.includes("\x1b")) {
			// A trailing reset would prevent trimEnd from removing overwide whitespace.
			currentLine += updateTrackerFromText(token, tracker, true);
			return;
		}

		currentLine += token;
		currentWidth += tokenVisibleLength;
		if (token.includes("\x1b")) updateTrackerFromText(token, tracker);
	});

	if (currentLine) pushWrapped(out, currentLine, currentWidth);
}

/** Checkpoint plain, growing paragraphs only. Escapes and tabs carry extra layout state. */
export function wrapCachedText(text: string, width: number, sourceLength: number, previous?: CachedWrap): CachedWrap {
	text = detachText(text, sourceLength);
	if (previous?.width !== width || !text.startsWith(previous.text) || /[\x1b\t\r]/.test(text)) {
		const { lines, widths } = wrapTextWithWidths(text, width);
		return { text, width, offset: 0, rows: 0, lines, widths };
	}
	const { offset, rows } = previous;
	const out: CachedWrap = {
		text,
		width,
		offset,
		rows,
		lines: previous.lines.slice(0, rows),
		widths: previous.widths.slice(0, rows),
	};
	let start = offset;
	for (let end = text.indexOf("\n", start); end >= 0; end = text.indexOf("\n", start)) {
		wrapSingleLineInto(text.slice(start, end), width, out);
		start = end + 1;
		out.offset = start;
		out.rows = out.lines.length;
	}
	wrapSingleLineInto(text.slice(start), width, out);
	// A retained slice per row would pin a different full message per frame.
	for (let i = rows; i < out.rows; i++) out.lines[i] = detachText(out.lines[i]);
	return out;
}

/**
 * Like {@link wrapTextWithAnsi}, but also reports each wrapped line's visible width.
 *
 * Callers that pad every line to a common width (notably `Markdown.render`) would otherwise run an
 * extra full `visibleWidth()` scan per line, which is one of the largest costs in markdown rendering.
 */
export function wrapTextWithWidths(text: string, width: number): WrapOutput {
	const out: WrapOutput = { lines: [], widths: [] };
	if (!/[\r\n]/.test(text)) {
		wrapSingleLineInto(text, width, out);
		return out;
	}

	const inputLines = text.split(/\r\n|\r|\n/);
	const tracker = new AnsiCodeTracker();
	for (let i = 0; i < inputLines.length; i++) {
		const line = inputLines[i];
		wrapSingleLineInto(i === 0 ? line : tracker.getActiveCodes() + line, width, out);
		if (i + 1 < inputLines.length) updateTrackerFromText(line, tracker);
	}
	return out;
}

/** Emit complete fragments as we go; the last fragment can still fit more words. */
function breakLongWord(word: string, width: number, tracker: AnsiCodeTracker, out: WrapOutput): string {
	let prefix = tracker.getActiveCodes();
	let from = 0;
	if (width > 0 && Number.isInteger(width) && isPrintableAscii(word)) {
		const reset = tracker.getLineEndReset();
		while (from + width < word.length) {
			out.lines.push(prefix + word.slice(from, from + width) + reset);
			out.widths.push(width);
			from += width;
		}
		return prefix + word.slice(from);
	}

	let startCol = 0;
	scanCells(
		word,
		(start, _end, col, next) => {
			if (next - startCol > width) {
				const part = (prefix + word.slice(from, start) + tracker.getLineEndReset()).trimEnd();
				out.lines.push(part);
				out.widths.push(visibleWidth(part));
				prefix = tracker.getActiveCodes();
				from = start;
				startCol = col;
			}
			return false;
		},
		(start, end) => tracker.process(word.slice(start, end)),
	);
	return prefix + word.slice(from);
}
