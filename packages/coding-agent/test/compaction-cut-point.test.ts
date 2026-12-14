/**
 * Compaction: whether to compact, and where to cut. The summarization call itself needs a model
 * stream and is not exercised here. The cut is asserted through `prepareCompaction`, the one
 * implementation the compaction path runs; it returns the entry to keep first.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "pi-agent-core";
import {
	DEFAULT_COMPACTION_SETTINGS,
	estimateContextTokens,
	estimateProjectedContextTokens,
	findCutPoint,
	findTurnStartIndex,
	prepareCompaction,
	shouldCompact,
} from "../src/session/compaction/compaction.ts";
import { selectContextEntries } from "../src/persistence/session-context-entries.ts";
import { buildSessionProjection } from "../src/persistence/session-projection.ts";
import type { SessionEntry } from "../src/shared/schema/session-entry.ts";
import type { ResolvedCompactionSettings } from "../src/shared/schema/compaction-types.ts";

const SETTINGS: ResolvedCompactionSettings = {
	enabled: true,
	reserveTokens: 1000,
	keepRecentTokens: 500,
	skipCustomTypes: [],
	trackCommands: [],
};

/** A session entry carrying one context-visible message, chained to its predecessor. */
function chain(entries: { id: string; message: AgentMessage }[]): SessionEntry[] {
	return entries.map(({ id, message }, index) => ({
		type: "message",
		id,
		parentId: index === 0 ? undefined : entries[index - 1].id,
		timestamp: "",
		message,
	})) as SessionEntry[];
}

const user = (id: string, chars = 400) => ({
	id,
	message: { role: "user", content: [{ type: "text", text: "u".repeat(chars) }], timestamp: 0 } as AgentMessage,
});
const assistant = (id: string, chars = 400) => ({
	id,
	message: {
		role: "assistant",
		content: [{ type: "text", text: "a".repeat(chars) }],
		api: "openai-responses",
		provider: "test",
		model: "test",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	} as AgentMessage,
});
const toolCall = (id: string) => ({
	id,
	message: {
		role: "assistant",
		content: [{ type: "toolCall", id: "tc", name: "read", arguments: { path: "a.ts" } }],
		api: "openai-responses",
		provider: "test",
		model: "test",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: 0,
	} as AgentMessage,
});
const toolResult = (id: string, chars = 400) => ({
	id,
	message: {
		role: "toolResult",
		toolCallId: "tc",
		toolName: "read",
		content: [{ type: "text", text: "r".repeat(chars) }],
		timestamp: 0,
	} as AgentMessage,
});

/** The cut, as the compaction path sees it: which entry stays, and how much. */
const cut = (entries: SessionEntry[], keepRecentTokens: number) => {
	const preparation = prepareCompaction(entries, { ...SETTINGS, keepRecentTokens });
	assert.ok(preparation, "the session must be compactable");
	return preparation;
};

test("threshold: compacts only past context window minus reserve", () => {
	const settings = { ...SETTINGS };
	assert.equal(shouldCompact(9000, 10000, settings), false, "exactly at the reserve is not yet over");
	assert.equal(shouldCompact(9001, 10000, settings), true);
	assert.equal(
		shouldCompact(100, 10000, { ...settings, enabled: false }),
		false,
		"disabled compaction must never fire, however full the window",
	);
});

test("threshold: a percent follows the window, a token reserve does not", () => {
	const base = { ...SETTINGS };
	// 90% of a 200k window leaves 20k: usage under 180k does not compact.
	assert.equal(shouldCompact(179_000, 200_000, { ...base, thresholdPercent: 90 }), false);
	assert.equal(shouldCompact(180_001, 200_000, { ...base, thresholdPercent: 90 }), true);
	// Same setting on a 1M window: the threshold moves with it instead of staying 20k below.
	assert.equal(shouldCompact(500_000, 1_000_000, { ...base, thresholdPercent: 90 }), false);
	assert.equal(shouldCompact(900_001, 1_000_000, { ...base, thresholdPercent: 90 }), true);
	// The percent wins when both are set, so one session cannot carry two thresholds.
	assert.equal(shouldCompact(100_000, 200_000, { ...base, thresholdPercent: 90, reserveTokens: 190_000 }), false);
	// Unset: the token reserve decides, as before.
	assert.equal(shouldCompact(199_000, 200_000, { ...base, reserveTokens: 16_384 }), true);
});

test("the public cut reports what the compaction path does", () => {
	// `findCutPoint` is part of the package surface; the compaction path uses the
	// projection-aware implementation. One algorithm, two shapes: they must agree.
	const fixtures = [
		chain([user("u0"), assistant("a0"), user("u1"), toolCall("a1"), toolResult("t1", 60_000)]),
		chain(Array.from({ length: 12 }, (_, i) => [user(`u${i}`), assistant(`a${i}`)]).flat()),
		chain([user("u0"), assistant("a0")]),
	];
	for (const entries of fixtures) {
		for (const keepRecentTokens of [100, 500, 1_000_000]) {
			const settings = { ...SETTINGS, keepRecentTokens };
			const publicCut = findCutPoint(entries, 0, entries.length, keepRecentTokens);
			const preparation = prepareCompaction(entries, settings);
			if (!preparation) {
				assert.equal(publicCut.firstKeptEntryIndex, 0, "nothing to summarize means the whole session is kept");
				assert.equal(publicCut.isSplitTurn, false);
				continue;
			}
			const internal = entries.findIndex((entry) => entry.id === preparation.firstKeptEntryId);
			assert.equal(publicCut.firstKeptEntryIndex, internal);
			assert.equal(publicCut.isSplitTurn, preparation.isSplitTurn);
			if (publicCut.isSplitTurn) {
				assert.equal(findTurnStartIndex(entries, internal, 0), publicCut.turnStartIndex);
			}
		}
	}
});

test("cut point: never lands on a tool result", () => {
	// The oversized tool result is last, so only the cut-point rule can keep the cut off it.
	const entries = chain([user("u0"), assistant("a0"), user("u1"), toolCall("a1"), toolResult("t1", 60_000)]);
	const preparation = cut(entries, 100);

	assert.equal(preparation.firstKeptEntryId, "a1", "the assistant tool call is kept together with its result");
	// The cut lands inside the turn that started at u1, so its head is summarized apart.
	assert.equal(preparation.isSplitTurn, true);
});

test("cut point: keeps the recent tail and reports a split turn", () => {
	const messages: { id: string; message: AgentMessage }[] = [];
	for (let i = 0; i < 12; i++) {
		messages.push(user(`u${i}`), assistant(`a${i}`));
	}
	const entries = chain(messages);
	// 100 tokens of budget against 24 messages of ~100 tokens each: the cut lands near the end.
	const preparation = cut(entries, 100);
	const firstKept = entries.findIndex((entry) => entry.id === preparation.firstKeptEntryId);

	assert.ok(firstKept > 0, "must not keep everything");
	assert.ok(entries.length - firstKept <= 3, `should keep only the tail, kept ${entries.length - firstKept}`);
	assert.equal(preparation.isSplitTurn, true, "the cut lands on an assistant message, inside a turn");
	assert.ok(preparation.turnPrefixMessages.length > 0, "the part of that turn above the cut is reported apart");
});

test("cut point: a budget larger than the session leaves nothing to compact", () => {
	// The cut lands at the start, so the history to summarize is empty: no compaction entry.
	const entries = chain([user("u0"), assistant("a0")]);
	assert.equal(prepareCompaction(entries, { ...SETTINGS, keepRecentTokens: 1_000_000 }), undefined);
	assert.deepEqual(DEFAULT_COMPACTION_SETTINGS, {
		enabled: true,
		reserveTokens: 16384,
		keepRecentTokens: 20000,
		skipCustomTypes: [],
		trackCommands: [],
	});
});

function projectPath(entries: SessionEntry[]) {
	return buildSessionProjection(entries.at(-1)?.id ?? null, new Map(entries.map((entry) => [entry.id, entry])));
}

test("prepareCompaction: an aligned projection matches a path-only build", () => {
	const messages: { id: string; message: AgentMessage }[] = [];
	for (let i = 0; i < 12; i++) {
		messages.push(user(`u${i}`), assistant(`a${i}`));
	}
	const entries = chain(messages);
	const settings = { ...SETTINGS, keepRecentTokens: 100 };
	const fromPath = prepareCompaction(entries, settings);
	const fromProjection = prepareCompaction(entries, settings, projectPath(entries));
	assert.ok(fromPath);
	assert.deepEqual(fromProjection, fromPath);
});

test("prepareCompaction: a stale or missing projection falls back to the path", () => {
	const messages: { id: string; message: AgentMessage }[] = [];
	for (let i = 0; i < 12; i++) {
		messages.push(user(`u${i}`), assistant(`a${i}`));
	}
	const entries = chain(messages);
	const settings = { ...SETTINGS, keepRecentTokens: 100 };
	const expected = prepareCompaction(entries, settings);
	assert.ok(expected);

	assert.deepEqual(prepareCompaction(entries, settings, undefined), expected);

	const staleHead = entries.slice(0, 4);
	const staleProjection = projectPath(staleHead);
	const fromStale = prepareCompaction(entries, settings, staleProjection);
	assert.deepEqual(fromStale, expected);
	const staleResult = prepareCompaction(staleHead, settings);
	assert.notEqual(staleResult?.firstKeptEntryId, expected.firstKeptEntryId);

	const dirty = projectPath(entries);
	dirty.messages.push({
		role: "user",
		content: [{ type: "text", text: "x".repeat(20_000) }],
		timestamp: 0,
	});
	// Valid assistant usage would hide a dirty trailing message, so drop it.
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			entry.message.usage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			entry.message.stopReason = "error";
		}
	}
	const expectedWithoutUsage = prepareCompaction(entries, settings);
	assert.ok(expectedWithoutUsage);
	const fromDirty = prepareCompaction(entries, settings, dirty);
	assert.deepEqual(fromDirty, expectedWithoutUsage);
	assert.notEqual(estimateProjectedContextTokens(dirty, entries).tokens, expectedWithoutUsage.tokensBefore);
});

test("prepareCompaction: same-length projection with different sourceEntry falls back", () => {
	const messages: { id: string; message: AgentMessage }[] = [];
	for (let i = 0; i < 12; i++) {
		messages.push(user(`u${i}`), assistant(`a${i}`));
	}
	const entries = chain(messages);
	const settings = { ...SETTINGS, keepRecentTokens: 100 };
	const expected = prepareCompaction(entries, settings);
	assert.ok(expected);

	// Same ids and message count, different objects and much larger text.
	const impostors = chain(
		messages.map(({ id, message }) => {
			if (message.role !== "user") return { id, message };
			const text = "u".repeat(20_000);
			return {
				id,
				message: { ...message, content: [{ type: "text", text }] } as AgentMessage,
			};
		}),
	);
	const impostorProjection = projectPath(impostors);
	assert.equal(impostorProjection.messages.length, projectPath(entries).messages.length);

	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			entry.message.usage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			entry.message.stopReason = "error";
		}
	}
	for (const entry of impostors) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			entry.message.usage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			entry.message.stopReason = "error";
		}
	}
	const expectedWithoutUsage = prepareCompaction(entries, settings);
	assert.ok(expectedWithoutUsage);
	const fromImpostor = prepareCompaction(entries, settings, impostorProjection);
	assert.deepEqual(fromImpostor, expectedWithoutUsage);
	assert.notEqual(
		estimateProjectedContextTokens(impostorProjection, impostors).tokens,
		expectedWithoutUsage.tokensBefore,
	);
});

test("prepareCompaction: same-length replacement of messages[i] falls back", () => {
	const messages: { id: string; message: AgentMessage }[] = [];
	for (let i = 0; i < 12; i++) {
		messages.push(user(`u${i}`), assistant(`a${i}`));
	}
	const entries = chain(messages);
	const settings = { ...SETTINGS, keepRecentTokens: 100 };
	const dirty = projectPath(entries);
	dirty.messages[0] = {
		role: "user",
		content: [{ type: "text", text: "x".repeat(20_000) }],
		timestamp: 0,
	};
	assert.equal(dirty.messages.length, dirty.entries.reduce((sum, entry) => sum + entry.messages.length, 0));

	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			entry.message.usage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			entry.message.stopReason = "error";
		}
	}
	const expectedWithoutUsage = prepareCompaction(entries, settings);
	assert.ok(expectedWithoutUsage);
	const fromDirty = prepareCompaction(entries, settings, dirty);
	assert.deepEqual(fromDirty, expectedWithoutUsage);
	assert.notEqual(estimateProjectedContextTokens(dirty, entries).tokens, expectedWithoutUsage.tokensBefore);
});

test("long restored sessions retain every entry after the latest compaction", () => {
	const first = chain([user("first")])[0];
	const old = { type: "compaction", id: "old", timestamp: "", parentId: null, summary: "Old", firstKeptEntryId: "first", tokensBefore: 5 } as const;
	const recent = { ...old, id: "recent", summary: "Current" };
	const tail = Array.from({ length: 150_000 }, (_, i) => ({
		type: "label", id: String(i), timestamp: "", parentId: null, targetId: "first", label: undefined,
	} as const));
	const selected = selectContextEntries([first, old, recent, ...tail]);
	assert.equal(selected.length, tail.length + 3);
	assert.deepEqual(selected.slice(0, 3), [recent, first, old]);
	assert.equal(selected.at(-1), tail.at(-1));
});

test("excluded shell commands do not split compaction turns or invalidate usage", () => {
	const hidden = { id: "hidden", message: {
		role: "bashExecution", command: "echo local", output: "x".repeat(25_000), timestamp: 100,
		excludeFromContext: true, exitCode: 0, cancelled: false, truncated: false,
	} } as const;
	const base = [user("u0"), assistant("a0"), user("u1")];
	const call = toolCall("a1");
	const prepared = cut(chain([...base, hidden, call, toolResult("t1", 60_000)]), 100);
	assert.equal(prepared.firstKeptEntryId, "a1");
	assert.deepEqual(prepared.turnPrefixEntryIds, ["u1"]);
	const messages = base.map(({ message }) => message);
	assert.deepEqual(estimateContextTokens([...messages, hidden.message, call.message]), {
		...estimateContextTokens([...messages, call.message]), lastUsageIndex: 4,
	});
});

test("a newer prefix invalidates all older replies behind it but not an earlier valid usage", () => {
	const reply = assistant("reply", 7).message;
	const prefix = { ...user("prefix", 7).message, timestamp: 20 };
	const messages = [reply, prefix, { ...reply, timestamp: 10 }, { ...reply, timestamp: 15 }];
	assert.deepEqual(estimateContextTokens(messages), {
		lastUsageIndex: 0, usageTokens: 2, trailingTokens: 6, tokens: 8,
	});
	assert.equal(estimateContextTokens([...messages, { ...reply, timestamp: 20 }]).lastUsageIndex, 4);
	assert.equal(estimateContextTokens([prefix, ...messages.slice(2)]).lastUsageIndex, null);
	assert.equal(estimateContextTokens([reply, { ...prefix, timestamp: NaN }, reply]).lastUsageIndex, 0);
});
