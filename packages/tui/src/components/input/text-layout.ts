/**
 * Cursor-atomic text segments and word wrapping for the editor: paste markers stay single units, and
 * wrapping works on the same segments the cursor moves over.
 */
import {
	cjkBreakRegex,
	getGraphemeSegmenter,
	graphemeSegments,
	graphemeWidth,
	isPrintableAscii,
	isWhitespaceChar,
	measureVisibleWidth,
	visibleWidth,
} from "../../text/width.ts";

/** Regex matching paste markers like `[paste #1 +123 lines]` or `[paste #2 1234 chars]`. */
export const PASTE_MARKER_REGEX = /\[paste #(\d+)( (\+\d+ lines|\d+ chars))?\]/g;

/** Non-global version for single-segment testing. */
export const PASTE_MARKER_SINGLE = /^\[paste #(\d+)( (\+\d+ lines|\d+ chars))?\]$/;

/** Check if a segment is a paste marker (i.e. was merged by segmentWithMarkers). */
export function isPasteMarker(segment: string): boolean {
	return segment.length >= 10 && PASTE_MARKER_SINGLE.test(segment);
}

// The editor allocates dense IDs starting at 1. Also accept explicit sets for sparse registries.
type PasteIds = number | Pick<ReadonlySet<number>, "size" | "has">;

function hasPaste(ids: PasteIds, id: number): boolean {
	return typeof ids === "number" ? id > 0 && id <= ids : ids.has(id);
}

/** Look up one grapheme. Callers slice at the cursor to preserve that boundary after edits. */
export function graphemeAt(text: string, index: number | "last" = 0, validIds?: PasteIds): Intl.SegmentData | undefined {
	const position = index === "last" ? text.length - 1 : index;
	if (position < 0 || position >= text.length) return undefined;
	// Printable ASCII neighbors rule out both a Unicode prefix and a trailing combining mark.
	const part = isPrintableAscii(text.slice(Math.max(0, position - 1), position + 2))
		? { segment: text[position], index: position, input: text }
		: getGraphemeSegmenter().segment(text).containing(position);
	if (!validIds || !part || (index === "last" && !part.segment.startsWith("]"))) return part;

	// Only the nearest '[' can belong to a marker containing this grapheme.
	const start = text.lastIndexOf("[", position);
	if (start < 0 || !text.startsWith("[paste #", start)) return part;
	const end = text.indexOf("]", start);
	if (end < part.index) return part;
	const segment = text.slice(start, end + 1);
	const match = PASTE_MARKER_SINGLE.exec(segment);
	if (!match || !hasPaste(validIds, Number(match[1]))) return part;

	// A Unicode prepend character can absorb '['. In that rare case defer to the full layout.
	if (start && !isPrintableAscii(text[start - 1]) && graphemeAt(text, start)?.index !== start) {
		const merged = segmentWithMarkers(text, getGraphemeSegmenter(), validIds);
		if (!Array.isArray(merged)) return merged.containing(position);
		if (index === "last") return merged.at(-1);
		return merged.find((s) => s.index <= position && position < s.index + s.segment.length);
	}
	return index === "last" || position <= end ? { segment, index: start, input: text } : undefined;
}

/**
 * A segmenter that wraps Intl.Segmenter and merges graphemes that fall
 * within paste markers into single atomic segments.  This makes cursor
 * movement, deletion, word-wrap, etc. treat paste markers as single units.
 *
 * Only markers whose numeric ID exists in `validIds` are merged.
 */
export function segmentWithMarkers(
	text: string,
	baseSegmenter: Intl.Segmenter,
	validIds?: PasteIds,
): Intl.Segments | Intl.SegmentData[] {
	if (!validIds || !text.includes("[paste #")) return baseSegmenter.segment(text);
	const markers = Array.from(text.matchAll(PASTE_MARKER_REGEX)).filter((m) => hasPaste(validIds, Number(m[1])));
	if (!markers.length) return baseSegmenter.segment(text);

	const result: Intl.SegmentData[] = [];
	if (baseSegmenter === getGraphemeSegmenter() && isPrintableAscii(text)) {
		// Don't ask ICU for every character inside markers we already know are atomic.
		let i = 0;
		for (const marker of markers) {
			for (; i < marker.index; i++) result.push({ segment: text[i], index: i, input: text });
			result.push({ segment: marker[0], index: i, input: text });
			i += marker[0].length;
		}
		for (; i < text.length; i++) result.push({ segment: text[i], index: i, input: text });
		return result;
	}

	// Merge against the original boundaries, including any Unicode marks adjoining the brackets.
	let i = 0;
	for (const part of baseSegmenter.segment(text)) {
		while (i < markers.length && markers[i].index + markers[i][0].length <= part.index) i++;
		const marker = markers[i];
		if (!marker || part.index < marker.index) result.push(part);
		else if (part.index === marker.index) result.push({ segment: marker[0], index: part.index, input: text });
	}
	return result;
}

/**
 * Represents a chunk of text for word-wrap layout.
 * Tracks both the text content and its position in the original line.
 */
export interface TextChunk {
	text: string;
	startIndex: number;
	endIndex: number;
}

/** Wrap at word boundaries when possible. Pre-segmented text may include atomic paste markers. */
export function wordWrapLine(
	line: string,
	maxWidth: number,
	preSegmented?: Iterable<Intl.SegmentData | string>,
): TextChunk[] {
	if (!line || maxWidth <= 0) return [{ text: "", startIndex: 0, endIndex: 0 }];

	const chunks: TextChunk[] = [];
	let chunkStart = 0;
	if (!preSegmented && Number.isInteger(maxWidth) && isPrintableAscii(line)) {
		// One cell per character. Backtrack only to the end of a run of spaces, never into it.
		while (chunkStart + maxWidth < line.length) {
			const limit = chunkStart + maxWidth;
			let end = limit;
			while (end > chunkStart && (line[end - 1] !== " " || line[end] === " ")) end--;
			if (end === chunkStart) end = limit;
			chunks.push({ text: line.slice(chunkStart, end), startIndex: chunkStart, endIndex: end });
			chunkStart = end;
		}
		chunks.push({ text: line.slice(chunkStart), startIndex: chunkStart, endIndex: line.length });
		return chunks;
	}

	// Only normalized controls and custom segments can differ from the sum of the grapheme widths.
	if ((preSegmented || line.includes("\x1b") || line.includes("\t")) && measureVisibleWidth(line, maxWidth) <= maxWidth) {
		return [{ text: line, startIndex: 0, endIndex: line.length }];
	}

	let currentWidth = 0;
	let wrapOppIndex = -1;
	let wrapOppWidth = 0;
	let previous: "start" | "space" | "cjk" | "text" = "start";
	let offset = 0;
	for (const part of preSegmented ?? graphemeSegments(line)) {
		const grapheme = typeof part === "string" ? part : part.segment;
		const charIndex = typeof part === "string" ? offset : part.index;
		offset = charIndex + grapheme.length;
		const marker = isPasteMarker(grapheme);
		const gWidth = grapheme.length === 1 ? graphemeWidth(grapheme) : visibleWidth(grapheme);
		const isWs = !marker && isWhitespaceChar(grapheme);
		const isCjk = !marker && cjkBreakRegex.test(grapheme);
		// Check the boundary before this grapheme so we can consume the segmenter in one pass.
		// A marker can follow a space break, but its internal spaces preclude a CJK break before it.
		if (!isWs && previous !== "start" && (previous === "space" || (!marker && (previous === "cjk" || isCjk)))) {
			wrapOppIndex = charIndex;
			wrapOppWidth = currentWidth;
		}
		if (currentWidth + gWidth > maxWidth) {
			if (wrapOppIndex >= 0 && currentWidth - wrapOppWidth + gWidth <= maxWidth) {
				// Backtrack only when the remainder plus this grapheme still fits.
				chunks.push({ text: line.slice(chunkStart, wrapOppIndex), startIndex: chunkStart, endIndex: wrapOppIndex });
				chunkStart = wrapOppIndex;
				currentWidth -= wrapOppWidth;
			} else if (chunkStart < charIndex) {
				// No viable break point: wrap at the current grapheme.
				chunks.push({ text: line.slice(chunkStart, charIndex), startIndex: chunkStart, endIndex: charIndex });
				chunkStart = charIndex;
				currentWidth = 0;
			}
			wrapOppIndex = -1;
		}

		if (gWidth > maxWidth) {
			// Split oversized markers visually, but a single wide grapheme needs a row of its own.
			previous = "start";
			if (!marker) {
				chunks.push({ text: grapheme, startIndex: charIndex, endIndex: charIndex + grapheme.length });
				chunkStart = charIndex + grapheme.length;
				currentWidth = 0;
				continue;
			}
			const subChunks = wordWrapLine(grapheme, maxWidth);
			for (let j = 0; j < subChunks.length - 1; j++) {
				const sc = subChunks[j]!;
				chunks.push({ text: sc.text, startIndex: charIndex + sc.startIndex, endIndex: charIndex + sc.endIndex });
			}
			const last = subChunks[subChunks.length - 1]!;
			chunkStart = charIndex + last.startIndex;
			currentWidth = visibleWidth(last.text);
			continue;
		}

		currentWidth += gWidth;
		previous = isWs ? "space" : isCjk ? "cjk" : "text";
	}

	// Push final chunk. A grapheme that had to take a line of its own can end the line exactly.
	if (chunkStart < line.length) {
		chunks.push({ text: line.slice(chunkStart), startIndex: chunkStart, endIndex: line.length });
	}

	return chunks;
}
