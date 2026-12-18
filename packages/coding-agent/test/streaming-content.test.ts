import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "pi-ai";
import { setCapabilityOverrides, Text, type TUI, truncateToWidth } from "pi-tui";
import { AssistantMessageComponent } from "../src/modes/interactive/components/messages/assistant-message.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/messages/bash-execution.ts";
import { CompactionSummaryContent, SummaryMessageComponent } from "../src/modes/interactive/components/messages/summary-message.ts";
import { ToolExecutionComponent, type ToolRenderers } from "../src/modes/interactive/components/messages/tool-execution.ts";
import { DeferredDisplay } from "../src/modes/interactive/view/streaming-content-coalesce.ts";
import { writeRenderers } from "../src/tools/renderers/write.ts";
import { DEFAULT_MAX_BYTES } from "../src/tools/truncate.ts";
import { getMarkdownTheme, initTheme, theme } from "../src/ui-kit/theme/theme.ts";
import { VisualLinePreview } from "../src/ui-kit/visual-truncate.ts";
import { stripAnsi } from "../src/utils/render/ansi.ts";

initTheme("dark");
const ui = { requestRender() {} } as TUI;

test("a deferred row invalidates once per burst and doesn't replay dropped or flushed frames", () => {
	const calls: string[] = [];
	const display = new DeferredDisplay(() => calls.push("render"), () => calls.push("apply"), () => calls.push("dirty"));
	for (let i = 0; i < 100; i++) display.defer();
	display.applyIfDirty();
	display.applyIfDirty();
	display.defer();
	display.drop();
	display.applyIfDirty();
	display.defer();
	display.flush();
	assert.deepEqual(calls, ["dirty", "apply", "dirty", "dirty", "apply"]);
});

test("offscreen summaries defer locale formatting and transform only the expanded body", (t) => {
	const formatted = (120000).toLocaleString();
	const locale = t.mock.method(Number.prototype, "toLocaleString");
	const calls: string[] = [];
	const row = new SummaryMessageComponent(new CompactionSummaryContent(120000, "body"), getMarkdownTheme(), 1, [
		(text, context) => {
			calls.push(`${context.messageType}:${text}`);
			return `transformed ${text}`;
		},
	]);
	row.setExpanded(true);
	row.invalidate();
	row.setExpanded(false);
	assert.equal(locale.mock.callCount(), 0);
	const lines = () => stripAnsi(row.render(90).join("\n"));
	assert.ok(lines().includes(`[compaction] Compacted from ${formatted} tokens`));
	assert.deepEqual(calls, []);
	row.handleMouse({
		type: "click", button: "left", x: 2, y: 1, screenX: 2, screenY: 1,
		width: 90, height: 3, shift: false, alt: false, ctrl: false,
	});
	assert.match(lines(), /transformed body/);
	assert.deepEqual(calls, ["summary:body"]);
	row.invalidate();
	assert.ok(lines().includes(`Compacted from ${formatted} tokens`));
	assert.equal(locale.mock.callCount(), 1);
});

test("an explicit summary invalidation refreshes extension highlighting without a render context", () => {
	let color = "first";
	const content = { tag: "branch", headline: "Original", summary: "```js\nx\n```" };
	const row = new SummaryMessageComponent(content, { ...getMarkdownTheme(), highlightCode: () => [color] });
	content.headline = "changed";
	row.setExpanded(true);
	assert.match(row.render(40).join("\n"), /first/);
	color = "second";
	row.invalidate();
	assert.match(row.render(40).join("\n"), /Original[\s\S]*second/);
});

test("thinking runs keep their click targets and transforms see the end of an unchanged stream", () => {
	const row = new AssistantMessageComponent(undefined, false, getMarkdownTheme(), "hidden", 0, [
		(text, context) => context.isStreaming ? text : `done ${text}`,
	]);
	const message = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "one" },
			{ type: "thinking", thinking: " two " },
			{ type: "text", text: " " },
			{ type: "thinking", thinking: "three" },
			{ type: "text", text: "answer" },
		],
		stopReason: "stop",
	} as AssistantMessage;
	const lines = () => row.render(40).map((line) => stripAnsi(line).trim());
	row.updateContent(message, true);
	assert.deepEqual(lines(), ["", "one", "", "two", "", "three", "", "answer"]);
	row.handleMouse({
		type: "click", button: "left", x: 0, y: 5, screenX: 0, screenY: 5,
		width: 40, height: 8, shift: false, alt: false, ctrl: false,
	});
	row.updateContent(message, false);
	assert.deepEqual(lines(), ["", "done one", "", "two", "", "hidden", "", "done answer"]);
	row.setHideThinkingBlock(true);
	row.setHiddenThinkingLabel("collapsed");
	assert.deepEqual(lines(), ["", "collapsed", "", "collapsed", "", "done answer"]);
	message.content = [{ type: "toolCall", id: "id", name: "read", arguments: {} }];
	message.stopReason = "error";
	row.updateContent(message);
	assert.deepEqual(lines(), []);
	message.stopReason = "length";
	row.updateContent(message);
	assert.match(lines().join(" "), /truncated before completion/);
});

test("collapsed output counts wrapped rows at either end without styling every short line", () => {
	const word = "0123456789abcdef".repeat(80);
	const text = `${word}\n\t\n${"short\n".repeat(100)}中文\t\n${"a".repeat(90)}\n\n${word}last`;
	for (const keep of ["start", "end"] as const) {
		let styles = 0;
		let longest = 0;
		const style = (line: string) => theme.fg("toolOutput", line);
		const preview = new VisualLinePreview({
			text,
			keep,
			maxVisualLines: 5,
			styleLine(line) {
				styles++;
				longest = Math.max(longest, line.length);
				return style(line);
			},
			formatHint: (count) => `hidden ${count}`,
		});
		for (const width of [80, 7, 12, 1, 80]) {
			const all = new Text(text.split("\n").map(style).join("\n"), 0, 0).render(width);
			const hint = truncateToWidth(`hidden ${all.length - 5}`, width, "...");
			styles = 0;
			longest = 0;
			assert.deepEqual(preview.render(width), keep === "start" ? [...all.slice(0, 5), hint] : [hint, ...all.slice(-5)]);
			if (width === 80) {
				assert.ok(styles < 10);
				assert.ok(longest <= 6 * width);
			}
		}
	}
});

test("rolling previews reuse only matching hidden rows at the same width", () => {
	const measurements = {};
	const first = "第一行".repeat(20);
	const second = "second wrapped line ".repeat(8);
	const check = (hidden: string[], width: number, expected: string[]) => {
		const calls: string[] = [];
		const lines = [...hidden, "last"];
		const style = (line: string) => theme.fg("toolOutput", line);
		const preview = new VisualLinePreview({
			text: lines.join("\n"),
			measurements,
			maxVisualLines: 1,
			keep: "end",
			styleLine(line) {
				calls.push(line);
				return style(line);
			},
			formatHint: (n) => `hidden ${n}`,
		});
		const all = new Text(lines.map(style).join("\n"), 0, 0).render(width);
		assert.deepEqual(preview.render(width), [`hidden ${all.length - 1}`, all.at(-1)]);
		assert.deepEqual(calls, [...expected, "last"]);
	};
	check([first, second], 40, [first, second]);
	check([second], 40, []);
	check([second, first], 40, [first]);
	check([second, first], 60, [second, first]);
});

test("streamed writes keep the prefix, expand deferred lines and replace a changing tail", () => {
	const row = new ToolExecutionComponent("write", "id", { path: "a.ts" }, {}, writeRenderers, ui, "/tmp");
	const lines = Array.from({ length: 100 }, (_, i) => `const value${i} = ${i};`);
	const content = `${lines.join("\r\n")}\r\n\tconst tail`;
	const output = () => stripAnsi(row.render(100).join("\n"));
	row.updateArgs({ path: "a.ts", content });
	assert.match(output(), /91 more lines, 101 total/);
	assert.doesNotMatch(output(), /value10 |tail/);
	row.setExpanded(true);
	assert.match(output(), /value50 = 50;[\s\S]*value99 = 99;[\s\S]*const tail/);
	row.updateArgs({ path: "a.ts", content: `${content} = true;\n\n` });
	assert.match(output(), /const tail = true;/);
	row.setExpanded(false);
	assert.match(output(), /91 more lines, 101 total/);
	row.setArgsComplete();
	row.setExpanded(true);
	assert.match(output(), /const tail = true;/);
	row.updateResult({ content: [{ type: "text", text: "written" }], isError: false });
	assert.doesNotMatch(output(), /written/);
	row.updateResult({ content: [{ type: "text", text: "permission denied" }], isError: true });
	assert.match(output(), /permission denied/);
});

test("only a painted live bash command starts timers", (t) => {
	const intervals = t.mock.method(globalThis, "setInterval");
	const delays = t.mock.method(globalThis, "setTimeout");
	const restored = new BashExecutionComponent("history", ui);
	restored.appendOutput("done");
	restored.setComplete(1, false);
	assert.match(stripAnsi(restored.render(80).join("\n")), /done.*exit 1/s);
	const dropped = new BashExecutionComponent("not painted", ui);
	t.after(() => dropped.setComplete(undefined, true));
	dropped.setExpanded(true);
	dropped.setOutputPad(2);
	dropped.invalidate();
	dropped.flushPendingPaint();
	dropped.cancelPendingPaint();
	dropped.setComplete(undefined, false);
	dropped.invalidate();
	assert.doesNotMatch(stripAnsi(dropped.render(80).join("\n")), /Running/);
	assert.equal(intervals.mock.callCount(), 0);
	assert.equal(delays.mock.callCount(), 0);

	const live = new BashExecutionComponent("live", ui);
	t.after(() => live.setComplete(undefined, true));
	live.appendOutput("first");
	assert.match(stripAnsi(live.render(80).join("\n")), /first.*Running/s);
	live.appendOutput(" second");
	assert.match(stripAnsi(live.render(80).join("\n")), /first second/);
	live.setComplete(0, true);
	assert.match(stripAnsi(live.render(80).join("\n")), /cancelled/);
	assert.equal(intervals.mock.callCount(), 1);
	assert.equal(delays.mock.callCount(), 1);
});

test("an extension can cancel a bash paint without completing the command or replaying that frame", (t) => {
	class ExtensionRow extends BashExecutionComponent {
		private ui = "extension";
		private truncated = false;
		state() { return [this.ui, this.truncated]; }
	}
	const row = new ExtensionRow("demo", ui);
	t.after(() => row.setComplete(undefined, true));
	const paint = () => stripAnsi(row.render(80).join("\n"));
	row.appendOutput("kept");
	row.flushPendingPaint();
	row.appendOutput(" dropped");
	row.cancelPendingPaint();
	assert.match(paint(), /kept.*Running/s);
	assert.doesNotMatch(paint(), /dropped/);
	row.appendOutput(" again");
	row.cancelPendingPaint();
	assert.match(paint(), /Running/);
	assert.doesNotMatch(paint(), /dropped|again/);
	assert.equal(row.getOutput(), "kept dropped again");
	row.setComplete(0, false);
	assert.match(paint(), /kept dropped again/);
	assert.deepEqual(row.state(), ["extension", false]);
});

test("large command bursts keep full normalized output but render only the truncated tail", () => {
	const row = new BashExecutionComponent("demo", ui);
	const prefix = "first\n".repeat(150000);
	const tail = "x".repeat(DEFAULT_MAX_BYTES) + "\nlast";
	try {
		row.appendOutput(prefix);
		row.appendOutput("\x1b[31mred\x1b[0m\r\n");
		row.appendOutput(tail);
	} finally {
		row.setComplete(0, false, undefined, "/tmp/complete.log");
	}
	assert.equal(row.getOutput(), `${prefix}red\n${tail}`);
	for (const expanded of [false, true]) {
		row.setExpanded(expanded);
		const output = stripAnsi(row.render(80).join("\n"));
		assert.match(output, /last/);
		assert.match(output, /complete\.log/);
		assert.doesNotMatch(output, /first|xxxx/);
	}
});

test("command previews keep the same padded tail and count a final LF only when retained", () => {
	for (const n of [19, 20, 2001]) {
		const row = new BashExecutionComponent("demo", ui);
		const word = "x".repeat(2055);
		row.appendOutput(`${"log\n".repeat(n - 1)}${word}\n`);
		row.setComplete(0, false);
		for (const width of [40, 90]) {
			const output = row.render(width);
			const text = theme.fg("muted", word) + (n === 2001 ? "" : `\n${theme.fg("muted", "")}`);
			assert.deepEqual(output.slice(3, 23), new Text(text, 1, 0).render(width).slice(-20));
			const count = n === 2001 ? 1980 : n - 19;
			if (count) assert.ok(stripAnsi(output.join("\n")).includes(`${count} more lines`));
			else assert.doesNotMatch(stripAnsi(output.join("\n")), /more lines/);
		}
	}
});

test("self-rendered tools share state, reuse separate call and result components and recover from errors", () => {
	const seen: unknown[] = [];
	const call = new Text("", 0, 0);
	const result = new Text("", 0, 0);
	const renderers: ToolRenderers = {
		renderShell: "self",
		renderCall(_args, _theme, context) {
			seen.push(context.state, context.lastComponent);
			return call;
		},
		renderResult(_result, _options, _theme, context) {
			seen.push(context.state, context.lastComponent);
			if (context.isError) throw new Error("renderer failed");
			result.setText(context.isPartial ? "pending" : `took ${context.durationMs}`);
			return result;
		},
	};
	const row = new ToolExecutionComponent("demo", "id", {}, {}, renderers, ui, "/tmp");
	assert.deepEqual(row.render(20), []);
	row.updateResult({ content: [], isError: false }, true);
	assert.deepEqual(row.render(20).map((l) => l.trim()), ["", "pending"]);
	row.updateResult({ content: [], isError: false, durationMs: 42 });
	assert.deepEqual(row.render(20).map((l) => l.trim()), ["", "took 42"]);
	assert.deepEqual(seen.filter((_, i) => i % 2 === 1), [undefined, call, undefined, call, result]);
	assert.ok(seen.every((value, i) => i % 2 || value === seen[0]));
	row.updateResult({ content: [{ type: "text", text: "fallback" }], isError: true });
	assert.match(stripAnsi(row.render(20).join("")), /fallback/);
});

test("a repeated image keeps its component until its size, source or visibility changes", () => {
	setCapabilityOverrides({ images: "kitty" });
	try {
		const row = new ToolExecutionComponent("images", "id", {}, {}, {}, ui, "/tmp");
		const image = { type: "image", data: "YQ==", mimeType: "image/png" };
		row.updateResult({ content: [image], isError: false });
		const before = row.children.at(-1);
		row.updateResult({ content: [{ ...image }], isError: false });
		assert.equal(row.children.at(-1), before);
		row.setImageWidthCells(12);
		const resized = row.children.at(-1);
		assert.notEqual(resized, before);
		row.updateResult({ content: [{ ...image, data: "Yg==" }], isError: false });
		assert.notEqual(row.children.at(-1), resized);
		row.setShowImages(false);
		assert.equal(row.children.length, 2);
	} finally {
		setCapabilityOverrides({});
	}
});
