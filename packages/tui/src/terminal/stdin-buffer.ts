/**
 * StdinBuffer buffers input and emits complete sequences.
 *
 * This is necessary because stdin data events can arrive in partial chunks,
 * especially for escape sequences like mouse events. Without buffering,
 * partial sequences can be misinterpreted as regular keypresses.
 *
 * For example, the mouse SGR sequence `\x1b[<35;20;5m` might arrive as:
 * - Event 1: `\x1b`
 * - Event 2: `[<35`
 * - Event 3: `;20;5m`
 *
 * The buffer accumulates these until a complete sequence is detected.
 * Call the `process()` method to feed input data.
 *
 * Based on code from OpenTUI (https://github.com/anomalyco/opentui)
 *
 * MIT License
 *
 * Copyright (c) 2025 opentui
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { EventEmitter } from "events";
import { appendPaste, BRACKETED_PASTE_START } from "../input/bracketed-paste.ts";

const ESC = "\x1b";
const DEFAULT_SEQUENCE_TIMEOUT_MS = 50;
const DEFAULT_ESCAPE_TIMEOUT_MS = 10;
// Color and program-status OSC replies, XTVersion, and Kitty graphics replies.
// Until their header is complete, the input may be batched legacy Alt keystrokes.
const TERMINAL_REPLY_HEADER_PATTERN = /^\x1b(?:\](?:1[01];|4;\d{1,3};|7501;\?)|P>\||_G(?:[a-z]=\d+,)*[a-z]=\d+;)/;
const MAX_FIXED_REPLY_HEADER_LENGTH = "\x1b]4;999;".length;
// Only recognized replies honor CAN/SUB and abort on a new escape. Only OSC accepts BEL.
const OSC_REPLY_BOUNDARY = /[\x07\x18\x1a\x1b]/;
const REPLY_BOUNDARY = /[\x18\x1a\x1b]/;

function isControlString(kind: string): boolean {
	return kind === "]" || kind === "P" || kind === "_";
}

// If a chunk cannot change the parse, append it without indexing (and thus
// potentially flattening) the growing string. Fixed-size sequences need no filter.
type PartialSequence = { text: string; boundary?: RegExp; reply?: boolean };

function parseUnmodifiedKittyPrintableCodepoint(sequence: string): number | undefined {
	if (sequence.length < 4 || !sequence.endsWith("u")) return undefined;
	const match = sequence.match(/^\x1b\[(\d+)(?::\d*)?(?::\d+)?u$/);
	if (!match) return undefined;

	const codepoint = parseInt(match[1]!, 10);
	return codepoint >= 32 ? codepoint : undefined;
}

/** Collect complete events before dispatch so listeners can inspect or flush the remaining input. */
function extractCompleteSequences(buffer: string, sequences: string[], scanned: number): PartialSequence | undefined {
	let pos = 0;
	while (pos < buffer.length) {
		if (buffer[pos] !== ESC) {
			sequences.push(buffer[pos++]);
			continue;
		}

		const kind = buffer[pos + 1];
		let end = pos + 2;
		if (kind === "[") {
			if (buffer[end] === "M") {
				end += 4; // X10 mouse: ESC [ M and three bytes
			} else {
				const payload = end;
				end = Math.max(end, scanned);
				while (end < buffer.length) {
					const code = buffer.charCodeAt(end);
					if (code >= 0x40 && code <= 0x7e) break;
					end++;
				}
				if (end >= buffer.length) return { text: buffer.slice(pos), boundary: /[@-~]/ };
				end++;
				// A malformed SGR report stays buffered until timeout, even if more keys follow.
				if (buffer[payload] === "<" && !/^<\d+;\d+;\d+[Mm]$/.test(buffer.slice(payload, end))) {
					return { text: buffer.slice(pos), boundary: /~/ }; // Only a paste start can interrupt it.
				}
			}
		} else if (isControlString(kind)) {
			const text = buffer.slice(pos);
			const reply = TERMINAL_REPLY_HEADER_PATTERN.test(text);
			const osc = kind === "]";
			const boundary = osc ? OSC_REPLY_BOUNDARY : REPLY_BOUNDARY;
			const terminator = osc ? /\x07|\x1b\\/ : /\x1b\\/;
			// Revisit the last byte in case ST (ESC followed by backslash) was split.
			end = Math.max(end, scanned - 1);
			const offset = buffer.slice(end).search(reply ? boundary : terminator);
			if (offset < 0) {
				if (reply) return { text, reply, boundary };
				// Only Kitty can still complete a longer header, at its first semicolon.
				if (text.length < MAX_FIXED_REPLY_HEADER_LENGTH) return { text };
				if (kind === "_" && !text.includes(";")) return { text, boundary: /[;\x1b\\~]/ };
				// Include the final byte of a split ST or paste start.
				return { text, boundary: osc ? /[\x07\x1b\\~]/ : /[\x1b\\~]/ };
			}
			end += offset;
			if (buffer[end] === "\x07") {
				end++;
			} else if (buffer[end] !== ESC) {
				pos = end + 1; // CAN/SUB cancel only the reply.
				continue;
			} else if (end + 1 === buffer.length) {
				return { text, reply }; // Wait to distinguish ST from another escape.
			} else if (buffer[end + 1] === "\\") {
				end += 2;
			} else {
				pos = end;
				continue;
			}
		} else if (kind === "O") {
			end++; // SS3
		} else if (kind === ESC) {
			// WezTerm can batch a raw Escape press with a Kitty release sequence.
			const next = buffer[end];
			if (next === "[" || next === "O" || isControlString(next)) end--;
		}

		if (end > buffer.length) return { text: buffer.slice(pos) };
		sequences.push(buffer.slice(pos, end));
		pos = end;
	}
	return undefined;
}

export type StdinBufferOptions = {
	/**
	 * Maximum time to wait for an incomplete keyboard or mouse sequence
	 * (default: 50ms). Strings with a recognized terminal reply header wait for
	 * their terminator instead, so delayed replies cannot become keypresses.
	 * Ambiguous legacy Alt-key input still uses this timeout.
	 */
	timeout?: number;
	/**
	 * Maximum time to wait after a lone ESC before treating it as Escape
	 * (default: 10ms). Increase for high-latency Alt+key input (SSH).
	 */
	escapeTimeout?: number;
};

export type StdinBufferEventMap = {
	data: [string];
	paste: [string];
};

/**
 * Buffers stdin input and emits complete sequences via the 'data' event.
 * Handles partial escape sequences that arrive across multiple chunks.
 */
export class StdinBuffer extends EventEmitter<StdinBufferEventMap> {
	private buffer?: PartialSequence;
	private timeout: ReturnType<typeof setTimeout> | null = null;
	private readonly timeoutMs: number;
	private readonly escapeTimeoutMs: number;
	private pasteBuffer?: string[];
	private pendingKittyPrintableCodepoint: number | undefined;

	constructor(options: StdinBufferOptions = {}) {
		super();
		this.timeoutMs = options.timeout ?? DEFAULT_SEQUENCE_TIMEOUT_MS;
		this.escapeTimeoutMs = options.escapeTimeout ?? DEFAULT_ESCAPE_TIMEOUT_MS;
	}

	public process(data: string | Buffer): void {
		// Preserve parseKeypress's legacy high-bit Meta encoding for single bytes.
		let str: string;
		if (typeof data === "string") str = data;
		else str = data.length === 1 && data[0] > 127 ? ESC + String.fromCharCode(data[0] - 128) : data.toString();

		while (true) {
			this.cancelTimeout();
			if (!str && !this.buffer) {
				this.emitDataSequence("");
				return;
			}
			if (!this.buffer && !this.pasteBuffer && !str.includes(ESC)) {
				for (let i = 0; i < str.length; i++) this.emitDataSequence(str[i]);
				return;
			}
			if (this.buffer?.boundary && !this.buffer.boundary.test(str)) {
				this.buffer.text += str;
				break;
			}

			if (!this.pasteBuffer) {
				// Only variable-length sequences have a scanned prefix. Short introducers
				// and batches still visible to data listeners before a paste start at zero.
				const scanned = this.buffer?.boundary || this.buffer?.reply ? this.buffer.text.length : 0;
				if (this.buffer) str = this.buffer.text + str;
				// A paste can interrupt unfinished input or start in the previous chunk.
				const start = str.indexOf(BRACKETED_PASTE_START, scanned - BRACKETED_PASTE_START.length + 1);
				if (start !== 0) {
					const sequences: string[] = [];
					const keys = start < 0 ? str : str.slice(0, start);
					const tail = extractCompleteSequences(keys, sequences, scanned);
					// Before a paste, listeners can inspect or clear the entire pending batch.
					this.buffer = start < 0 ? tail : { text: str };
					for (const sequence of sequences) this.emitDataSequence(sequence);
					if (start < 0) break;
					str = this.buffer?.text ?? "";
				}
				this.buffer = undefined;
				this.pendingKittyPrintableCodepoint = undefined;
				str = str.slice(start + BRACKETED_PASTE_START.length);
				this.pasteBuffer = [];
			}

			const paste = appendPaste(this.pasteBuffer, str);
			if (!paste) return;
			this.pasteBuffer = undefined;
			this.pendingKittyPrintableCodepoint = undefined;
			this.emit("paste", paste.text);
			if (!paste.remaining) return;
			str = paste.remaining;
		}

		// A recognized reply must wait for its terminator; a delayed OSC BEL is not Ctrl+G.
		if (!this.buffer || this.buffer.reply) return;
		const timeoutMs = this.buffer.text === ESC ? this.escapeTimeoutMs : this.timeoutMs;
		this.timeout = setTimeout(() => {
			for (const sequence of this.flush()) {
				if (sequence.length > 2 && isControlString(sequence[1])) {
					// Recover the Alt key, then reparse any batched keys following it.
					this.emitDataSequence(sequence.slice(0, 2));
					this.process(sequence.slice(2));
				} else {
					this.emitDataSequence(sequence);
				}
			}
		}, timeoutMs);
	}

	private emitDataSequence(sequence: string): void {
		if (sequence.length === 1 && sequence.charCodeAt(0) === this.pendingKittyPrintableCodepoint) {
			this.pendingKittyPrintableCodepoint = undefined;
			return;
		}
		this.pendingKittyPrintableCodepoint = parseUnmodifiedKittyPrintableCodepoint(sequence);
		this.emit("data", sequence);
	}

	private cancelTimeout(): void {
		if (this.timeout) clearTimeout(this.timeout);
		this.timeout = null;
	}

	flush(): string[] {
		this.cancelTimeout();
		if (!this.buffer) return [];
		const { text } = this.buffer;
		this.buffer = undefined;
		this.pendingKittyPrintableCodepoint = undefined;
		return [text];
	}

	clear(): void {
		this.cancelTimeout();
		this.buffer = undefined;
		this.pasteBuffer = undefined;
		this.pendingKittyPrintableCodepoint = undefined;
	}

	getBuffer(): string {
		return this.buffer?.text ?? "";
	}

	destroy(): void {
		this.clear();
	}
}
