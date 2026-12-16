import assert from "node:assert/strict";
import { test } from "node:test";
import { graphemeAt, segmentWithMarkers, wordWrapLine } from "../src/components/input/text-layout.ts";
import { getGraphemeSegmenter, graphemeWidth, visibleWidth } from "../src/text/width.ts";
import { type CachedWrap, wrapCachedText, wrapTextWithAnsi, wrapTextWithWidths } from "../src/text/wrap.ts";

test("short and multi-codepoint emoji keep their cell widths alongside text", () => {
	const short = ["\u231a", "\u{1f431}", "\u2764\ufe0f"];
	const sequences = ["1\ufe0f\u20e3", "\u{1f1e8}\u{1f1f3}", "\u{1f44d}\u{1f3fd}", "\u{1f469}\u200d\u{1f4bb}"];
	assert.equal(visibleWidth("A\u2764\u2713"), 3);
	for (const cluster of [...short, ...sequences]) assert.equal(graphemeWidth(cluster), 2);
	assert.equal(visibleWidth(short.join("") + sequences.join("")), 14);
	assert.equal(graphemeWidth("e\u0301\u0300"), 1);
});

test("ASCII cursor lookups still respect Unicode prefixes, combining marks and registered markers", () => {
	for (const text of ["abc", "a\u0600bc", "abe\u0301", "a1\ufe0f\u20e3b", "字abc文"]) {
		const segments = getGraphemeSegmenter().segment(text);
		for (let i = 0; i <= text.length; i++) assert.deepEqual(graphemeAt(text, i), segments.containing(i));
		assert.deepEqual(graphemeAt(text, "last"), segments.containing(text.length - 1));
	}
	assert.equal(graphemeAt("a[paste #1]b", 5, new Set([1]))?.segment, "[paste #1]");
});

test("point lookups agree with full segmentation around valid and literal paste markers", () => {
	const ids = new Set([1, 3]);
	for (const text of ["a[paste #1]b[paste #2][paste #3]", "中[paste #1]\u0301", "\u0600[paste #1]"]) {
		const parts = [...segmentWithMarkers(text, getGraphemeSegmenter(), ids)];
		for (let i = 0; i < text.length; i++) {
			const expected = parts.find((p) => p.index <= i && i < p.index + p.segment.length);
			assert.deepEqual(graphemeAt(text, i, ids), expected);
		}
		assert.deepEqual(graphemeAt(text, "last", ids), parts.at(-1));
	}
});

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

test("a line longer than its cell width can still fit without wrapping", () => {
	for (const line of ["a\u0301b", "\u{1f469}\u200d\u{1f4bb}", "\x1b[31m字\x1b[0m"]) {
		assert.deepEqual(wordWrapLine(line, 2), [{ text: line, startIndex: 0, endIndex: line.length }]);
	}
});

test("ASCII wrapping matches grapheme boundaries across spaces and long words", () => {
	for (const line of ["  a    b c  ", "a b    cd ef", "longword abcdefgh  x", "a [paste #1] b"]) {
		const segments = getGraphemeSegmenter().segment(line);
		for (let width = 1; width <= line.length; width++) {
			assert.deepEqual(wordWrapLine(line, width), wordWrapLine(line, width, segments));
		}
	}
});

test("a paste marker wider than maxWidth is split visually but stays one marker", () => {
	const marker = "[paste #1 +12 lines]";
	const segments = segmentWithMarkers(marker, getGraphemeSegmenter(), new Set([1]));
	const chunks = wordWrapLine(marker, 6, segments);
	assert.equal(chunks.map((c) => c.text).join(""), marker);
	assert.ok(chunks.every((c) => c.text.length <= 6));
});

test("ANSI soft wraps carry styling across hard breaks and report each resulting width", () => {
	const source = "\x1b[31mone two\r\n猫\x1b[39m\r\n\nlast";
	const lines = ["\x1b[31mone", "\x1b[31mtwo", "\x1b[31m猫\x1b[39m", "", "last"];
	assert.deepEqual(wrapTextWithAnsi(source, 4), lines);
	assert.deepEqual(wrapTextWithWidths(source, 4), { lines, widths: [3, 3, 2, 0, 4] });
	assert.deepEqual(wrapTextWithWidths("", 4), { lines: [""], widths: [0] });
});

test("long styled words preserve resets, graphemes and widths after a trimmed space", () => {
	const source = "\x1b[4mone abcdefge\u0301\x1b[24m";
	const lines = ["one", "abcd", "efge\u0301"].map((s) => `\x1b[4m${s}\x1b[24m`);
	assert.deepEqual(wrapTextWithWidths(source, 4), { lines, widths: [3, 4, 4] });
	assert.deepEqual(wrapTextWithAnsi("x".repeat(8192), 64), Array(128).fill("x".repeat(64)));
});

test("append-only wrapping agrees with full layout at every UTF-16 boundary", () => {
	for (const width of [1, 2, 4, 9, 16]) {
		for (const text of [
			"one two    three four  five\n\nlongwordwithoutspaces  abc  ",
			"中文内容 abc e\u0301 \u{1f469}\u200d\u{1f4bb}  最后 \u{1f1e8}\u{1f1f3}",
			// Completing the variation selector changes the preceding space into part of a word.
			"中中\u00a0 \u{e0100}",
			"one two three four \x1b[31mfive\x1b[0m\r\nnext\tline",
		]) {
			let cached: CachedWrap | undefined;
			for (let i = 1; i <= text.length; i++) {
				const prefix = text.slice(0, i);
				cached = wrapCachedText(prefix, width, 1000, cached);
				const { lines, widths } = cached;
				assert.deepEqual({ lines, widths }, wrapTextWithWidths(prefix, width), `${width}: ${prefix}`);
			}
		}
	}
});

test("only a matching prefix at the same width can resume a soft row", () => {
	const first = wrapCachedText("one two", 5, 7);
	const text = "one two three four";
	const cached = wrapCachedText(text, 5, text.length, first);
	assert.ok(cached.rows > 0);
	for (const [source, width] of [[`${text} five`, 8], ["new two three four", 5], ["one", 5]] as const) {
		const { lines, widths } = wrapCachedText(source, width, source.length, cached);
		assert.deepEqual({ lines, widths }, wrapTextWithWidths(source, width));
	}
});
