import assert from "node:assert/strict";
import { test } from "node:test";
import { Text } from "../src/components/text/text.ts";
import { TruncatedText } from "../src/components/text/truncated-text.ts";
import { AnsiCodeTracker, stripTerminalSequences } from "../src/text/ansi.ts";
import { extractSegments, sliceByColumn, sliceWithWidth, truncateToWidth } from "../src/text/truncate.ts";
import {
	getGraphemeCellRange,
	getGraphemeSegmenter,
	getOsc8LinkAtColumn,
	graphemeWidth,
	normalizeTerminalOutput,
	visibleWidth,
} from "../src/text/width.ts";
import { wrapTextWithWidths } from "../src/text/wrap.ts";
import { CURSOR_MARKER } from "../src/tui.ts";

const reset = "\x1b[0m";
const red = "\x1b[31m";

test("width and strict slices agree with ICU at both edges of each grapheme", () => {
	for (const text of [
		"ab\t字。　かなカナ한글ＡＢé│",
		"█▀ █ help · ↑10k ↓9k • ←model→ …",
		"a·\u0301↑\ufe0f•\u20dd…\u0300b",
		"e\u0301a\u0600b\u0300",
		"か\u3099ｶﾞ\u1100\u1161",
		"a1\ufe0f\u20e3\u{1f469}\u200d\u{1f4bb}中",
	]) {
		let col = 0;
		for (const { segment } of getGraphemeSegmenter().segment(text)) {
			const width = graphemeWidth(segment);
			assert.equal(sliceByColumn(text, col, width, true), segment);
			for (let i = 0; i < width; i++) {
				assert.deepEqual(getGraphemeCellRange(text, col + i), { start: col, end: col + width });
			}
			if (width > 1) assert.equal(sliceByColumn(text, col, width - 1, true), "");
			col += width;
		}
		assert.equal(visibleWidth(text), col);
		assert.equal(getGraphemeCellRange(text, col), undefined);
	}
});

test("stripping skips OSC and APC payloads, but preserves incomplete escapes and embedded marks", () => {
	const title = "\x1b]0;a\tb\x07";
	const styled = `e${red}\u0301${title}${CURSOR_MARKER}\t字${reset}`;
	assert.equal(stripTerminalSequences(styled), "e\u0301\t字");
	assert.equal(visibleWidth(styled), 6);
	assert.equal(normalizeTerminalOutput(styled), `e${red}\u0301${title}${CURSOR_MARKER}   字${reset}`);
	for (const tail of ["\x1b", "\x1b[31", "\x1b]8;;url", "\x1b_cursor"]) {
		assert.equal(stripTerminalSequences(`${red}a${reset}${tail}`), `a${tail}`);
	}
	const incomplete = "\x1b[\x1b_".repeat(512);
	assert.equal(stripTerminalSequences(incomplete), incomplete);
	assert.equal(stripTerminalSequences(`\x1b]abc${red}x`), "\x1b]abcx");
	assert.equal(stripTerminalSequences(`\x1b[abc${title}x`), "\x1b[abcx");
});

test("truncation omits pending styles, never skips a wide cell and can clip the ellipsis", () => {
	const line = `a${red}字bc${reset}`;
	assert.equal(truncateToWidth(line, 5), line);
	assert.equal(truncateToWidth(line, 3, ".", true), `a${reset}.${reset} `);
	assert.equal(truncateToWidth("a\tbc", 4, ""), `a\t${reset}`);
	assert.equal(truncateToWidth("long", 2, `${red}字${reset}x`), `${reset}${red}字${reset}`);
	assert.equal(truncateToWidth("long", 1, "字", true), " ");
	assert.equal(truncateToWidth("e\u0301x", 1, ""), `e\u0301${reset}`);
	assert.equal(truncateToWidth("abe\u0301cdef", 3, ""), `abe\u0301${reset}`);
	assert.equal(truncateToWidth("abce\u0301def", 3, ""), `abc${reset}`);
});

test("OSC 8 retains parameters and the original terminator across breaks, SGR resets and truncation", () => {
	for (const term of ["\x07", "\x1b\\"]) {
		const url = "https://example.org/a;b";
		const open = `\x1b]8;id=7;${url}${term}`;
		const close = `\x1b]8;;${term}`;
		const line = `${open}字${reset}abc${close}`;
		assert.equal(getOsc8LinkAtColumn(line, 1), url);
		assert.equal(getOsc8LinkAtColumn(line, 2), url);
		assert.equal(getOsc8LinkAtColumn(`${line}z`, 5), undefined);
		assert.equal(getOsc8LinkAtColumn(`${open}x`, 1), undefined);
		assert.equal(truncateToWidth(line, 3, "."), `${open}字${close}${reset}.${reset}`);
		assert.deepEqual(wrapTextWithWidths(`${open}abcd${close}`, 2), {
			lines: [`${open}ab${close}`, `${open}cd${close}`],
			widths: [2, 2],
		});
	}
});

test("slicing carries earlier styles but only keeps positional markers inside the range", () => {
	const line = `${red}${CURSOR_MARKER}a\x1b[4mb${CURSOR_MARKER}字c${reset}`;
	assert.deepEqual(sliceWithWidth(line, 2, 1), { text: `${red}\x1b[4m${CURSOR_MARKER}字`, width: 2 });
	assert.equal(sliceByColumn(line, 2, 1, true), `${red}\x1b[4m${CURSOR_MARKER}`);
	assert.deepEqual(extractSegments(line, 1, 2, 3, true), {
		before: `${red}${CURSOR_MARKER}a`,
		beforeWidth: 1,
		after: `${CURSOR_MARKER}\x1b[4;31m字c`,
		afterWidth: 3,
	});
});

test("selective SGR resets preserve unrelated attributes and extended color components", () => {
	const tracker = new AnsiCodeTracker();
	tracker.process("\x1b[9;8;7;6;5;4;3;2;1;38;2;0;22;39;48;5;049m");
	assert.equal(tracker.getActiveCodes(), "\x1b[1;2;3;4;5;7;8;9;38;2;0;22;39;48;5;049m");
	assert.equal(tracker.getLineEndReset(), "\x1b[24m\x1b[29m");
	tracker.process("\x1b[21;23;25;27;28;29;39m");
	assert.equal(tracker.getActiveCodes(), "\x1b[2;4;48;5;049m");
	tracker.process("\x1b[1;22;24;49m");
	assert.equal(tracker.hasActiveCodes(), false);
});

test("a wrapping fit check never caches a partial width or moves a reset to the next word", () => {
	const line = `${red}ab${reset} 字字`;
	assert.deepEqual(wrapTextWithWidths(line, 2), { lines: [`${red}ab${reset}`, "字", "字"], widths: [2, 2, 2] });
	assert.equal(visibleWidth(line), 7);
	assert.deepEqual(wrapTextWithWidths(line, 7), { lines: [line], widths: [7] });
	assert.deepEqual(wrapTextWithWidths(`a${red}b${reset}  c`, 2), { lines: [`a${red}b${reset}`, "c"], widths: [2, 1] });
});

test("both clipped components pad the first line before applying the background", () => {
	const text = `${red}字${reset}\nignored`;
	const lines = [" ".repeat(6), ` ${red}字${reset}   `, " ".repeat(6)];
	const background = (s: string) => `<${s}>`;
	assert.deepEqual(new TruncatedText(text, 1, 1).render(6), lines);
	assert.deepEqual(new Text(text, 1, 1, { overflow: "clip", background }).render(6), lines.map(background));
	assert.deepEqual(new Text("\t", 0, 0, { overflow: "clip" }).render(5), []);
	assert.deepEqual(new TruncatedText("\t").render(5), ["\t  "]);
});
