/** Soft wrapping of ANSI-styled text. */
import { AnsiCodeTracker, ansiCodeLength, extractAnsiCode, extractAnsiCodes, updateTrackerFromText } from "./ansi.ts";
import {
	cjkBreakRegex,
	getGraphemeSegmenter,
	graphemeSegments,
	graphemeWidth,
	isPrintableAscii,
	isSpaceGrapheme,
	visibleWidth,
} from "./width.ts";

// Same character set as String.prototype.trim()
const WHITESPACE_REGEX = /\s/;

/**
 * Whether a token's visible text is only whitespace. Codes closing a styled word attach to the following space,
 * e.g. "\x1b[22m ", so they are skipped. Stops at the first visible non-whitespace text without allocating a
 * stripped copy, because styled words reach this check on every wrap.
 */
function isWhitespaceToken(token: string): boolean {
	let i = 0;
	while (i < token.length) {
		const code = token.charCodeAt(i);
		if (code === 0x1b) {
			const length = ansiCodeLength(token, i);
			if (length === 0) return false; // A lone ESC is visible text
			i += length;
		} else if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) {
			i++;
		} else if (code < 0x80 || !WHITESPACE_REGEX.test(token[i]!)) {
			return false;
		} else {
			i++;
		}
	}
	return true;
}

interface TokenizedLine {
	tokens: string[];
	/** Visible width of each token, parallel to `tokens`. */
	widths: number[];
	/** True when a token is whitespace-only, equivalent to `token.trim() === ""`. */
	spaces: boolean[];
	/** True when a tab was seen, in which case the cached widths are not trustworthy. */
	hasTab: boolean;
}

/**
 * Split text into words while keeping ANSI codes attached, and report each token's visible width.
 *
 * Computing the width while segmenting avoids a second grapheme pass (plus an LRU lookup) per token
 * in `wrapSingleLine`, which is the hottest path when wrapping CJK-heavy markdown.
 */
function splitIntoTokensWithAnsi(text: string): TokenizedLine {
	const tokens: string[] = [];
	const widths: number[] = [];
	const spaces: boolean[] = [];
	let current = "";
	let currentWidth = 0;
	let currentAllSpace = true;
	// `token.trim() === ""` treats escape codes as content, so a token carrying ANSI is never whitespace.
	let currentHasAnsi = false;
	let pendingAnsi = ""; // ANSI codes waiting to be attached to next visible content
	let currentKind: "space" | "word" | null = null;
	let hasTab = false;
	let i = 0;

	const flushCurrent = (): void => {
		if (!current) {
			return;
		}
		tokens.push(current);
		widths.push(currentWidth);
		spaces.push(currentAllSpace && !currentHasAnsi);
		current = "";
		currentWidth = 0;
		currentKind = null;
		currentAllSpace = true;
		currentHasAnsi = false;
	};

	while (i < text.length) {
		const ansiResult = extractAnsiCode(text, i);
		if (ansiResult) {
			// Hold ANSI codes separately - they'll be attached to the next visible char
			pendingAnsi += ansiResult.code;
			i += ansiResult.length;
			continue;
		}

		// Visible text runs up to the next escape sequence.
		let end = text.indexOf("\x1b", i + 1);
		while (end !== -1 && ansiCodeLength(text, end) === 0) {
			end = text.indexOf("\x1b", end + 1);
		}
		if (end === -1) end = text.length;

		const chunk = text.slice(i, end);
		if (chunk.includes("\t")) hasTab = true;
		// Printable ASCII characters are single graphemes, so skip the segmenter for them.
		const ascii = isPrintableAscii(chunk);
		for (const segment of ascii ? chunk : graphemeSegments(chunk)) {
			// `kind` matches the historical tokenizer exactly: only U+0020 separates a token.
			const segmentIsSpace = segment === " ";
			const segmentIsTrimSpace = isSpaceGrapheme(segment);
			const segmentWidth = ascii ? 1 : graphemeWidth(segment);
			if (!ascii && !segmentIsSpace && cjkBreakRegex.test(segment)) {
				flushCurrent();
				const hadAnsi = pendingAnsi !== "";
				const token = pendingAnsi + segment;
				pendingAnsi = "";
				tokens.push(token);
				widths.push(segmentWidth);
				spaces.push(!hadAnsi && segmentIsTrimSpace);
				continue;
			}

			const segmentKind = segmentIsSpace ? "space" : "word";
			if (current && currentKind !== segmentKind) {
				flushCurrent();
			}

			// Attach any pending ANSI codes to this visible character
			if (pendingAnsi) {
				current += pendingAnsi;
				pendingAnsi = "";
				currentHasAnsi = true;
			}

			currentKind = segmentKind;
			current += segment;
			currentWidth += segmentWidth;
			if (currentAllSpace && !segmentIsTrimSpace) currentAllSpace = false;
		}

		i = end;
	}

	// Handle any remaining pending ANSI codes (attach to last token)
	if (pendingAnsi) {
		if (current) {
			current += pendingAnsi;
		} else if (tokens.length > 0) {
			tokens[tokens.length - 1] += pendingAnsi;
		} else {
			current = pendingAnsi;
		}
	}

	if (current) {
		tokens.push(current);
		widths.push(currentWidth);
		spaces.push(currentAllSpace && !currentHasAnsi);
	}

	return { tokens, widths, spaces, hasTab };
}

/**
 * Wrap text with ANSI codes preserved.
 *
 * ONLY does word wrapping - NO padding, NO background colors.
 * Returns lines where each line is <= width visible chars.
 * Active ANSI codes are preserved across line breaks.
 *
 * @param text - Text to wrap (may contain ANSI codes and newlines)
 * @param width - Maximum visible width per line
 * @returns Array of wrapped lines (NOT padded to width)
 */
/**
 * Flatten cached lines. V8 keeps a string built by concatenation as a tree of its parts until something reads it
 * whole, and a cached line kept as such a tree retains several times its own size. Converting a string to a number
 * reads it whole, so V8 flattens it in place; the strings' values do not change.
 */
export function flattenLines(lines: readonly string[]): void {
	for (const line of lines) Number(line);
}

export function wrapTextWithAnsi(text: string, width: number): string[] {
	if (!text) {
		return [""];
	}

	// Handle newlines by processing each line separately
	// Track ANSI state across lines so styles carry over after literal newlines
	const inputLines = text.split(/\r\n|\r|\n/);
	const result: string[] = [];
	const tracker = new AnsiCodeTracker();

	for (const inputLine of inputLines) {
		// Prepend active ANSI codes from previous lines (except for first line)
		const prefix = result.length > 0 ? tracker.getActiveCodes() : "";
		const wrappedLines = wrapSingleLine(prefix + inputLine, width);
		for (const wrappedLine of wrappedLines) {
			result.push(wrappedLine);
		}
		// Update tracker with codes from this line for next iteration
		updateTrackerFromText(inputLine, tracker);
	}

	return result.length > 0 ? result : [""];
}

/**
 * Accumulates wrapped lines plus their visible widths.
 */
interface WrapOutput {
	lines: string[];
	widths: number[];
}

/**
 * Push a finished line together with the width accumulated while wrapping it.
 *
 * Lines are pushed untrimmed; `wrapSingleLineInto` trims the whole batch at the end, which keeps the
 * historical behaviour (a trailing underline reset must not block the trim).
 */
function pushWrapped(out: WrapOutput, line: string, knownWidth: number): void {
	out.lines.push(line);
	out.widths.push(knownWidth);
}

function wrapSingleLineInto(line: string, width: number, out: WrapOutput): void {
	if (!line) {
		out.lines.push("");
		out.widths.push(0);
		return;
	}

	// Cheap early return for lines that already fit. This pre-scan is also load-bearing for speed:
	// without it every fitting ASCII line would pay for a full tokenization pass.
	const lineWidth = visibleWidth(line);
	if (lineWidth <= width) {
		out.lines.push(line);
		out.widths.push(lineWidth);
		return;
	}

	const before = out.lines.length;
	const tracker = new AnsiCodeTracker();
	const { tokens, widths, spaces, hasTab } = splitIntoTokensWithAnsi(line);

	let currentLine = "";
	let currentVisibleLength = 0;
	let currentWidth = 0;

	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		// Widths come straight from segmentation; tabs expand during normalization, so fall back.
		const tokenVisibleLength = hasTab ? visibleWidth(token) : widths[index]!;
		const isWhitespace = spaces[index]! || isWhitespaceToken(token);

		// Token itself is too long - break it character by character
		if (tokenVisibleLength > width && !isWhitespace) {
			if (currentLine) {
				// Trim before adding the reset, which would otherwise block the final trimEnd()
				currentLine = currentLine.trimEnd();
				// Add specific reset for underline only (preserves background)
				const lineEndReset = tracker.getLineEndReset();
				if (lineEndReset) {
					currentLine += lineEndReset;
				}
				pushWrapped(out, currentLine, currentWidth);
				currentLine = "";
				currentVisibleLength = 0;
				currentWidth = 0;
			}

			// Break long token - breakLongWord handles its own resets
			const broken = breakLongWord(token, width, tracker);
			for (let i = 0; i < broken.length - 1; i++) {
				const part = broken[i]!;
				out.lines.push(part);
				out.widths.push(visibleWidth(part));
			}
			currentLine = broken[broken.length - 1]!;
			currentVisibleLength = visibleWidth(currentLine);
			currentWidth = currentVisibleLength;
			continue;
		}

		// Check if adding this token would exceed width
		const totalNeeded = currentVisibleLength + tokenVisibleLength;

		if (totalNeeded > width && currentVisibleLength > 0) {
			// Trim trailing whitespace, then add the underline reset (not a full reset, to preserve
			// background). The final trim pass will not strip past the reset, so track the true width.
			let lineToWrap = currentLine.trimEnd();
			if (isWhitespace) {
				// The dropped space may carry codes (e.g. closing a styled word). Keep them on the wrapped line so
				// the style ends there and is not re-opened on the next line.
				lineToWrap += extractAnsiCodes(token);
				updateTrackerFromText(token, tracker);
			}
			const lineEndReset = tracker.getLineEndReset();
			if (lineEndReset) {
				lineToWrap += lineEndReset;
			}
			pushWrapped(out, lineToWrap, currentWidth);
			if (isWhitespace) {
				// Don't start new line with whitespace
				currentLine = tracker.getActiveCodes();
				currentVisibleLength = 0;
				currentWidth = 0;
				continue;
			}
			currentLine = tracker.getActiveCodes() + token;
			currentVisibleLength = tokenVisibleLength;
			currentWidth = tokenVisibleLength;
		} else if (isWhitespace && totalNeeded > width && token.includes("\x1b")) {
			// Whitespace wider than an empty line. Plain spaces are removed by the final trimEnd(), but codes after
			// them (e.g. a trailing reset) would block that and leave the line wider than width. Keep only the codes.
			currentLine += extractAnsiCodes(token);
		} else {
			// Add to current line
			currentLine += token;
			currentVisibleLength += tokenVisibleLength;
			currentWidth += tokenVisibleLength;
		}

		updateTrackerFromText(token, tracker);
	}

	if (currentLine) {
		// No reset at end of final line - let caller handle it
		pushWrapped(out, currentLine, currentWidth);
	}

	// Trailing whitespace can cause lines to exceed the requested width; the batch is trimmed here
	// (rather than at push time) so a trailing reset code cannot hide the spaces behind it.
	for (let index = before; index < out.lines.length; index++) {
		const raw = out.lines[index]!;
		const trimmed = raw.trimEnd();
		if (trimmed !== raw) {
			out.lines[index] = trimmed;
			// Drop only what was actually removed, so the width stays exact without a rescan. Tabs and
			// Unicode spaces are wider (or narrower) than one column per code unit, so rescan those.
			const dropped = raw.slice(trimmed.length);
			out.widths[index] =
				dropped.length > 0 && /^ +$/.test(dropped)
					? Math.max(0, out.widths[index]! - dropped.length)
					: visibleWidth(trimmed);
		}
	}
}

function wrapSingleLine(line: string, width: number): string[] {
	const out: WrapOutput = { lines: [], widths: [] };
	wrapSingleLineInto(line, width, out);
	return out.lines;
}

/**
 * Like {@link wrapTextWithAnsi}, but also reports each wrapped line's visible width.
 *
 * Callers that pad every line to a common width (notably `Markdown.render`) would otherwise run an
 * extra full `visibleWidth()` scan per line, which is one of the largest costs in markdown rendering.
 */
export function wrapTextWithWidths(text: string, width: number): WrapOutput {
	if (!text) {
		return { lines: [""], widths: [0] };
	}

	// Handle newlines by processing each line separately
	// Track ANSI state across lines so styles carry over after literal newlines
	const inputLines = text.split(/\r\n|\r|\n/);
	const out: WrapOutput = { lines: [], widths: [] };
	const tracker = new AnsiCodeTracker();

	for (const inputLine of inputLines) {
		// Prepend active ANSI codes from previous lines (except for first line)
		const prefix = out.lines.length > 0 ? tracker.getActiveCodes() : "";
		wrapSingleLineInto(prefix + inputLine, width, out);
		// Update tracker with codes from this line for next iteration
		updateTrackerFromText(inputLine, tracker);
	}

	return out.lines.length > 0 ? out : { lines: [""], widths: [0] };
}

function breakLongWord(word: string, width: number, tracker: AnsiCodeTracker): string[] {
	const lines: string[] = [];
	let currentLine = tracker.getActiveCodes();
	let currentWidth = 0;

	// First, separate ANSI codes from visible content
	// We need to handle ANSI codes specially since they're not graphemes
	let i = 0;
	const segments: Array<{ type: "ansi" | "grapheme"; value: string }> = [];

	while (i < word.length) {
		const ansiResult = extractAnsiCode(word, i);
		if (ansiResult) {
			segments.push({ type: "ansi", value: ansiResult.code });
			i += ansiResult.length;
		} else {
			// Find the next ANSI code or end of string
			let end = i;
			while (end < word.length) {
				const nextAnsi = extractAnsiCode(word, end);
				if (nextAnsi) break;
				end++;
			}
			// Segment this non-ANSI portion into graphemes
			const textPortion = word.slice(i, end);
			for (const seg of getGraphemeSegmenter().segment(textPortion)) {
				segments.push({ type: "grapheme", value: seg.segment });
			}
			i = end;
		}
	}

	// Now process segments
	for (const seg of segments) {
		if (seg.type === "ansi") {
			currentLine += seg.value;
			tracker.process(seg.value);
			continue;
		}

		const grapheme = seg.value;
		// Skip empty graphemes to avoid issues with string-width calculation
		if (!grapheme) continue;

		const graphemeWidth = visibleWidth(grapheme);

		if (currentWidth + graphemeWidth > width) {
			// Add specific reset for underline only (preserves background)
			const lineEndReset = tracker.getLineEndReset();
			if (lineEndReset) {
				currentLine += lineEndReset;
			}
			lines.push(currentLine);
			currentLine = tracker.getActiveCodes();
			currentWidth = 0;
		}

		currentLine += grapheme;
		currentWidth += graphemeWidth;
	}

	if (currentLine) {
		// No reset at end of final segment - caller handles continuation
		lines.push(currentLine);
	}

	return lines.length > 0 ? lines : [""];
}
