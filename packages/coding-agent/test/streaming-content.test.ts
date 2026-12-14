import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "pi-ai";
import { setCapabilityOverrides, Text, type TUI, truncateToWidth } from "pi-tui";
import { AssistantMessageComponent } from "../src/modes/interactive/components/messages/assistant-message.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/messages/bash-execution.ts";
import { ToolExecutionComponent, type ToolRenderers } from "../src/modes/interactive/components/messages/tool-execution.ts";
import { DeferredDisplay } from "../src/modes/interactive/view/streaming-content-coalesce.ts";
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
