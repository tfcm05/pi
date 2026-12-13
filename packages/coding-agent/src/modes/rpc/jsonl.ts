import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * Serialize a single strict JSONL record.
 *
 * Framing is LF-only. Payload strings may contain other Unicode separators such as
 * U+2028 and U+2029. Clients must split records on `\n` only.
 */
export function serializeJsonLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

/**
 * Attach an LF-only JSONL reader to a stream.
 *
 * This intentionally does not use Node readline. Readline splits on additional
 * Unicode separators that are valid inside JSON strings and therefore does not
 * implement strict JSONL framing.
 */
export function attachJsonlLineReader(stream: Readable, onLine: (line: string) => void): () => void {
	const decoder = new StringDecoder("utf8");
	const pending: string[] = [];

	const emitLine = (line: string) => {
		if (pending.length) {
			pending.push(line);
			line = pending.join("");
			pending.length = 0;
		}
		onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
	};

	const onData = (chunk: string | Buffer) => {
		// Scan only the new chunk. Join a split record once, at the delimiter.
		const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
		let start = 0;
		for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
			emitLine(text.slice(start, end));
			start = end + 1;
		}
		if (start < text.length) pending.push(text.slice(start));
	};

	const onEnd = () => {
		const tail = decoder.end();
		if (pending.length || tail) emitLine(tail);
	};

	stream.on("data", onData);
	stream.on("end", onEnd);

	return () => {
		stream.off("data", onData);
		stream.off("end", onEnd);
	};
}
