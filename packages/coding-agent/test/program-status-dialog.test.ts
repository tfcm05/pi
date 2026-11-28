/**
 * Program status (OSC 7501): dialogs must report what they wait for, so a terminal can show a
 * permission request differently from a question or a login prompt.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProgramStatus, Terminal } from "pi-tui";
import { dialogBlockedStatus, ProgramStatusReporter } from "../src/modes/interactive/program-status-reporter.ts";

function fakeTerminal(): { terminal: Terminal; statuses: ProgramStatus[] } {
	const statuses: ProgramStatus[] = [];
	const terminal = {
		setProgramStatus: (status: ProgramStatus) => statuses.push(status),
	} as unknown as Terminal;
	return { terminal, statuses };
}

test("a dialog's blocked message is the first line of its title", () => {
	// Later lines hold details such as paths, which do not belong in a terminal status.
	assert.deepEqual(dialogBlockedStatus("permission", "Trust project folder?\n/home/user/project"), {
		kind: "permission",
		message: "Trust project folder?",
	});
	assert.deepEqual(dialogBlockedStatus("question", "Pick one"), { kind: "question", message: "Pick one" });
});

test("the reporter passes the dialog's kind through to the terminal", () => {
	const { terminal, statuses } = fakeTerminal();
	const reporter = new ProgramStatusReporter(() => terminal, () => undefined);

	reporter.setBlocked("extension-dialog", dialogBlockedStatus("permission", "Run project hooks?"));
	assert.deepEqual(statuses.at(-1), {
		state: "blocked",
		kind: "permission",
		message: "Run project hooks?",
		app: "pi",
	});

	// A login dialog is neither a permission nor a question.
	reporter.setBlocked("login", { kind: "auth", message: "Log in to Anthropic" });
	assert.equal(statuses.at(-1)?.kind, "auth");

	reporter.setBlocked("login", undefined);
	// The extension dialog is still open, so the most recent remaining source decides.
	assert.deepEqual(statuses.at(-1), {
		state: "blocked",
		kind: "permission",
		message: "Run project hooks?",
		app: "pi",
	});

	reporter.setBlocked("extension-dialog", undefined);
	assert.deepEqual(statuses.at(-1), { state: "idle", app: "pi" });
});
