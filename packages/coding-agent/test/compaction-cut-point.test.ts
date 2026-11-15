/**
 * Compaction: whether to compact, and where to cut. The summarization call itself needs a model
 * stream and is not exercised here.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "pi-agent-core";
import { DEFAULT_COMPACTION_SETTINGS, findCutPoint, shouldCompact } from "../src/session/compaction/compaction.ts";
import type { SessionEntry } from "../src/persistence/session-manager.ts";

/** A session entry carrying one context-visible message. */
function entry(id: string, message: AgentMessage): SessionEntry {
	return { type: "message", id, parentId: null, timestamp: "", message } as SessionEntry;
}

const user = (id: string, chars = 400) =>
	entry(id, { role: "user", content: [{ type: "text", text: "u".repeat(chars) }], timestamp: 0 });
const assistant = (id: string, chars = 400) =>
	entry(id, {
		role: "assistant",
		content: [{ type: "text", text: "a".repeat(chars) }],
		timestamp: 0,
	} as AgentMessage);
const toolCall = (id: string) =>
	entry(id, {
		role: "assistant",
		content: [{ type: "toolCall", id: "tc", name: "read", arguments: { path: "a.ts" } }],
		api: "openai-responses",
		provider: "test",
		model: "test",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: 0,
	} as AgentMessage);
const toolResult = (id: string, chars = 400) =>
	entry(id, {
		role: "toolResult",
		toolCallId: "tc",
		toolName: "read",
		content: [{ type: "text", text: "r".repeat(chars) }],
		timestamp: 0,
	} as AgentMessage);

test("threshold: compacts only past context window minus reserve", () => {
	const settings = { enabled: true, reserveTokens: 1000, keepRecentTokens: 500 };
	assert.equal(shouldCompact(9000, 10000, settings), false, "exactly at the reserve is not yet over");
	assert.equal(shouldCompact(9001, 10000, settings), true);
	assert.equal(
		shouldCompact(100, 10000, { ...settings, enabled: false }),
		false,
		"disabled compaction must never fire, however full the window",
	);
});

test("cut point: never lands on a tool result", () => {
	// The oversized tool result is last, so only the cut-point rule can keep the cut off it.
	const entries = [user("u0"), assistant("a0"), user("u1"), toolCall("a1"), toolResult("t1", 60_000)];
	const cut = findCutPoint(entries, 0, entries.length, 100);

	const kept = entries[cut.firstKeptEntryIndex] as { message: AgentMessage };
	assert.notEqual(kept.message.role, "toolResult");
	assert.equal(cut.firstKeptEntryIndex, 3, "the assistant tool call is kept together with its result");
});

test("cut point: keeps the recent tail and reports a split turn", () => {
	const entries: SessionEntry[] = [];
	for (let i = 0; i < 12; i++) entries.push(user(`u${i}`), assistant(`a${i}`));
	// 100 tokens of budget against ~24 messages of 400 chars: the cut must be near the end.
	const cut = findCutPoint(entries, 0, entries.length, 100);

	assert.ok(cut.firstKeptEntryIndex > 0, "must not keep everything");
	assert.ok(
		entries.length - cut.firstKeptEntryIndex <= 3,
		`should keep only the tail, kept ${entries.length - cut.firstKeptEntryIndex}`,
	);
	assert.equal(typeof cut.turnStartIndex, "number");
});

test("cut point: an empty window keeps from the start rather than cutting at a guess", () => {
	const entries = [user("u0"), assistant("a0")];
	const cut = findCutPoint(entries, 0, entries.length, 1_000_000);
	assert.equal(cut.firstKeptEntryIndex, 0);
	assert.equal(cut.isSplitTurn, false);
	assert.deepEqual(DEFAULT_COMPACTION_SETTINGS, { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 });
});
