/**
 * Compaction is compiled, never generated: the same entries always produce the same
 * brief, and every reference it prints resolves through recall. Both halves count
 * the same thing: a position in the entry array the brief was built from.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "pi-agent-core";
import { toBriefInput } from "../src/session/compaction/brief/adapter.ts";
import { filterNoise } from "../src/session/compaction/brief/filter-noise.ts";
import { normalize } from "../src/session/compaction/brief/normalize.ts";
import { compileRanked } from "../src/session/compaction/brief/summarize.ts";
import { buildEntryIndexById } from "../src/session/compaction/global-indices.ts";
import { compact, prepareCompaction } from "../src/session/compaction/compaction.ts";
import { normalizeToolParams, parseToolRequest } from "../src/tools/recall-request.ts";
import { runRecall, type RecallContext } from "../src/tools/recall-run.ts";
import type { SessionEntry } from "../src/shared/schema/session-entry.ts";
import type { ResolvedCompactionSettings } from "../src/shared/schema/compaction-types.ts";

const SETTINGS: ResolvedCompactionSettings = {
	enabled: true,
	reserveTokens: 1000,
	keepRecentTokens: 200,
	skipCustomTypes: [],
	trackCommands: [],
};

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

const bashCall = (id: string, command: string) => ({
	id,
	message: {
		role: "assistant",
		content: [{ type: "toolCall", id: `call-${id}`, name: "bash", arguments: { command } }],
		api: "openai-responses",
		provider: "test",
		model: "test",
		usage: usage(),
		stopReason: "toolUse",
		timestamp: 0,
	} as AgentMessage,
});

/** An extension-injected message: it reaches the model, and the brief unless skipped. */
const injected = (id: string, parentId: string, customType: string, text: string): SessionEntry =>
	({
		type: "custom_message",
		id,
		parentId,
		timestamp: "",
		customType,
		content: text,
		display: false,
	}) as SessionEntry;

const compileWith = (
	entries: SessionEntry[],
	settings: Partial<ResolvedCompactionSettings>,
	previousSummary?: string,
) => {
	const preparation = prepareCompaction(entries, { ...SETTINGS, ...settings });
	assert.ok(preparation, "the session must be compactable");
	return compact(previousSummary ? { ...preparation, previousSummary } : preparation, buildEntryIndexById(entries))
		.summary;
};

const compile = (entries: SessionEntry[], previousSummary?: string) => {
	const preparation = prepareCompaction(entries, SETTINGS);
	assert.ok(preparation, "the session must be compactable");
	const withPrevious = previousSummary ? { ...preparation, previousSummary } : preparation;
	return { preparation: withPrevious, summary: compact(withPrevious, buildEntryIndexById(entries)).summary };
};

test("tracked commands: the setting decides which invocations reach their own section", () => {
	const entries = session([
		assistant("a0", "working"),
		bashCall("a1", "kubectl get pods -n prod && kubectl get svc"),
		filler("u1"),
		filler("u2"),
		filler("u3"),
		user("u9", "carry on"),
	]);

	const tracked = compileWith(entries, { trackCommands: ["kubectl"] });
	assert.match(tracked, /\[Tracked Commands\]\n- kubectl: kubectl get pods -n prod \| kubectl get svc/, tracked);

	const untracked = compileWith(entries, { trackCommands: [] });
	assert.doesNotMatch(untracked, /Tracked Commands/, "an empty setting keeps the section out");
});

test("tracked commands survive the next compaction", () => {
	const entries = session([
		assistant("a0", "working"),
		bashCall("a1", "kubectl get pods"),
		filler("u1"),
		filler("u2"),
		filler("u3"),
		user("u9", "carry on"),
	]);
	const first = compileWith(entries, { trackCommands: ["kubectl"] });
	// The merge reads the previous summary's text, so it does not depend on the
	// setting that produced it (settings change, summaries outlive them).
	const second = compileWith(entries, { trackCommands: [] }, first);
	assert.match(second, /\[Tracked Commands\]\n- kubectl: kubectl get pods/, second);
});

test("skipCustomTypes: injected boilerplate stays out of the brief, and only that type", () => {
	const entries: SessionEntry[] = [
		{ type: "message", id: "a0", parentId: null, timestamp: "", message: assistantMessage("working") } as SessionEntry,
		injected("c0", "a0", "turn-reminder", "reminder boilerplate"),
		injected("c1", "c0", "audit-trail", "audit boilerplate"),
		{ type: "message", id: "u1", parentId: "c1", timestamp: "", message: userMessage(`filler ${"x".repeat(400)}`) } as SessionEntry,
		{ type: "message", id: "u2", parentId: "u1", timestamp: "", message: userMessage(`filler ${"x".repeat(400)}`) } as SessionEntry,
		{ type: "message", id: "u3", parentId: "u2", timestamp: "", message: userMessage(`filler ${"x".repeat(400)}`) } as SessionEntry,
		{ type: "message", id: "u9", parentId: "u3", timestamp: "", message: userMessage("carry on") } as SessionEntry,
	];

	const skipped = compileWith(entries, { skipCustomTypes: ["turn-reminder"] });
	assert.doesNotMatch(skipped, /reminder boilerplate/, skipped);
	assert.match(skipped, /audit boilerplate/, "a type that is not listed still reaches the brief");

	const kept = compileWith(entries, { skipCustomTypes: [] });
	assert.match(kept, /reminder boilerplate/, kept);
});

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
	const readBack = recall(entries, { expand: [Number(ref[1])] });
	assert.match(readBack, new RegExp(`^#${ref[1]} \\[(user|assistant)\\] `), `#${ref[1]} must resolve:\n${readBack}`);
});

test("filterNoise keeps sourceIndex on a cleaned user block", () => {
	const blocks = normalize(
		[{ role: "user", content: "<system-reminder>ignore this</system-reminder>\nkeep this request visible", timestamp: 0 }],
		[7],
	);
	const kept = filterNoise(blocks);
	assert.equal(kept.length, 1);
	assert.equal(kept[0]?.kind, "user");
	assert.equal(kept[0]?.text, "keep this request visible");
	assert.equal(kept[0]?.kind === "user" ? kept[0].sourceIndex : undefined, 7);
});

test("a kept user block still prints its entry pointer in the brief", () => {
	const entries = session([
		user("u0", "<system-reminder>ignore this</system-reminder>\nunique user request for the pointer"),
		assistant("a0", "on it"),
		filler("u1"),
		filler("u2"),
		filler("u3"),
		filler("u4"),
		user("u9", "now write the tests"),
	]);
	const { summary } = compile(entries);
	assert.match(summary, /unique user request for the pointer \(#0\)/, summary);
	const readBack = recall(entries, { expand: [0] });
	assert.match(readBack, /^#0 \[user\] /, readBack);
	assert.match(readBack, /unique user request for the pointer/, readBack);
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


test("compileRanked caps only the transcript, not headers or the recall note", () => {
	const messages: AgentMessage[] = [];
	for (let i = 0; i < 80; i++) {
		messages.push(userMessage(`request number ${i} please handle this`));
		messages.push(assistantMessage(`working on request number ${i}`));
	}
	const { messages: llmMessages, sourceIndices } = toBriefInput(
		messages,
		messages.map((_, index) => index),
	);
	const summary = compileRanked({
		messages: llmMessages,
		sourceIndices,
		maxLines: 20,
		fileOps: { createdFiles: ["src/new-file.ts"], modifiedFiles: ["src/old-file.ts"] },
	});

	assert.match(summary, /\[Early Session Requests\]/, summary);
	assert.match(summary, /\[User Messages\]/, summary);
	assert.match(summary, /\[Files And Changes\]/, summary);
	assert.match(summary, /src\/new-file\.ts/, summary);
	assert.match(summary, /earlier lines omitted/, summary);
	assert.ok(
		summary.indexOf("[User Messages]") < summary.indexOf("earlier lines omitted"),
		`headers must stay above the transcript cap:\n${summary}`,
	);
	assert.match(summary, /recall tool/, summary);
	assert.ok(
		summary.search(/recall tool/) > summary.indexOf("earlier lines omitted"),
		`the recall note must remain after the capped transcript:\n${summary}`,
	);
});

const HINTS = { outOfRange: (pages: number) => `Use a page from 1 to ${pages}.`, nextPage: (page: number) => `\npage:${page}` };

/** Run one recall call over a fixed entry list. */
const recall = (entries: SessionEntry[], params: Record<string, unknown>, extra: Partial<RecallContext> = {}) =>
	runRecall(parseToolRequest(normalizeToolParams(params)), { entries, cwd: "/repo", ...extra }, HINTS);

test("recall: a hit carries the position that reads it back", () => {
	const entries = session([user("u0", "unrelated chatter"), user("u1", "the retry budget is three"), user("u2", "budget talks again")]);

	// Words are ranked, not required: an entry matching one word still ranks below the one matching both.
	const ranked = recall(entries, { query: "retry budget" });
	assert.match(ranked, /^Found 2 matches for "retry budget":\n\n#1 \[user\] /, ranked);

	const one = recall(entries, { query: "retry" });
	assert.match(one, /^Found 1 match for "retry":/, one);

	const read = recall(entries, { expand: [1] });
	assert.match(read, /^#1 \[user\] .*\nthe retry budget is three/m, read);

	assert.match(recall(entries, { query: "absent" }), /No entry matches "absent"/);
});

test("recall: no arguments reads the newest entries instead of refusing", () => {
	const entries = session(Array.from({ length: 30 }, (_, i) => user(`u${i}`, `line ${i}`)));
	const text = recall(entries, {});
	assert.match(text, /Newest 25 entries/, text);
	assert.match(text, /#29 \[user\]/, "the newest entry is included");
});

test("recall: a range pages, and a page past the end names the pages that exist", () => {
	const entries = session(Array.from({ length: 30 }, (_, i) => user(`u${i}`, `line ${i}`)));

	const first = recall(entries, { range: [0, 9] });
	assert.match(first, /^Range #0\.\.#9 \(10 entries\):/, first);

	const past = recall(entries, { range: [0, 9], page: 5 });
	assert.match(past, /Page 5 is outside 1-1/, past);
});

test("recall: a file is readable from the entry that wrote it, without touching the disk", () => {
	const write = {
		id: "a1",
		message: {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "t1", name: "write", arguments: { path: "src/auth.ts", content: Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") } },
			],
			api: "openai-responses",
			provider: "test",
			model: "test",
			usage: usage(),
			stopReason: "toolUse",
			timestamp: 0,
		} as AgentMessage,
	};
	const entries = session([user("u0", "write the file"), write]);

	const preview = recall(entries, { query: "#1:auth.ts" });
	assert.match(preview, /File: src\/auth\.ts/, preview);
	assert.match(preview, /line 0/, preview);
	assert.match(preview, /more lines/, "a preview says how much was left out");

	const full = recall(entries, { query: "#1:auth.ts:full" });
	assert.match(full, /line 39/, full);

	const page = recall(entries, { query: "#1:auth.ts:35" });
	assert.match(page, /Lines 36-40 \(of 40\)/, page);
});

test("recall: the files a session named, each with the entry that named it", () => {
	const call = (id: string, path: string, tool = "read", content?: string) => ({
		id,
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "t", name: tool, arguments: content === undefined ? { path } : { path, content } }],
			api: "openai-responses",
			provider: "test",
			model: "test",
			usage: usage(),
			stopReason: "toolUse",
			timestamp: 0,
		} as AgentMessage,
	});
	const entries = session([
		call("a0", "/repo/src/a.ts"),
		call("a1", "/repo/src/b.ts", "write", "line one\nline two"),
		call("a2", "/repo/src/a.ts"),
	]);

	const text = recall(entries, { mode: "touched" });
	assert.match(text, /2 files touched/, text);
	assert.match(text, /\.\/src\/a\.ts    #0 \(read\), #2 \(read\)/, text);
	assert.match(text, /query:'#1:b\.ts'/, "a written file comes with the call that reads it back");
});

test("recall: touched checks write payloads only for hints on the requested page", () => {
	const entries = session(Array.from({ length: 6 }, (_, i) => assistant(`a${i}`, "")));
	const reads = new Set<number>();
	for (const [index, entry] of entries.entries()) {
		assert.equal(entry.type, "message");
		assert.equal(entry.message.role, "assistant");
		const args = {
			path: `p${index}.ts`,
			get content() {
				reads.add(index);
				return "source";
			},
		};
		entry.message.content = [{ type: "toolCall", id: entry.id, name: "write", arguments: args }];
	}
	assert.match(recall(entries, { mode: "touched" }), /query:'#0:p0.ts'/);
	assert.deepEqual([...reads], [0]);
	assert.match(recall(entries, { mode: "touched", page: 2 }), /query:'#5:p5.ts'/);
	assert.deepEqual([...reads], [0, 5]);
	const past = recall(entries, { mode: "touched", page: 3 });
	assert.match(past, /Page 2\/2/);
	assert.doesNotMatch(past, /Read that file/);
});

test("recall: argument slips are repaired before they reach the schema", () => {
	assert.deepEqual(normalizeToolParams({ range: "10-20", page: "2", scope: "ALL" }), { range: [10, 20], page: 2, scope: "all" });
	assert.deepEqual(normalizeToolParams({ expand: "#12, #15" }), { expand: [12, 15] });
	assert.deepEqual(normalizeToolParams({ range: ["20", "#10"] }), { range: [10, 20] }, "a backwards range is turned around");
	assert.deepEqual(normalizeToolParams({ mode: "all" }), { scope: "all" }, "a scope sent as mode is moved");
	assert.match(String(normalizeToolParams({ qurey: "x" })._recallDropped), /qurey/, "an unknown argument is reported, not swallowed");
});

test("recall: a search on the active path still reads the entries it kept", () => {
	// Scope filters the hit list, not the text each hit is scored by: the two used
	// to be separate arrays, so filtering one left the other pointing at the wrong entry.
	const entries = session([user("u0", "alpha on an abandoned branch"), user("u1", "alpha kept here"), user("u2", "the turn in progress")]);
	const text = recall(entries, { query: "alpha" }, { lineage: new Set([1, 2]), currentTurn: new Set([2]) });

	assert.match(text, /^Found 1 match for "alpha":/, text);
	assert.match(text, /#1 \[user\] alpha kept here/, text);
	assert.doesNotMatch(text, /Nothing on this conversation path/, "the hit is on the path, so no fallback happened");
});

test("recall: a question is read as words, not as a pattern", () => {
	const entries = session([user("u0", "the retry failed after three attempts"), user("u1", "unrelated")]);
	const text = recall(entries, { query: "why did the retry fail?" });
	assert.match(text, /#0 \[user\] the retry failed/, text);
});

test("recall: the active path is the default, and the rest of the session is named when it is used", () => {
	const entries = session([user("u0", "abandoned idea"), user("u1", "the kept decision"), user("u2", "later work")]);
	const lineage = new Set([0, 2]);

	const path = recall(entries, { query: "decision" }, { lineage });
	assert.match(path, /Nothing on this conversation path/, path);

	const all = recall(entries, { query: "decision", scope: "all" }, { lineage });
	assert.match(all, /#1 \[user\]/, all);
});

test("recall: position and file reads never prepare unrelated message bodies", () => {
	const entries = session(Array.from({ length: 51 }, (_, i) => user(`u${i}`, `line ${i}`)));
	const first = entries[0];
	assert.equal(first.type, "message");
	Object.defineProperty(first.message, "content", { get: () => assert.fail("read outside the page") });

	assert.match(recall(entries, { expand: [27] }), /#27 \[user\] line 27/);
	assert.match(recall(entries, { query: "#8:file" }), /Entry #8 carries no file content/);
	assert.match(recall(entries, { mode: "touched" }), /No tool call/);
	assert.match(recall(entries, {}), /Newest 25 entries:\n\n#26 /);
	assert.match(recall(entries, { range: [0, 99], page: 2 }), /page 2\/3 \(51 entries, the last is #50\):\n\n#20 /);
	assert.match(recall(entries, { range: [0, 99], page: 4 }), /outside 1-3/);
});

test("recall: sparse ranges and recent entries stay in file order, with off-path fallback", () => {
	const entries = session(Array.from({ length: 60 }, (_, i) => user(`u${i}`, `line ${i}`)));
	const lineage = new Set(Array.from({ length: 30 }, (_, i) => 58 - i * 2));
	const page = recall(entries, { range: [0, 59], page: 2 }, { lineage });
	assert.match(page, /page 2\/2 \(30 entries\):\n\n#40 /);
	assert.match(page, /#58 \[user\] line 58$/);
	assert.doesNotMatch(page, /#41 /);
	assert.match(recall(entries, {}, { lineage }), /Newest 25 entries:\n\n#10 /);
	assert.match(recall(entries, { range: [3, 3] }, { lineage }), /Nothing on this conversation path[\s\S]*#3 \[user\]/);
	assert.match(recall(entries, { range: [-9, -1] }, { lineage }), /^No entries from #-9 to #-1/);
});

test("recall: search only prepares eligible entries, widening before reporting a current-turn match", () => {
	const entries = session([user("a", "abandoned"), user("b", "kept"), user("c", "abandoned live")]);
	const context = { lineage: new Set([1, 2]), currentTurn: new Set([2]) };
	const reads: number[] = [];
	for (const [index, entry] of entries.entries()) {
		assert.equal(entry.type, "message");
		assert.equal(entry.message.role, "user");
		const content = entry.message.content;
		Object.defineProperty(entry.message, "content", {
			get() {
				reads.push(index);
				return content;
			},
		});
	}
	assert.match(recall(entries, { query: "kept" }, context), /#1 \[user\] kept/);
	assert.deepEqual(reads, [1]);
	assert.match(recall(entries, { query: "kept|other" }, context), /#1 \[user\] kept/);
	assert.deepEqual(reads, [1], "a second query and its snippet reuse the prepared text");
	assert.match(recall(entries, { query: "abandoned" }, context), /Nothing on this conversation path[\s\S]*#0 /);
	assert.match(recall(entries, { query: "live" }, context), /its 1 match is in the current turn/);
});

test("recall: widening and live-turn checks never rematch earlier misses", () => {
	for (const query of ["absent", "absent|missing", "live", "elsewhere"]) {
		const entries = session([user("a", "earlier"), user("b", "elsewhere"), user("c", "live")]);
		const first = entries[0];
		let visits = 0;
		Object.defineProperty(entries, 0, {
			get() {
				visits++;
				return first;
			},
		});
		const result = recall(entries, { query }, { lineage: new Set([0, 2]), currentTurn: new Set([2]) });
		assert.match(result, query === "live" ? /its 1 match/ : query === "elsewhere" ? /#1 \[user\]/ : /^No entry matches/);
		assert.equal(visits, 1, query);
	}
});

test("recall: missed documents still contribute to BM25 on widening and in the current turn", () => {
	const entries = session([
		user("a", `quartz ${"more ".repeat(10)}`),
		user("b", "quartz cobalt"),
		...Array.from({ length: 7 }, (_, i) => user(`u${i}`, "quiet ".repeat(90))),
	]);
	const query = "quartz cobalt";
	const history = new Set([2, 3, 4, 5, 6, 7, 8]);
	const currentTurn = new Set([0, 1]);
	// Without the long non-matches, the relative score floor removes the weaker hit.
	assert.match(recall(entries, { query }), /^Found 2 matches[\s\S]*#1 .*\n\n#0 /);
	assert.match(recall(entries, { query }, { lineage: history }), /Nothing on this conversation path[\s\S]*#1 .*\n\n#0 /);
	assert.match(recall(entries, { query }, { currentTurn }), /its 2 matches/);
	assert.match(recall(entries, { query }, { lineage: currentTurn, currentTurn }), /its 1 match is/);
});

test("recall: a multi-word pattern falls back to ranked words before widening", () => {
	const entries = session([user("a", "alpha"), user("b", "beta"), user("c", "omega")]);
	const query = "alpha|omega beta";
	const onPath = recall(entries, { query }, { lineage: new Set([1]) });
	assert.match(onPath, /^Found 1 match[\s\S]*#1 /);
	const wide = recall(entries, { query }, { lineage: new Set() });
	assert.match(wide, /Nothing on this conversation path[\s\S]*#0 /);
	assert.doesNotMatch(wide, /#1 |#2 /);
});

test("recall: ranked and patterned searches cap ties in file order and page only the retained hits", () => {
	const entries = session(Array.from({ length: 75 }, (_, i) => user(`u${i}`, "matched words")));
	for (const query of ["matched", "matched words", "matched|other"]) {
		const page = recall(entries, { query, page: 10 });
		assert.match(page, /Page 10\/10 \(50 matches, first 50 of 75/);
		assert.deepEqual([...page.matchAll(/#(\d+) \[/g)].map((m) => Number(m[1])), [45, 46, 47, 48, 49]);
		assert.match(recall(entries, { query, page: 11 }), /outside 1-10/);
	}
});

test("recall: reused search text follows the entry, not the array position, id or current scope", () => {
	const entries = session([user("u", "first version"), user("v", "unrelated")]);
	assert.match(recall(entries, { query: "first" }), /#0 \[user\] first version/);
	entries.unshift(...session([user("root", "parent")]));
	assert.match(recall(entries, { query: "first" }), /#1 \[user\] first version/);
	entries[1] = session([user("u", "next version")])[0];
	assert.match(recall(entries, { query: "first" }), /^No entry matches/);
	assert.match(recall(entries, { query: "next" }), /#1 \[user\] next version/);
});

test("recall: clipped headlines keep whitespace and word boundaries, and full reads keep their original text", () => {
	const text = ` \t${"ab\n\t".repeat(66)}longword ${"z".repeat(10000)}`;
	const entries = session([user("u", text)]);
	const headline = "ab ".repeat(66).trimEnd();
	assert.equal(recall(entries, { expand: [0] }), `#0 [user] ${headline}\n${text}`);
	assert.equal(recall(entries, { query: "^user " }), `Found 1 match for "^user":\n\n#0 [user] ${headline}`);
});

test("recall: only encoded runs at or above the threshold disappear, including unaligned runs", () => {
	const encoded = "aBZ6".repeat(250);
	const prefix = " ".repeat(501);
	const entries = session([
		user("a", encoded),
		user("b", `${prefix}${encoded} ${encoded}`),
		user("c", `${prefix}${encoded.slice(1)}`),
		user("d", `identifier${"x".repeat(1024)}`),
	]);
	const text = recall(entries, { query: "aBZ6" });
	assert.match(text, /^Found 1 match for "aBZ6":\n\n#2 /);
	assert.match(recall(entries, { query: "identifier" }), /#3 /);
	assert.match(recall(entries, { expand: [1] }), /aBZ6/);
});

test("recall: the 8000-unit search cutoff preserves the last word and unpaired UTF-16 units", () => {
	const first = `\ud800${"a ".repeat(3996)}visible`;
	const entries = session([user("u0", first), user("u1", first + "hidden".repeat(10000))]);
	assert.match(recall(entries, { query: "visible" }), /^Found 1 match for "visible":\n\n#0 /);
	assert.match(recall(entries, { query: "hidden" }), /^No entry matches/);
	assert.match(recall(entries, { query: "\ud800" }), /^Found 2 matches/);
});
