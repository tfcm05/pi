import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Usage, UserMessage } from "pi-ai";
import { SessionManager } from "../src/persistence/session-manager.ts";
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
