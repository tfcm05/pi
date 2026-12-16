import { getWordSegmenter, isWhitespaceChar, PUNCTUATION_REGEX } from "../text/width.ts";

/**
 * Options for word navigation functions.
 * When omitted, uses the default Intl.Segmenter word segmentation.
 */
export interface WordNavigationOptions {
	/** Custom segmenter returning word segments for the given text. */
	segment?: (text: string) => Iterable<Intl.SegmentData>;
	/** Predicate identifying atomic segments that should be treated as single units (e.g. paste markers). */
	isAtomicSegment?: (segment: string) => boolean;
}

/**
 * Find the cursor position after moving one word backward from `cursor` in `text`.
 * Skips trailing whitespace, then stops at the next word/punctuation boundary.
 *
 * Pure function - does not mutate any state.
 */
export function findWordBackward(text: string, cursor: number, options?: WordNavigationOptions): number {
	if (cursor <= 0) return 0;

	const before = text.slice(0, cursor);
	const segments = options?.segment?.(before) ?? getWordSegmenter().segment(before);
	// Native segments can seek from the end. Only custom iterables need a reverse buffer.
	const parts = "containing" in segments ? segments as Intl.Segments : Array.from(segments);
	let position = cursor;
	let punctuation = false;
	while (position > 0) {
		const part = Array.isArray(parts) ? parts.pop() : parts.containing(position - 1);
		if (!part) break;
		const { segment, isWordLike } = part;
		const start = position - segment.length;
		if (options?.isAtomicSegment?.(segment)) return punctuation ? position : start;
		if (isWhitespaceChar(segment)) {
			if (punctuation) break;
		} else if (isWordLike) {
			if (punctuation) break;
			if (!PUNCTUATION_REGEX.test(segment)) return start;
			// ICU may include punctuation inside a word (e.g. a.b or don't).
			for (let i = segment.length - 1; i >= 0; i--) {
				if (PUNCTUATION_REGEX.test(segment[i])) return start + i + 1;
			}
			return start;
		} else {
			punctuation = true;
		}
		position = start;
	}
	return position;
}

/**
 * Find the cursor position after moving one word forward from `cursor` in `text`.
 * Skips leading whitespace, then stops at the next word/punctuation boundary.
 *
 * Pure function - does not mutate any state.
 */
export function findWordForward(text: string, cursor: number, options?: WordNavigationOptions): number {
	if (cursor >= text.length) return text.length;

	const after = text.slice(cursor);
	const segments = options?.segment?.(after) ?? getWordSegmenter().segment(after);
	let position = cursor;
	let punctuation = false;
	for (const { segment, isWordLike } of segments) {
		if (options?.isAtomicSegment?.(segment)) return punctuation ? position : position + segment.length;
		if (isWhitespaceChar(segment)) {
			if (punctuation) break;
		} else if (isWordLike) {
			if (punctuation) break;
			return position + (PUNCTUATION_REGEX.exec(segment)?.index ?? segment.length);
		} else {
			punctuation = true;
		}
		position += segment.length;
	}
	return position;
}
