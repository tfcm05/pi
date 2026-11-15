/**
 * Compaction's pure helpers: the file-operation ledger and the serializer that turns a
 * conversation into the summarizer's input.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "pi-agent-core";
import type { Message } from "pi-ai";
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessage,
	formatFileOperations,
	serializeConversation,
} from "../src/session/compaction/utils.ts";

test("file ops: nested codemode calls count as file operations", () => {
	// A codemode script's inner read/edit/write never appear as assistant tool calls.
	const result = {
		role: "toolResult",
		toolCallId: "codemode-1",
		toolName: "codemode",
		content: [],
		isError: false,
		timestamp: 0,
		nestedCalls: {
			calls: [
				{ id: "codemode-1/1", name: "read", arguments: { path: "a.ts" }, status: "ok" },
				{ id: "codemode-1/2", name: "edit", arguments: { path: "b.ts", edits: [] }, status: "ok" },
				{ id: "codemode-1/3", name: "write", argumentsBytes: 40000, status: "ok" },
			],
			complete: false,
		},
	} as unknown as AgentMessage;

	const fileOps = createFileOps();
	extractFileOpsFromMessage(result, fileOps);
	assert.deepEqual(computeFileLists(fileOps), { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] });
});

test("file ops: a file that was read then written is modified, not read", () => {
	const fileOps = createFileOps();
	const assistant = (calls: [string, string][]) =>
		({
			role: "assistant",
			content: calls.map(([name, path], i) => ({ type: "toolCall", id: `c${i}`, name, arguments: { path } })),
		}) as unknown as AgentMessage;

	extractFileOpsFromMessage(assistant([["read", "same.ts"], ["write", "same.ts"], ["read", "only.ts"]]), fileOps);
	assert.deepEqual(computeFileLists(fileOps), { readFiles: ["only.ts"], modifiedFiles: ["same.ts"] });
});

test("file ops: formatted as the XML sections the prompt asks for", () => {
	assert.equal(formatFileOperations([], []), "");
	assert.equal(
		formatFileOperations(["a.ts"], ["b.ts"]),
		"\n\n<read-files>\na.ts\n</read-files>\n\n<modified-files>\nb.ts\n</modified-files>",
	);
});

test("serialize: assistant text, tool calls and results, with thinking omitted", () => {
	const messages = [
		{ role: "user", content: [{ type: "text", text: "do the thing" }] },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "SECRET REASONING" },
				{ type: "text", text: "on it" },
				{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
			],
		},
		{ role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "file body" }] },
	] as unknown as Message[];

	const out = serializeConversation(messages);
	assert.match(out, /\[User\]: do the thing/);
	assert.match(out, /\[Assistant\]: on it/);
	assert.match(out, /\[Assistant tool calls\]: read\(path="a\.ts"\)/);
	assert.match(out, /\[Tool result\]: file body/);
	// Replayed thinking is often not in the model's live context.
	assert.doesNotMatch(out, /SECRET REASONING/);
});

test("serialize: an oversized tool result is truncated with an explicit marker", () => {
	const body = "x".repeat(2001);
	const out = serializeConversation([
		{ role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: body }] },
	] as unknown as Message[]);

	assert.match(out, /\[\.\.\. 1 more characters truncated\]$/, "the model must be told the text is partial");
	assert.ok(out.length < 2200, `serialized result should stay near the 2000-char cap, got ${out.length}`);
});
