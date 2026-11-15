import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { UserMessage } from "pi-ai";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { sessionIndexPath } from "../src/persistence/session-store.ts";

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function inTempDir(fn: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "pi-session-index-"));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function readSeal(jsonlPath: string): { jsonlSize: number; entries: unknown[] } {
	return JSON.parse(readFileSync(sessionIndexPath(jsonlPath), "utf8"));
}

function messageCount(manager: SessionManager): number {
	return manager.getEntries().filter((entry) => entry.type === "message").length;
}

test("appends leave the sidecar stale until flush", () => {
	inTempDir((dir) => {
		const manager = SessionManager.create(dir, dir);
		manager.appendMessage(user("one"));
		const file = manager.getSessionFile();
		assert.ok(file);

		const sealed = readFileSync(sessionIndexPath(file));
		const afterFirst = readSeal(file);
		assert.equal(afterFirst.entries.length, 2);
		assert.equal(afterFirst.jsonlSize, statSync(file).size);

		manager.appendMessage(user("two"));
		manager.appendMessage(user("three"));
		assert.deepEqual(readFileSync(sessionIndexPath(file)), sealed);
		assert.ok(statSync(file).size > afterFirst.jsonlSize);

		manager.flushSessionIndex();
		const flushed = readSeal(file);
		assert.equal(flushed.entries.length, 4);
		assert.equal(flushed.jsonlSize, statSync(file).size);

		const sealedFlushed = readFileSync(sessionIndexPath(file));
		manager.flushSessionIndex();
		assert.deepEqual(readFileSync(sessionIndexPath(file)), sealedFlushed);

		const reopened = SessionManager.open(file, dir);
		assert.equal(messageCount(reopened), 3);
	});
});

test("a stale seal is discarded and the JSONL is scanned", () => {
	inTempDir((dir) => {
		const manager = SessionManager.create(dir, dir);
		manager.appendMessage(user("one"));
		manager.appendMessage(user("two"));
		const file = manager.getSessionFile();
		assert.ok(file);
		assert.ok(statSync(file).size > readSeal(file).jsonlSize);

		const reopened = SessionManager.open(file, dir);
		assert.equal(messageCount(reopened), 2);
	});
});

test("leaving a session seals the outgoing sidecar", () => {
	inTempDir((dir) => {
		const manager = SessionManager.create(dir, dir);
		manager.appendMessage(user("one"));
		manager.appendMessage(user("two"));
		const outgoing = manager.getSessionFile();
		assert.ok(outgoing);
		const staleSize = readSeal(outgoing).jsonlSize;
		assert.ok(statSync(outgoing).size > staleSize);

		manager.newSession();
		const sealed = readSeal(outgoing);
		assert.equal(sealed.entries.length, 3);
		assert.equal(sealed.jsonlSize, statSync(outgoing).size);
	});
});

test("branching to a new file seals the outgoing sidecar", () => {
	inTempDir((dir) => {
		const manager = SessionManager.create(dir, dir);
		const first = manager.appendMessage(user("one"));
		manager.appendMessage(user("two"));
		const outgoing = manager.getSessionFile();
		assert.ok(outgoing);

		const branched = manager.createBranchedSession(first);
		assert.ok(branched);
		assert.notEqual(branched, outgoing);
		const sealed = readSeal(outgoing);
		assert.equal(sealed.entries.length, 3);
		assert.equal(sealed.jsonlSize, statSync(outgoing).size);
	});
});
