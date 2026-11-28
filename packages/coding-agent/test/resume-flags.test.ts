/**
 * `resumeFlags` records the restriction and resource flags exactly as typed, so the command a terminal
 * resumes (OSC 7577) recreates the session with the same access it had.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseArgs } from "../src/cli/input/args.ts";

test("restriction flags are recorded as typed, with their values", () => {
	const args = parseArgs(["--tools", "read,bash", "--no-mcp", "--session", "abc"]);
	assert.deepEqual(args.resumeFlags, ["--tools", "read,bash", "--no-mcp"]);
});

test("short forms stay short", () => {
	// A terminal compares the resume command with the command line, so `-t read` must not become `--tools read`.
	const args = parseArgs(["-t", "read", "-ne"]);
	assert.deepEqual(args.resumeFlags, ["-t", "read", "-ne"]);
});

test("a relative extension path stays relative", () => {
	const args = parseArgs(["-e", "./ext.ts"]);
	assert.deepEqual(args.resumeFlags, ["-e", "./ext.ts"]);
});

test("flags that live in the session or are secrets are left out", () => {
	const args = parseArgs([
		"--model",
		"gpt",
		"--thinking",
		"high",
		"--api-key",
		"sk-secret",
		"--name",
		"x",
		"--session",
		"abc",
		"--tools",
		"read",
	]);
	assert.deepEqual(args.resumeFlags, ["--tools", "read"]);
});

test("no restriction flags means an empty list", () => {
	assert.deepEqual(parseArgs(["--verbose"]).resumeFlags, []);
	assert.deepEqual(parseArgs([]).resumeFlags, []);
});

test("repeated flags keep their order", () => {
	const args = parseArgs(["-e", "a.ts", "--theme", "dark", "-e", "b.ts"]);
	assert.deepEqual(args.resumeFlags, ["-e", "a.ts", "--theme", "dark", "-e", "b.ts"]);
});
