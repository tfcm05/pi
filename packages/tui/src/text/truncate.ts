/** Width-based truncation and column slicing. */
import { AnsiCodeTracker, getActiveOsc8Close } from "./ansi.ts";
import { isPrintableAscii, measureVisibleWidth, scanCells, visibleWidth } from "./width.ts";

// Save the last fitting grapheme's end, not the next one's start: ANSI codes in
// between belong to the omitted text. Keep measuring until overflow is certain.
function measurePrefix(text: string, target: number, limit: number) {
	// One extra printable character proves overflow without reading a long tail.
	const sample = text.length > limit ? text.slice(0, limit + 1) : text;
	if (isPrintableAscii(sample)) {
		const end = Math.min(text.length, Math.floor(target));
		return { end, width: end, measured: sample.length };
	}
	let end = 0;
	let width = 0;
	const measured = scanCells(text, (_start, next, _col, nextCol) => {
		if (nextCol <= target) {
			end = next;
			width = nextCol;
		}
		return nextCol > limit;
	});
	return { end, width, measured };
}

/** Apply the optional background after padding, including the right margin. */
export function applyBackgroundToLine(line: string, width: number, bgFn?: (text: string) => string): string {
	const padded = line + " ".repeat(Math.max(0, width - visibleWidth(line)));
	return bgFn ? bgFn(padded) : padded;
}

/** Both single-line components clip before adding their horizontal margins. */
export function clipFirstLine(text: string, width: number, paddingX: number, bgFn?: (text: string) => string): string {
	const newline = text.indexOf("\n");
	const first = newline < 0 ? text : text.slice(0, newline);
	const content = truncateToWidth(first, Math.max(1, width - 2 * paddingX));
	const margin = " ".repeat(paddingX);
	return applyBackgroundToLine(margin + content + margin, width, bgFn);
}

/**
 * Truncate text to fit within a maximum visible width, adding ellipsis if needed.
 * Optionally pad with spaces to reach exactly maxWidth.
 * Properly handles ANSI escape codes (they don't count toward width).
 *
 * @param text - Text to truncate (may contain ANSI codes)
 * @param maxWidth - Maximum visible width
 * @param ellipsis - Ellipsis string to append when truncating (default: "...")
 * @param pad - If true, pad result with spaces to exactly maxWidth (default: false)
 * @returns Truncated text, optionally padded to exactly maxWidth
 */
export function truncateToWidth(
	text: string,
	maxWidth: number,
	ellipsis: string = "...",
	pad: boolean = false,
): string {
	if (maxWidth <= 0) return "";
	if (!text) return pad ? " ".repeat(maxWidth) : "";

	let ellipsisWidth = visibleWidth(ellipsis);
	let prefix = "";
	let prefixWidth = 0;
	if (ellipsisWidth >= maxWidth) {
		const textWidth = measureVisibleWidth(text, maxWidth);
		if (textWidth <= maxWidth) return pad ? text + " ".repeat(maxWidth - textWidth) : text;
		const clipped = measurePrefix(ellipsis, maxWidth, maxWidth);
		if (!clipped.width) return pad ? " ".repeat(maxWidth) : "";
		ellipsis = ellipsis.slice(0, clipped.end);
		ellipsisWidth = clipped.width;
	} else {
		const fit = measurePrefix(text, maxWidth - ellipsisWidth, maxWidth);
		if (fit.measured <= maxWidth) return pad ? text + " ".repeat(maxWidth - fit.measured) : text;
		prefix = text.slice(0, fit.end);
		prefixWidth = fit.width;
	}

	const result = prefix + getActiveOsc8Close(prefix) + "\x1b[0m" + (ellipsis ? `${ellipsis}\x1b[0m` : "");
	return pad ? result + " ".repeat(Math.max(0, maxWidth - prefixWidth - ellipsisWidth)) : result;
}

/**
 * Extract a range of visible columns from a line. Handles ANSI codes and wide chars.
 * @param strict - If true, exclude wide chars at boundary that would extend past the range
 */
export function sliceByColumn(line: string, startCol: number, length: number, strict = false): string {
	return sliceWithWidth(line, startCol, length, strict).text;
}

/** Like sliceByColumn but also returns the actual visible width of the result. */
export function sliceWithWidth(
	line: string,
	startCol: number,
	length: number,
	strict = false,
): { text: string; width: number } {
	if (length <= 0) return { text: "", width: 0 };
	const endCol = startCol + length;
	if (isPrintableAscii(line)) {
		const from = Math.max(0, Math.ceil(startCol));
		const text = line.slice(from, Math.max(from, strict ? Math.floor(endCol) : Math.ceil(endCol)));
		return { text, width: text.length };
	}

	let prefix = "";
	let from = -1;
	let to = 0;
	let width = 0;
	scanCells(
		line,
		(start, end, col, next) => {
			if (col >= startCol && col < endCol && (!strict || next <= endCol)) {
				if (from < 0) from = start;
				to = end;
				width += next - col;
			}
			return next >= endCol;
		},
		(start, end, col) => {
			if (col < startCol) {
				// APC cursor markers are positional, not persistent style.
				if (line[start + 1] !== "_") prefix += line.slice(start, end);
			} else if (col < endCol) {
				if (from < 0) from = start;
				to = end;
			}
		},
	);
	return { text: from < 0 ? "" : prefix + line.slice(from, to), width };
}

// Pooled tracker instance for extractSegments (avoids allocation per call)
const pooledStyleTracker = new AnsiCodeTracker();

/**
 * Extract "before" and "after" segments from a line in a single pass.
 * Used for overlay compositing where we need content before and after the overlay region.
 * Preserves styling from before the overlay that should affect content after it.
 */
export function extractSegments(
	line: string,
	beforeEnd: number,
	afterStart: number,
	afterLen: number,
	strictAfter = false,
): { before: string; beforeWidth: number; after: string; afterWidth: number } {
	const afterEnd = afterStart + afterLen;
	const limit = afterLen <= 0 ? beforeEnd : afterEnd;
	let beforeTo = 0;
	let beforeWidth = 0;
	let afterFrom = -1;
	let afterTo = 0;
	let afterWidth = 0;
	let prefix = "";
	pooledStyleTracker.clear();
	scanCells(
		line,
		(start, end, col, next) => {
			if (col < beforeEnd && next <= beforeEnd) {
				beforeTo = end;
				beforeWidth = next;
			} else if (col >= afterStart && col < afterEnd && (!strictAfter || next <= afterEnd)) {
				if (afterFrom < 0) {
					prefix += pooledStyleTracker.getActiveCodes();
					afterFrom = start;
				}
				afterTo = end;
				afterWidth += next - col;
			}
			return next >= limit;
		},
		(start, end, col) => {
			if (afterFrom >= 0) {
				afterTo = end;
				return;
			}
			// Restore inherited styles once, but keep positional APC markers at the boundary.
			const code = line.slice(start, end);
			pooledStyleTracker.process(code);
			if (col >= beforeEnd && col >= afterStart && col < afterEnd && code.startsWith("\x1b_")) prefix += code;
		},
	);
	const after = afterFrom < 0 ? prefix : prefix + line.slice(afterFrom, afterTo);
	return { before: line.slice(0, beforeTo), beforeWidth, after, afterWidth };
}
