import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Usage, UserMessage } from "pi-ai";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { sessionGetContextUsage } from "../src/session/agent/inspect.ts";
import { convertToLlm } from "../src/shared/schema/messages.ts";
import { getOrCreatePerfProbe, perfProbe, resetPerfProbe } from "../src/utils/process/perf-probe.ts";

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
	const manager = SessionManager.inMemory("/tmp/pi-perf-probe");
	manager.newSession();
	return manager;
}

test("convertToLlm probe counts calls and message totals", () => {
	resetPerfProbe();
	const batch: UserMessage[] = [
		{ role: "user", content: "a", timestamp: 1 },
		{ role: "user", content: "b", timestamp: 1 },
		{ role: "user", content: "c", timestamp: 1 },
	];
	convertToLlm(batch);
	convertToLlm(batch);
	assert.equal(perfProbe.convertCalls, 2);
	assert.equal(perfProbe.convertMessages, 6);
});

test("buildSessionProjection probe counts full rebuilds; noteAppend covers linear appends", () => {
	resetPerfProbe();
	const manager = inMemoryManager();

	manager.appendMessage(user("one"));
	manager.buildSessionProjection();
	assert.equal(perfProbe.projectionRebuilds, 1);

	manager.buildSessionProjection();
	assert.equal(perfProbe.projectionRebuilds, 1, "cache hit must not increment rebuilds");

	manager.appendMessage(assistant("two"));
	assert.equal(perfProbe.projectionNoteAppends, 1, "linear append must extend the cached projection");
	manager.buildSessionProjection();
	assert.equal(perfProbe.projectionRebuilds, 1, "incremental append must not force a full rebuild");
	assert.equal(perfProbe.projectionNoteAppends, 1, "a projection cache hit must not re-append");

	const oneId = manager.appendMessage(user("three"));
	manager.appendContextEdit(oneId, { content: "edited" });
	manager.buildSessionProjection();
	assert.equal(perfProbe.projectionRebuilds, 2, "structural append must fall back to a full rebuild");

	assert.equal(getOrCreatePerfProbe().projectionRebuilds, 2);
});

test("footer usage follows persisted positions, not object identity or a temporary assistant tail", () => {
	const manager = inMemoryManager();
	const tokens = () => sessionGetContextUsage(manager, 1000)?.tokens;
	const reply = { ...assistant("1234567"), usage: { ...USAGE, totalTokens: 100 } };
	const first = manager.appendMessage(user("1234567"));
	manager.appendMessage(reply);
	manager.appendContextEdit(first, null);
	assert.equal(tokens(), 2);
	manager.appendCustomEntry("metadata");
	manager.appendMessage(reply);
	manager.appendMessage(user("1234567"));
	manager.appendCustomEntry("metadata");
	assert.equal(tokens(), 102);
	const { messages } = manager.buildSessionProjection();
	messages.push(reply);
	assert.equal(tokens(), 8);
	messages.pop();
	assert.equal(tokens(), 102);
});

test("mixed projections keep usage indices aligned and reject replies older than a custom prefix", () => {
	const manager = inMemoryManager();
	const tokens = () => sessionGetContextUsage(manager, 1000)?.tokens;
	const note = { role: "custom", customType: "note", display: true, content: "1234567", timestamp: 1 } as const;
	const reply = { ...assistant("1234567"), usage: { ...USAGE, totalTokens: 100 } };
	manager.appendMessage(note);
	manager.appendMessage(reply);
	manager.appendMessage({ ...note, timestamp: 3 });
	assert.equal(tokens(), 102);
	manager.appendMessage({ ...reply, timestamp: 2 });
	assert.equal(tokens(), 104);
	manager.appendMessage({ ...reply, timestamp: 3 });
	assert.equal(tokens(), 100);
});
