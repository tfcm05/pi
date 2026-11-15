/**
 * getEntryIdByMessage(): the memoized projection view that replaced the
 * `_entryIdsByMessage` WeakMap side channel.
 *
 * 这些用例钉住原 WeakMap 提供的语义（对应三个前置条件）：
 *  1. after a projection refresh (branch/compaction/edit), mapping stays correct without
 *     any backfill step;
 *  2. lookup stays O(1) and stays correct across repeated appends;
 *  3. streaming-tail messages (not yet appended) resolve to undefined — "not persisted".
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "pi-ai";
import { SessionManager } from "../src/persistence/session-manager.ts";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";

const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.parse(TIMESTAMP) };
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "test",
		model: "test",
		usage: USAGE,
		stopReason: "stop",
		timestamp: Date.parse(TIMESTAMP),
	};
}

function toolResult(callId: string): ToolResultMessage {
	return { role: "toolResult", toolCallId: callId, toolName: "t", content: [{ type: "text", text: "r" }], timestamp: Date.parse(TIMESTAMP) } as ToolResultMessage;
}

function inMemoryManager(): SessionManager {
	const manager = SessionManager.inMemory("/tmp/pi-entry-ids-by-message");
	manager.newSession();
	return manager;
}

test("appended messages resolve to their entry id", () => {
	const manager = inMemoryManager();
	const message = user("hello");
	const entryId = manager.appendMessage(message);

	assert.equal(manager.getEntryIdByMessage(message), entryId);
});

test("streaming-tail message (never appended) resolves to undefined", () => {
	const manager = inMemoryManager();
	manager.appendMessage(user("persisted"));
	const tail = assistant("still streaming, not persisted");

	assert.equal(manager.getEntryIdByMessage(tail), undefined);
});

test("mapping survives a projection refresh (branch switch) without backfill", () => {
	const manager = inMemoryManager();
	const root = manager.appendMessage(user("root"));
	const childMessage = assistant("child");
	const childId = manager.appendMessage(childMessage);

	// Prime the memoized view, then branch away and back.
	manager.branch(root);
	assert.equal(manager.getEntryIdByMessage(childMessage), undefined, "branched-away message leaves the projection");
	manager.branch(childId);
	assert.equal(manager.getEntryIdByMessage(childMessage), childId, "branching back restores the mapping");
	assert.equal(manager.getEntryIdByMessage(manager.buildSessionProjection().messages[0]), root);
});

test("mapping follows context-edit replaced copies to the same source entry", () => {
	const manager = inMemoryManager();
	const message = user("original");
	const entryId = manager.appendMessage(message);
	manager.appendContextEdit(entryId, { content: "edited" });

	const projection = manager.buildSessionProjection();
	const editedCopy = projection.messages.find((m) => m !== message);
	assert.ok(editedCopy, "the edit must produce a replacement copy");
	assert.equal(manager.getEntryIdByMessage(editedCopy!), entryId, "replacement copy maps to the same source entry");
});

test("mapping stays correct across interleaved appends (no stale memo)", () => {
	const manager = inMemoryManager();
	const first = user("first");
	const firstId = manager.appendMessage(first);
	assert.equal(manager.getEntryIdByMessage(first), firstId);

	const second = assistant("second");
	const secondId = manager.appendMessage(second);
	assert.equal(manager.getEntryIdByMessage(first), firstId);
	assert.equal(manager.getEntryIdByMessage(second), secondId);
});

test("toolResult messages resolve through the same view", () => {
	const manager = inMemoryManager();
	const call = assistant("with tool call");
	(call.content as unknown[]).push({ type: "toolCall", id: "call_1", name: "t", arguments: {} } as never);
	const assistantId = manager.appendMessage(call);
	const result = toolResult("call_1");
	const resultId = manager.appendMessage(result);

	assert.equal(manager.getEntryIdByMessage(call), assistantId);
	assert.equal(manager.getEntryIdByMessage(result), resultId);
});

test("compaction keeps pre-compaction retained messages mapped", () => {
	const manager = inMemoryManager();
	const dropped = user("dropped");
	manager.appendMessage(dropped);
	const kept = user("kept");
	const keptId = manager.appendMessage(kept);
	manager.appendCompaction("summary", keptId, 10);

	assert.equal(manager.getEntryIdByMessage(kept), keptId, "retained message survives compaction with its mapping");
	assert.equal(manager.getEntryIdByMessage(dropped), undefined, "summarized-away message leaves the projection");
});
