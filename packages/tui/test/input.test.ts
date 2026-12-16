import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import {
	type AutocompleteSuggestions,
	CombinedAutocompleteProvider,
	CURSOR_MARKER,
	Editor,
	Input,
	StdinBuffer,
	stripTerminalSequences,
	type TUI,
	visibleWidth,
} from "../src/index.ts";
import { getGraphemeSegmenter } from "../src/text/width.ts";

test("single-line cursor movement and deletion respect whole graphemes on both sides", () => {
	for (const cluster of ["e\u0301", "中", "\u{1f1e8}\u{1f1f3}", "\u{1f469}\u200d\u{1f4bb}"]) {
		const input = new Input({ prompt: "" });
		input.handleInput(`a${cluster}b`);
		input.handleInput("\x1b[D");
		input.handleInput("\x7f");
		assert.equal(input.getValue(), "ab");
		input.handleInput(cluster);
		input.handleInput("\x1b[D");
		assert.equal(stripTerminalSequences(input.render(20)[0]).trimEnd(), `a${cluster}b`);
		input.handleInput("\x1b[C");
		input.handleInput("!");
		assert.equal(input.getValue(), `a${cluster}!b`);
		input.handleInput("\x1b[D");
		input.handleInput("\x1b[D");
		input.handleInput("\x1b[3~");
		assert.equal(input.getValue(), "a!b");
	}
});

test("an edit that joins characters across the cursor keeps the cursor as a boundary", () => {
	const input = new Input();
	input.setValue("\u0301b");
	input.handleInput("e");
	input.handleInput("\x1b[3~");
	assert.equal(input.getValue(), "eb");
});

test("horizontal scrolling reuses grapheme boundaries across edits, clicks and resizes", (t) => {
	const input = new Input();
	input.focused = true;
	const prefix = "中e\u0301\u{1f469}\u200d\u{1f4bb}".repeat(3000);
	const tail = "a中e\u0301bc";
	input.setValue(prefix + tail);
	input.handleInput("\x05");
	const end = input.render(9)[0];
	assert.equal(stripTerminalSequences(end), `> ${tail} `);
	assert.ok(end.startsWith(`> ${tail}${CURSOR_MARKER}`));

	const segment = t.mock.method(getGraphemeSegmenter(), "segment");
	for (const width of [7, 8, 11, 21]) {
		input.handleInput("\x1b[D");
		assert.equal(visibleWidth(input.render(width)[0]), width);
	}
	input.handleInput("\x05");
	assert.equal(input.render(9)[0], end);
	input.handleMouse({
		type: "press", button: "left", x: 4, y: 0, screenX: 4, screenY: 0,
		width: 9, height: 1, shift: false, alt: false, ctrl: false,
	});
	input.handleInput("X");
	assert.equal(input.getValue(), `${prefix}aX中e\u0301bc`);
	assert.equal(visibleWidth(input.render(9)[0]), 9);
	assert.ok(segment.mock.calls.every(({ arguments: [line] }) => line.length < prefix.length));
	segment.mock.restore();
	input.handleInput("\x1f");
	input.handleInput("\x05");
	assert.equal(input.render(9)[0], end);
	input.handleInput("\x01");
	assert.ok(input.render(9)[0].startsWith(`> ${CURSOR_MARKER}`));
});

test("single-line word kills accumulate and yank-pop is one undo step", () => {
	const input = new Input();
	input.handleInput("one.two");
	input.handleInput("\x17");
	assert.equal(input.getValue(), "one.");
	input.handleInput("\x17");
	input.handleInput("\x01");
	input.handleInput("\x1bd");
	input.handleInput("\x19");
	assert.equal(input.getValue(), "one");
	input.handleInput("\x1by");
	assert.equal(input.getValue(), ".two");
	for (const expected of ["one", "", "one", "one.", "one.two", ""]) {
		input.handleInput("\x1f");
		assert.equal(input.getValue(), expected);
	}
});

test("single-line paste keeps one undo snapshot across split terminators and trailing keys", () => {
	const input = new Input();
	for (const chunk of ["\x1b[200~a\r", "\nb\tc", "\x1b", "[2", "01~!"]) input.handleInput(chunk);
	assert.equal(input.getValue(), "ab    c!");
	input.handleInput("\x1f");
	assert.equal(input.getValue(), "ab    c");
	input.handleInput("\x1f");
	assert.equal(input.getValue(), "");
});

test("stdin keeps paste frames separate from surrounding keys and discards partial frames on clear", () => {
	const stdin = new StdinBuffer();
	const events: string[] = [];
	stdin.on("data", (key) => events.push(key));
	stdin.on("paste", (text) => events.push(`paste:${text}`));
	stdin.process("a\x1b[20");
	stdin.process("0~discard\x1b[20");
	stdin.clear();
	for (const chunk of ["b\x1b[200~中", "\x1b[200~", "x\x1b[", "2", "01~\x1b[200~\x1b[201~c"]) stdin.process(chunk);
	assert.deepEqual(events, ["a", "b", "paste:中\x1b[200~x", "paste:", "c"]);
	assert.equal(stdin.getBuffer(), "");
	stdin.destroy();
});

function createEditor(): Editor {
	const plain = (text: string) => text;
	const editor = new Editor({ terminal: { rows: 30 }, requestRender() {} } as TUI, {
		borderColor: plain,
		selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
	});
	editor.focused = true;
	return editor;
}

test("wrapped cursor positions follow resize, in-place edits, clicks and history", () => {
	const editor = createEditor();
	editor.addToHistory("old");
	editor.setText("abcdefghij");
	assert.equal(editor.render(5).length, 5);
	editor.handleInput("\x1b[A");
	assert.deepEqual(editor.getCursor(), { line: 0, col: 6 });
	assert.ok(editor.render(5)[2].startsWith(`ef${CURSOR_MARKER}`));
	editor.handleInput("\x1b[D");
	assert.ok(editor.render(6)[2].startsWith(CURSOR_MARKER));
	editor.handleInput("\x1b[A");
	assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
	editor.handleInput("\x1b[A");
	assert.equal(editor.getText(), "old");
	editor.handleInput("\x1b[B");
	assert.equal(editor.getText(), "abcdefghij");
	editor.handleInput("X");
	const rows = editor.render(6);
	assert.equal(stripTerminalSequences(rows[1]).trimEnd(), "Xabcd");
	editor.handleMouse({
		type: "click", button: "left", x: 1, y: 2, screenX: 1, screenY: 2,
		width: 6, height: rows.length, shift: false, alt: false, ctrl: false,
	});
	assert.deepEqual(editor.getCursor(), { line: 0, col: 6 });
});

test("registered paste markers stay atomic until the same text is set as a literal", () => {
	const editor = createEditor();
	const pasted = "x".repeat(1001);
	editor.setText("xy");
	editor.handleInput(`\x1b[200~${pasted}\x1b[201~`);
	const text = editor.getText();
	assert.equal(stripTerminalSequences(editor.render(23)[1]).trimEnd(), "xy");
	editor.handleInput("\x1b[D");
	assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });
	editor.handleInput("\x1b[C");
	editor.handleInput("\x7f");
	assert.equal(editor.getText(), "xy");
	editor.handleInput("\x1f");
	assert.equal(editor.getExpandedText(), `xy${pasted}`);
	assert.equal(stripTerminalSequences(editor.render(23)[1]).trimEnd(), "xy");
	editor.setText(text);
	assert.ok(stripTerminalSequences(editor.render(23)[1]).startsWith("xy[paste"));
	editor.handleInput("\x1b[D");
	assert.equal(editor.getCursor().col, text.length - 1);
});

test("registering or undoing a paste also reflows unchanged lines mentioning its ID", () => {
	const editor = createEditor();
	editor.setText("xy[paste #1 1001 chars]\ntail");
	const initial = editor.render(23);
	assert.ok(initial[1].startsWith("xy[paste"));
	editor.handleInput(`\x1b[200~${"x".repeat(1001)}\x1b[201~`);
	assert.equal(editor.render(23)[1].trimEnd(), "xy");
	editor.handleInput("\x1f");
	assert.deepEqual(editor.render(23), initial);
});

test("deleting a wrapped marker discards out-of-range snap coordinates", () => {
	const editor = createEditor();
	editor.setText(`abcdefgh\n${"x".repeat(40)}`);
	editor.handleInput("\x1b[A");
	editor.handleInput(`\x1b[200~${"abcde\n".repeat(11)}\x1b[201~`);
	editor.render(14);
	editor.handleInput("\x1b[A");
	assert.deepEqual(editor.getCursor(), { line: 0, col: 8 });
	editor.handleInput("\x1b[3~");
	editor.handleInput("\x1b[B");
	assert.deepEqual(editor.getCursor(), { line: 1, col: 10 });
});

test("editing and splitting a line reuse the wrapped prefix and reindex the suffix", (t) => {
	const editor = createEditor();
	const first = "甲乙丙丁戊己庚辛";
	const last = "春夏秋冬春夏秋冬";
	editor.setText(`${first}\nabcdef\n${last}`);
	const click = (y: number) => editor.handleMouse({
		type: "click", button: "left", x: 2, y, screenX: 2, screenY: y,
		width: 9, height: editor.render(9).length, shift: false, alt: false, ctrl: false,
	});
	click(3);
	const segment = t.mock.method(getGraphemeSegmenter(), "segment");
	editor.handleInput("X");
	assert.ok(editor.render(9)[3].startsWith(`abX${CURSOR_MARKER}`));
	editor.handleInput("\n");
	assert.deepEqual(editor.getLines(), [first, "abX", "cdef", last]);
	click(6);
	assert.deepEqual(editor.getCursor(), { line: 3, col: 5 });
	editor.handleInput("\x1f");
	click(5);
	assert.deepEqual(editor.getCursor(), { line: 2, col: 5 });
	const inputs = segment.mock.calls.map((call) => call.arguments[0]);
	assert.ok(!inputs.includes(first) && !inputs.includes(last));
	assert.ok(editor.render(7)[1].startsWith("甲乙丙"));
});

test("long mixed lines rewrap only the tail on edits and match a fresh layout after resizing", (t) => {
	const editor = createEditor();
	const text = "中e\u0301 long.word \u{1f469}\u200d\u{1f4bb} ".repeat(50);
	editor.setText(text);
	editor.render(27);
	const segment = t.mock.method(getGraphemeSegmenter(), "segment");
	for (const char of ["x", "\u0301", "\x7f", "字"]) {
		editor.handleInput(char);
		// Backspace can seek a grapheme in the full line; only measure the subsequent reflow.
		segment.mock.resetCalls();
		editor.render(27);
		assert.ok(segment.mock.calls.every(({ arguments: [line] }) => line.length < text.length));
	}
	segment.mock.restore();
	for (const width of [27, 13, 45, 3, 27]) {
		const fresh = createEditor();
		fresh.setText(editor.getText());
		assert.deepEqual(editor.render(width), fresh.render(width));
	}
});

test("layout and undo notice in-place edits to arrays retained by completion providers", async () => {
	const editor = createEditor();
	let shared: string[] = [];
	editor.setText("head\ntail");
	editor.setAutocompleteProvider({
		async getSuggestions() {
			return { prefix: "", items: [{ value: "!", label: "!" }] };
		},
		applyCompletion(lines, cursorLine, cursorCol) {
			shared = lines;
			lines[cursorLine] += "!";
			return { lines, cursorLine, cursorCol: cursorCol + 1 };
		},
	});
	editor.render(7);
	editor.handleInput("\t");
	await tick();
	editor.handleInput("x");
	assert.equal(editor.render(7).length, 4);
	shared[0] = "longer head";
	assert.equal(editor.render(7).length, 5);
	editor.handleInput("\x7f");
	editor.handleInput("\x1f");
	assert.equal(editor.getText(), "longer head\ntail!x");
	editor.handleInput("\x1f");
	assert.equal(editor.getText(), "head\ntail!");
	editor.handleInput("\x1f");
	assert.equal(editor.getText(), "head\ntail");
});

test("bracketed paste normalizes controls once and counts trailing newlines for markers", () => {
	const editor = createEditor();
	editor.setText("ab");
	editor.handleInput("\x1b[D");
	const changes: string[] = [];
	editor.onChange = (text) => changes.push(text);
	editor.handleInput("\x1b[200~/file\t\x01x\r\ny\x1b[106;5uz\x1b[201~");
	assert.deepEqual(changes, ["a /file    x\ny\nzb"]);
	assert.deepEqual(editor.getCursor(), { line: 2, col: 1 });
	editor.handleInput("\x1f");
	assert.equal(editor.getText(), "ab");
	for (const count of [9, 10]) {
		const text = "文\n".repeat(count);
		editor.handleInput(`\x1b[200~${text}\x1b[201~`);
		assert.equal(editor.getText(), count === 9 ? `a${text}b` : "a[paste #1 +11 lines]b");
		assert.equal(editor.getExpandedText(), `a${text}b`);
		editor.handleInput("\x1f");
	}
});

test("chunked paste detects a split terminator once and handles trailing input separately", () => {
	const end = "\x1b[201~";
	for (let i = 0; i < end.length; i++) {
		const editor = createEditor();
		const changes: string[] = [];
		editor.onChange = (value) => changes.push(value);
		for (const chunk of ["\x1b[200~abc\r", "\n", "d", "e", `f${end.slice(0, i)}`, `${end.slice(i)}!`]) {
			editor.handleInput(chunk);
		}
		assert.deepEqual(changes, ["abc\ndef", "abc\ndef!"]);
		editor.handleInput("\x1f");
		editor.handleInput("\x1f");
		assert.equal(editor.getText(), "");
	}
});

test("backspace renumbers out-of-order paste IDs across a digit boundary without deleting adjacent text", () => {
	const editor = createEditor();
	const contents = Array.from({ length: 10 }, (_, i) => String(i).repeat(1001));
	editor.setText("tail");
	for (const content of contents) {
		editor.handleInput("\x01");
		editor.handleInput(`\x1b[200~${content}\x1b[201~`);
	}
	editor.handleInput("\x05");
	for (let i = 0; i < 4; i++) editor.handleInput("\x1b[D");
	const before = editor.getText();
	editor.handleInput("\x7f");
	assert.equal(editor.getExpandedText(), `${contents.slice(1).reverse().join("")}tail`);
	assert.equal(editor.getCursor().col, editor.getText().length - 4);
	editor.handleInput("\x1f");
	assert.equal(editor.getText(), before);
	assert.equal(editor.getExpandedText(), `${contents.reverse().join("")}tail`);
});

test("expanded text preserves literal replacement tokens and ordered nested paste references", () => {
	const editor = createEditor();
	const prefix = "$&".repeat(501);
	const next = "x".repeat(1001);
	editor.handleInput(`\x1b[200~${prefix}[paste #2]\x1b[201~`);
	editor.handleInput(`\x1b[200~${next}\x1b[201~`);
	assert.equal(editor.getExpandedText(), prefix + next + next);
	editor.handleInput("\x1f");
	assert.equal(editor.getExpandedText(), `${prefix}[paste #2]`);
});

test("word kills keep punctuation boundaries and can be undone across a line merge", () => {
	const editor = createEditor();
	const states = ["first\nfile.ext !!  ", "first\nfile.ext ", "first\nfile.", "first\nfile", "first\n", "first"];
	editor.setText(states[0]);
	for (const expected of states.slice(1)) {
		editor.handleInput("\x17");
		assert.equal(editor.getText(), expected);
	}
	editor.handleInput("\x19");
	assert.equal(editor.getText(), states[0]);
	for (const expected of states.reverse()) {
		editor.handleInput("\x1f");
		assert.equal(editor.getText(), expected);
	}
});

test("multi-line yank and yank-pop keep both sides of the insertion and undo atomically", () => {
	const editor = createEditor();
	editor.setText("old");
	editor.handleInput("\x15");
	editor.setText("first\nsecond\nthird");
	for (let i = 0; i < 5; i++) editor.handleInput("\x15");
	editor.setText("ab\nend");
	editor.handleInput("\x1b[A");
	editor.handleInput("\x1b[D");
	editor.handleInput("\x19");
	const yanked = ["afirst", "second", "thirdb", "end"];
	assert.deepEqual(editor.getLines(), yanked);
	assert.deepEqual(editor.getCursor(), { line: 2, col: 5 });
	editor.handleInput("\x1by");
	assert.deepEqual(editor.getLines(), ["aoldb", "end"]);
	editor.handleInput("\x1f");
	assert.deepEqual(editor.getLines(), yanked);
	editor.handleInput("\x1f");
	assert.deepEqual(editor.getLines(), ["ab", "end"]);
});

test("cancelled providers cannot block or overwrite newer input, even if they ignore abort", async () => {
	const editor = createEditor();
	const pending = Promise.withResolvers<AutocompleteSuggestions | null>();
	const requests: { lines: string[]; signal: AbortSignal }[] = [];
	editor.setAutocompleteProvider({
		async getSuggestions(lines, line, col, { signal }) {
			requests.push({ lines, signal });
			if (requests.length === 1) return pending.promise;
			return { prefix: lines[line].slice(0, col), items: [{ value: "model", label: "model" }] };
		},
		applyCompletion: new CombinedAutocompleteProvider([], ".").applyCompletion,
	});
	editor.handleInput("/");
	await tick();
	editor.handleInput("m");
	editor.handleInput("o");
	await tick();
	assert.deepEqual(requests.map(({ lines }) => lines[0]), ["/", "/mo"]);
	assert.equal(requests[0].signal.aborted, true);
	assert.equal(editor.isShowingAutocomplete(), true);
	pending.resolve(null);
	await tick();
	editor.handleInput("\t");
	assert.equal(editor.getText(), "/model ");
	editor.handleInput("\x1f");
	assert.equal(editor.getText(), "/mo");
});

test("a rejected completion clears the old menu without disabling later requests", async () => {
	const editor = createEditor();
	const submitted: string[] = [];
	editor.onSubmit = (text) => submitted.push(text);
	editor.setAutocompleteProvider({
		async getSuggestions([prefix]) {
			if (prefix === "/m") throw new Error("extension failure");
			return { prefix, items: [{ value: "model", label: "model" }] };
		},
		applyCompletion: new CombinedAutocompleteProvider([], ".").applyCompletion,
	});
	editor.handleInput("/");
	await tick();
	assert.equal(editor.isShowingAutocomplete(), true);
	editor.handleInput("m");
	await tick();
	assert.equal(editor.isShowingAutocomplete(), false);
	editor.handleInput("o");
	await tick();
	editor.handleInput("\r");
	assert.deepEqual(submitted, ["/model"]);
});

test("symbol completion respects CJK boundaries, custom triggers, debounce and provider replacement", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const editor = createEditor();
	const requests: string[] = [];
	editor.setAutocompleteProvider({
		triggerCharacters: ["$", "-", "@", "/", " "],
		async getSuggestions([prefix]) {
			requests.push(prefix);
			return null;
		},
		applyCompletion: () => assert.fail("unexpected selection"),
	});
	for (const char of "参考，($中") editor.handleInput(char);
	t.mock.timers.tick(19);
	await tick();
	assert.deepEqual(requests, []);
	t.mock.timers.tick(1);
	await tick();
	assert.deepEqual(requests, ["参考，($中"]);
	editor.handleInput("文");
	editor.setAutocompleteProvider(new CombinedAutocompleteProvider([], "."));
	t.mock.timers.tick(25);
	await tick();
	assert.equal(requests.length, 1);
});

test("Tab during refresh uses the new prefix without calling the provider twice", async () => {
	const editor = createEditor();
	const pending = Promise.withResolvers<AutocompleteSuggestions>();
	const calls: string[] = [];
	editor.setAutocompleteProvider({
		async getSuggestions([prefix]) {
			calls.push(prefix);
			if (prefix === "/mo") return pending.promise;
			return { prefix, items: [{ value: "menu", label: "menu" }] };
		},
		applyCompletion: new CombinedAutocompleteProvider([], ".").applyCompletion,
	});
	editor.setText("/");
	editor.handleInput("m");
	await tick();
	editor.handleInput("o");
	await tick();
	editor.handleInput("\t");
	assert.equal(editor.getText(), "/mo");
	pending.resolve({ prefix: "/mo", items: [{ value: "model", label: "model" }] });
	await tick();
	assert.equal(editor.getText(), "/model ");
	assert.deepEqual(calls, ["/m", "/mo"]);
});

test("a no-op cursor move preserves the selected completion and a pending Tab cannot follow the cursor", async () => {
	const editor = createEditor();
	const commands = [{ name: "model" }, { name: "menu" }];
	editor.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, "."));
	editor.handleInput("/");
	await tick();
	editor.handleInput("\x1b[B");
	editor.handleInput("\x1b[C");
	await tick();
	editor.handleInput("\t");
	assert.equal(editor.getText(), "/menu ");
	editor.setAutocompleteProvider({
		async getSuggestions() {
			return { prefix: "", items: [{ value: "file", label: "file" }] };
		},
		applyCompletion: new CombinedAutocompleteProvider([], ".").applyCompletion,
	});
	editor.setText("path");
	editor.handleInput("\t");
	editor.handleInput("\x1b[D");
	await tick();
	assert.equal(editor.getText(), "path");
});
