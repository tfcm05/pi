import assert from "node:assert/strict";
import { test } from "node:test";
import { fuzzyFilter, fuzzyMatch, SettingsList } from "../src/index.ts";

test("fuzzy scoring keeps the better of greedy, contiguous and later word-start matches", () => {
	assert.deepEqual(fuzzyMatch("AB", "ab"), { matches: true, score: -124.9 });
	assert.deepEqual(fuzzyMatch("ab", "a b xxab"), { matches: true, score: -22.8 });
	assert.deepEqual(fuzzyMatch("ab", "xab ab"), { matches: true, score: -14.1 });
	assert.deepEqual(fuzzyMatch("ab", "xa...b ab"), fuzzyMatch("ab", "xxxxxx ab"));
	assert.deepEqual(fuzzyMatch("ab", "ba"), { matches: false, score: 0 });
	assert.equal(fuzzyMatch("5gpt", "gpt-5").score, fuzzyMatch("gpt5", "gpt-5").score + 5);
});

test("fuzzy filtering requires every token and preserves ties and empty-query identity", () => {
	const items = ["local/gpt", "local/gpt-5", "other/gpt-5", "LOCAL/GPT-5"];
	assert.deepEqual(fuzzyFilter(items, " local // 5GPT ", (item) => item), [items[1], items[3]]);
	assert.equal(fuzzyFilter(items, " /\t/ ", () => assert.fail("unexpected lookup")), items);
});

test("settings search retains selection on cursor motion and partial paste, then refilters on commit", () => {
	const plain = (text: string) => text;
	const changes: string[] = [];
	const list = new SettingsList(
		["ax", "ay"].map((id) => ({ id, label: id, values: ["off", "on"], currentValue: "off" })),
		5,
		{ label: plain, value: plain, description: plain, hint: plain, cursor: ">" },
		(id) => changes.push(id),
		() => assert.fail("unexpected cancellation"),
		{ enableSearch: true },
	);
	for (const key of ["a", "\x1b[B", "\x1b[D", "\x1b[C", "\r", "\x1b[200~x"]) list.handleInput(key);
	assert.match(list.render(60).join("\n"), />ay/);
	list.handleInput("\x1b[201~");
	list.handleInput("\r");
	assert.deepEqual(changes, ["ay", "ax"]);
});
