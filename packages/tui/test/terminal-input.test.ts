import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { StdinBuffer } from "../src/terminal/stdin-buffer.ts";
import { ProcessTerminal } from "../src/terminal/terminal.ts";

function capture(t: TestContext) {
	const stdin = new StdinBuffer();
	const events: string[] = [];
	stdin.on("data", (key) => events.push(key));
	stdin.on("paste", (text) => events.push(`paste:${text}`));
	t.after(() => stdin.destroy());
	return { stdin, events };
}

test("split mouse and keyboard sequences preserve event boundaries and suppress only a matching Kitty echo", (t) => {
	const { stdin, events } = capture(t);
	for (const key of ["\x1bOP", "\x1b[M ab", "\x1b[<35;16;4m", "\x1b[1;5D", "\x1b[97:65:97u"]) {
		for (let split = 1; split < key.length; split++) {
			stdin.process(`x${key.slice(0, split)}`);
			assert.equal(stdin.getBuffer(), key.slice(0, split));
			stdin.process(key.slice(split));
			stdin.process("aa");
			assert.deepEqual(events.splice(0), key.endsWith("u") ? ["x", key, "a"] : ["x", key, "a", "a"]);
		}
	}
	stdin.process("\x1b\x1b[27;1:3u\x1b[97;2ua");
	stdin.process(Buffer.from([0xe1]));
	assert.deepEqual(events, ["\x1b", "\x1b[27;1:3u", "\x1b[97;2u", "a", "\x1ba"]);
});

test("recognized OSC, DCS and APC replies wait for their own terminators, even across long delays", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { stdin, events } = capture(t);
	for (const [header, tail] of [
		["\x1b]4;123;", "rgb:ffff/0000/ffff\x07"],
		["\x1b]7501;?", "\x1b\\"],
		["\x1bP>|", "name\x07version\x1b\\"],
		["\x1b_Gi=1,c=22;", "OK\x1b\\"],
	]) {
		for (const char of header) stdin.process(char);
		for (const char of tail) {
			t.mock.timers.tick(5000);
			stdin.process(char);
		}
		assert.deepEqual(events.splice(0), [header + tail]);
	}
	for (const end of ["\x18", "\x1a", "\x1b"]) {
		stdin.process("\x1b]10;");
		stdin.process("unfinished");
		stdin.process(end);
		t.mock.timers.tick(5000);
		stdin.process(end === "\x1b" ? "[Ax" : "\x1b[Ax");
		assert.deepEqual(events.splice(0), ["\x1b[A", "x"]);
	}
});

test("ambiguous Alt text, lone Escape and malformed mouse input retain separate timeout behavior", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { stdin, events } = capture(t);
	stdin.process("\x1b");
	t.mock.timers.tick(10);
	stdin.process("\x1b]a");
	t.mock.timers.tick(49);
	stdin.process("b\r");
	t.mock.timers.tick(49);
	assert.deepEqual(events.splice(0), ["\x1b"]);
	t.mock.timers.tick(1);
	assert.deepEqual(events.splice(0), ["\x1b]", "a", "b", "\r"]);
	stdin.process("\x1b[<1;M");
	stdin.process("2;3M");
	t.mock.timers.tick(50);
	assert.deepEqual(events, ["\x1b[<1;M2;3M"]);
});

test("split paste starts interrupt pending sequences and a listener can clear the batch before paste", (t) => {
	const { stdin, events } = capture(t);
	for (const prefix of ["\x1b[<1;M", "\x1b]title", "\x1bP>|name"]) {
		stdin.process(prefix);
		for (const chunk of ["\x1b", "[20", "0~x\x1b[201~"]) stdin.process(chunk);
		assert.deepEqual(events.splice(0), ["paste:x"]);
	}
	const batch = "a\x1b[200~discard\x1b[201~";
	stdin.once("data", () => {
		assert.equal(stdin.getBuffer(), batch);
		stdin.clear();
	});
	stdin.process(batch);
	assert.deepEqual(events, ["a"]);
});

test("a batch of adjacent paste frames does not consume one call frame per paste", (t) => {
	const { stdin, events } = capture(t);
	stdin.process("\x1b[200~x\x1b[201~".repeat(12_000) + "!");
	assert.equal(events.pop(), "!");
	assert.equal(events.length, 12_000);
	assert.ok(events.every((event) => event === "paste:x"));
});

test("ProcessTerminal reassembles delayed negotiation replies and replays unrelated input in order", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	t.mock.getter(process, "stdin", () => stdin);
	t.mock.getter(process, "stdout", () => stdout);
	t.mock.method(process, "kill", () => true);
	const terminal = new ProcessTerminal();
	const keys: string[] = [];
	terminal.start((key) => keys.push(key), () => {});
	try {
		stdin.write("x\x1b[");
		t.mock.timers.tick(50);
		stdin.write("?");
		t.mock.timers.tick(149);
		stdin.write("7u\x1b[?1;2c");
		assert.equal(terminal.kittyProtocolActive, true);
		assert.deepEqual(keys, ["x"]);
		stdin.write("\x1b[?1;");
		t.mock.timers.tick(50);
		stdin.write("2;3c\x1b[?5");
		t.mock.timers.tick(50);
		stdin.write("\x1b]7501;?\x07\x1b[A\x1b[?2");
		t.mock.timers.tick(50);
		t.mock.timers.tick(150);
		assert.deepEqual(keys, ["x", "\x1b[?1;2;3c", "\x1b[?5", "\x1b[A", "\x1b[?2"]);
	} finally {
		terminal.stop();
	}
});
