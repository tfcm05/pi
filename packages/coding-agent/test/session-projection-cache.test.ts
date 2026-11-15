/**
 * SessionManager memoizes buildSessionProjection() per leaf. These tests pin the
 * invalidation contract: every mutation that can change the resolved context must
 * drop the cache, otherwise callers silently send a stale context to the model.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Usage, UserMessage } from "pi-ai";
import { SessionManager } from "../src/persistence/session-manager.ts";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";

const USAGE: Usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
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
		timestamp: 1,
	};
}

function inMemoryManager(): SessionManager {
	const manager = SessionManager.inMemory("/tmp/pi-projection-cache");
	manager.newSession();
	return manager;
}

test("projection identity is stable across repeated reads", () => {
	const manager = inMemoryManager();
	manager.appendMessage(user("hello"));

	const first = manager.buildSessionProjection();
	const second = manager.buildSessionProjection();
	assert.equal(first, second, "unchanged state must return the memoized projection");
});

test("appendMessage invalidates the memoized projection", () => {
	const manager = inMemoryManager();
	manager.appendMessage(user("first"));
	const before = manager.buildSessionProjection();
	assert.equal(before.messages.length, 1);

	manager.appendMessage(assistant("second"));
	const after = manager.buildSessionProjection();
	assert.notEqual(after, before, "a new entry must produce a new projection object");
	assert.equal(after.messages.length, 2);
});

test("branch invalidates the memoized projection", () => {
	const manager = inMemoryManager();
	const rootId = manager.appendMessage(user("root"));
	manager.appendMessage(assistant("child"));
	assert.equal(manager.buildSessionProjection().messages.length, 2);

	manager.branch(rootId);
	assert.equal(
		manager.buildSessionProjection().messages.length,
		1,
		"branching back to root must drop the child from context",
	);
});

test("resetLeaf invalidates the memoized projection", () => {
	const manager = inMemoryManager();
	manager.appendMessage(user("root"));
	assert.equal(manager.buildSessionProjection().messages.length, 1);

	manager.resetLeaf();
	assert.equal(manager.buildSessionProjection().messages.length, 0, "a reset leaf resolves to an empty context");
});

test("branchWithSummary keeps projection and context in agreement", () => {
	const manager = inMemoryManager();
	const rootId = manager.appendMessage(user("root"));
	manager.appendMessage(assistant("child"));
	assert.equal(manager.buildSessionProjection().messages.length, 2);

	manager.branchWithSummary(rootId, "abandoned path summary");
	const projection = manager.buildSessionProjection();
	assert.equal(projection.messages.length, 2, "root plus the branch summary message");
	assert.deepEqual(manager.buildSessionContext().messages, projection.messages);
});

test("appending after a branch does not resurrect the abandoned path", () => {
	const manager = inMemoryManager();
	const rootId = manager.appendMessage(user("root"));
	manager.appendMessage(assistant("abandoned"));
	manager.branch(rootId);
	manager.appendMessage(assistant("kept"));

	const messages = manager.buildSessionProjection().messages;
	assert.equal(messages.length, 2, "root plus the kept child only");
	assert.equal(manager.buildSessionContext().messages.length, 2);
});
