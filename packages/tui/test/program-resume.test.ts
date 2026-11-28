/**
 * OSC 7577 Program Resume: a report's shape, the commands the protocol refuses to carry, and the token
 * handoff that stops a child process from registering commands of its own.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
	formatProgramResume,
	formatProgramResumeClear,
	takeProgramResumeToken,
} from "../src/terminal/program-resume.ts";

const SENDER = { token: "s3cret", pid: 4242, time: 1_700_000_000 };

/** Decode a report into its `key=value` pairs, checking the MAC the way a terminal would. */
function parse(sequence: string): { pairs: Map<string, string>; mac: string } {
	const match = /^\x1b\]7577;(.+):mac=([0-9a-f]{64})\x1b\\$/.exec(sequence);
	assert.ok(match, `not a 7577 report: ${JSON.stringify(sequence)}`);
	const [, body, mac] = match;
	const expected = createHash("sha256").update(`${body}:${SENDER.token}`, "utf8").digest("hex");
	assert.equal(mac, expected, "MAC is SHA-256 of the body with the token appended");
	const pairs = new Map<string, string>();
	for (const part of body.split(":")) {
		const at = part.indexOf("=");
		assert.ok(at > 0, `malformed pair: ${part}`);
		pairs.set(part.slice(0, at), part.slice(at + 1));
	}
	return { pairs, mac };
}

const decode = (value: string) => Buffer.from(value, "base64").toString("utf8");

test("a report carries pid, time, argv and cwd", () => {
	const sequence = formatProgramResume({ argv: ["myhost", "--session", "abc"], cwd: "/home/u/proj" }, SENDER);
	assert.ok(sequence);
	const { pairs } = parse(sequence);

	assert.equal(pairs.get("pid"), "4242");
	assert.equal(pairs.get("time"), "1700000000");
	assert.equal(pairs.get("argv"), ["myhost", "--session", "abc"].map((a) => btoa(a)).join(","));
	assert.equal(decode(pairs.get("cwd") ?? ""), "/home/u/proj");
});

test("argv elements are base64 so separators survive", () => {
	// A comma or colon inside an argument would split the pair list if it were sent raw.
	const argv = ["myhost", "a,b", "c:d", "e=f"];
	const sequence = formatProgramResume({ argv, cwd: "/tmp" }, SENDER);
	assert.ok(sequence);
	const decoded = (parse(sequence).pairs.get("argv") ?? "").split(",").map(decode);
	assert.deepEqual(decoded, argv);
});

test("cwd is omitted when the command has none", () => {
	const sequence = formatProgramResume({ argv: ["myhost"] }, SENDER);
	assert.ok(sequence);
	assert.equal(parse(sequence).pairs.has("cwd"), false);
});

test("clear reports the sender's command as removed", () => {
	const { pairs } = parse(formatProgramResumeClear(SENDER));
	assert.equal(pairs.get("clear"), "1");
	assert.equal(pairs.has("argv"), false);
});

test("a command the protocol cannot carry is refused", () => {
	const refused: Array<[string, { argv: string[]; cwd?: string }]> = [
		["no argv", { argv: [] }],
		["bare name starting with a dash", { argv: ["-x"] }],
		["relative program path", { argv: ["./x"] }],
		["relative cwd", { argv: ["myhost"], cwd: "relative/path" }],
		["control character in argv", { argv: ["myhost", "a\nb"] }],
		["control character in cwd", { argv: ["myhost"], cwd: "/tmp/a\u0000b" }],
		["lone surrogate in argv", { argv: ["myhost", "\ud800"] }],
		["too many arguments", { argv: ["myhost", ...Array.from({ length: 64 }, () => "a")] }],
	];
	for (const [label, command] of refused) {
		assert.equal(formatProgramResume(command, SENDER), undefined, label);
	}
});

test("an absolute program path is allowed", () => {
	assert.ok(formatProgramResume({ argv: ["/usr/local/bin/myhost"], cwd: "/tmp" }, SENDER));
});

test("an oversized report is refused rather than truncated", () => {
	// Refusing lets the caller clear the command; a truncated report would leave an older command in place.
	const longArg = "x".repeat(1500);
	assert.equal(formatProgramResume({ argv: ["myhost", longArg, longArg] }, SENDER), undefined);
});

test("taking the token removes it from the environment", () => {
	const env: NodeJS.ProcessEnv = { OSC7577_TOKEN: "abc123", PATH: "/usr/bin" };
	assert.equal(takeProgramResumeToken(env), "abc123");
	assert.equal(env.OSC7577_TOKEN, undefined, "the token is gone, so a child cannot reuse it");
	assert.equal(env.PATH, "/usr/bin", "other variables are untouched");
});

test("an empty or absent token reads as none", () => {
	assert.equal(takeProgramResumeToken({ OSC7577_TOKEN: "" }), undefined);
	assert.equal(takeProgramResumeToken({}), undefined);
});
