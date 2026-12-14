import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFindToolDefinition } from "../src/tools/files/find.ts";
import { createGrepToolDefinition } from "../src/tools/files/grep.ts";
import { createLsToolDefinition } from "../src/tools/files/ls.ts";
import { createReadToolDefinition } from "../src/tools/files/read.ts";
import { DEFAULT_MAX_BYTES, truncateHead, truncateTail } from "../src/tools/truncate.ts";
import { getToolPath, runSearch } from "../src/utils/tools-manager.ts";

function scratch(t: TestContext): string {
	const cwd = mkdtempSync(join(tmpdir(), "pi-file-tools-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	return cwd;
}

test("read selects the same lines across UTF-8, malformed bytes and LF chunk boundaries", async () => {
	const cwd = process.cwd();
	const data = Buffer.concat([Buffer.from("skip\n\ufeff界𐐷\r\n"), Buffer.from([0xe2, 0x82]), Buffer.from("\n\nend")]);
	const tool = createReadToolDefinition(cwd, {
		operations: {
			access: async () => {},
			readFile: async () => assert.fail("expected a stream"),
			async *createReadStream() {
				for (const byte of data) yield Uint8Array.of(byte);
			},
		},
	});
	const result = await tool.execute("id", { path: "x", offset: 2, limit: 3 }, undefined, undefined, { cwd });
	const text = "\ufeff界𐐷\r\n\ufffd\n\n\n[1 more lines in file. Use offset=5 to continue.]";
	assert.equal(result.structuredContent, text);
	assert.deepEqual(result.content, [{ type: "text", text }]);
	assert.equal(result.details, undefined);
});

test("read counts the unretained part of long local files and excludes unselected lines", async (t) => {
	const cwd = scratch(t);
	const path = "input";
	const body = "界𐐷".repeat(90000);
	writeFileSync(join(cwd, path), `skip\nstart\n${body}\n\nend\n`);
	const read = createReadToolDefinition(cwd);
	const run = (offset: number, limit?: number) => read.execute("id", { path, offset, limit }, undefined, undefined, { cwd });
	const result = await run(2, 3);
	assert.deepEqual(result.details?.truncation, truncateHead(`start\n${body}\n`));
	assert.equal(result.structuredContent, "start\n\n[Showing lines 2-2 of 6 (50.0KB limit). Use offset=3 to continue.]");
	const huge = await run(3);
	assert.match(String(huge.structuredContent), /^\[Line 3 is 615\.2KB, exceeds/);
	assert.equal(huge.details?.truncation?.totalBytes, Buffer.byteLength(`${body}\n\nend\n`));
	assert.equal((await run(5)).structuredContent, "end\n");
	await assert.rejects(run(7), /beyond end of file \(6 lines total\)/);
});

test("read releases abort listeners on errors and never resumes a cancelled remote operation", async () => {
	const cwd = process.cwd();
	const controller = new AbortController();
	const access = Promise.withResolvers<void>();
	let reads = 0;
	const tool = createReadToolDefinition(cwd, {
		operations: {
			access: () => access.promise,
			readFile: async () => {
				reads++;
				return Buffer.from("late");
			},
		},
	});
	const result = tool.execute("t", { path: "x" }, controller.signal, undefined, { cwd });
	controller.abort();
	await assert.rejects(result, /Operation aborted/);
	access.resolve();
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(reads, 0);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("ls follows directory links and skips broken links before counting the limit", async (t) => {
	const cwd = scratch(t);
	mkdirSync(join(cwd, "Dir"));
	symlinkSync("Dir", join(cwd, "Alias"));
	symlinkSync("missing", join(cwd, "broken"));
	writeFileSync(join(cwd, "file"), "");
	const result = await createLsToolDefinition(cwd).execute("t", { limit: 3 }, undefined, undefined, { cwd });
	assert.deepEqual(result.content, [{ type: "text", text: "Alias/\nDir/\nfile" }]);
	assert.equal(result.details, undefined);
});

test("find preserves the remote limit notice and full byte and line counts beyond the cap", async () => {
	const cwd = process.cwd();
	const rows = ["a", "b".repeat(DEFAULT_MAX_BYTES), "c\nd", "e", "not counted"];
	const tool = createFindToolDefinition(cwd, {
		operations: {
			exists: () => true,
			glob: (_, root, options) => {
				assert.equal(root, cwd);
				assert.equal(options.limit, 5);
				return rows;
			},
		},
	});
	const result = await tool.execute("id", { pattern: "*", limit: 4 }, undefined, undefined, { cwd });
	assert.deepEqual(
		result.details?.truncation,
		truncateHead(rows.slice(0, 4).join("\n"), { maxLines: Number.MAX_SAFE_INTEGER }),
	);
	assert.deepEqual(result.content, [{ type: "text", text: "a\n\n[4 results limit reached. 50.0KB limit reached]" }]);
});

test("grep keeps trailing context and distinguishes exactly N matches from more", { skip: !getToolPath("rg") }, async (t) => {
	const cwd = scratch(t);
	const path = "log";
	const tool = createGrepToolDefinition(cwd);
	const search = () => tool.execute("t", { path, pattern: "hit", limit: 1, context: 2 }, undefined, undefined, { cwd });
	writeFileSync(join(cwd, path), "before\nhit\nnext\nafter\nend");
	assert.equal((await search()).details, undefined);
	writeFileSync(join(cwd, path), "before\nhit\nhit\nafter\nend");
	const result = await search();
	assert.equal(result.details?.matchLimitReached, 1);
	assert.deepEqual(result.content, [
		{
			type: "text",
			text:
				"log-1- before\nlog:2: hit\nlog-3- hit\nlog-4- after\n\n" +
				"[1 matches limit reached. Use limit=2 for more, or refine pattern]",
		},
	]);
});

test("grep aborts while waiting for a custom directory check", { skip: !getToolPath("rg") }, async () => {
	const cwd = process.cwd();
	const controller = new AbortController();
	const tool = createGrepToolDefinition(cwd, {
		operations: {
			isDirectory() {
				controller.abort();
				return false;
			},
		},
	});
	const result = tool.execute("t", { path: "package.json", pattern: "name" }, controller.signal, undefined, { cwd });
	await assert.rejects(result, /Operation aborted/);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("search releases its abort listener when spawning fails", async (t) => {
	const cwd = scratch(t);
	const { signal } = new AbortController();
	await assert.rejects(runSearch("fd", join(cwd, "missing"), [], cwd, signal, () => {}), /Failed to run fd/);
	assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("truncation preserves blank lines, UTF-8 byte limits and first-line precedence", () => {
	assert.equal(truncateHead("\n\nx", { maxLines: 2 }).content, "\n");
	assert.equal(truncateTail("x\n\n\n", { maxLines: 2 }).content, "\n");
	assert.equal(truncateHead("界\n", { maxLines: 0, maxBytes: 2 }).firstLineExceedsLimit, true);
	assert.equal(truncateTail("x\n界𐐷\n", { maxBytes: 5 }).content, "𐐷");
	assert.equal(truncateTail("first\n界\n", { maxBytes: 3 }).outputBytes, 3);
});
