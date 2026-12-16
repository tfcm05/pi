/** Grapheme segmentation, display width, and character classification. */
import { eastAsianWidth } from "get-east-asian-width";
import { AnsiCodeTracker, asciiVisibleWidth, scanAnsi, stripTerminalSequences, updateTrackerFromText } from "./ansi.ts";

// The first segmenter initializes ICU. Keep it off the CLI and printable ASCII paths.
let graphemeSegmenter: Intl.Segmenter | undefined;
let wordSegmenter: Intl.Segmenter | undefined;

export function getGraphemeSegmenter(): Intl.Segmenter {
	return graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
}

export function getWordSegmenter(): Intl.Segmenter {
	return wordSegmenter ??= new Intl.Segmenter(undefined, { granularity: "word" });
}

/**
 * Check if a grapheme cluster (after segmentation) could possibly be an RGI emoji.
 * This is a fast heuristic to avoid the expensive rgiEmojiRegex test.
 * The tested Unicode blocks are deliberately broad to account for future
 * Unicode additions.
 */
function couldBeEmoji(segment: string): boolean {
	const cp = segment.codePointAt(0)!;
	return (
		(cp >= 0x1f000 && cp <= 0x1fbff) || // Emoji and Pictograph
		(cp >= 0x2300 && cp <= 0x23ff) || // Misc technical
		(cp >= 0x2600 && cp <= 0x27bf) || // Misc symbols, dingbats
		(cp >= 0x2b50 && cp <= 0x2b55) || // Specific stars/circles
		segment.includes("\uFE0F") || // Contains VS16 (emoji presentation selector)
		segment.length > 2 // Multi-codepoint sequences (ZWJ, skin tones, etc.)
	);
}

// Regexes for character classification (same as string-width library)
const zeroWidthRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Mark}|\p{Surrogate})+$/v;

const leadingNonPrintingRegex = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+/v;

const nonPrintingCharRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Format}|\p{Mark}|\p{Surrogate})$/v;

const markCharRegex = /^\p{Mark}$/v;

// Marks that terminals allocate cells for when attached to a base character.
// This includes Unicode spacing marks and non-spacing exceptions in legacy wcwidth tables.
const terminalSpacingMarkRegex =
	/^(?:[\p{Spacing_Mark}--[\u1734\u302E\u302F]]|[\u065F\u0F7F\u102B\u102C\u1031\u1033-\u1035\u1038\u103A-\u103E])+$/v;

let basicEmojiRegex: RegExp | undefined;
let rgiEmojiRegex: RegExp | undefined;

// Two generations avoid scanning past deleted Map entries on every miss. Limit
// key length as well as count so streaming prefixes can't fill the cache with long lines.
const WIDTH_CACHE_SIZE = 4096;
const WIDTH_CACHE_CHARS = 256 * 1024;
let widthCache = new Map<string, number>();
let previousWidths = new Map<string, number>();
let cachedChars = 0;

export const cjkBreakRegex =
	/[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;

// CJK letters remain part of words and paths; only punctuation can separate prose from completions.
export const cjkPunctuationRegex = new RegExp(
	`(?:(?=\\p{Punctuation})${cjkBreakRegex.source}|[，．：；！？（）［］｛｝“”‘’…—])`,
	"u",
);

export const autocompleteSeparatorRegex = new RegExp(`(?:\\s|${cjkPunctuationRegex.source})`, "u");

export const autocompleteBoundaryRegex = new RegExp(`(?:^|${autocompleteSeparatorRegex.source})`, "u");

export function isPrintableAscii(str: string): boolean {
	return !/[^\x20-\x7e]/.test(str);
}

// In these ranges each code unit is an independent grapheme, even when mixed with
// the others. Check the whole run: a single mark, joiner or selector requires ICU.
const needsSegmentation = /[^\t\x20-\x7e\u00b7\u00c0-\u02ff\u2022\u2026\u2190-\u2193\u2500-\u259f\u3000-\u3029\u3041-\u3096\u30a0-\u30ff\u3400-\u9fff\uac00-\ud7a3\uff01-\uff60]/;

export function graphemeSegments(text: string): Iterable<string> {
	return needsSegmentation.test(text) ? segmentClusters(text) : text;
}

function* segmentClusters(text: string): Generator<string> {
	for (const { segment } of getGraphemeSegmenter().segment(text)) yield segment;
}

/**
 * Calculate the terminal width of a single grapheme cluster.
 * Based on code from the string-width library, but includes a possible-emoji
 * check to avoid running the RGI_Emoji regex unnecessarily.
 *
 * string-width (https://github.com/sindresorhus/string-width),
 * Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com),
 * used under the MIT license:
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction, including
 * without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the
 * following conditions: The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
 * KIND, EXPRESS OR IMPLIED.
 */
export function graphemeWidth(segment: string): number {
	if (segment.length === 1) {
		const code = segment.charCodeAt(0);
		if (code >= 0x20 && code <= 0x7e) return 1;
		if (code === 0x09) return 3;
		if (!needsSegmentation.test(segment)) return eastAsianWidth(code);
	}

	// Some marks occupy cells even without a base character.
	if (terminalSpacingMarkRegex.test(segment)) {
		return [...segment].length;
	}

	// Zero-width clusters
	if (zeroWidthRegex.test(segment)) {
		return 0;
	}

	// V8 expands the full RGI set into thousands of strings. Flags, keycaps, modifiers,
	// tags and ZWJ sequences all take at least three UTF-16 units; shorter matches are Basic_Emoji.
	if (couldBeEmoji(segment)) {
		const emoji = segment.length <= 2
			? (basicEmojiRegex ??= /^\p{Basic_Emoji}$/v)
			: (rgiEmojiRegex ??= /^\p{RGI_Emoji}$/v);
		if (emoji.test(segment)) return 2;
	}

	// Get base visible codepoint
	const base = segment.replace(leadingNonPrintingRegex, "");
	const cp = base.codePointAt(0);
	if (cp === undefined) {
		return 0;
	}

	// Regional indicator symbols (U+1F1E6..U+1F1FF) are often rendered as
	// full-width emoji in terminals, even when isolated during streaming.
	// Keep width conservative (2) to avoid terminal auto-wrap drift artifacts.
	if (cp >= 0x1f1e6 && cp <= 0x1f1ff) {
		return 2;
	}

	let width = eastAsianWidth(cp);

	// Intl.Segmenter can group multiple terminal-spacing code points into one
	// grapheme. Count trailing visible code points that terminals may allocate
	// cells for: Indic consonants after marks, halfwidth/fullwidth forms, and
	// Thai/Lao AM vowels.
	let followsMark = false;
	for (const char of base.slice(cp > 0xffff ? 2 : 1)) {
		if (terminalSpacingMarkRegex.test(char)) {
			width += 1;
			followsMark = false;
		} else if (markCharRegex.test(char)) {
			followsMark = true;
		} else if (!nonPrintingCharRegex.test(char)) {
			const c = char.codePointAt(0)!;
			if (followsMark || (c >= 0xff00 && c <= 0xffef)) {
				// halfwidth + fullwidth forms
				width += eastAsianWidth(c);
			} else if (c === 0x0e33 || c === 0x0eb3) {
				width += 1;
			}
			followsMark = false;
		}
	}

	return width;
}

/**
 * Calculate the visible width of a string in terminal columns.
 */
export function visibleWidth(str: string): number {
	return measureVisibleWidth(str, Infinity);
}

/** V8 slices starting at 13 code units can keep a whole earlier streaming frame alive.
 * Copy small cache entries as UTF-16 to preserve even a trailing unpaired surrogate. */
export function detachText(text: string, sourceLength = Infinity): string {
	if (text.length < 13 || text.length * 2 >= sourceLength) return text;
	return Buffer.from(text, "utf16le").toString("utf16le");
}

/** A fit check may stop at the first overflow. Never cache that partial width. */
export function measureVisibleWidth(str: string, limit: number): number {
	if (str.length > limit && isPrintableAscii(str.slice(0, limit + 1))) return limit + 1;
	const asciiWidth = asciiVisibleWidth(str);
	if (asciiWidth !== -1) return asciiWidth;
	const cached = widthCache.get(str) ?? previousWidths.get(str);
	if (cached !== undefined) return cached;

	// Strip before segmentation: styling may occur inside a grapheme. Tabs expand
	// here (but not during slicing) so the last space can combine with a mark.
	const clean = stripTerminalSequences(str).replace(/\t/g, "   ");
	let width = 0;
	for (const segment of graphemeSegments(clean)) {
		width += graphemeWidth(segment);
		if (width > limit) return width;
	}

	if (str.length > WIDTH_CACHE_CHARS) return width;
	if (widthCache.size >= WIDTH_CACHE_SIZE || cachedChars + str.length > WIDTH_CACHE_CHARS) {
		previousWidths = widthCache;
		widthCache = new Map();
		cachedChars = 0;
	}
	widthCache.set(detachText(str), width);
	cachedChars += str.length;
	return width;
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]+/g;

/** Replace each run of C0 and C1 control characters (ESC, BEL, newlines, ...) with one space. */
export function replaceControlCharacters(str: string): string {
	return str.replace(CONTROL_CHARACTERS, " ");
}

interface GraphemeCellRange {
	start: number;
	end: number;
}

/** Visit visible graphemes by source offsets and terminal columns, stopping when
 * visit returns true. Escapes are indivisible, zero-column spans, not graphemes.
 * Returns the column after the last visited grapheme, including an overflow cell.
 */
export function scanCells(
	line: string,
	visit: (start: number, end: number, col: number, nextCol: number) => boolean,
	onAnsi?: (start: number, end: number, col: number) => void,
): number {
	let col = 0;
	scanAnsi(
		line,
		(start, end) => onAnsi?.(start, end, col),
		(start, end) => {
			for (const segment of graphemeSegments(line.slice(start, end))) {
				const next = col + graphemeWidth(segment);
				const stop = visit(start, start + segment.length, col, next);
				col = next;
				if (stop) return true;
				start += segment.length;
			}
			return false;
		},
	);
	return col;
}

/** Return the terminal-cell range occupied by the grapheme at a visible column. */
export function getGraphemeCellRange(line: string, column: number): GraphemeCellRange | undefined {
	let range: GraphemeCellRange | undefined;
	scanCells(line, (_start, _end, col, next) => {
		if (column >= col && column < next) range = { start: col, end: next };
		return next > column;
	});
	return range;
}

/** Return the OSC 8 hyperlink covering a visible terminal column. */
export function getOsc8LinkAtColumn(line: string, column: number): string | undefined {
	if (column < 0 || !line.includes("\x1b]8;")) return undefined;
	let activeUrl: string | undefined;
	const width = scanCells(
		line,
		(_start, _end, _col, next) => next > column,
		(start, end) => {
			const hyperlink = /^\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)$/.exec(line.slice(start, end));
			if (hyperlink) activeUrl = hyperlink[1] || undefined;
		},
	);
	return width > column ? activeUrl : undefined;
}

/**
 * Normalize text for terminal output without changing logical editor content.
 * Some terminals render precomposed Thai/Lao AM vowels inconsistently during
 * differential repaint. Their compatibility decompositions have the same cell
 * width but avoid stale-cell artifacts in terminal renderers. Visible tabs are
 * expanded to the fixed width used by layout so terminal tab stops cannot wrap
 * a logical line, while tabs inside terminal string sequences stay untouched.
 */
const THAI_LAO_AM_REGEX = /[\u0e33\u0eb3]/;

const THAI_LAO_AM_GLOBAL_REGEX = /[\u0e33\u0eb3]/g;

export function normalizeTerminalOutput(str: string): string {
	let normalized = str;
	if (THAI_LAO_AM_REGEX.test(normalized)) {
		normalized = normalized.replace(THAI_LAO_AM_GLOBAL_REGEX, (char) =>
			char === "\u0e33" ? "\u0e4d\u0e32" : "\u0ecd\u0eb2",
		);
	}
	if (!normalized.includes("\t")) return normalized;

	let result = "";
	scanAnsi(
		normalized,
		(start, end) => {
			result += normalized.slice(start, end);
		},
		(start, end) => {
			result += normalized.slice(start, end).replace(/\t/g, "   ");
		},
	);
	return result;
}

/** Return only the background color active at the end of an ANSI-styled string. */
export function getActiveBackgroundAnsi(text: string): string {
	const tracker = new AnsiCodeTracker();
	updateTrackerFromText(text, tracker);
	return tracker.getActiveBackgroundCode();
}

export const PUNCTUATION_REGEX = /[(){}[\]<>.,;:'"!?+\-=*/\\|&%^$#@~`]/;

/**
 * Check if a character is whitespace.
 */
export function isWhitespaceChar(char: string): boolean {
	return /\s/.test(char);
}

/**
 * Check if a character is punctuation.
 */
export function isPunctuationChar(char: string): boolean {
	return PUNCTUATION_REGEX.test(char);
}
