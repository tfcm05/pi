/**
 * A temp file that cannot be written (full disk, quota, unwritable temp dir) must not crash pi, and the
 * reason must reach both the model and the TUI instead of a path that cannot be opened.
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { editInExternalEditor } from "../src/modes/interactive/external-editor.ts";
import { bashExecutionToText, bashTruncationNote } from "../src/shared/schema/messages.ts";
import { executeBashWithOperations } from "../src/tools/bash/bash-executor.ts";
import { DEFAULT_MAX_BYTES, truncateTail } from "../src/tools/truncate.ts";
import { OutputAccumulator } from "../src/tools/output-accumulator.ts";
import { createBashToolDefinition, type BashOperations } from "../src/tools/bash/bash.ts";
import { createOutputFileStream } from "../src/utils/storage/output-files.ts";

/** Large enough that the model-facing output is truncated. */
const LONG_OUTPUT = Array.from({ length: 4000 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

type Structured = { truncated?: boolean; full_output_path?: string; full_output_error?: string };

/** The bash tool with a fake shell, so a test can decide exactly what the command prints. */
async function runBash(output: string) {
	const tool = createBashToolDefinition(scratch, { operations: printing(output) });
	const result = await tool.execute("call", { command: "echo long" }, undefined, undefined, {
		cwd: scratch,
	} as never);
	const text = result.content[0]?.type === "text" ? result.content[0].text : "";
	return { text, details: result.details, structured: result.structuredContent as Structured | undefined };
}

function printing(output: string): BashOperations {
	return {
		exec: async (_command, _cwd, options) => {
			options.onData(Buffer.from(output));
			return { exitCode: 0 };
		},
	};
}

const scratch = join(tmpdir(), `pi-output-file-${process.pid}`);

/**
 * Run `body` while output files go to a directory nobody can write to. `os.tmpdir()` reads `TMPDIR`
 * on every call, so this decides where the streams below try to create their files.
 */
async function withUnwritableTempDir<T>(body: () => Promise<T>): Promise<T> {
	const blocked = join(tmpdir(), `pi-output-blocked-${process.pid}`);
	mkdirSync(blocked, { recursive: true });
	const previous = process.env.TMPDIR;
	process.env.TMPDIR = blocked;
	chmodSync(blocked, 0o500);
	try {
		return await body();
	} finally {
		chmodSync(blocked, 0o700);
		if (previous === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previous;
		rmSync(blocked, { recursive: true, force: true });
	}
}

test("an output file that cannot be opened reports why, instead of throwing", async () => {
	await withUnwritableTempDir(async () => {
		const file = createOutputFileStream("pi-test", ".log");
		// Writing into a failing stream must not throw; the failure only surfaces on close.
		file.write("data");
		file.write("more");
		const saved = await file.close();
		assert.equal(saved.kind, "failed");
		assert.ok(saved.kind === "failed" && saved.error.length > 0);
		assert.equal(file.result.kind, "failed");
	});
});

test("the accumulator falls back to its retained tail when the file cannot be written", async () => {
	await withUnwritableTempDir(async () => {
		const accumulator = new OutputAccumulator({ tempFilePrefix: "pi-test-unwritable", maxBytes: 64 });
		accumulator.append(Buffer.from("A".repeat(400) + "\n" + "B".repeat(400) + "\n"));
		accumulator.finish();
		accumulator.snapshot({ persistIfTruncated: true });
		// The failure of the open and of the flush is only final once the stream closed.
		await accumulator.closeTempFile();
		const snapshot = accumulator.snapshot({});

		assert.equal(snapshot.truncation.truncated, true);
		assert.equal(snapshot.fullOutputFile?.kind, "failed");

		const full = await accumulator.readFullOutput(200);
		assert.equal(full.truncated, true);
		assert.ok(full.content.includes("bytes omitted"));
		assert.match(full.content, /B{10}/);
	});
});

test("a bash call whose full output cannot be saved says so, and keeps the tail", async () => {
	mkdirSync(scratch, { recursive: true });
	try {
		await withUnwritableTempDir(async () => {
			const { text, details, structured } = await runBash(LONG_OUTPUT);

			// The model still gets the tail; only the route to the whole output changes.
			assert.match(text, /line 4000\n\n\[Showing/);
			assert.equal(details?.truncation?.truncated, true);

			assert.equal(details?.fullOutputPath, undefined);
			assert.ok(details?.fullOutputError);
			assert.ok(text.includes(`Could not save the full output: ${details.fullOutputError}`));
			assert.doesNotMatch(text, /Full output: \//);
			// `structuredContent` carries the error only when its own output was cut short (1 MiB).
			assert.equal(structured?.full_output_path, undefined);
			if (structured?.truncated) assert.ok(structured?.full_output_error);
			else assert.equal(structured?.full_output_error, undefined);
		});
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("a bash call whose full output is saved names the file", async () => {
	mkdirSync(scratch, { recursive: true });
	try {
		const { text, details, structured } = await runBash(LONG_OUTPUT);

		assert.equal(details?.truncation?.truncated, true);
		assert.equal(details?.fullOutputError, undefined);
		const path = details?.fullOutputPath;
		assert.ok(path);
		assert.ok(text.includes(`Full output: ${path}`));
		assert.doesNotMatch(text, /Could not save/);
		assert.equal(structured?.full_output_error, undefined);
		assert.match(readFileSync(path, "utf-8"), /line 4000\n$/);
		rmSync(path, { force: true });
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("truncation notes name the file, or why there is none", () => {
	assert.equal(bashTruncationNote({ fullOutputPath: "/tmp/x.log" }), "Output truncated. Full output: /tmp/x.log");
	assert.equal(
		bashTruncationNote({ fullOutputError: "ENOSPC: no space left on device" }),
		"Output truncated. Could not save the full output: ENOSPC: no space left on device",
	);
	assert.equal(bashTruncationNote({}), "Output truncated");

	// A failed save must not leave the model with a path it cannot open.
	const text = bashExecutionToText({
		role: "bashExecution",
		command: "seq 300000",
		output: "300000",
		exitCode: 0,
		cancelled: false,
		truncated: true,
		fullOutputError: "EACCES: permission denied",
		timestamp: 0,
	});
	assert.match(text, /\[Output truncated\. Could not save the full output: EACCES/);
});

test("a huge line followed by blank lines retains its UTF-8 tail", async () => {
	const output = "previous line\n" + "界".repeat(DEFAULT_MAX_BYTES) + "end of real output\n\n";
	const clipped = truncateTail(output);
	assert.equal(clipped.lastLinePartial, true);
	assert.equal(clipped.truncatedBy, "bytes");
	assert.equal(clipped.outputLines, 2);
	assert.ok(clipped.outputBytes <= DEFAULT_MAX_BYTES);
	assert.doesNotMatch(clipped.content, /\uFFFD/);
	assert.match(clipped.content, /end of real output\n$/);
	mkdirSync(scratch, { recursive: true });
	let file: string | undefined;
	try {
		const { text, details } = await runBash(output);
		file = details?.fullOutputPath;
		assert.ok(file);
		assert.equal(readFileSync(file, "utf8"), output);
		assert.match(text, /end of real output\n+\[Showing the tail from line 2 /);
		assert.doesNotMatch(text, /\(no output\)|line is 0B/);
	} finally {
		if (file) rmSync(file, { force: true });
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("interactive bash retains the same tail and full log across chunk boundaries", async () => {
	for (const input of [
		["log abc\n".repeat(32000) + "real end", "\n"],
		["x".repeat(DEFAULT_MAX_BYTES * 3), "b\n" + "c".repeat(DEFAULT_MAX_BYTES - 2) + "\n"],
		["x", " ".repeat(DEFAULT_MAX_BYTES * 4), "\n\n"],
	]) {
		const operations: BashOperations = {
			async exec(_command, _cwd, { onData }) {
				for (const chunk of input) onData(Buffer.from(chunk));
				return { exitCode: 0 };
			},
		};
		const chunks: string[] = [];
		const result = await executeBashWithOperations("log", scratch, operations, { onChunk: (s) => chunks.push(s) });
		assert.ok(result.fullOutputPath);
		try {
			const log = input.join("");
			assert.deepEqual(chunks, input);
			assert.equal(result.output, truncateTail(log).content);
			assert.equal(result.truncated, true);
			assert.equal(readFileSync(result.fullOutputPath, "utf8"), log);
		} finally {
			rmSync(result.fullOutputPath, { force: true });
		}
	}
});

test("interactive bash keeps sanitized output after spill fails", async () => {
	await withUnwritableTempDir(async () => {
		const output = LONG_OUTPUT.replace(/\n/g, "\r\n") + "\x1b[32mfinish\x1b[0m\r\n";
		const chunks: string[] = [];
		const result = await executeBashWithOperations("echo long", scratch, printing(output), {
			onChunk: (chunk) => chunks.push(chunk),
		});
		assert.equal(result.truncated, true);
		assert.equal(result.fullOutputPath, undefined);
		assert.ok(result.fullOutputError);
		assert.match(result.output, /line 4000\nfinish$/);
		assert.doesNotMatch(result.output, /[\r\x1b]/);
		assert.match(chunks.join(""), /line 4000\nfinish\n$/);
	});
});

test("an unwritable temp directory leaves an external-editor draft unchanged", async () => {
	await withUnwritableTempDir(async () => {
		const result = await editInExternalEditor({ command: "unused", content: "unsent draft" });
		assert.equal(result.status, "failed");
		assert.match(result.message, /External editor failed:.*; prompt unchanged/);
	});
});
