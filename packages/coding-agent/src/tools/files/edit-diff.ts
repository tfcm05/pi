/**
 * Shared diff computation utilities for the edit and similar tools.
 */

import type { StructuredPatchHunk } from "diff";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { loadDiff } from "../../utils/lazy.ts";
import { splitBom } from "../../utils/render/text.ts";
import { resolveToCwd } from "./path-utils.ts";

export function normalizeToLF(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

/**
 * Apply replacements matched in `normalizeToLF(originalContent)` to `originalContent` itself.
 * Text outside the replaced ranges keeps its bytes, including its line endings. Line breaks in
 * the new text get the line ending of the line where the replaced range starts. The result,
 * normalized to LF, equals the replacements applied to the normalized content.
 */
export function applyReplacementsToOriginal(originalContent: string, replacements: TextReplacement[]): string {
	// Only CRLF changes length when normalizing: the LF of the n-th CRLF (at original offset p) is at
	// p - n in the normalized text. Adding the number of CRLFs before a normalized offset gives the
	// original offset, and a range that covers that LF covers the whole CRLF.
	let crlfBefore = 0;
	let nextCrlf = originalContent.indexOf("\r\n");
	const toOriginal = (offset: number): number => {
		while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
			crlfBefore++;
			nextCrlf = originalContent.indexOf("\r\n", nextCrlf + 2);
		}
		return offset + crlfBefore;
	};

	const parts: string[] = [];
	let endsWithCr = false;
	const push = (part: string): void => {
		if (part.length === 0) return;
		// A CR before a seam and an LF after it would merge into one CRLF line break, for example a kept
		// lone CR followed by inserted text that starts with LF, or both sides of a deleted range. Adding
		// an LF turns the CR into a CRLF of its own, so the written file has the line breaks the diff shows.
		if (endsWithCr && part[0] === "\n") parts.push("\n");
		parts.push(part);
		endsWithCr = part[part.length - 1] === "\r";
	};
	let position = 0;
	for (const replacement of replacements) {
		const start = toOriginal(replacement.matchIndex);
		push(originalContent.slice(position, start));
		const ending = getLineEndingAt(originalContent, start);
		push(ending === "\n" ? replacement.newText : replacement.newText.replaceAll("\n", ending));
		position = toOriginal(replacement.matchIndex + replacement.matchLength);
	}
	push(originalContent.slice(position));
	return parts.join("");
}

/**
 * Line ending of the line containing `offset`: its own LF or CRLF, or that of the line before
 * for an unterminated last line. A lone CR only counts in files without any LF (classic Mac
 * line endings); elsewhere it is more likely a control character inside a line.
 */
function getLineEndingAt(content: string, offset: number): "\r\n" | "\n" | "\r" {
	let lineFeed = content.indexOf("\n", offset);
	if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset);
	if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n";
	return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}

/** The same comparison is used for fallback matches and uniqueness, even for exact hits. */
export function normalizeForFuzzyMatch(text: string): string {
	if (/[^\x00-\x7f]/.test(text)) {
		text = text
			.normalize("NFKC")
			.replace(/[\u2018-\u201B]/g, "'")
			.replace(/[\u201C-\u201F]/g, '"')
			.replace(/[\u2010-\u2015\u2212]/g, "-");
	}

	// NFKC also folds special spaces. Trim only affected lines, without allocating a full line array.
	let result = "";
	let start = 0;
	for (let line = 0; ; ) {
		const lf = text.indexOf("\n", line);
		const end = lf < 0 ? text.length : lf;
		if (end > line && /\s/.test(text[end - 1])) {
			result += text.slice(start, line) + text.slice(line, end).trimEnd();
			start = end;
		}
		if (lf < 0) return start === 0 ? text : result + text.slice(start);
		line = end + 1;
	}
}

interface MatchedEdit {
	editIndex: number;
	matchIndex: number;
	matchLength: number;
	newText: string;
}

/** Replacement of `matchLength` characters at `matchIndex` with `newText`. */
export type TextReplacement = Pick<MatchedEdit, "matchIndex" | "matchLength" | "newText">;

/** Splice disjoint, sorted ranges in one pass without repeatedly copying the edited suffix. */
function applyReplacements(content: string, replacements: TextReplacement[], start = 0, end = content.length): string {
	let result = "";
	for (const { matchIndex, matchLength, newText } of replacements) {
		result += content.slice(start, matchIndex) + newText;
		start = matchIndex + matchLength;
	}
	return result + content.slice(start, end);
}

/** Rewrite only the lines touched in fuzzy space, leaving all other lines byte-for-byte intact. */
function widenReplacementsToLines(
	originalContent: string,
	baseContent: string,
	replacements: TextReplacement[],
): TextReplacement[] {
	// Normalization preserves LF boundaries but may erase an unterminated, whitespace-only last line.
	if (originalContent && !originalContent.endsWith("\n") && (!baseContent || baseContent.endsWith("\n"))) {
		throw new Error("Cannot preserve unchanged lines because the base content has a different line count.");
	}

	// Advance both cursors by whole lines instead of storing two spans per line of the file.
	let base = 0;
	let original = 0;
	const advanceTo = (offset: number) => {
		if (offset > baseContent.length) throw new Error("Replacement range is outside the base content.");
		while (base < offset) {
			const lf = baseContent.indexOf("\n", base);
			base = lf === -1 ? baseContent.length : lf + 1;
			original = lf === -1 ? originalContent.length : originalContent.indexOf("\n", original) + 1;
		}
	};
	const widened: TextReplacement[] = [];
	for (let i = 0; i < replacements.length; ) {
		const first = i;
		advanceTo(lineStartBefore(baseContent, replacements[i].matchIndex));
		const start = base;
		const matchIndex = original;
		do {
			const replacement = replacements[i++];
			advanceTo(replacement.matchIndex + Math.max(1, replacement.matchLength));
		} while (i < replacements.length && replacements[i].matchIndex < base);
		widened.push({
			matchIndex,
			matchLength: original - matchIndex,
			newText: applyReplacements(baseContent, replacements.slice(first, i), start, base),
		});
	}
	return widened;
}

export interface Edit {
	oldText: string;
	newText: string;
}

export interface AppliedEditsResult {
	baseContent: string;
	newContent: string;
	/** Sorted replacements of `baseContent` that turn it into `newContent` */
	replacements: TextReplacement[];
}

/** Count non-overlapping occurrences, starting from the already located first match. */
function countOccurrences(content: string, needle: string, index: number): number {
	// Preserve split("").length - 1 for whitespace-only needles after trimming.
	if (!needle) return content.length - 1;
	let count = 0;
	while (index !== -1) {
		count++;
		index = content.indexOf(needle, index + needle.length);
	}
	return count;
}

function getNotFoundError(path: string, editIndex: number, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(
			`Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`,
		);
	}
	return new Error(
		`Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`,
	);
}

function getDuplicateError(path: string, editIndex: number, totalEdits: number, occurrences: number): Error {
	if (totalEdits === 1) {
		return new Error(
			`Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`,
		);
	}
	return new Error(
		`Found ${occurrences} occurrences of edits[${editIndex}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`,
	);
}

function getEmptyOldTextError(path: string, editIndex: number, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(`oldText must not be empty in ${path}.`);
	}
	return new Error(`edits[${editIndex}].oldText must not be empty in ${path}.`);
}

function getNoChangeError(path: string, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(
			`No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`,
		);
	}
	return new Error(`No changes made to ${path}. The replacements produced identical content.`);
}

/** All edits are matched against the same original file, never against earlier replacements. */
export function applyEditsToNormalizedContent(
	normalizedContent: string,
	edits: Edit[],
	path: string,
): AppliedEditsResult {
	// Uniqueness is checked in fuzzy space even if every match is exact. Normalize the file just once.
	const fuzzyContent = normalizeForFuzzyMatch(normalizedContent);
	const unchanged = fuzzyContent === normalizedContent;
	const matches = edits.map((edit, i) => {
		const oldText = normalizeToLF(edit.oldText);
		if (!oldText) throw getEmptyOldTextError(path, i, edits.length);
		const fuzzyText = normalizeForFuzzyMatch(oldText);
		const exactIndex = normalizedContent.indexOf(oldText);
		const fuzzyIndex = unchanged && fuzzyText === oldText ? exactIndex : fuzzyContent.indexOf(fuzzyText);
		return { oldText, fuzzyText, exactIndex, fuzzyIndex, newText: normalizeToLF(edit.newText) };
	});
	// If one edit needs fallback, all offsets must refer to the same normalized view. Still prefer
	// a literal match in that view (e.g. an exact edit whose oldText ends with spaces).
	const usedFuzzyMatch = matches.some(({ exactIndex, fuzzyIndex }) => exactIndex < 0 && fuzzyIndex >= 0);
	const matchedEdits: MatchedEdit[] = matches.map(({ oldText, fuzzyText, exactIndex, fuzzyIndex, newText }, i) => {
		let literal = exactIndex;
		if (usedFuzzyMatch && !unchanged) literal = oldText === fuzzyText ? fuzzyIndex : fuzzyContent.indexOf(oldText);
		if (literal < 0 && fuzzyIndex < 0) throw getNotFoundError(path, i, edits.length);
		const occurrences = countOccurrences(fuzzyContent, fuzzyText, fuzzyIndex);
		if (occurrences > 1) throw getDuplicateError(path, i, edits.length, occurrences);
		return {
			editIndex: i,
			matchIndex: literal < 0 ? fuzzyIndex : literal,
			matchLength: literal < 0 ? fuzzyText.length : oldText.length,
			newText,
		};
	});

	matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex);
	for (let i = 1; i < matchedEdits.length; i++) {
		const previous = matchedEdits[i - 1];
		const current = matchedEdits[i];
		if (previous.matchIndex + previous.matchLength > current.matchIndex) {
			throw new Error(
				`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
			);
		}
	}

	const baseContent = normalizedContent;
	const replacements = usedFuzzyMatch
		? widenReplacementsToLines(normalizedContent, fuzzyContent, matchedEdits)
		: matchedEdits;
	const newContent = applyReplacements(baseContent, replacements);

	if (baseContent === newContent) {
		throw getNoChangeError(path, edits.length);
	}

	return { baseContent, newContent, replacements };
}

/** Generate a standard unified patch. */
export function generateUnifiedPatch(path: string, oldContent: string, newContent: string, contextLines = 4): string {
	const Diff = loadDiff();
	return Diff.createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
		context: contextLines,
		headerOptions: Diff.FILE_HEADERS_ONLY,
	});
}

/**
 * Generate a display-oriented diff string with line numbers and context.
 * Returns both the diff string and the first changed line number (in the new file).
 */
export function generateDiffString(
	oldContent: string,
	newContent: string,
	contextLines = 4,
): { diff: string; firstChangedLine: number | undefined } {
	if (oldContent === newContent) return { diff: "", firstChangedLine: undefined };
	const width = String(Math.max(countLineFeeds(oldContent), countLineFeeds(newContent)) + 1).length;
	const output: string[] = [];
	const firstChangedLine = formatDisplayDiff(oldContent, newContent, 1, 1, width, contextLines, output);
	return { diff: output.join("\n"), firstChangedLine };
}

function countLineFeeds(text: string, start = 0, end = text.length): number {
	let count = 0;
	for (let index = text.indexOf("\n", start); index !== -1 && index < end; index = text.indexOf("\n", index + 1)) {
		count++;
	}
	return count;
}

/** Share a single jsdiff pass and the same context boundaries between the display and optional patch. */
function formatDisplayDiff(
	oldText: string,
	newText: string,
	oldLine: number,
	newLine: number,
	width: number,
	context: number,
	output: string[],
	hunks?: StructuredPatchHunk[],
): number | undefined {
	const parts = loadDiff().diffLines(oldText, newText);
	const skipMarker = `${" ".repeat(width + 2)}...`;
	let firstChangedLine: number | undefined;
	let hunk: StructuredPatchHunk | undefined;
	const show = (prefix: " " | "+" | "-", lines: string[], terminated: boolean) => {
		if (!lines.length) return;
		if (hunks) {
			if (!hunk) {
				hunk = { oldStart: oldLine, newStart: newLine, oldLines: 0, newLines: 0, lines: [] };
				hunks.push(hunk);
			}
			if (prefix !== "+") hunk.oldLines += lines.length;
			if (prefix !== "-") hunk.newLines += lines.length;
		}
		for (const line of lines) {
			output.push(`${prefix}${String(prefix === "+" ? newLine : oldLine).padStart(width)} ${line}`);
			hunk?.lines.push(prefix + line);
			if (prefix !== "+") oldLine++;
			if (prefix !== "-") newLine++;
		}
		if (!terminated) hunk?.lines.push("\\ No newline at end of file");
	};
	const skip = (count: number) => {
		// Adjacent windows may both omit the same run of unchanged lines.
		if (output.at(-1) !== skipMarker) output.push(skipMarker);
		oldLine += count;
		newLine += count;
		hunk = undefined;
	};

	for (let i = 0; i < parts.length; i++) {
		const { value, added, removed } = parts[i];
		const lines = value.split("\n");
		const terminated = lines.at(-1) === "";
		if (terminated) lines.pop();
		if (added || removed) {
			firstChangedLine ??= newLine;
			show(added ? "+" : "-", lines, terminated);
		} else if (parts.length === 1) {
			continue;
		} else if (i === 0) {
			const omitted = Math.max(0, lines.length - context);
			if (omitted > 0) skip(omitted);
			show(" ", lines.slice(omitted), terminated);
		} else if (i === parts.length - 1) {
			const head = lines.slice(0, context);
			show(" ", head, terminated || head.length < lines.length);
			if (head.length < lines.length) skip(lines.length - head.length);
		} else if (lines.length <= context * 2) {
			show(" ", lines, terminated);
		} else {
			const head = lines.slice(0, context);
			const tail = lines.slice(lines.length - context);
			show(" ", head, true);
			skip(lines.length - head.length - tail.length);
			show(" ", tail, terminated);
		}
	}
	return firstChangedLine;
}

/** Display diff and unified patch of an edit, as returned in the edit tool's details. */
export interface EditDiff {
	diff: string;
	patch: string;
	firstChangedLine: number | undefined;
}

/**
 * Unchanged lines diffed on each side of a replacement. Well above the 4 context lines shown, so jsdiff
 * aligns a change within its window as it would over the whole file.
 */
const DIFF_WINDOW_MARGIN_LINES = 32;

/**
 * Diff an edit only around its replacements, so time and memory follow the size of the change instead of
 * the file. The result matches generateDiffString and generateUnifiedPatch over the whole contents, except
 * that jsdiff may align runs of repeated lines differently within a window.
 */
export function generateEditDiff(
	path: string,
	baseContent: string,
	newContent: string,
	replacements: TextReplacement[],
	contextLines = 4,
): EditDiff {
	const hunks: StructuredPatchHunk[] = [];
	const { diff, firstChangedLine } = formatEditWindows(baseContent, newContent, replacements, contextLines, hunks);
	const Diff = loadDiff();
	const patch = Diff.formatPatch(
		{ oldFileName: path, newFileName: path, oldHeader: undefined, newHeader: undefined, hunks },
		Diff.FILE_HEADERS_ONLY,
	);
	return { diff, patch, firstChangedLine };
}

function formatEditWindows(
	baseContent: string,
	newContent: string,
	replacements: TextReplacement[],
	contextLines = 4,
	hunks?: StructuredPatchHunk[],
): EditDiffResult {
	const { windows, width } = getDiffWindows(baseContent, replacements);
	const output: string[] = [];
	let firstChangedLine: number | undefined;
	for (const window of windows) {
		const changed = formatDisplayDiff(
			baseContent.slice(window.oldStart, window.oldEnd),
			newContent.slice(window.newStart, window.newEnd),
			window.oldLine + 1,
			window.newLine + 1,
			width,
			contextLines,
			output,
			hunks,
		);
		firstChangedLine ??= changed;
	}
	return { diff: output.join("\n"), firstChangedLine };
}

/** Matching ranges of the old and new contents around one or more replacements: offsets and 0-based first lines. */
interface DiffWindow {
	oldStart: number;
	oldEnd: number;
	oldLine: number;
	newStart: number;
	newEnd: number;
	newLine: number;
}

/** Start of the line that contains `offset`. */
function lineStartBefore(text: string, offset: number): number {
	// lastIndexOf treats a negative position as 0 and would find a line feed at offset 0.
	return offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
}

/** Whole-line windows with margin around the replacements, which are sorted and disjoint; overlapping windows merge. */
function getDiffWindows(baseContent: string, replacements: TextReplacement[]) {
	const windows: DiffWindow[] = [];
	// Offset and line deltas of the replacements before the current one, and a line-counting cursor.
	let offsetDelta = 0;
	let lineDelta = 0;
	let cursorOffset = 0;
	let cursorLine = 0;
	for (const replacement of replacements) {
		const matchEnd = replacement.matchIndex + replacement.matchLength;
		let start = lineStartBefore(baseContent, replacement.matchIndex);
		for (let i = 0; i < DIFF_WINDOW_MARGIN_LINES && start > 0; i++) {
			start = lineStartBefore(baseContent, start - 1);
		}
		let end = matchEnd;
		for (let i = 0; i <= DIFF_WINDOW_MARGIN_LINES && end < baseContent.length; i++) {
			const lineFeed = baseContent.indexOf("\n", i === 0 ? Math.max(matchEnd - 1, replacement.matchIndex) : end);
			end = lineFeed === -1 ? baseContent.length : lineFeed + 1;
		}
		const replacementOffsetDelta = replacement.newText.length - replacement.matchLength;
		const replacementLineDelta =
			countLineFeeds(replacement.newText) - countLineFeeds(baseContent, replacement.matchIndex, matchEnd);
		const previous = windows.at(-1);
		if (previous && start <= previous.oldEnd) {
			previous.oldEnd = Math.max(previous.oldEnd, end);
			previous.newEnd = previous.oldEnd + offsetDelta + replacementOffsetDelta;
		} else {
			cursorLine += countLineFeeds(baseContent, cursorOffset, start);
			cursorOffset = start;
			windows.push({
				oldStart: start,
				oldEnd: end,
				oldLine: cursorLine,
				newStart: start + offsetDelta,
				newEnd: end + offsetDelta + replacementOffsetDelta,
				newLine: cursorLine + lineDelta,
			});
		}
		offsetDelta += replacementOffsetDelta;
		lineDelta += replacementLineDelta;
	}
	// Finish the line-counting pass. The new file's line count is known from the replacements.
	const oldLines = cursorLine + countLineFeeds(baseContent, cursorOffset) + 1;
	return { windows, width: String(oldLines + Math.max(0, lineDelta)).length };
}

export interface EditDiffResult {
	diff: string;
	firstChangedLine: number | undefined;
}

export interface EditDiffError {
	error: string;
}

export function editAccessError(path: string, error: unknown): string {
	const reason = error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
	return `Could not edit file: ${path}. ${reason}.`;
}

/**
 * Compute the diff for one or more edit operations without applying them.
 * Used for preview rendering in the TUI before the tool executes.
 */
export async function computeEditsDiff(
	path: string,
	edits: Edit[],
	cwd: string,
	signal?: AbortSignal,
): Promise<EditDiffResult | EditDiffError> {
	try {
		const absolutePath = resolveToCwd(path, cwd);
		let raw: string;
		try {
			raw = await readFile(absolutePath, { encoding: "utf8", signal });
		} catch (error) {
			// Only probe accessibility to distinguish access errors from read errors on failure.
			signal?.throwIfAborted();
			try {
				await access(absolutePath, constants.R_OK);
			} catch (accessError) {
				return { error: editAccessError(path, accessError) };
			}
			throw error;
		}
		signal?.throwIfAborted();
		const { text } = splitBom(raw);
		const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(normalizeToLF(text), edits, path);
		return formatEditWindows(baseContent, newContent, replacements);
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

