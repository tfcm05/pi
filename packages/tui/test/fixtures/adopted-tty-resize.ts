import * as tty from "node:tty";
import { ProcessTerminal, refreshTerminalStreamSize } from "../../src/terminal/terminal.ts";

const fd = Number(process.env.SLAVE_FD);
if (!Number.isInteger(fd) || fd < 0 || !tty.isatty(fd)) {
	process.stderr.write(`adopted-tty-resize: SLAVE_FD is not a TTY (${process.env.SLAVE_FD})\n`);
	process.exit(2);
}

const report = process.stdout;
const ttyOut = new tty.WriteStream(fd);

function send(event: Record<string, unknown>): void {
	report.write(`${JSON.stringify(event)}\n`);
}

const mode = process.argv[2] ?? "refresh";

if (mode === "refresh") {
	send({ tag: "ready", columns: ttyOut.columns, rows: ttyOut.rows });
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		if (!chunk.includes("refresh")) return;
		const before = { columns: ttyOut.columns, rows: ttyOut.rows };
		refreshTerminalStreamSize(ttyOut);
		send({
			tag: "after-refresh",
			beforeColumns: before.columns,
			beforeRows: before.rows,
			columns: ttyOut.columns,
			rows: ttyOut.rows,
		});
		process.exit(0);
	});
} else if (mode === "terminal") {
	const stdoutDescriptor =
		Object.getOwnPropertyDescriptor(process, "stdout") ??
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(process), "stdout");
	Object.defineProperty(process, "stdout", {
		value: ttyOut,
		writable: true,
		enumerable: true,
		configurable: true,
	});
	const terminal = new ProcessTerminal();
	terminal.start(
		() => {},
		() => {
			send({ tag: "resize", columns: terminal.columns, rows: terminal.rows });
		},
	);
	send({ tag: "ready", columns: terminal.columns, rows: terminal.rows });
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		if (chunk.includes("winch")) {
			process.emit("SIGWINCH");
			return;
		}
		if (!chunk.includes("quit")) return;
		terminal.stop();
		if (stdoutDescriptor) Object.defineProperty(process, "stdout", stdoutDescriptor);
		process.exit(0);
	});
} else {
	process.stderr.write(`adopted-tty-resize: unknown mode ${mode}\n`);
	process.exit(2);
}
