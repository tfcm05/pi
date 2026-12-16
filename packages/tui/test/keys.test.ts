import assert from "node:assert/strict";
import { test } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS } from "../src/input/keybindings.ts";
import {
	decodeKittyPrintable,
	decodePrintableKey,
	isKeyRelease,
	isKeyRepeat,
	isKittyProtocolActive,
	Key,
	type KeyId,
	matchesKey,
	parseKey,
	setKittyProtocolActive,
} from "../src/input/keys.ts";

function check(data: string, name: string | undefined, yes: KeyId[], no: KeyId[] = []): void {
	assert.equal(parseKey(data), name);
	for (const key of yes) assert.ok(matchesKey(data, key), `${JSON.stringify(data)} should match ${key}`);
	for (const key of no) assert.ok(!matchesKey(data, key), `${JSON.stringify(data)} should not match ${key}`);
}

test("a display name does not suppress other legacy bindings", () => {
	check("", undefined, [], ["ctrl+space"]);
	check("\t", "tab", ["tab", "ctrl+i"]);
	check("\r", "enter", ["enter", "return", "ctrl+m"]);
	check("\b", "backspace", ["backspace", "ctrl+h"], ["ctrl+backspace"]);
	check("\x1b", "escape", ["esc", "escape", "ctrl+["], ["alt+escape"]);
	check("\x1f", "ctrl+-", ["ctrl+-", "ctrl+_"]);
	check("A", "A", ["shift+a"], ["a"]);
	check("\x1b[1~", undefined, ["home"]);
	check("\x1b[5$", "shift+pageUp", [Key.shift(Key.pageUp)], ["pageUp"]);
	check("\x1b[[E", "f5", ["f5"], ["shift+f5"]);
});

test("the same bytes follow the active protocol, including after a mode switch", (t) => {
	const original = isKittyProtocolActive();
	t.after(() => setKittyProtocolActive(original));
	setKittyProtocolActive(false);
	check("\x1b\r", "alt+enter", ["alt+return", "ctrl+alt+m"], ["shift+enter"]);
	setKittyProtocolActive(true);
	check("\x1b\r", "shift+enter", ["shift+enter"], ["alt+enter", "alt+ctrl+m"]);
	check("\n", "shift+enter", ["shift+enter", "ctrl+j"], ["enter"]);
	setKittyProtocolActive(false);
	check("\n", "enter", ["enter", "ctrl+j"], ["shift+enter"]);
	check("\x1bb", "alt+left", ["alt+left", "alt+b"]);
	setKittyProtocolActive(true);
	check("\x1bb", "alt+left", ["alt+left"], ["alt+b"]);
	check("\x00", "ctrl+space", [], ["ctrl+space"]);
	setKittyProtocolActive(false);
	check("\x00", "ctrl+space", ["ctrl+space"]);
});

test("Kitty and xterm distinguish physical shortcuts, logical symbols and printable text", () => {
	check("\x1b[61:43;6u", "ctrl++", ["ctrl++", "shift+ctrl+=", "ctrl+shift+="], ["+", "ctrl+="]);
	check("\x1b[27;6;43~", "ctrl++", ["ctrl++", "ctrl+shift++"], ["ctrl+shift+="]);
	check("\x1b[69;198u", "shift+ctrl+e", ["ctrl+shift+e"], ["ctrl+e"]);
	check("\x1b[27;198;69~", "shift+ctrl+e", [], ["ctrl+shift+e"]);
	check("\x1b[1089::99;5u", "ctrl+c", ["ctrl+c"]);
	check("\x1b[47::91;5u", "ctrl+/", ["ctrl+/"], ["ctrl+["]);
	check("\x1b[49::97;5u", "ctrl+1", ["ctrl+1", "ctrl+a"]);
	check("\x1b[57414;2u", "shift+enter", ["shift+return"]);
	check("\x1b[57421;5u", "ctrl+pageUp", ["ctrl+pageUp"]);
	assert.equal(decodeKittyPrintable("\x1b[61:43;2u"), "+");
	assert.equal(decodeKittyPrintable("\x1b[27;2;43~"), undefined);
	assert.equal(decodePrintableKey("\x1b[27;2;43~"), "+");
	assert.equal(decodePrintableKey("\x1b[61:43;6u"), undefined);
	assert.equal(decodePrintableKey("\x1b[1114112u"), undefined);
	assert.equal(matchesKey("\x1b[99;5u", "ctrl+ctrl+c" as KeyId), false);
});

test("repeat and release detection ignore bracketed paste and remain independent of key lookup", () => {
	check("\x1b[1;5:2D", "ctrl+left", ["ctrl+left"]);
	assert.ok(isKeyRepeat("\x1b[1;5:2D"));
	assert.ok(isKeyRelease("\x1b[3;2:3~"));
	const paste = "\x1b[200~90:62:3F:A5:2A\x1b[201~";
	assert.ok(!isKeyRelease(paste) && !isKeyRepeat(paste));
	check(paste, undefined, [], ["escape", "ctrl+left"]);
});

test("rebinding is immediate even for consecutive identical inputs", () => {
	const kb = new KeybindingsManager(TUI_KEYBINDINGS);
	const data = "\x1b[99;5u";
	assert.ok(kb.matches(data, "tui.input.copy"));
	kb.setUserBindings({ "tui.input.copy": [], "tui.input.submit": "ctrl+c" });
	assert.ok(!kb.matches(data, "tui.input.copy"));
	assert.ok(kb.matches(data, "tui.input.submit"));
});
