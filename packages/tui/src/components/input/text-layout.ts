/**
 * Cursor-atomic text segments and word wrapping for the editor: paste markers stay single units, and
 * wrapping works on the same segments the cursor moves over.
 */
import { cjkBreakRegex, getGraphemeSegmenter, isPrintableAscii, isWhitespaceChar, visibleWidth } from "../../text/width.ts";

/** Regex matching paste markers like `[paste #1 +123 lines]` or `[paste #2 1234 chars]`. */
export const PASTE_MARKER_REGEX = /\[paste #(\d+)( (\+\d+ lines|\d+ chars))?\]/g;

/** Non-global version for single-segment testing. */
export const PASTE_MARKER_SINGLE = /^\[paste #(\d+)( (\+\d+ lines|\d+ chars))?\]$/;

/** Check if a segment is a paste marker (i.e. was merged by segmentWithMarkers). */
export function isPasteMarker(segment: string): boolean {
	return segment.length >= 10 && PASTE_MARKER_SINGLE.test(segment);
}

type PasteIds = Pick<ReadonlySet<number>, "size" | "has">;

/** Look up one grapheme. Callers slice at the cursor to preserve that boundary after edits. */
export function graphemeAt(text: string, index: number | "last" = 0, validIds?: PasteIds): Intl.SegmentData | undefined {
	const position = index === "last" ? text.length - 1 : index;
	if (!text || position >= text.length) return undefined;
	// Printable ASCII neighbors rule out both a Unicode prefix and a trailing combining mark.
	if (!validIds?.size && text[position] && isPrintableAscii(text.slice(Math.max(0, position - 1), position + 2))) {
		return { segment: text[position], index: position, input: text };
	}
	const segments = segmentWithMarkers(text, getGraphemeSegmenter(), validIds);
	if (!Array.isArray(segments)) return segments.containing(position);
	if (index === "last") return segments.at(-1);
	return segments.find((seg) => seg.index <= index && index < seg.index + seg.segment.length);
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
	// Fast path: no paste markers in the text or no valid IDs.
	if (!validIds?.size || !text.includes("[paste #")) {
		return baseSegmenter.segment(text);
	}

	// Find all marker spans with valid IDs.
	const markers: Array<{ start: number; end: number }> = [];
	for (const m of text.matchAll(PASTE_MARKER_REGEX)) {
		const id = Number.parseInt(m[1]!, 10);
		if (!validIds.has(id)) continue;
		markers.push({ start: m.index, end: m.index + m[0].length });
	}
	if (markers.length === 0) {
		return baseSegmenter.segment(text);
	}

	// Build merged segment list.
	const baseSegments = baseSegmenter.segment(text);
	const result: Intl.SegmentData[] = [];
	let markerIdx = 0;

	for (const seg of baseSegments) {
		// Skip past markers that are entirely before this segment.
		while (markerIdx < markers.length && markers[markerIdx]!.end <= seg.index) {
			markerIdx++;
		}

		const marker = markerIdx < markers.length ? markers[markerIdx]! : null;

		if (marker && seg.index >= marker.start && seg.index < marker.end) {
			// This segment falls inside a marker.
			// If this is the first segment of the marker, emit a merged segment.
			if (seg.index === marker.start) {
				const markerText = text.slice(marker.start, marker.end);
				result.push({
					segment: markerText,
					index: marker.start,
					input: text,
				});
			}
			// Otherwise skip (already merged into the first segment).
		} else {
			result.push(seg);
		}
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
export function wordWrapLine(line: string, maxWidth: number, preSegmented?: Iterable<Intl.SegmentData>): TextChunk[] {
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
	if ((preSegmented || line.includes("\x1b") || line.includes("\t")) && visibleWidth(line) <= maxWidth) {
		return [{ text: line, startIndex: 0, endIndex: line.length }];
	}

	let currentWidth = 0;
	let wrapOppIndex = -1;
	let wrapOppWidth = 0;
	let previous: "start" | "space" | "cjk" | "text" = "start";
	for (const { segment: grapheme, index: charIndex } of preSegmented ?? getGraphemeSegmenter().segment(line)) {
		const gWidth = visibleWidth(grapheme);
		const marker = isPasteMarker(grapheme);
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
