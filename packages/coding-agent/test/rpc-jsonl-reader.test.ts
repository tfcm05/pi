import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { attachJsonlLineReader, serializeJsonLine } from "../src/modes/rpc/jsonl.ts";

test("RPC JSONL preserves split UTF-8, CRLF, empty lines, Unicode separators and the final record", async () => {
	const stream = new PassThrough();
	const lines: string[] = [];
	const detach = attachJsonlLineReader(stream, (line) => lines.push(line));
	const message = { text: "界\u2028\u2029".repeat(100_000) };
	const bytes = Buffer.from(serializeJsonLine(message).slice(0, -1));
	for (let i = 0; i < bytes.length; i += 1021) stream.write(bytes.subarray(i, i + 1021));
	stream.write("\r");
	stream.end("\n\n{}\nlast");
	await once(stream, "end");
	detach();
	assert.deepEqual(lines, [JSON.stringify(message), "", "{}", "last"]);
	assert.equal(stream.listenerCount("data"), 0);
});
