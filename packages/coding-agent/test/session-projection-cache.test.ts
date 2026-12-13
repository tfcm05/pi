/**
 * SessionManager memoizes buildSessionProjection() and getBranch() per leaf. These
 * tests pin the invalidation contract: every mutation that can change the resolved
 * context must drop the caches, otherwise callers silently read stale session state.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Usage, UserMessage } from "pi-ai";
import { SessionManager } from "../src/persistence/session-manager.ts";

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

test("bursts of appends never change a previously returned branch or projection", () => {
	const manager = inMemoryManager();
	manager.appendMessage(user("root"));
	const branch = manager.getBranch();
	const projection = manager.buildSessionProjection();
	assert.equal(manager.getEntryIdByMessage(projection.messages[0]), branch[0].id);
	for (let i = 0; i < 50; i++) manager.appendMessage(user(String(i)));
	const middle = manager.buildSessionContext();
	const last = assistant("done");
	const id = manager.appendMessage(last);
	assert.equal(branch.length, 1);
	assert.equal(projection.messages.length, 1);
	assert.equal(projection.entries.length, 1);
	assert.equal(projection.model, null);
	assert.equal(middle.messages.length, 51);
	assert.equal(manager.getBranch().length, 52);
	assert.equal(manager.buildSessionContext().messages.at(-1), last);
	assert.equal(manager.getEntryIdByMessage(last), id);
});
test("a mutated projection cache is dropped on the next append", () => {
	const manager = inMemoryManager();
	manager.appendMessage(user("hello"));
	const cached = manager.buildSessionProjection();
	cached.messages.push(user("ghost"));

	manager.appendMessage(assistant("kept"));
	const after = manager.buildSessionProjection();

	assert.notEqual(after, cached);
	assert.equal(after.messages.length, 2);
	assert.equal(after.messages[0]?.role, "user");
	assert.equal(after.messages[0] && "content" in after.messages[0] ? after.messages[0].content : undefined, "hello");
	assert.equal(
		after.messages.some((message) => "content" in message && message.content === "ghost"),
		false,
	);
	assert.equal(after.messages[1]?.role, "assistant");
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

test("branch path identity is stable across repeated reads", () => {
	const manager = inMemoryManager();
	manager.appendMessage(user("hello"));

	const first = manager.getBranch();
	const second = manager.getBranch();
	assert.equal(first, second, "unchanged state must return the memoized branch path");
});

test("appendMessage invalidates the memoized branch path", () => {
	const manager = inMemoryManager();
	manager.appendMessage(user("first"));
	const before = manager.getBranch();
	assert.equal(before.length, 1);

	manager.appendMessage(assistant("second"));
	const after = manager.getBranch();
	assert.notEqual(after, before, "a new entry must produce a new branch array");
	assert.equal(after.length, 2);
});

test("branch invalidates the memoized branch path", () => {
	const manager = inMemoryManager();
	const rootId = manager.appendMessage(user("root"));
	manager.appendMessage(assistant("child"));
	assert.equal(manager.getBranch().length, 2);

	manager.branch(rootId);
	assert.equal(manager.getBranch().length, 1, "branching back to root must drop the child from the path");
});

test("resetLeaf invalidates the memoized branch path", () => {
	const manager = inMemoryManager();
	manager.appendMessage(user("root"));
	assert.equal(manager.getBranch().length, 1);

	manager.resetLeaf();
	assert.equal(manager.getBranch().length, 0, "a reset leaf resolves to an empty branch");
});

test("appending after a branch does not resurrect the abandoned branch path", () => {
	const manager = inMemoryManager();
	const rootId = manager.appendMessage(user("root"));
	manager.appendMessage(assistant("abandoned"));
	manager.branch(rootId);
	manager.appendMessage(assistant("kept"));

	const branch = manager.getBranch();
	assert.equal(branch.length, 2, "root plus the kept child only");
	assert.equal(branch[1].type, "message");
	if (branch[1].type === "message" && branch[1].message.role === "assistant") {
		assert.equal(branch[1].message.content[0]?.type === "text" ? branch[1].message.content[0].text : "", "kept");
	}
});

test("getBranch(fromId) bypasses the branch path cache", () => {
	const manager = inMemoryManager();
	const rootId = manager.appendMessage(user("root"));
	manager.appendMessage(assistant("child"));

	const first = manager.getBranch(rootId);
	const second = manager.getBranch(rootId);
	assert.notEqual(first, second, "explicit fromId walks must not share memoized arrays");
	assert.deepEqual(first, second);
});
