import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ScrollView } from "../src/components/layout/scroll-view.ts";
import { VStack } from "../src/components/layout/v-stack.ts";
import { Text } from "../src/components/text/text.ts";
import { markComponentDirty } from "../src/render/render-context.ts";
import { ProcessTerminal, refreshTerminalStreamSize, type Terminal } from "../src/terminal/terminal.ts";
import { getCapabilities, setCapabilities } from "../src/terminal/terminal-image.ts";
import { stripTerminalSequences } from "../src/text/ansi.ts";
import { visibleWidth } from "../src/text/width.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { type Component, Container, CURSOR_MARKER, TranscriptContainer } from "../src/tui.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "fixtures", "adopted-tty-resize.ts");
const python = process.env.PYTHON ?? "python3";

test("refreshTerminalStreamSize ignores a non-TTY stream", () => {
	const stream = { isTTY: false, columns: 80, rows: 40 } as NodeJS.WriteStream;
	refreshTerminalStreamSize(stream);
	assert.equal(stream.columns, 80);
	assert.equal(stream.rows, 40);
});

test("refreshTerminalStreamSize writes the kernel size onto a TTY stream", () => {
	let emitted = 0;
	const stream = {
		isTTY: true,
		columns: 80,
		rows: 40,
		emit(event: string) {
			if (event === "resize") emitted += 1;
			return false;
		},
		_handle: {
			getWindowSize(out: [number, number]) {
				out[0] = 60;
				out[1] = 20;
				return 0;
			},
		},
	};
	refreshTerminalStreamSize(stream as unknown as NodeJS.WriteStream);
	assert.equal(stream.columns, 60);
	assert.equal(stream.rows, 20);
	assert.equal(emitted, 1);
});

test("refreshTerminalStreamSize leaves the size unchanged when the query fails", () => {
	let emitted = 0;
	const stream = {
		isTTY: true,
		columns: 80,
		rows: 40,
		emit(event: string) {
			if (event === "resize") emitted += 1;
			return false;
		},
		_handle: {
			getWindowSize() {
				return -1;
			},
		},
	};
	refreshTerminalStreamSize(stream as unknown as NodeJS.WriteStream);
	assert.equal(stream.columns, 80);
	assert.equal(stream.rows, 40);
	assert.equal(emitted, 0);
});

test("ProcessTerminal reads adopted stdout before painting and only signals on query failure", (t) => {
	if (process.platform === "win32") return;
	const kill = t.mock.method(process, "kill", () => true);
	let ioctlColumns = 80;
	let ioctlRows = 40;
	let resizeCount = 0;
	let lastResize = { columns: 0, rows: 0 };

	const stdout = {
		isTTY: true,
		columns: 100,
		rows: 30,
		write() {
			return true;
		},
		on() {
			return stdout;
		},
		removeListener() {
			return stdout;
		},
		emit() {
			return false;
		},
		_handle: {
			getWindowSize(out: [number, number]) {
				out[0] = ioctlColumns;
				out[1] = ioctlRows;
				return 0;
			},
		},
	};
	const stdin = {
		isRaw: false,
		isTTY: true,
		setRawMode() {
			return stdin;
		},
		setEncoding() {
			return stdin;
		},
		resume() {
			return stdin;
		},
		pause() {
			return stdin;
		},
		on() {
			return stdin;
		},
		removeListener() {
			return stdin;
		},
	};

	const stdoutDescriptor =
		Object.getOwnPropertyDescriptor(process, "stdout") ??
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(process), "stdout");
	const stdinDescriptor =
		Object.getOwnPropertyDescriptor(process, "stdin") ??
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(process), "stdin");
	Object.defineProperty(process, "stdout", { value: stdout, writable: true, enumerable: true, configurable: true });
	Object.defineProperty(process, "stdin", { value: stdin, writable: true, enumerable: true, configurable: true });

	const terminal = new ProcessTerminal();
	try {
		terminal.start(
			() => {},
			() => {
				resizeCount += 1;
				lastResize = { columns: terminal.columns, rows: terminal.rows };
			},
		);
		assert.equal(terminal.columns, 80);
		assert.equal(terminal.rows, 40);
		assert.equal(kill.mock.callCount(), 0, "a synthetic signal would repaint the first frame");
		assert.equal(resizeCount, 0);
		process.emit("SIGWINCH");
		assert.equal(resizeCount, 1, "a real reflow can end at the original size");

		ioctlColumns = 60;
		ioctlRows = 20;
		process.emit("SIGWINCH");
		assert.equal(stdout.columns, 60);
		assert.equal(stdout.rows, 20);
		assert.equal(terminal.columns, 60);
		assert.equal(terminal.rows, 20);
		assert.equal(lastResize.columns, 60);
		assert.equal(lastResize.rows, 20);
		assert.equal(resizeCount, 2);

		ioctlColumns = 120;
		ioctlRows = 50;
		process.emit("SIGWINCH");
		assert.equal(terminal.columns, 120);
		assert.equal(terminal.rows, 50);
		assert.deepEqual(lastResize, { columns: 120, rows: 50 });
		assert.equal(resizeCount, 3);

		terminal.stop();
		t.mock.method(stdout._handle, "getWindowSize", () => -1);
		terminal.start(() => {}, () => {});
		assert.equal(kill.mock.callCount(), 1);
		assert.deepEqual(kill.mock.calls[0]!.arguments, [process.pid, "SIGWINCH"]);
		process.emit("SIGWINCH");
		assert.equal(kill.mock.callCount(), 1, "a failed query in the signal handler must not signal again");
	} finally {
		terminal.stop();
		if (stdoutDescriptor) Object.defineProperty(process, "stdout", stdoutDescriptor);
		if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
	}
});

test("a shrink or grow of an adopted TTY updates ProcessTerminal after the daemon-style SIGWINCH", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX TTY ioctl");
		return;
	}
	if (!existsSync(fixture)) throw new Error(`missing fixture ${fixture}`);

	const script = `
import fcntl, json, os, pty, struct, subprocess, sys, termios, time

fixture = sys.argv[1]
mode = sys.argv[2]
initial_cols, initial_rows, wanted_cols, wanted_rows = (int(value) for value in sys.argv[4:8])

def set_size(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

def read_event(proc, tag, timeout=5.0):
    deadline = time.time() + timeout
    buf = b""
    while time.time() < deadline:
        line = proc.stdout.readline()
        if not line:
            stderr = proc.stderr.read().decode() if proc.stderr else ""
            raise SystemExit(f"child closed before {tag}\\nstderr={stderr}")
        event = json.loads(line.decode())
        if event.get("tag") == tag:
            return event
    raise SystemExit(f"timed out waiting for {tag}")

master, slave = pty.openpty()
set_size(master, initial_rows, initial_cols)
proc = subprocess.Popen(
    [sys.argv[3], "--experimental-strip-types", fixture, mode],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    pass_fds=(slave,),
    env={**os.environ, "SLAVE_FD": str(slave)},
)
try:
    ready = read_event(proc, "ready")
    if ready.get("columns") != initial_cols or ready.get("rows") != initial_rows:
        raise SystemExit(f"initial size {ready}")
    if mode == "refresh":
        set_size(master, wanted_rows, wanted_cols)
        time.sleep(0.05)
        proc.stdin.write(b"refresh\\n")
        proc.stdin.flush()
        event = read_event(proc, "after-refresh")
        if event.get("beforeColumns") != initial_cols or event.get("beforeRows") != initial_rows:
            raise SystemExit(f"size was not stale before refresh: {event}")
        if event.get("columns") != wanted_cols or event.get("rows") != wanted_rows:
            raise SystemExit(f"refresh did not apply kernel size: {event}")
    else:
        set_size(master, wanted_rows, wanted_cols)
        proc.stdin.write(b"winch\\n")
        proc.stdin.flush()
        event = read_event(proc, "resize")
        if event.get("columns") != wanted_cols or event.get("rows") != wanted_rows:
            raise SystemExit(f"terminal resize used stale size: {event}")
        proc.stdin.write(b"quit\\n")
        proc.stdin.flush()
    code = proc.wait(timeout=5)
    if code != 0:
        stderr = proc.stderr.read().decode()
        raise SystemExit(f"child exited {code}\\nstderr={stderr}")
    print("OK")
finally:
    if proc.poll() is None:
        proc.kill()
        proc.wait(timeout=2)
    os.close(master)
    os.close(slave)
`;

	type Size = { columns: number; rows: number };
	const run = (mode: string, from: Size, to: Size) =>
		new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
			const sizes = [from.columns, from.rows, to.columns, to.rows].map(String);
			const child = spawn(python, ["-c", script, fixture, mode, process.execPath, ...sizes], {
				cwd: here,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk) => {
				stdout += chunk;
			});
			child.stderr.on("data", (chunk) => {
				stderr += chunk;
			});
			child.on("error", reject);
			child.on("close", (code) => {
				resolve({ code: code ?? 1, stdout, stderr });
			});
		});

	const probe = await new Promise<number>((resolve) => {
		const child = spawn(python, ["-c", "import fcntl, os, pty, struct, subprocess, termios"], { stdio: "ignore" });
		child.on("error", () => resolve(127));
		child.on("close", (code) => resolve(code ?? 1));
	});
	if (probe !== 0) {
		t.skip(`${python} with pty/fcntl is not available`);
		return;
	}

	const cases = [
		{ label: "shrink", from: { columns: 80, rows: 40 }, to: { columns: 60, rows: 20 } },
		{ label: "grow", from: { columns: 60, rows: 16 }, to: { columns: 120, rows: 40 } },
	];
	for (const { label, from, to } of cases) {
		for (const mode of ["refresh", "terminal"]) {
			const result = await run(mode, from, to);
			assert.equal(result.code, 0, `${label} ${mode} path failed\nstdout=${result.stdout}\nstderr=${result.stderr}`);
			assert.match(result.stdout, /OK/);
		}
	}
});

/** A Terminal whose size the test changes, standing in for the adopted daemon TTY. */
class ResizableTerminal implements Terminal {
	columns: number;
	rows: number;
	readonly kittyProtocolActive = false;
	readonly writes: string[] = [];
	private resizeHandler?: () => void;
	input?: (data: string) => void;

	constructor(columns: number, rows: number) {
		this.columns = columns;
		this.rows = rows;
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.input = onInput;
		this.resizeHandler = onResize;
	}
	stop(): void {
		this.resizeHandler = undefined;
		this.input = undefined;
	}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}

	resize(columns: number, rows: number): void {
		this.columns = columns;
		this.rows = rows;
		this.resizeHandler?.();
	}
}

function footerRow(tui: TuiAltScreen): number {
	return tui.getScreenLines().findIndex((line) => line.includes("FOOTER"));
}

for (const [label, from, to] of [
	["shrink", { columns: 80, rows: 30 }, { columns: 60, rows: 12 }],
	["grow", { columns: 60, rows: 12 }, { columns: 120, rows: 40 }],
	["height-only grow", { columns: 80, rows: 12 }, { columns: 80, rows: 40 }],
] as const) {
	test(`fullscreen ${label} keeps the dock on the last row`, async () => {
		const terminal = new ResizableTerminal(from.columns, from.rows);
		const tui = mountTranscript(terminal);
		tui.start();
		try {
			tui.renderNow();
			assert.equal(tui.getScreenLines().length, from.rows);
			assert.equal(footerRow(tui), from.rows - 1);

			// Let the resize schedule its own frame rather than forcing one.
			terminal.resize(to.columns, to.rows);
			await new Promise((resolve) => setTimeout(resolve, 100));
			const screen = tui.getScreenLines();
			assert.equal(screen.length, to.rows);
			assert.equal(footerRow(tui), to.rows - 1);
			// The transcript fills every row above the dock instead of leaving the old height's gap.
			assert.ok(
				screen.slice(0, -1).every((line) => /line \d+/.test(line)),
				`blank rows above the dock after ${label}`,
			);
		} finally {
			tui.stop();
		}
	});
}

const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";

function mountTranscript(
	terminal: ResizableTerminal,
	transcript: Component = new Text(Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n"), 0, 0),
): TuiAltScreen {
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
	tui.setLayoutRoot(
		new VStack([
			{
				component: new ScrollView(transcript, { follow: "end", primary: true }),
				basis: 0,
				grow: 1,
				shrink: 1,
				minSize: 1,
			},
			{ component: new Text("FOOTER", 0, 0), basis: "auto", grow: 0, shrink: 1, minSize: 1 },
		]),
	);
	return tui;
}

/** Split a frame into the text written after each absolute row move. */
function rowWrites(frame: string): Map<number, string> {
	const rows = new Map<number, string>();
	const body = frame.replace(SYNC_BEGIN, "").replace(SYNC_END, "");
	for (const match of body.matchAll(/\x1b\[(\d+);1H([^]*?)(?=\x1b\[\d+;1H|\x1b\[\?25[hl]|$)/g)) {
		rows.set(Number(match[1]), match[2]!);
	}
	return rows;
}

test("fullscreen resize frame overwrites rows in place without clearing the screen first", async () => {
	const terminal = new ResizableTerminal(60, 12);
	const tui = mountTranscript(terminal);
	tui.start();
	try {
		tui.renderNow();
		terminal.writes.length = 0;

		// Several signals in a row while dragging collapse into one repaint.
		terminal.resize(70, 20);
		terminal.resize(80, 30);
		terminal.resize(100, 40);
		// Resize must preempt the normal streaming frame timer, like input does.
		await new Promise<void>((resolve) => process.nextTick(resolve));
		assert.equal(footerRow(tui), 39);
		// An already queued render must not repaint again after the timer expires.
		await new Promise((resolve) => setTimeout(resolve, 100));

		const frames = terminal.writes.filter((data) => data.includes(SYNC_BEGIN));
		assert.equal(frames.length, 1, "one repaint for a burst of resizes");
		const frame = frames[0]!;
		assert.ok(frame.startsWith(SYNC_BEGIN) && frame.endsWith(SYNC_END), "frame is one synchronized update");
		assert.equal(frame.includes("\x1b[2J"), false, "no full-screen erase");
		assert.equal(frame.includes("\x1b[3J"), false, "no scrollback erase");
		assert.equal(frame.includes("\x1b[2K"), false, "no erase before row text");
		const rows = rowWrites(frame);
		for (let row = 1; row <= 40; row++) {
			const text = rows.get(row);
			assert.ok(text !== undefined, `row ${row} is rewritten`);
			assert.ok(
				visibleWidth(text) === 100 || text.endsWith("\x1b[K"),
				`row ${row} either fills the width or erases what is left after its text`,
			);
		}
		assert.match(rows.get(40)!, /FOOTER/);
	} finally {
		tui.stop();
	}
});

for (const [label, count, rows] of [
	["expanding messages", 48, 40],
	["collapsed messages", 500, 0],
] as const) {
	test(`fullscreen resize with ${label} shows the actual tail on the first frame`, () => {
		const terminal = new ResizableTerminal(120, 30);
		const document = new Container();
		const transcript = new TranscriptContainer();
		document.addChild(transcript);
		const expected: string[] = [];
		for (let i = 0; i < count; i++) {
			const lines = Array.from({ length: i === 0 ? 40 : rows }, (_, row) => `message ${i}:${row}`);
			expected.push(...lines);
			transcript.addChild({
				render: (width) => (width === 120 ? Array<string>(6).fill(`before ${i}`) : lines),
				invalidate() {},
			});
		}
		const tui = mountTranscript(terminal, document);
		tui.start();
		try {
			tui.renderNow();
			terminal.resize(60, 20);
			tui.renderNow();
			const first = tui.getScreenLines();
			assert.equal(footerRow(tui), 19);
			assert.deepEqual(first.slice(0, -1).map(stripTerminalSequences), expected.slice(-19));
			tui.renderNow();
			assert.deepEqual(tui.getScreenLines(), first, "no correction on the next frame");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

test("fullscreen resize keeps a detached viewport windowed", () => {
	const terminal = new ResizableTerminal(120, 30);
	const transcript = new TranscriptContainer();
	let tailRenders = 0;
	for (let i = 0; i < 500; i++) {
		transcript.addChild({
			render() {
				if (i === 499) tailRenders++;
				return [`message ${i}`];
			},
			invalidate() {},
		});
	}
	const tui = mountTranscript(terminal, transcript);
	tui.start();
	try {
		tui.renderNow();
		tui.scrollToTop();
		tailRenders = 0;
		terminal.resize(60, 20);
		tui.renderNow();
		assert.match(tui.getScreenLines()[0]!, /^message 0\b/);
		assert.equal(tailRenders, 0);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

test("detached resize keeps the message, not the old estimated row number", () => {
	const terminal = new ResizableTerminal(120, 25);
	const document = new Container();
	const transcript = new TranscriptContainer();
	document.addChild({ render: () => ["header"], invalidate() {} });
	document.addChild(transcript);
	for (let i = 0; i < 200; i++) {
		transcript.addChild({
			render: (width) => Array.from({ length: i % 2 ? 1 : width < 80 ? 42 : 25 }, (_, j) => `message ${i}:${j}`),
			invalidate() {},
		});
	}
	const tui = mountTranscript(terminal, document);
	tui.start();
	try {
		tui.renderNow();
		tui.scrollBy(-23);
		tui.renderNow();
		const first = stripTerminalSequences(tui.getScreenLines()[0]!);
		assert.equal(first, "message 196:5");
		for (const width of [60, 100, 70, 120]) {
			terminal.resize(width, 20);
			tui.renderNow();
			assert.equal(stripTerminalSequences(tui.getScreenLines()[0]!), first);
			assert.equal(tui.isFollowingOutput, false);
		}
	} finally {
		tui.stop();
	}
});

test("selected text stays attached while scrolling into unmeasured history and searching", async () => {
	const terminal = new ResizableTerminal(80, 24);
	const transcript = new TranscriptContainer();
	for (let i = 0; i < 500; i++) {
		transcript.addChild({ render: () => [`message ${i}`], invalidate() {} });
	}
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: false,
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	tui.setLayoutRoot(new ScrollView(transcript, { follow: "end", primary: true }));
	tui.start();
	try {
		tui.renderNow();
		terminal.input!("\x1b[<0;1;4M");
		terminal.input!("\x1b[<32;12;4M");
		terminal.input!("\x1b[<0;12;4m");
		assert.ok(tui.hasActiveSelection());
		for (let i = 0; i < 4; i++) {
			tui.scrollBy(-21);
			tui.renderNow();
		}
		assert.ok(await tui.copyActiveSelectionToClipboard());
		assert.equal(transcript.transcriptIndex.allMeasured(), false);
		terminal.input!("\x1b[102;6u");
		tui.renderNow();
		assert.ok(transcript.transcriptIndex.allMeasured());
		assert.ok(await tui.copyActiveSelectionToClipboard());
		assert.deepEqual(copied, ["message 479", "message 479"]);
	} finally {
		tui.stop();
	}
});

test("WezTerm resize overwrites text before placing Kitty images without blanking text rows", () => {
	const capabilities = getCapabilities();
	const pane = process.env.WEZTERM_PANE;
	const terminal = new ResizableTerminal(80, 4);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
	const image = "\x1b_Ga=T,f=100,i=17,q=2;DATA\x1b\\";
	tui.setLayoutRoot({ render: () => ["top", image, "bottom"], invalidate() {} });
	try {
		process.env.WEZTERM_PANE = "1";
		setCapabilities({ ...capabilities, images: "kitty" });
		tui.start();
		tui.renderNow();
		terminal.writes.length = 0;
		terminal.resize(60, 3);
		tui.renderNow();
		const frame = terminal.writes[0]!;
		assert.equal(frame.match(/\x1b\[2K/g)?.length, 1, "only the image row is cleared");
		assert.ok(frame.includes("\x1b[2;1H\x1b[2K"));
		assert.ok(frame.includes("bottom") && frame.indexOf(image) > frame.indexOf("bottom"));
	} finally {
		tui.stop({ preserveScreen: true });
		setCapabilities(capabilities);
		if (pane === undefined) delete process.env.WEZTERM_PANE;
		else process.env.WEZTERM_PANE = pane;
	}
});

test("fullscreen rows erase only the cells after their text", () => {
	const terminal = new ResizableTerminal(20, 3);
	const full = "x".repeat(20);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
	tui.setLayoutRoot({ render: () => [full, "short"], invalidate() {} });
	tui.start();
	try {
		terminal.writes.length = 0;
		tui.renderNow();
		const rows = rowWrites(terminal.writes.find((data) => data.includes(SYNC_BEGIN)) ?? "");
		// With autowrap off an erase after a full row would remove its last cell.
		assert.ok(rows.get(1)!.includes(full));
		assert.equal(rows.get(1)!.endsWith("\x1b[K"), false);
		assert.match(rows.get(2)!, /^short.*\x1b\[K$/);
		assert.equal(visibleWidth(rows.get(3)!), 0);
		assert.ok(rows.get(3)!.endsWith("\x1b[K"), "an empty row is erased");
	} finally {
		tui.stop();
	}
});

test("fullscreen skips identical writes without losing IME moves, full repaints or width changes", () => {
	const terminal = new ResizableTerminal(8, 2);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
	let input = `ab${CURSOR_MARKER}cd`;
	const root = { render: () => ["a\tb字cdef", input], invalidate() {} };
	tui.setLayoutRoot(root);
	tui.start();
	try {
		tui.renderNow();
		assert.equal(stripTerminalSequences(tui.getScreenLines()[0]!), "a   b字c");
		terminal.writes.length = 0;
		tui.renderNow();
		assert.equal(terminal.writes.length, 0);
		input = `abc${CURSOR_MARKER}d`;
		markComponentDirty(root);
		tui.renderNow();
		assert.deepEqual(terminal.writes, [`${SYNC_BEGIN}\x1b[2;4H\x1b[?25l${SYNC_END}`]);
		tui.setShowHardwareCursor(true);
		tui.renderNow();
		assert.ok(terminal.writes.at(-1)!.includes("\x1b[2;4H\x1b[?25h"));
		terminal.resize(8, 2);
		tui.renderNow();
		assert.equal(rowWrites(terminal.writes.at(-1)!).size, 2);
		terminal.resize(12, 2);
		tui.renderNow();
		assert.equal(stripTerminalSequences(tui.getScreenLines()[0]!), "a   b字cdef");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

test("regular sparse edits skip clean rows, but growing the viewport content still scrolls", () => {
	const terminal = new ResizableTerminal(20, 5);
	const tui = new TuiMainScreen(terminal);
	const rows = new Text("top\nkeep1\nkeep2\nkeep3\nbottom", 0, 0);
	tui.addChild(rows);
	tui.start();
	try {
		tui.renderNow();
		terminal.writes.length = 0;
		rows.setText("first\nkeep1\nkeep2\nkeep3\nlast");
		tui.renderNow();
		const patch = terminal.writes.join("");
		assert.match(patch, /first.*\r\x1b\[4B\x1b\[2Klast/);
		assert.ok(!patch.includes("keep"));
		assert.equal(tui.captureRenderState().hardwareCursorRow, 4);
		terminal.writes.length = 0;
		rows.setText("changed\nkeep1\nkeep2\nkeep3\nlast\nextra");
		tui.renderNow();
		assert.ok(terminal.writes.join("").includes("\r\n\x1b[2Kextra"));
		assert.equal(tui.captureRenderState().previousViewportTop, 1);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

test("explicit ancestor invalidation refreshes even the regular transcript's offscreen prefix", () => {
	const tui = new TuiMainScreen(new ResizableTerminal(40, 5));
	const document = new Container();
	const chat = new TranscriptContainer();
	let label = "old";
	chat.addChild({ render: () => [label], invalidate() {} });
	chat.addChild({ render: () => Array<string>(150).fill("row"), invalidate() {} });
	document.addChild(chat);
	tui.addChild(document);
	tui.start();
	try {
		tui.renderNow();
		label = "new";
		markComponentDirty(document);
		tui.renderNow();
		assert.equal(tui.captureRenderState().previousRawLines[0], "new");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

test("regular screen reuses only unchanged scrollback and keeps raw rows separate from terminal output", () => {
	const terminal = new ResizableTerminal(40, 5);
	const tui = new TuiMainScreen(terminal, true);
	const chat = new TranscriptContainer();
	const image = "\x1b_Ga=T,f=100,i=31,q=2;DATA\x1b\\";
	const history = ["a\tb", image, ...Array.from({ length: 100 }, (_, i) => `line ${i}`)];
	const tail = new Text("answer", 0, 0);
	chat.addChild({ render: () => history, invalidate() {} });
	chat.addChild(tail);
	tui.addChild(chat);
	const input = {
		focused: false,
		render() {
			return [`> ${this.focused ? CURSOR_MARKER : ""}input`];
		},
		invalidate() {},
	};
	tui.addChild(input);
	tui.setFocus(input);
	tui.start();
	try {
		tui.renderNow();
		terminal.writes.length = 0;
		tail.setText("answer extended");
		tui.renderNow();
		const state = tui.captureRenderState();
		assert.deepEqual(state.previousRawLines.slice(0, history.length), history);
		assert.equal(stripTerminalSequences(state.previousLines[0]!), "a   b");
		assert.equal(state.hardwareCursorRow, history.length + 1);
		assert.ok(state.previousRawLines.at(-1)!.includes(CURSOR_MARKER));
		assert.ok(!state.previousLines.at(-1)!.includes(CURSOR_MARKER));
		assert.ok(!terminal.writes.join("").includes(image));
		const overlay = tui.showOverlay(new Text("overlay", 0, 0), { width: 12 });
		tui.renderNow();
		const covered = tui.captureRenderState();
		assert.ok(covered.previousLines.some((line) => line.includes("overlay")));
		assert.ok(!covered.previousRawLines.at(-1)!.includes(CURSOR_MARKER));
		overlay.hide();
		tui.renderNow();
		const restored = tui.captureRenderState();
		assert.deepEqual(restored.previousLines, state.previousLines);
		assert.deepEqual(restored.previousRawLines, state.previousRawLines);
		terminal.writes.length = 0;
		chat.replaceChild(0, new Text("new history", 0, 0));
		tui.renderNow();
		assert.match(terminal.writes.join(""), /d=I,i=31,/);
		assert.equal(stripTerminalSequences(tui.captureRenderState().previousLines[0]!).trimEnd(), "new history");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

test("regular scrollback stays attached to its transcript when the header grows or a message is removed", () => {
	const tui = new TuiMainScreen(new ResizableTerminal(40, 5));
	const header = new Text("header", 0, 0);
	const chat = new TranscriptContainer();
	const first = { render: () => ["first"], invalidate() {} };
	const rows = Array.from({ length: 100 }, (_, i) => `history ${i}`);
	chat.addChild(first);
	chat.addChild({ render: () => ["second"], invalidate() {} });
	chat.addChild({ render: () => rows, invalidate() {} });
	tui.addChild(header);
	tui.addChild(chat);
	tui.start();
	try {
		tui.renderNow();
		header.setText("header\nexpanded");
		chat.addChild({ render: () => ["tail"], invalidate() {} });
		tui.renderNow();
		assert.deepEqual(tui.captureRenderState().previousRawLines.slice(2), ["first", "second", ...rows, "tail"]);
		chat.removeChild(first);
		tui.renderNow();
		assert.deepEqual(tui.captureRenderState().previousRawLines.slice(2), ["second", ...rows, "tail"]);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});
