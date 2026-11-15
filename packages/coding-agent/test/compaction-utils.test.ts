/**
 * Compaction's file-operation ledger: it decides which files a summary records as
 * read versus modified, including the calls a codemode script makes internally.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "pi-agent-core";
import { computeFileLists, createFileOps, extractFileOpsFromMessage } from "../src/session/compaction/utils.ts";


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
