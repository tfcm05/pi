import assert from "node:assert/strict";
import { test } from "node:test";
import { CURSOR_MARKER, Editor, Input, stripTerminalSequences, type TUI } from "../src/index.ts";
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

function createEditor(): Editor {
	const plain = (text: string) => text;
	const editor = new Editor({ terminal: { rows: 30 } } as TUI, {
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
