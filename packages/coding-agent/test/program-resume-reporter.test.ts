/**
 * `ProgramResumeReporter` decides when a terminal is told a new resume command: only on change, only
 * when the session gets a file, and cleared when the user quits.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProgramResumeCommand, Terminal } from "pi-tui";
import { ProgramResumeReporter } from "../src/modes/interactive/program-resume-reporter.ts";

/** A terminal that records what it was asked to write. */
function makeTerminal(): { terminal: Terminal; written: string[] } {
	const written: string[] = [];
	return { terminal: { write: (data: string) => written.push(data) } as unknown as Terminal, written };
}

const COMMAND_A: ProgramResumeCommand = { argv: ["myhost", "--session", "a"], cwd: "/tmp/a" };
const COMMAND_B: ProgramResumeCommand = { argv: ["myhost", "--session", "b"], cwd: "/tmp/b" };

/** Describes a sequence without the per-run pid and time, which differ between reports. */
function reportKind(sequence: string): string {
	if (sequence.includes("clear=1")) return "clear";
	const body = /^\x1b\]7577;([^:]+):[^:]+:(.*):mac=[0-9a-f]{64}\x1b\\$/.exec(sequence);
	assert.ok(body, `unexpected sequence: ${JSON.stringify(sequence)}`);
	const argv = (body[2].match(/argv=([^:]*)/)?.[1] ?? "").split(",");
	return `argv:${argv.map((a) => Buffer.from(a, "base64").toString("utf8")).join(" ")}`;
}

function makeReporter(initial: ProgramResumeCommand | undefined) {
	const { terminal, written } = makeTerminal();
	let command = initial;
	const reporter = new ProgramResumeReporter("token", () => terminal, () => command);
	return {
		reporter,
		written,
		setCommand: (next: ProgramResumeCommand | undefined) => {
			command = next;
		},
		kinds: () => written.map(reportKind),
	};
}

test("report writes once and then stays quiet while the command is unchanged", () => {
	const r = makeReporter(COMMAND_A);
	r.reporter.report();
	r.reporter.report();
	assert.deepEqual(r.kinds(), ["argv:myhost --session a"], "the second report changed nothing");
});

test("report writes again when the command changes", () => {
	const r = makeReporter(COMMAND_A);
	r.reporter.report();
	r.setCommand(COMMAND_B);
	r.reporter.report();
	assert.deepEqual(r.kinds(), ["argv:myhost --session a", "argv:myhost --session b"]);
});

test("reportIfNone waits until the session has a file", () => {
	const r = makeReporter(undefined);
	r.reporter.reportIfNone();
	assert.deepEqual(r.kinds(), [], "nothing to report yet");

	r.setCommand(COMMAND_A);
	r.reporter.reportIfNone();
	assert.deepEqual(r.kinds(), ["argv:myhost --session a"], "reports once the file exists");

	r.setCommand(COMMAND_B);
	r.reporter.reportIfNone();
	assert.deepEqual(r.kinds(), ["argv:myhost --session a"], "a reported command is not replaced by reportIfNone");
});

test("reportAgain re-sends an unchanged command", () => {
	// After a suspend, another program may have replaced the command the terminal holds.
	const r = makeReporter(COMMAND_A);
	r.reporter.report();
	r.reporter.reportAgain();
	assert.deepEqual(r.kinds(), ["argv:myhost --session a", "argv:myhost --session a"]);
});

test("reportAgain with no command and nothing reported sends nothing", () => {
	const r = makeReporter(undefined);
	r.reporter.reportAgain();
	assert.deepEqual(r.kinds(), []);
});

test("clear removes a reported command", () => {
	const r = makeReporter(COMMAND_A);
	r.reporter.report();
	r.reporter.clear();
	assert.deepEqual(r.kinds(), ["argv:myhost --session a", "clear"]);
});

test("clear sends nothing when no command was reported", () => {
	const r = makeReporter(undefined);
	r.reporter.clear();
	assert.deepEqual(r.kinds(), []);
});

test("a command the protocol refuses is cleared instead of left stale", () => {
	// Otherwise the terminal would keep an older command and resume a different session.
	const r = makeReporter(COMMAND_A);
	r.reporter.report();
	r.setCommand({ argv: ["myhost", "bad\narg"] });
	r.reporter.report();
	assert.deepEqual(r.kinds(), ["argv:myhost --session a", "clear"]);
});
