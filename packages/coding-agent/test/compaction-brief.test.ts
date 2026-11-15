/**
 * Compaction is compiled, never generated: the same entries always produce the same
 * brief, and every reference it prints resolves through recall. Both halves count
 * the same thing: a position in the entry array the brief was built from.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "pi-agent-core";
import { buildEntryIndexById } from "../src/session/compaction/global-indices.ts";
import { compact, prepareCompaction } from "../src/session/compaction/compaction.ts";
import { formatExpanded, formatRange, formatSearch, formatTouched } from "../src/tools/recall-entries.ts";
import type { SessionEntry } from "../src/persistence/session-manager.ts";

const SETTINGS = { enabled: true, reserveTokens: 1000, keepRecentTokens: 200 };

const usage = () => ({
	input: 10,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 20,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const userMessage = (text: string): AgentMessage =>
	({ role: "user", content: [{ type: "text", text }], timestamp: 0 }) as AgentMessage;

const assistantMessage = (text: string): AgentMessage =>
	({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "test",
		model: "test",
		usage: usage(),
		stopReason: "stop",
		timestamp: 0,
	}) as AgentMessage;

/** A root→leaf path: each entry hangs off the previous one. */
const session = (messages: { id: string; message: AgentMessage }[]): SessionEntry[] =>
	messages.map(({ id, message }, index) => ({
		type: "message",
		id,
		parentId: index === 0 ? null : messages[index - 1].id,
		timestamp: "",
		message,
	})) as SessionEntry[];

const user = (id: string, text: string) => ({ id, message: userMessage(text) });
const assistant = (id: string, text: string) => ({ id, message: assistantMessage(text) });
/** Filler with enough characters that the cut lands after it. */
const filler = (id: string) => user(id, `filler ${"x".repeat(400)}`);

const compile = (entries: SessionEntry[], previousSummary?: string) => {
	const preparation = prepareCompaction(entries, SETTINGS);
	assert.ok(preparation, "the session must be compactable");
	const withPrevious = previousSummary ? { ...preparation, previousSummary } : preparation;
	return { preparation: withPrevious, summary: compact(withPrevious, buildEntryIndexById(entries)).summary };
};

test("a printed reference reads back the entry it names", () => {
	const entries = session([
		user("u0", "refactor the compaction path please"),
		assistant("a0", "on it"),
		filler("u1"),
		filler("u2"),
		filler("u3"),
		filler("u4"),
		user("u9", "now write the tests"),
	]);

	const { summary } = compile(entries);

	assert.ok(summary.includes("refactor the compaction path"), `the user's own words survive:\n${summary}`);
	const ref = summary.match(/#(\d+)/);
	assert.ok(ref, `expected at least one ref in:\n${summary}`);
	const readBack = formatExpanded(entries, [Number(ref[1])]).text;
	assert.match(readBack, new RegExp(`^#${ref[1]} \\| (user|assistant): `), `#${ref[1]} must resolve:\n${readBack}`);
});

test("a cut inside a turn indexes that turn's prefix as well", () => {
	// The last turn is long enough that the cut lands on its assistant message, so the
	// turn's own request sits above the cut: it leaves the context and must be indexed.
	const entries = session([
		user("u0", "open the task"),
		assistant("a0", "started"),
		filler("u1"),
		assistant("a1", "done"),
		user("u9", "final request marker here"),
		assistant("a9", "kept tail " + "y".repeat(4000)),
	]);

	const { preparation, summary } = compile(entries);

	assert.equal(preparation.isSplitTurn, true, "the cut lands inside the last turn");
	assert.ok(preparation.turnPrefixMessages.length > 0, "the split part of the turn is reported apart");
	assert.ok(
		preparation.turnPrefixEntryIds.every((id) => id !== preparation.firstKeptEntryId),
		"the turn prefix and the kept tail must not overlap",
	);
	assert.ok(
		summary.includes("final request marker"),
		`the request that opened the kept turn leaves the context, so the brief must carry it:\n${summary}`,
	);
});

test("the same entries always compile to the same text", () => {
	const entries = session([
		user("u0", "one two three four"),
		assistant("a0", "five six"),
		filler("u1"),
		filler("u2"),
		filler("u3"),
		filler("u4"),
		user("u9", "last request here"),
	]);

	assert.equal(compile(entries).summary, compile(entries).summary);
});

test("a second compaction merges into the previous one instead of replacing it", () => {
	const entries = session([
		user("u0", "the original goal stands"),
		assistant("a0", "understood"),
		filler("u1"),
		filler("u2"),
		filler("u3"),
		filler("u4"),
		user("u9", "next step"),
	]);

	const second = compile(entries, compile(entries).summary).summary;

	assert.ok(second.startsWith("[Early Session Requests]"), "header sections stay at the top");
	assert.ok(second.includes("the original goal stands"), second);
	assert.match(second, /recall/, "the closing line names the tool that resolves the refs");
});

test("expand: an index past the end says so instead of inventing text", () => {
	assert.match(formatExpanded([session([user("u0", "only one")])[0]], [9]).text, /no such entry/);
});

test("search: hits carry their own ref, misses say so plainly", () => {
	const entries = session([
		user("u0", "unrelated chatter"),
		user("u1", "the retry budget is three"),
		user("u2", "budget talks again"),
	]);

	const one = formatSearch(entries, "retry budget", 1).text;
	assert.match(one, /1 entry matches "retry budget"/);
	assert.match(one, /#1 \|/);

	const two = formatSearch(entries, "budget", 1).text;
	assert.match(two, /2 entries match/);
	assert.match(two, /#2 \|/, "the newest of equal scores comes first");

	const none = formatSearch(entries, "absent", 1).text;
	assert.match(none, /No entry matches/);
	assert.match(none, /shorter terms/, "a miss names the way forward");
});

test("range: lists entries in order and names where to continue", () => {
	const entries = session(Array.from({ length: 30 }, (_, i) => user(`u${i}`, `line ${i}`)));
	const text = formatRange(entries, 0, 29).text;
	assert.match(text, /^#0 \|/);
	assert.match(text, /10 more entries follow; read from #20/);
});

test("touched: names each file the session touched and the entry that touched it last", () => {
	const read = (id: string, path: string) => ({
		id,
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc", name: "read", arguments: { path } }],
			api: "openai-responses",
			provider: "test",
			model: "test",
			usage: usage(),
			stopReason: "toolUse",
			timestamp: 0,
		} as AgentMessage,
	});
	const rows = formatTouched(session([read("a0", "src/a.ts"), read("a1", "src/b.ts"), read("a2", "src/a.ts")])).text.split(
		"\n",
	);

	assert.equal(rows.length, 2);
	assert.match(rows[0], /^src\/a\.ts \| 2x \| #2$/, "most recently touched first, with its latest entry");
	assert.match(rows[1], /^src\/b\.ts \| 1x \| #1$/);
});
