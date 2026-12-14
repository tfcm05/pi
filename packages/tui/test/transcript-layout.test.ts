import assert from "node:assert/strict";
import { test } from "node:test";
import { ScrollView } from "../src/components/layout/scroll-view.ts";
import { getScrollContentLine, renderLayoutFrame } from "../src/render/layout.ts";
import { bindRenderContext, markComponentDirty, RenderContext } from "../src/render/render-context.ts";
import { registerKittyImageMetadata } from "../src/terminal/terminal-image.ts";
import { stripTerminalSequences } from "../src/text/ansi.ts";
import { getGraphemeSegmenter } from "../src/text/width.ts";
import { Container, TranscriptContainer } from "../src/tui.ts";

test("transcript prefix sums survive growth, zero-height children, edits and width changes", () => {
	const chat = new TranscriptContainer();
	const index = chat.transcriptIndex;
	index.beginLayout(80);
	const expected: number[] = [];
	for (let i = 0; i < 129; i++) {
		chat.addChild(new Container());
		assert.equal(index.allMeasured(), false);
		index.setHeight(i, i % 5);
		index.setHeight(i, i % 5);
		for (let j = 0; j < i % 5; j++) expected.push(i);
		assert.equal(index.prefix(i + 1), expected.length);
		assert.ok(index.allMeasured());
	}
	for (const [row, child] of expected.entries()) assert.equal(index.indexAt(row), child);
	assert.equal(index.indexAt(expected.length), index.length);
	chat.insertChild(3, new Container());
	chat.removeChild(chat.children[1]!);
	chat.replaceChild(0, new Container());
	index.setMeasuredComponent(chat.children[0]!, 80, 2);
	index.setHeight(2, 0);
	assert.ok(index.allMeasured());
	assert.equal(index.totalHeight(), expected.length + 1);
	assert.deepEqual(index.rangeForWindow(2, 4), [1, 2]);
	index.beginLayout(60);
	index.setMeasuredComponent(chat.children[0]!, 80, 99);
	assert.equal(index.totalHeight(), 6 * index.length);
	assert.equal(index.allMeasured(), false);
	assert.deepEqual(index.rangeForWindow(258, Infinity), [1, index.length]);
});

test("scroll notifies after requesting a frame, but follow-only changes just request a frame", () => {
	const view = new ScrollView(new Container(), { follow: "end" });
	const events: (number | string)[] = [];
	view.updateLayout(20, 5, () => events.push("render"));
	view.onScroll((top) => events.push(top));
	view.scrollTo(15, { disableFollow: true });
	assert.equal(view.scrollBy(1), 1);
	assert.equal(view.scrollBy(1), 1);
	assert.deepEqual(events, ["render", "render"]);
	view.scrollToStart();
	view.scrollTo(3);
	assert.equal(view.scrollBy(-5), -2);
	view.scrollToEnd();
	assert.deepEqual(events.slice(2), ["render", 0, "render", 3, "render", 0, "render", 15]);
});

test("scroll keeps clean rows; resize refreshes offscreen leaves only on demand", () => {
	const chat = new TranscriptContainer();
	const calls = Array.from({ length: 500 }, () => ({ renders: 0, invalidations: 0 }));
	for (const [i, count] of calls.entries()) {
		chat.addChild({
			render(width) {
				count.renders++;
				return Array<string>(6).fill(`${i}:${width}`);
			},
			invalidate() {
				count.invalidations++;
			},
		});
	}
	const view = new ScrollView(chat, { follow: "end" });
	const retained = new RenderContext();
	bindRenderContext(view, retained);
	const frame = (width: number) => renderLayoutFrame(view, width, 10, () => {}, { retained });
	frame(80);
	view.scrollBy(-3);
	assert.equal(frame(80).lines.at(-1), "499:80");
	assert.equal(calls[499]!.renders, 1);
	markComponentDirty(view);
	frame(80);
	assert.equal(calls[499]!.renders, 2, "explicit subtree invalidation still reaches descendants");
	retained.bumpGeneration();
	const resized = frame(40);
	assert.equal(calls[0]!.invalidations, 0);
	assert.equal(getScrollContentLine(resized.root, 0), "0:40");
	assert.equal(calls[0]!.invalidations, 1);
	assert.equal(calls[499]!.invalidations, 1);
});

test("windowed reads preserve raw prompts, cropped images, empty rows and full search text", () => {
	const image = "\x1b_Ga=T,f=100,i=18,q=2;DATA\x1b\\";
	registerKittyImageMetadata({ imageId: 18, columns: 10, rows: 4, widthPx: 100, heightPx: 80 });
	const prompt = "\x1b]133;A\x07prompt";
	const lines = ["header", image, "", "", "", prompt, "tail"];
	const chat = new TranscriptContainer();
	chat.addChild({ render: () => lines, invalidate() {} });
	const view = new ScrollView(chat, { follow: "end" });
	const frame = renderLayoutFrame(view, 80, 4, () => {});
	assert.equal(frame.root.scrollContentLines, undefined);
	assert.match(frame.lines[0]!, /y=40,h=40,r=2;/);
	assert.deepEqual(frame.lines.slice(1), ["", "prompt", "tail"]);
	assert.deepEqual(lines.map((_, i) => getScrollContentLine(frame.root, i)), lines);
	const full = renderLayoutFrame(view, 80, 4, () => {}, { fullScrollContent: true });
	assert.deepEqual(full.root.scrollContentLines, lines);
});

test("scrollbar reuses wide-cell splits without freezing the thumb, background or theme", (t) => {
	let color = 31;
	const line = "\x1b[45mabc字\x1b[0m";
	const view = new ScrollView({ render: () => Array<string>(20).fill(line), invalidate() {} }, {
		scrollbar: "auto",
		scrollbarThumbStyle: (s) => `\x1b[${color}m${s}\x1b[39m`,
	});
	const retained = new RenderContext();
	const frame = (width: number) => renderLayoutFrame(view, width, 4, () => {}, { retained }).lines;
	frame(5);
	view.setScrollbarActive(true);
	const first = frame(5);
	assert.equal(stripTerminalSequences(first[0]!), "abc █");
	assert.ok(first[0]!.includes("\x1b[45m \x1b[31m"));
	const segment = t.mock.method(getGraphemeSegmenter(), "segment");
	color = 32;
	view.scrollToEnd();
	const next = frame(5);
	assert.equal(stripTerminalSequences(next[0]!), "abc │");
	assert.ok(next[3]!.includes("\x1b[45m \x1b[32m"));
	assert.equal(segment.mock.callCount(), 0);
	view.setScrollbar("always");
	assert.equal(stripTerminalSequences(frame(6)[3]!), "abc字█");
	assert.equal(stripTerminalSequences(frame(4)[3]!), "abc█");
});
