/**
 * Shared truncation utilities for tool outputs.
 *
 * Truncation is based on two independent limits - whichever is hit first wins:
 * - Line limit (default: 2000 lines)
 * - Byte limit (default: 50KB)
 *
 * Never returns partial lines (except bash tail truncation edge case).
 */

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB
export const GREP_MAX_LINE_LENGTH = 500; // Max chars per grep match line

export interface TruncationResult {
	/** The truncated content */
	content: string;
	/** Whether truncation occurred */
	truncated: boolean;
	/** Which limit was hit: "lines", "bytes", or null if not truncated */
	truncatedBy: "lines" | "bytes" | null;
	/** Total number of lines in the original content */
	totalLines: number;
	/** Total number of bytes in the original content */
	totalBytes: number;
	/** Number of complete lines in the truncated output */
	outputLines: number;
	/** Number of bytes in the truncated output */
	outputBytes: number;
	/** Tail truncation clipped the first retained line, possibly followed by blank lines. */
	lastLinePartial: boolean;
	/** Whether the first line exceeded the byte limit (for head truncation) */
	firstLineExceedsLimit: boolean;
	/** The max lines limit that was applied */
	maxLines: number;
	/** The max bytes limit that was applied */
	maxBytes: number;
}

export interface TruncationOptions {
	/** Maximum number of lines (default: 2000) */
	maxLines?: number;
	/** Maximum number of bytes (default: 50KB) */
	maxBytes?: number;
}

/** Count LF-delimited lines without allocating a string for every line. A final LF is a terminator. */
function measure(content: string, options: TruncationOptions): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const totalBytes = Buffer.byteLength(content);
	let totalLines = content && !content.endsWith("\n") ? 1 : 0;
	for (let i = content.indexOf("\n"); i !== -1; i = content.indexOf("\n", i + 1)) totalLines++;
	const truncated = !(totalLines <= maxLines && totalBytes <= maxBytes);
	return {
		content,
		truncated,
		truncatedBy: truncated ? "lines" : null,
		totalLines,
		totalBytes,
		outputLines: truncated ? 0 : totalLines,
		outputBytes: truncated ? 0 : totalBytes,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
		maxLines,
		maxBytes,
	};
}

/** Avoid pinning a large input through a small V8 sliced string. Preserve even unpaired UTF-16 units. */
export function retainedSlice(content: string, start: number, end: number): string {
	const slice = content.slice(start, end);
	return content.length > DEFAULT_MAX_BYTES && slice.length * 2 < content.length
		? Buffer.from(slice, "utf16le").toString("utf16le")
		: slice;
}

/**
 * Format bytes as human-readable size.
 */
export function formatSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes}B`;
	} else if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)}KB`;
	} else {
		return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
	}
}

/**
 * Truncate content from the head (keep first N lines/bytes).
 * Suitable for file reads where you want to see the beginning.
 *
 * Never returns partial lines. If first line exceeds byte limit,
 * returns empty content with firstLineExceedsLimit=true.
 */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
	const result = measure(content, options);
	if (!result.truncated) return result;
	const { totalLines, maxLines, maxBytes } = result;
	let end = 0;
	// The first-line warning takes precedence even when maxLines is zero.
	for (let i = 0; i === 0 || (i < totalLines && i < maxLines); i++) {
		const start = i === 0 ? 0 : end + 1;
		const lf = content.indexOf("\n", start);
		const next = lf === -1 ? content.length : lf;
		const bytes = result.totalBytes === content.length ? next - end : Buffer.byteLength(content.slice(end, next));
		if (result.outputBytes + bytes > maxBytes) {
			result.truncatedBy = "bytes";
			result.firstLineExceedsLimit = i === 0;
			break;
		}
		if (!(i < maxLines)) break;
		end = next;
		result.outputLines++;
		result.outputBytes += bytes;
	}
	result.content = retainedSlice(content, 0, end);
	return result;
}

/**
 * Truncate content from the tail (keep last N lines/bytes).
 * Suitable for bash output where you want to see the end (errors, final results).
 *
 * May return partial first line if the last line of original content exceeds byte limit.
 */
export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
	const result = measure(content, options);
	if (!result.truncated) return result;
	const { totalLines, maxLines, maxBytes } = result;
	const end = content.endsWith("\n") ? content.length - 1 : content.length;
	let start = end;
	while (result.outputLines < totalLines && result.outputLines < maxLines) {
		const separator = result.outputLines ? 1 : 0;
		const lineEnd = start - separator;
		const lineStart = result.outputLines + 1 === totalLines ? 0 : content.lastIndexOf("\n", lineEnd - 1) + 1;
		const remaining = maxBytes - result.outputBytes - separator;
		const line = content.slice(lineStart, lineEnd);
		const bytes = result.totalBytes === content.length ? line.length : Buffer.byteLength(line);
		if (bytes > remaining) {
			result.truncatedBy = "bytes";
			// Don't let a few trailing blank lines hide the last meaningful output.
			if (!separator || (remaining > 0 && line.trim() && !content.slice(start, end).trim())) {
				const partial = truncateStringToBytesFromEnd(line, remaining);
				result.content = partial + (separator ? retainedSlice(content, lineEnd, end) : "");
				result.outputBytes += separator + Buffer.byteLength(partial);
				result.outputLines++;
				result.lastLinePartial = true;
				return result;
			}
			break;
		}
		start = lineStart;
		result.outputBytes += separator + bytes;
		result.outputLines++;
	}
	result.content = retainedSlice(content, start, end);
	return result;
}

/**
 * Truncate a string to fit within a byte limit (from the end).
 * Handles multi-byte UTF-8 characters correctly.
 */
function truncateStringToBytesFromEnd(str: string, maxBytes: number): string {
	// Only the final maxBytes code units can contribute, even for a multi-megabyte line.
	const buf = Buffer.from(str.slice(-Math.ceil(maxBytes) - 1));
	let start = buf.length - maxBytes;
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
	return buf.subarray(start).toString("utf-8");
}

/**
 * Truncate a single line to max characters, adding [truncated] suffix.
 * Used for grep match lines.
 */
export function truncateLine(
	line: string,
	maxChars: number = GREP_MAX_LINE_LENGTH,
): { text: string; wasTruncated: boolean } {
	if (line.length <= maxChars) {
		return { text: line, wasTruncated: false };
	}
	return { text: `${sliceHead(line, maxChars)}... [truncated]`, wasTruncated: true };
}

/** Returns at most the first `maxUnits` UTF-16 code units of `text`, without splitting a surrogate pair. */
export function sliceHead(text: string, maxUnits: number): string {
	const end = Math.max(0, maxUnits);
	// A lone high surrogate before the cut would be invalid UTF-16; keep the whole character out instead.
	return isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))
		? text.slice(0, end - 1)
		: text.slice(0, end);
}

/** Returns at most the last `maxUnits` UTF-16 code units of `text`, without splitting a surrogate pair. */
export function sliceTail(text: string, maxUnits: number): string {
	if (maxUnits <= 0) return "";
	let start = Math.max(0, text.length - maxUnits);
	if (isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) start++;
	return retainedSlice(text, start, text.length);
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}
