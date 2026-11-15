import assert from "node:assert/strict";
import { test } from "node:test";
import { wordWrapLine } from "../src/components/input/text-layout.ts";

test("a grapheme wider than maxWidth gets a line of its own instead of recursing", () => {
	assert.deepEqual(wordWrapLine("猫", 1), [{ text: "猫", startIndex: 0, endIndex: 1 }]);
	assert.deepEqual(wordWrapLine("🐱", 1), [{ text: "🐱", startIndex: 0, endIndex: 2 }]);
	assert.deepEqual(wordWrapLine("猫猫", 1), [
		{ text: "猫", startIndex: 0, endIndex: 1 },
		{ text: "猫", startIndex: 1, endIndex: 2 },
	]);
	assert.deepEqual(wordWrapLine("ab猫", 1), [
		{ text: "a", startIndex: 0, endIndex: 1 },
		{ text: "b", startIndex: 1, endIndex: 2 },
		{ text: "猫", startIndex: 2, endIndex: 3 },
	]);
});

test("wraps at word boundaries and keeps the text intact", () => {
	const chunks = wordWrapLine("one two three", 7);
	assert.deepEqual(
		chunks.map((c) => c.text),
		["one ", "two ", "three"],
	);
	assert.equal(chunks.map((c) => c.text).join(""), "one two three");
	assert.deepEqual(wordWrapLine("short", 20), [{ text: "short", startIndex: 0, endIndex: 5 }]);
});

test("a paste marker wider than maxWidth is split visually but stays one marker", () => {
	const marker = "[paste #1 +12 lines]";
	const chunks = wordWrapLine(marker, 6);
	assert.equal(chunks.map((c) => c.text).join(""), marker);
	assert.ok(chunks.every((c) => c.text.length <= 6));
});
