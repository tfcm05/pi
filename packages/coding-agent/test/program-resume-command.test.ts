/**
 * `getProgramResumeCommand` builds the OSC 7577 command: the printed resume command plus the restriction
 * flags the session was started with, in the session's directory. It refuses when those flags were typed in
 * another directory, because a relative path in them would point elsewhere on resume.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getProgramResumeCommand } from "../src/modes/interactive/mode/interactive-shared.ts";
import type { SessionManager } from "../src/persistence/session-manager.ts";

/** The parts of a SessionManager the resume command reads. */
function fakeSession(options: {
	cwd: string;
	persisted?: boolean;
	file?: string;
	customSessionDir?: boolean;
}): SessionManager {
	return {
		isPersisted: () => options.persisted ?? true,
		getSessionFile: () => options.file,
		usesDefaultSessionDir: () => !(options.customSessionDir ?? false),
		getSessionDir: () => join(options.cwd, "sessions"),
		getSessionId: () => "session-1",
		getCwd: () => options.cwd,
	} as unknown as SessionManager;
}

/** Run `fn` inside a temporary directory that becomes the real cwd, like a started host. */
function inCwd(dir: string, fn: () => void): void {
	const previous = process.cwd();
	process.chdir(dir);
	try {
		fn();
	} finally {
		process.chdir(previous);
	}
}

test("the command repeats the session's argv and directory", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-resume-"));
	try {
		const file = join(dir, "session.jsonl");
		writeFileSync(file, "", "utf-8");
		inCwd(dir, () => {
			const command = getProgramResumeCommand(fakeSession({ cwd: dir, file }), ["--tools", "read"]);
			assert.ok(command);
			assert.equal(command.cwd, dir);
			assert.deepEqual(command.argv.slice(-2), ["--tools", "read"], "restriction flags come last");
			assert.deepEqual(command.argv.slice(0, 3), ["pi", "--session", "session-1"]);
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a session without a file has no resume command", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-resume-"));
	try {
		inCwd(dir, () => {
			assert.equal(getProgramResumeCommand(fakeSession({ cwd: dir }), []), undefined, "no file");
			assert.equal(
				getProgramResumeCommand(fakeSession({ cwd: dir, persisted: false, file: join(dir, "x") }), []),
				undefined,
				"not persisted",
			);
			assert.equal(
				getProgramResumeCommand(fakeSession({ cwd: dir, file: join(dir, "missing.jsonl") }), []),
				undefined,
				"file listed but gone",
			);
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("restriction flags typed in another directory are refused", () => {
	// A relative path in the flags would resolve elsewhere, and a session must not come back with
	// different restrictions than the ones it ran with.
	const sessionDir = mkdtempSync(join(tmpdir(), "pi-resume-a-"));
	const otherDir = mkdtempSync(join(tmpdir(), "pi-resume-b-"));
	try {
		const file = join(sessionDir, "session.jsonl");
		writeFileSync(file, "", "utf-8");
		inCwd(otherDir, () => {
			const manager = fakeSession({ cwd: sessionDir, file });
			assert.equal(getProgramResumeCommand(manager, ["-e", "./ext.ts"]), undefined);
			// Without restriction flags the directory does not matter.
			assert.ok(getProgramResumeCommand(manager, []), "no flags means nothing can point elsewhere");
		});
	} finally {
		rmSync(sessionDir, { recursive: true, force: true });
		rmSync(otherDir, { recursive: true, force: true });
	}
});

test("a custom session dir is passed on so the resume finds the file", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-resume-"));
	try {
		const file = join(dir, "session.jsonl");
		writeFileSync(file, "", "utf-8");
		mkdirSync(join(dir, "sessions"), { recursive: true });
		inCwd(dir, () => {
			const command = getProgramResumeCommand(fakeSession({ cwd: dir, file, customSessionDir: true }), []);
			assert.ok(command);
			assert.deepEqual(command.argv.slice(0, 3), ["pi", "--session-dir", join(dir, "sessions")]);
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
