import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { access, open } from "node:fs/promises";
import { TextDecoder } from "node:util";
import type { AgentTool } from "pi-agent-core";
import type { ImageContent, ModelImageResizeOptions, TextContent } from "pi-ai";
import * as Type from "typebox";
import { processImage } from "../../utils/image/image-process.ts";
import { detectSupportedImageMimeType, IMAGE_TYPE_SNIFF_BYTES } from "../../utils/image/mime.ts";
import { readRenderers } from "../renderers/read.ts";
import type { ReadToolDetails } from "../renderers/tool-details.ts";
import { wrapToolDefinition } from "../tool-definition-wrapper.ts";
import type { ToolDefinition } from "../tool-protocol.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult, truncateHead } from "../truncate.ts";
import { resolveToCwd, runFileOperation } from "./path-utils.ts";
export type { ReadToolDetails };

const readSchema = Type.Object({
	path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
});

export const readToolSystemPromptContribution = {
	snippet: "Read file contents",
	guidelines: ["Use read to examine files instead of cat or sed."],
} as const;

export type ReadToolInput = Type.Static<typeof readSchema>;

/**
 * Result for programmatic callers such as codemode scripts: the text for text files, and an image
 * block for images that codemode's `image()` accepts. `note` is the text that goes with the image,
 * such as resize hints. Property descriptions are left out so the type stays on one line in tool
 * descriptions.
 */
const readOutputSchema = Type.Union([
	Type.String(),
	Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String(), note: Type.String() }),
]);

export type ReadToolOutput = Type.Static<typeof readOutputSchema>;

/**
 * Pluggable operations for the read tool.
 * Override these to delegate file reading to remote systems (for example SSH).
 */
export interface ReadOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Check if file is readable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
	/** Detect image MIME type, return null or undefined for non-images */
	detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
	/**
	 * Stream file contents in chunks. When present, text files are read through it and only the lines
	 * that will be shown are kept in memory; otherwise readFile loads the whole file. Stop reading when
	 * the signal aborts; the read tool also stops consuming the stream then.
	 */
	createReadStream?: (absolutePath: string, options: { signal?: AbortSignal }) => AsyncIterable<Uint8Array>;
}

export interface ReadToolOptions {
	/** Whether to auto-resize images. Default: true */
	autoResizeImages?: boolean;
	/** Fallback resize profile when the execution context has no model metadata. */
	resizeOptions?: ModelImageResizeOptions;
	/** Custom operations for file reading. Default: local filesystem */
	operations?: ReadOperations;
}

/** The lines a read shows, with the file's line count; line counts follow `text.split("\n")`. */
interface SelectedLines {
	totalFileLines: number;
	truncation: TruncationResult;
	/** Bytes of the first selected line, for the notice when it alone exceeds the byte limit. */
	firstLineBytes: number;
}

type ReadSource = SelectedLines | { mimeType: string; buffer: Buffer };

/** Keep Array.slice semantics for fractional offsets and negative or fractional limits. */
function selectLinesFromBuffer(buffer: Buffer, startLine: number, limit: number | undefined): SelectedLines {
	const allLines = buffer.toString("utf-8").split("\n");
	const endLine = limit === undefined ? undefined : Math.min(startLine + limit, allLines.length);
	const truncation = truncateHead(allLines.slice(startLine, endLine).join("\n"));
	const firstLineBytes = truncation.firstLineExceedsLimit ? Buffer.byteLength(allLines[startLine], "utf-8") : 0;
	return { totalFileLines: allLines.length, truncation, firstLineBytes };
}

const READ_CHUNK_BYTES = 256 * 1024;

/** Scan LF bytes even outside the selected range: continuation notices need the exact file length. */
function scanRange(bytes: Buffer, line: number, startLine: number, endLine: number) {
	let start = line >= startLine ? 0 : bytes.length;
	let end = line < endLine ? bytes.length : 0;
	for (let pos = 0; pos < bytes.length; ) {
		const lf = bytes.indexOf(10, pos);
		if (lf === -1) break;
		pos = lf + 1;
		line++;
		if (line === startLine) start = pos;
		if (line === endLine) end = lf;
	}
	return { start, end, line };
}

async function selectLinesFromStream(
	chunks: AsyncIterable<Uint8Array> | Uint8Array,
	startLine: number,
	limit: number | undefined,
	signal: AbortSignal | undefined,
): Promise<SelectedLines> {
	const endLine = startLine + (limit ?? Infinity);
	// Look past the byte cap by one full UTF-8 character and a possible trailing LF.
	const prefixLimit = DEFAULT_MAX_BYTES + 5;
	let prefix = "";
	let line = 0;
	let selectedBytes = 0;
	let firstLineBytes: number | undefined;
	let endsWithLF = false;
	let decoder: TextDecoder | undefined;

	// A split or malformed UTF-8 sequence can change the byte count. Measure the decoded text in that case.
	const addDecoded = (text: string) => {
		if (firstLineBytes === undefined) {
			const lf = text.indexOf("\n");
			if (lf !== -1) firstLineBytes = selectedBytes + Buffer.byteLength(text.slice(0, lf));
		}
		if (selectedBytes < prefixLimit) prefix += text.slice(0, prefixLimit - selectedBytes);
		selectedBytes += Buffer.byteLength(text);
	};

	const addValid = (part: Buffer) => {
		if (firstLineBytes === undefined) {
			const lf = part.indexOf(10);
			if (lf !== -1) firstLineBytes = selectedBytes + lf;
		}
		if (selectedBytes < prefixLimit) prefix += part.toString("utf8", 0, prefixLimit - selectedBytes);
		selectedBytes += part.length;
	};

	const appendChunk = (chunk: Uint8Array) => {
		signal?.throwIfAborted();
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		const range = scanRange(bytes, line, startLine, endLine);
		line = range.line;
		if (range.start >= range.end) return;
		const part = bytes.subarray(range.start, range.end);
		endsWithLF = part[part.length - 1] === 10;
		if (isUtf8(part)) {
			// A valid chunk cannot start with a continuation byte. Flush any previous incomplete sequence.
			if (decoder) addDecoded(decoder.decode());
			addValid(part);
			return;
		}
		decoder ??= new TextDecoder("utf8", { ignoreBOM: true });
		// A split character at either edge need not force decoding the entire chunk. Leave up to
		// three leading continuation bytes and the final code point to the streaming decoder.
		let start = 0;
		while (start < Math.min(3, part.length) && (part[start] & 0xc0) === 0x80) start++;
		let end = part.length - 1;
		while (end > start && end > part.length - 4 && (part[end] & 0xc0) === 0x80) end--;
		const middle = part.subarray(start, end);
		if (end > start && isUtf8(middle)) {
			addDecoded(decoder.decode(part.subarray(0, start)));
			addValid(middle);
			addDecoded(decoder.decode(part.subarray(end), { stream: true }));
		} else {
			// A non-streaming extension may supply a single very large, malformed buffer.
			for (let i = 0; i < part.length; i += READ_CHUNK_BYTES) {
				addDecoded(decoder.decode(part.subarray(i, i + READ_CHUNK_BYTES), { stream: true }));
			}
		}
	};

	if (ArrayBuffer.isView(chunks)) {
		appendChunk(chunks);
	} else {
		for await (const chunk of chunks) appendChunk(chunk);
	}
	if (decoder) addDecoded(decoder.decode());
	const totalFileLines = line + 1;
	const truncation = truncateHead(prefix);
	truncation.totalBytes = selectedBytes;
	truncation.totalLines = selectedBytes ? Math.min(totalFileLines, endLine) - startLine - Number(endsWithLF) : 0;
	return { totalFileLines, truncation, firstLineBytes: firstLineBytes ?? selectedBytes };
}

/** Sniff and read through one handle. Bound regular files at open time; /proc and other size-less files run to EOF. */
async function readLocalFile(
	path: string,
	startLine: number,
	limit: number | undefined,
	streamable: boolean,
	signal: AbortSignal | undefined,
): Promise<ReadSource> {
	await access(path, constants.R_OK);
	signal?.throwIfAborted();
	const file = await open(path, "r");
	try {
		const stats = await file.stat();
		const size = stats.isFile() && stats.size > 0 ? stats.size : Infinity;
		signal?.throwIfAborted();
		const buffer = Buffer.allocUnsafe(Math.min(size, READ_CHUNK_BYTES));
		const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
		const first = buffer.subarray(0, bytesRead);
		const mimeType = detectSupportedImageMimeType(first.subarray(0, IMAGE_TYPE_SNIFF_BYTES));
		if (mimeType || !streamable) {
			const data = bytesRead === size ? first : await file.readFile({ signal });
			return mimeType ? { mimeType, buffer: data } : selectLinesFromBuffer(data, startLine, limit);
		}
		async function* chunks() {
			yield first;
			for (let pos = bytesRead; pos < size; ) {
				signal?.throwIfAborted();
				const { bytesRead: count } = await file.read(buffer, 0, Math.min(buffer.length, size - pos), pos);
				if (!count) break;
				pos += count;
				yield buffer.subarray(0, count);
			}
		}
		return await selectLinesFromStream(!bytesRead || bytesRead === size ? first : chunks(), startLine, limit, signal);
	} finally {
		await file.close();
	}
}

export function createReadToolDefinition(
	cwd: string,
	options?: ReadToolOptions,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	const fallbackResizeOptions = options?.resizeOptions;
	const ops = options?.operations;
	return {
		name: "read",
		label: "read",
		description: `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
		promptSnippet: readToolSystemPromptContribution.snippet,
		promptGuidelines: [...readToolSystemPromptContribution.guidelines],
		parameters: readSchema,
		outputSchema: readOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(_toolCallId, { path, offset, limit }, signal, _onUpdate, ctx) {
			return runFileOperation(signal, async () => {
				const absolutePath = resolveToCwd(path, ctx?.cwd || cwd);
				const startLine = offset ? Math.max(0, offset - 1) : 0;
				const streamable =
					(offset === undefined || Number.isInteger(offset)) &&
					(limit === undefined || (Number.isInteger(limit) && limit >= 0));
				let source: ReadSource;
				if (!ops) {
					source = await readLocalFile(absolutePath, startLine, limit, streamable, signal);
				} else {
					await ops.access(absolutePath);
					signal?.throwIfAborted();
					const mimeType = await ops.detectImageMimeType?.(absolutePath);
					signal?.throwIfAborted();
					if (mimeType) {
						source = { mimeType, buffer: await ops.readFile(absolutePath) };
					} else if (!streamable) {
						source = selectLinesFromBuffer(await ops.readFile(absolutePath), startLine, limit);
					} else {
						const chunks = ops.createReadStream?.(absolutePath, { signal }) ?? (await ops.readFile(absolutePath));
						source = await selectLinesFromStream(chunks, startLine, limit, signal);
					}
				}
				signal?.throwIfAborted();
				if ("mimeType" in source) {
					const processed = await processImage(source.buffer, source.mimeType, {
						autoResizeImages,
						resizeOptions: ctx?.model?.inputLimits?.images?.resize ?? fallbackResizeOptions,
					});
					const mimeType = processed.ok ? processed.mimeType : source.mimeType;
					let note = `Read image file [${mimeType}]`;
					if (!processed.ok) note += `\n${processed.message}`;
					else if (processed.hints.length) note += `\n${processed.hints.join("\n")}`;
					if (ctx?.model && !ctx.model.input.includes("image")) {
						note += "\n[Current model does not support images. The image will be omitted from this request.]";
					}
					const content: (TextContent | ImageContent)[] = [{ type: "text", text: note }];
					let structuredContent: ReadToolOutput = note;
					if (processed.ok) {
						const image: ImageContent = { type: "image", data: processed.data, mimeType };
						content.push(image);
						structuredContent = { ...image, note };
					}
					return { content, details: undefined, structuredContent };
				}

				const { totalFileLines, truncation, firstLineBytes } = source;
				if (startLine >= totalFileLines) {
					throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
				}
				const first = startLine + 1;
				let text = truncation.content;
				if (truncation.firstLineExceedsLimit) {
					text = `[Line ${first} is ${formatSize(firstLineBytes)}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${first}p' ${path} | head -c ${DEFAULT_MAX_BYTES}]`;
				} else if (truncation.truncated) {
					const last = startLine + truncation.outputLines;
					const cap = truncation.truncatedBy === "lines" ? "" : ` (${formatSize(DEFAULT_MAX_BYTES)} limit)`;
					text += `\n\n[Showing lines ${first}-${last} of ${totalFileLines}${cap}. Use offset=${last + 1} to continue.]`;
				} else if (limit !== undefined && startLine + limit < totalFileLines) {
					const remaining = totalFileLines - (startLine + limit);
					text += `\n\n[${remaining} more lines in file. Use offset=${startLine + limit + 1} to continue.]`;
				}
				const details = truncation.truncated ? { truncation } : undefined;
				return { content: [{ type: "text" as const, text }], details, structuredContent: text };
			});
		},
		...readRenderers,
	};
}

export function createReadTool(cwd: string, options?: ReadToolOptions): AgentTool<typeof readSchema> {
	return wrapToolDefinition(createReadToolDefinition(cwd, options));
}
