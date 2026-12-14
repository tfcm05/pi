import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createEditToolDefinition } from "../src/tools/files/edit.ts";
import {
	applyEditsToNormalizedContent,
	computeEditsDiff,
	generateDiffString,
	generateEditDiff,
	generateUnifiedPatch,
} from "../src/tools/files/edit-diff.ts";
import { withFileMutationQueue } from "../src/tools/files/file-mutation-queue.ts";
import { createWriteToolDefinition } from "../src/tools/files/write.ts";
import type { EditRenderState } from "../src/tools/renderers/edit.ts";
import { initTheme, theme } from "../src/ui-kit/theme/theme.ts";

function scratch(t: TestContext): string {
	const cwd = mkdtempSync(join(tmpdir(), "pi-mutations-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	return cwd;
}

test("edit matches all ranges against one file and preserves BOM, mixed endings and untouched fuzzy lines", async (t) => {
	const cwd = scratch(t);
	const path = "log";
	const file = join(cwd, path);
	writeFileSync(file, "\ufeff‘unchanged’  \r\nＡ ‘one’ + two  \r\nother\nlast");
	const edits = [
		{ oldText: "last", newText: "end\r\n!" },
		{ oldText: "two", newText: "last" },
		{ oldText: "'one'", newText: "new\nline" },
	];
	const preview = await computeEditsDiff(path, edits, cwd);
	const result = await createEditToolDefinition(cwd).execute("id", { path, edits }, undefined, undefined, { cwd });
	assert.equal(readFileSync(file, "utf8"), "\ufeff‘unchanged’  \r\nA new\r\nline + last\r\nother\nend\n!");
	assert.deepEqual(preview, { diff: result.details?.diff, firstChangedLine: 2 });
	assert.match(result.details!.patch, /\\ No newline at end of file/);
});

test("edit accepts single and JSON-encoded replacements alongside legacy arguments", () => {
	const prepare = createEditToolDefinition(process.cwd()).prepareArguments!;
	const first = { oldText: "a", newText: "b" };
	const second = { oldText: "c", newText: "d" };
	for (const edits of [first, [first], JSON.stringify(first), JSON.stringify([first])]) {
		assert.deepEqual(prepare({ path: "f", edits, ...second }), { path: "f", edits: [first, second] });
	}
	assert.deepEqual(prepare({ path: "f", edits: "invalid" }), { path: "f", edits: "invalid" });
});

test("local write creates missing parents, then truncates the same file on overwrite", async (t) => {
	const cwd = scratch(t);
	const tool = createWriteToolDefinition(cwd);
	const path = "new/nested/file";
	for (const content of ["hello\r\n世界", "x", ""]) {
		await tool.execute("w", { path, content }, undefined, undefined, { cwd });
		assert.equal(readFileSync(join(cwd, path), "utf8"), content);
	}
});

test("exact hits still check fuzzy uniqueness, and overlap errors retain input indices", () => {
	const edit = (...texts: string[]) => texts.map((oldText) => ({ oldText, newText: "new" }));
	assert.throws(() => applyEditsToNormalizedContent("A\nＡ\nA", edit("A"), "f"), /Found 3 occurrences/);
	assert.throws(() => applyEditsToNormalizedContent("abc", edit("bc", "ab"), "f"), /edits\[1\] and edits\[0\] overlap/);
	assert.throws(
		() => applyEditsToNormalizedContent("abc", edit("missing", ""), "f"),
		/edits\[1\].oldText must not be empty/,
	);
	assert.throws(() => applyEditsToNormalizedContent("abc", edit("b", "missing"), "f"), /Could not find edits\[1\]/);
});

test("display, first changed line and patch agree across windows, zero context and missing final LF", () => {
	const rows = Array.from({ length: 999 }, (_, i) => `row ${i};`);
	const before = rows.join("\n");
	const edits = [
		{ oldText: rows[998], newText: "final\n" },
		{ oldText: rows[2], newText: "two\nnew\nlines" },
		{ oldText: `${rows[500]}\n`, newText: "" },
		{ oldText: rows[8], newText: "eight" },
	];
	const { newContent, replacements } = applyEditsToNormalizedContent(before, edits, "file");
	for (const context of [0, 1, 4, 10]) {
		assert.deepEqual(generateEditDiff("file", before, newContent, replacements, context), {
			...generateDiffString(before, newContent, context),
			patch: generateUnifiedPatch("file", before, newContent, context),
		});
	}
	assert.deepEqual(generateDiffString("a\nb\nc\nd\n", "a\nX\nY\nc\nd\n", 1), {
		diff: " 1 a\n-2 b\n+2 X\n+3 Y\n 3 c\n   ...",
		firstChangedLine: 2,
	});
});

test("a pending preview cannot invalidate or replace the final edit result", async (t) => {
	initTheme("dark");
	const cwd = scratch(t);
	const tool = createEditToolDefinition(cwd);
	const args = { path: "f", edits: [{ oldText: "x", newText: "y" }] };
	writeFileSync(join(cwd, args.path), "x");
	const state: EditRenderState = {};
	const ready = Promise.withResolvers<void>();
	const context = {
		args,
		cwd,
		state,
		toolCallId: "id",
		lastComponent: undefined,
		executionStarted: false,
		argsComplete: true,
		isPartial: true,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 0,
		invalidate: ready.resolve,
	};
	tool.renderCall!(args, theme, context);
	await ready.promise;
	assert.deepEqual(state.callComponent?.preview, { diff: "-1 x\n+1 y", firstChangedLine: 1 });
	args.edits[0].newText = "z";
	tool.renderCall!(args, theme, { ...context, invalidate: () => assert.fail("stale preview") });
	const pending = state.callComponent!.request!.controller.signal;
	const details = { diff: "-1 x\n+1 accepted", patch: "", firstChangedLine: 1 };
	const final = { ...context, isPartial: false };
	tool.renderResult!({ content: [], details }, final, theme, final);
	assert.equal(pending.aborted, true);
	tool.renderCall!(args, theme, final);
	assert.equal(state.callComponent?.request, undefined);
	assert.deepEqual(state.callComponent?.preview, { diff: details.diff, firstChangedLine: 1 });
});

test("new files under symlinked directories share a queue", { skip: process.platform === "win32" }, async (t) => {
	const cwd = scratch(t);
	mkdirSync(join(cwd, "real"));
	symlinkSync("real", join(cwd, "alias"));
	const gate = Promise.withResolvers<void>();
	const events: string[] = [];
	const writes = ["alias", "real", "alias"].map((dir, index) =>
		withFileMutationQueue(join(cwd, dir, "nested", "file"), async () => {
			events.push(`start${index}`);
			await gate.promise;
			events.push(`end${index}`);
		}),
	);
	await withFileMutationQueue(join(cwd, "different"), async () => gate.resolve());
	await Promise.all(writes);
	assert.deepEqual(events, ["start0", "end0", "start1", "end1", "start2", "end2"]);
});

test("failed registrations and rejected mutations do not poison subsequent writes", async (t) => {
	const cwd = scratch(t);
	const file = join(cwd, "f");
	const first = withFileMutationQueue(file, async () => {
		throw new Error("failed");
	});
	const invalid = withFileMutationQueue(`${file}\0`, async () => assert.fail("invalid path"));
	const next = withFileMutationQueue(file, async () => "ok");
	await Promise.all([assert.rejects(first, /failed/), assert.rejects(invalid, { code: "ERR_INVALID_ARG_VALUE" })]);
	assert.equal(await next, "ok");
});

test("abort waits for custom writeFile to settle before the next edit reads the file", async (t) => {
	const cwd = scratch(t);
	const path = "file";
	const controller = new AbortController();
	const gate = Promise.withResolvers<void>();
	const events: string[] = [];
	const write = createWriteToolDefinition(cwd, {
		operations: {
			async mkdir(dir) {
				assert.equal(dir, cwd);
			},
			async writeFile(file, text) {
				events.push("writing");
				controller.abort();
				await gate.promise;
				writeFileSync(file, text);
				events.push("written");
			},
		},
	});
	const first = write.execute("w", { path, content: "old" }, controller.signal, undefined, { cwd });
	const edits = [{ oldText: "old", newText: "new" }];
	const second = createEditToolDefinition(cwd).execute("e", { path, edits }, undefined, undefined, { cwd });
	await withFileMutationQueue(join(cwd, "other"), async () => {
		events.push("other");
		gate.resolve();
	});
	await assert.rejects(first, /Operation aborted/);
	await second;
	assert.deepEqual(events, ["writing", "other", "written"]);
	assert.equal(readFileSync(join(cwd, path), "utf8"), "new");
});
