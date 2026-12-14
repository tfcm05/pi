import { open } from "node:fs/promises";
import type { AgentToolResult } from "pi-agent-core";
import { createOutputFileStream, type OutputFileResult, type OutputFileStream } from "../utils/storage/output-files.ts";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	type TruncationResult,
	truncateHead,
	truncateTail,
} from "./truncate.ts";

/** File listings and search matches have their own row limits. Only keep enough text for the byte cap. */
export class FileListOutput {
	private readonly rows: string[] = [];
	private bytes = 0;
	private embeddedLines = 0;
	private endsWithLF = false;
	count = 0;

	push(row: string): void {
		// Keep a character beyond the cap plus a possible trailing LF so truncateHead can decide the cut.
		if (this.bytes <= DEFAULT_MAX_BYTES + 1) this.rows.push(row.slice(0, DEFAULT_MAX_BYTES + 2));
		this.bytes += Buffer.byteLength(row) + (this.count ? 1 : 0);
		this.count++;
	}

	/** Custom glob and directory entries may contain literal newlines. */
	pushPath(path: string): void {
		for (let i = path.indexOf("\n"); i !== -1; i = path.indexOf("\n", i + 1)) this.embeddedLines++;
		this.endsWithLF = !path || path.endsWith("\n");
		this.push(path);
	}

	result<T extends { truncation?: TruncationResult }>(
		empty: string,
		details: T,
		limitNotice?: string,
		lineNotice?: string,
	): AgentToolResult<T | undefined> {
		let text = this.count ? this.rows.join("\n") : empty;
		const notices = limitNotice ? [limitNotice] : [];
		if (this.bytes > DEFAULT_MAX_BYTES) {
			const truncation = truncateHead(text, { maxLines: Number.MAX_SAFE_INTEGER });
			truncation.totalBytes = this.bytes;
			truncation.totalLines = this.count + this.embeddedLines - Number(this.endsWithLF);
			details.truncation = truncation;
			text = truncation.content;
			notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
		}
		if (lineNotice) notices.push(lineNotice);
		if (notices.length) text += `\n\n[${notices.join(". ")}]`;
		return { content: [{ type: "text", text }], details: notices.length ? details : undefined };
	}
}

export interface OutputAccumulatorOptions {
	maxLines?: number;
	maxBytes?: number;
	tempFilePrefix?: string;
}

export interface OutputSnapshot {
	content: string;
	truncation: TruncationResult;
	/** Set once the full output goes to a file. While output streams in, `saved` means the file is being written. */
	fullOutputFile?: OutputFileResult;
}

export interface FullOutput {
	content: string;
	/** Whether `content` omits part of the output. */
	truncated: boolean;
}

/**
 * Incrementally tracks streaming output with bounded memory.
 *
 * Appends decode chunks with a streaming UTF-8 decoder, keeps only a decoded
 * tail for display snapshots, and opens a temp file when the full output needs
 * to be preserved.
 */
export class OutputAccumulator {
	private readonly maxLines: number;
	private readonly maxBytes: number;
	private readonly maxRollingBytes: number;
	private readonly tempFilePrefix: string;
	private readonly decoder = new TextDecoder();

	private rawChunks: Buffer[] = [];
	private tailText = "";
	private tailBytes = 0;
	private tailStartsAtLineBoundary = true;
	private totalRawBytes = 0;
	private totalDecodedBytes = 0;
	private completedLines = 0;
	private totalLines = 0;
	private currentLineBytes = 0;
	private finished = false;

	private tempFile: OutputFileStream | undefined;

	constructor(options: OutputAccumulatorOptions = {}) {
		this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
		this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
		this.maxRollingBytes = Math.max(this.maxBytes * 2, 1);
		this.tempFilePrefix = options.tempFilePrefix ?? "pi-output";
	}

	append(data: Buffer): void {
		if (this.finished) {
			throw new Error("Cannot append to a finished output accumulator");
		}

		this.totalRawBytes += data.length;
		this.appendDecodedText(this.decoder.decode(data, { stream: true }));

		if (this.tempFile || this.shouldUseTempFile()) {
			this.ensureTempFile().write(data);
		} else if (data.length > 0) {
			this.rawChunks.push(data);
		}
	}

	finish(): void {
		if (this.finished) {
			return;
		}
		this.finished = true;
		this.appendDecodedText(this.decoder.decode());
		if (this.shouldUseTempFile()) this.ensureTempFile();
		else this.rawChunks = [];
	}

	snapshot(options: { persistIfTruncated?: boolean } = {}): OutputSnapshot {
		const truncation = truncateTail(this.getRetainedText(), { maxLines: this.maxLines, maxBytes: this.maxBytes });
		truncation.totalLines = this.totalLines;
		truncation.totalBytes = this.totalDecodedBytes;
		// A retained suffix may fit by itself even though earlier output has already been dropped.
		if (this.totalLines > this.maxLines || this.totalDecodedBytes > this.maxBytes) {
			truncation.truncated = true;
			truncation.truncatedBy ??= this.totalDecodedBytes > this.maxBytes ? "bytes" : "lines";
			if (options.persistIfTruncated) this.ensureTempFile();
		}
		return { content: truncation.content, truncation, fullOutputFile: this.tempFile?.result };
	}

	/** Flush and close the temp file. Never rejects: a failed file shows up as `failed` in later snapshots. */
	async closeTempFile(): Promise<void> {
		await this.tempFile?.close();
	}

	/**
	 * The complete output, for callers that can take more than the display snapshot. Call after
	 * `finish()` and `closeTempFile()`. Output longer than `maxBytes` raw bytes keeps its first and
	 * last `maxBytes / 2` bytes around an omission marker. When the temp file could not be saved, only
	 * the retained tail is left: up to its last `maxBytes` bytes, behind the same marker when output is
	 * missing.
	 */
	async readFullOutput(maxBytes: number): Promise<FullOutput> {
		const fullOutputFile = this.tempFile?.result;
		// Short commands and line-only spills often still have the whole decoded result in memory.
		if (
			this.finished &&
			this.tailBytes === this.totalDecodedBytes &&
			(!fullOutputFile || (fullOutputFile.kind === "saved" && this.totalRawBytes <= maxBytes))
		) {
			return { content: this.tailText, truncated: false };
		}
		if (!fullOutputFile) {
			return { content: new TextDecoder().decode(Buffer.concat(this.rawChunks)), truncated: false };
		}
		if (fullOutputFile.kind === "failed") {
			return this.readRetainedOutput(maxBytes);
		}
		const file = await open(fullOutputFile.path, "r");
		try {
			const size = (await file.stat()).size;
			if (size <= maxBytes) {
				return { content: new TextDecoder().decode(await file.readFile()), truncated: false };
			}
			const headBytes = Math.floor(maxBytes / 2);
			const tailBytes = maxBytes - headBytes;
			const head = Buffer.alloc(headBytes);
			const tail = Buffer.alloc(tailBytes);
			await file.read(head, 0, headBytes, 0);
			await file.read(tail, 0, tailBytes, size - tailBytes);
			// Cut at character boundaries: streaming decode holds back an incomplete trailing sequence,
			// and the tail skips leading continuation bytes.
			const headText = new TextDecoder().decode(head, { stream: true });
			let tailStart = 0;
			while (tailStart < tail.length && (tail[tailStart] & 0xc0) === 0x80) tailStart++;
			const tailText = new TextDecoder().decode(tail.subarray(tailStart));
			const omitted = size - headBytes - tailBytes;
			return { content: `${headText}\n\n[... ${omitted} bytes omitted ...]\n\n${tailText}`, truncated: true };
		} finally {
			await file.close();
		}
	}

	getLastLineBytes(): number {
		return this.currentLineBytes;
	}

	private appendDecodedText(text: string): void {
		if (text.length === 0) {
			return;
		}

		const bytes = Buffer.byteLength(text);
		this.totalDecodedBytes += bytes;
		this.tailText += text;
		this.tailBytes += bytes;
		if (this.tailBytes > this.maxRollingBytes * 2) {
			this.trimTail();
		}

		let lastNewline = -1;
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
			this.completedLines++;
			lastNewline = i;
		}
		this.currentLineBytes =
			lastNewline === -1 ? this.currentLineBytes + bytes : Buffer.byteLength(text.slice(lastNewline + 1));
		this.totalLines = this.completedLines + Number(this.currentLineBytes > 0);
	}

	private trimTail(): void {
		// Encode at most one window plus the character before it, not the entire incoming chunk.
		const buffer = Buffer.from(this.tailText.slice(-this.maxRollingBytes - 1));
		let start = buffer.length - this.maxRollingBytes;
		while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
		this.tailStartsAtLineBoundary = buffer[start - 1] === 0x0a;
		this.tailText = buffer.subarray(start).toString("utf-8");
		this.tailBytes = buffer.length - start;
	}

	/**
	 * The retained tail, for display and as the fallback of `readFullOutput()`. Clipping drops the partial
	 * first line of the tail. When the tail is only the end of one over-long line (plus blank lines),
	 * nothing is left, so it keeps the end of that line instead.
	 */
	private getRetainedText(): string {
		if (this.tailStartsAtLineBoundary) return this.tailText;
		const clippedText = this.tailText.slice(this.tailText.indexOf("\n") + 1);
		return clippedText.trim().length === 0 ? this.tailText : clippedText;
	}

	/** The retained tail within `maxBytes`, marked as truncated only when output is missing. */
	private readRetainedOutput(maxBytes: number): FullOutput {
		let bytes = Buffer.from(this.getRetainedText(), "utf-8");
		if (bytes.length > maxBytes) {
			let start = bytes.length - maxBytes;
			while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
			bytes = bytes.subarray(start);
		}
		const tail = bytes.toString("utf-8");
		const omitted = this.totalDecodedBytes - bytes.length;
		if (omitted === 0) {
			return { content: tail, truncated: false };
		}
		return { content: `[... ${omitted} bytes omitted ...]\n\n${tail}`, truncated: true };
	}

	private shouldUseTempFile(): boolean {
		return (
			this.totalRawBytes > this.maxBytes || this.totalDecodedBytes > this.maxBytes || this.totalLines > this.maxLines
		);
	}

	private ensureTempFile(): OutputFileStream {
		if (this.tempFile) {
			return this.tempFile;
		}
		const tempFile = createOutputFileStream(this.tempFilePrefix, ".log");
		this.tempFile = tempFile;
		for (const chunk of this.rawChunks) {
			tempFile.write(chunk);
		}
		this.rawChunks = [];
		return tempFile;
	}
}
