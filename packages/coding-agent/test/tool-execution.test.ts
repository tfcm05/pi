/**
 * Tool execution boundary: `ctx.cwd` redirects the operation, and `wrapToolDefinition` forwards
 * every declared field unchanged.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createAllToolDefinitions, createCodingTools } from "../src/tools/index.ts";
import { wrapToolDefinition } from "../src/tools/tool-definition-wrapper.ts";

const scratch = mkdtempSync(join(tmpdir(), "pi-tools-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("ctx.cwd redirects the tool, not the definition's cwd", async () => {
	// The definition is built against a different directory; only `ctx.cwd` points at the file.
	const definitions = createAllToolDefinitions(join(scratch, "definitely-not-here"));
	writeFileSync(join(scratch, "hello.txt"), "hello\nworld\n");

	// `ctx` reaches the definition through the factory, not as an extra execute() argument.
	const asScratch = () => ({ cwd: scratch });
	const read = wrapToolDefinition(definitions.read, asScratch);
	const result = await read.execute("call-1", { path: "hello.txt" }, undefined, undefined);

	assert.match(JSON.stringify(result.content), /hello\\nworld/);

	const edit = wrapToolDefinition(definitions.edit, asScratch);
	await edit.execute("call-2", { path: "hello.txt", edits: [{ oldText: "world", newText: "there" }] }, undefined, undefined);
	assert.equal(readFileSync(join(scratch, "hello.txt"), "utf8"), "hello\nthere\n");
});

test("edits are matched against the original file, not incrementally", async () => {
	writeFileSync(join(scratch, "multi.txt"), "a\nb\nc\n");
	const edit = wrapToolDefinition(createAllToolDefinitions(scratch).edit);

	await edit.execute(
		"call-3",
		{
			path: "multi.txt",
			edits: [
				{ oldText: "a", newText: "A" },
				{ oldText: "c", newText: "C" },
			],
		},
		undefined,
		undefined,
	);
	assert.equal(readFileSync(join(scratch, "multi.txt"), "utf8"), "A\nb\nC\n");
});

test("an empty edit list is rejected rather than silently writing nothing", async () => {
	writeFileSync(join(scratch, "empty.txt"), "x\n");
	const edit = wrapToolDefinition(createAllToolDefinitions(scratch).edit);

	await assert.rejects(
		edit.execute("call-4", { path: "empty.txt", edits: [] }, undefined, undefined),
		/edits must contain at least one replacement/,
	);
	assert.equal(readFileSync(join(scratch, "empty.txt"), "utf8"), "x\n");
});

test("wrapToolDefinition forwards the declared fields unchanged", () => {
	// A wrapper that drops a field degrades the tool without failing to compile.
	const { read, bash, edit, write, grep } = createAllToolDefinitions(process.cwd());
	for (const definition of [read, bash, edit, write]) {
		const wrapped = wrapToolDefinition(definition);
		assert.equal(wrapped.name, definition.name);
		assert.equal(wrapped.description, definition.description);
		assert.equal(wrapped.parameters, definition.parameters);
		assert.equal(wrapped.prepareArguments, definition.prepareArguments);
		assert.equal(wrapped.constrainedSampling, definition.constrainedSampling);
		assert.deepEqual(definition.constrainedSampling, { type: "json_schema", strict: "prefer" });
		assert.equal((wrapped as { promptSnippet?: string }).promptSnippet, definition.promptSnippet);
		assert.deepEqual((wrapped as { promptGuidelines?: string[] }).promptGuidelines, definition.promptGuidelines);
	}
	// Explicit opt-out survives wrapping.
	assert.equal(wrapToolDefinition({ ...read, constrainedSampling: false }).constrainedSampling, false);
	assert.equal(grep.constrainedSampling, undefined);
});

test("createCodingTools bash AgentTool keeps promptSnippet and promptGuidelines", () => {
	const tools = createCodingTools(process.cwd());
	assert.deepEqual(tools.map((tool) => tool.name), ["read", "bash", "edit", "write"]);
	const bash = tools.find((tool) => tool.name === "bash");
	assert.ok(bash);
	const definition = createAllToolDefinitions(process.cwd()).bash;
	assert.equal((bash as { promptSnippet?: string }).promptSnippet, definition.promptSnippet);
	assert.deepEqual((bash as { promptGuidelines?: string[] }).promptGuidelines, definition.promptGuidelines);
	assert.ok(definition.promptSnippet);
	assert.ok(definition.promptGuidelines && definition.promptGuidelines.length > 0);
});

