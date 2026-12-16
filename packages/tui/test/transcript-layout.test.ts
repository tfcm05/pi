import assert from "node:assert/strict";
import { test } from "node:test";
import { ScrollView } from "../src/components/layout/scroll-view.ts";
import { VStack } from "../src/components/layout/v-stack.ts";
import { linkComponentParent } from "../src/render/component-tree.ts";
import { getScrollContentLine, renderLayoutFrame } from "../src/render/layout.ts";
import {
	bindRenderContext,
	cachedComponentLines,
	markAlwaysDirty,
	markComponentDirty,
	RenderContext,
} from "../src/render/render-context.ts";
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

test("history measures a bounded tail and keeps the same rows when scrolling and opening search", () => {
	const document = new Container();
	const chat = new TranscriptContainer();
	document.addChild({ render: () => ["header"], invalidate() {} });
	document.addChild(chat);
	const expected = ["header"];
	const rendered = new Set<number>();
	for (let i = 0; i < 100; i++) {
		const lines = Array.from({ length: [0, 2, 40, 1][i % 4]! }, (_, j) => `${i}:${j}`);
		expected.push(...lines);
		chat.addChild({ render() { rendered.add(i); return lines; }, invalidate() {} });
	}
	const view = new ScrollView(document, { follow: "end" });
	const retained = new RenderContext();
	bindRenderContext(view, retained);
	const frame = (fullScrollContent = false) => renderLayoutFrame(view, 80, 24, () => {}, { retained, fullScrollContent });
	assert.deepEqual(frame().lines, expected.slice(-24));
	assert.ok(rendered.size < 24, "no extra probing of hundreds of estimated rows");
	let events = 0;
	view.onScroll(() => events++);
	for (let i = 1; i <= 6; i++) {
		view.scrollBy(-17);
		assert.deepEqual(frame().lines, expected.slice(-24 - 17 * i, -17 * i));
	}
	assert.equal(events, 6, "height corrections are not user scrolls");
	const full = frame(true);
	assert.deepEqual(full.root.scrollContentLines, expected);
	assert.deepEqual(full.lines, expected.slice(-126, -102));
	assert.deepEqual(frame().lines, full.lines);
	view.scrollToStart();
	assert.deepEqual(frame().lines, expected.slice(0, 24));
});

test("short and collapsed estimates leave real overscan for the first page up", () => {
	const chat = new TranscriptContainer();
	for (let i = 0; i < 160; i++) chat.addChild({ render: () => i % 2 ? [String(i)] : [], invalidate() {} });
	const view = new ScrollView(chat, { follow: "end" });
	const frame = () => renderLayoutFrame(view, 40, 24, () => {});
	assert.equal(frame().lines[0], "113");
	view.scrollBy(-20);
	assert.equal(frame().lines[0], "73");
});

test("filling a shortfall in the scroll buffer does not render distant history", () => {
	const chat = new TranscriptContainer();
	let renders = 0;
	chat.addChild({ render() { renders++; return ["summary"]; }, invalidate() {} });
	for (let i = 0; i < 120; i += 2) chat.addChild({ render: () => [String(i), String(i + 1)], invalidate() {} });
	const view = new ScrollView(chat, { follow: "end" });
	const frame = () => renderLayoutFrame(view, 80, 32, () => {});
	assert.equal(frame().lines[0], "88");
	assert.equal(renders, 0);
	view.scrollBy(-32);
	assert.equal(frame().lines[0], "56");
	view.scrollToStart();
	assert.equal(frame().lines[0], "summary");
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

test("transcript edits keep unchanged siblings but refresh a reattached subtree", () => {
	const chat = new TranscriptContainer();
	let renders = 0;
	let value = "first";
	const block = new Container();
	block.addChild({ render: () => [value], invalidate() {} });
	chat.addChild(block);
	chat.addChild({ render() { renders++; return ["fixed"]; }, invalidate() {} });
	const view = new ScrollView(chat, { follow: "end" });
	const retained = new RenderContext();
	bindRenderContext(view, retained);
	const frame = () => renderLayoutFrame(view, 40, 2, () => {}, { retained }).lines;
	assert.deepEqual(frame(), ["first", "fixed"]);
	chat.addChild({ render: () => ["last"], invalidate() {} });
	assert.deepEqual(frame(), ["fixed", "last"]);
	chat.removeChild(block);
	value = "second";
	chat.replaceChild(1, block);
	assert.deepEqual(frame(), ["fixed", "second"]);
	chat.removeChild(block);
	value = "third";
	chat.insertChild(0, block);
	assert.deepEqual(frame(), ["third", "fixed"]);
	assert.equal(renders, 1);
	markComponentDirty(chat);
	frame();
	assert.equal(renders, 2);
});

test("live components share a measurement, not a previous frame or an out-of-frame read", () => {
	let calls = 0;
	const live = { render: () => [String(++calls)], invalidate() {} };
	const root = new VStack([new VStack([live])]);
	const retained = new RenderContext();
	bindRenderContext(root, retained);
	const frame = () => renderLayoutFrame(root, 40, 2, () => {}, { retained }).lines[0];
	assert.equal(frame(), "1");
	markAlwaysDirty(live);
	assert.equal(frame(), "2");
	assert.equal(frame(), "3");
	retained.expectFreshFrame();
	assert.equal(frame(), "4");
	assert.deepEqual(cachedComponentLines(retained, live, 40), ["5"]);
	assert.equal(frame(), "6");
});

test("a subtree invalidation covers both widths even if an extension moves a child before repaint", () => {
	const root = new Container();
	const wrapper = new Container();
	root.addChild(wrapper);
	let value = "before";
	const leaf = { render: (width: number) => [`${value}:${width}`], invalidate() {} };
	linkComponentParent(leaf, wrapper);
	const retained = new RenderContext();
	bindRenderContext(root, retained);
	const line = (width: number) => cachedComponentLines(retained, leaf, width)[0];
	assert.equal(line(40), "before:40");
	assert.equal(line(60), "before:60");
	value = "after";
	markComponentDirty(wrapper);
	linkComponentParent(leaf, root);
	assert.equal(line(40), "after:40");
	assert.equal(line(60), "after:60");
	linkComponentParent(leaf, undefined);
	value = "detached";
	assert.equal(line(60), "detached:60");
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
