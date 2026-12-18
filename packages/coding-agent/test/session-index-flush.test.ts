import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { UserMessage } from "pi-ai";
import { SessionManager } from "../src/persistence/session-manager.ts";
import {
	indexEntryFromFileEntry,
	loadIndexedEntriesFromFile,
	loadWorkingSetFromFile,
	readEntriesAtLocations,
	sessionIndexPath,
} from "../src/persistence/session-store.ts";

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

function assertIndexMatchesFile(file: string) {
	const rows = loadIndexedEntriesFromFile(file);
	const seal = readSeal(file);
	assert.equal(seal.jsonlSize, statSync(file).size);
	assert.deepEqual(seal.entries, rows.map(({ entry, offset, length }) => indexEntryFromFileEntry(entry, offset, length)));
}

test("large UTF-8 rows preserve byte ranges, embedded BOMs and invalid byte replacement", () => {
	inTempDir((dir) => {
		const manager = SessionManager.create(dir, dir);
		for (const text of ["a".repeat(1024), "\uFEFF中文\u{20000}".repeat(2000), "坏字节".repeat(600) + "@end"]) {
			manager.appendMessage(user(text));
		}
		const file = manager.getSessionFile()!;
		const bytes = readFileSync(file);
		bytes[bytes.indexOf("@end")] = 0xff;
		writeFileSync(file, bytes);
		const expected = bytes.toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
		const rows = loadIndexedEntriesFromFile(file);
		assert.deepEqual(rows.map((row) => row.entry), expected);
		assert.deepEqual(readEntriesAtLocations(file, rows), expected);
		assert.deepEqual(loadWorkingSetFromFile(file).entries, expected);
		const reopened = loadWorkingSetFromFile(file);
		assert.equal(reopened.coldIds?.size, 0);
		assert.deepEqual(reopened.entries, expected);
	});
});

test("interleaved writers cannot seal over a missing middle or trailing row", () => {
	inTempDir((dir) => {
		for (const flushFirst of [false, true]) {
			const a = SessionManager.create(dir, dir);
			a.appendMessage(user("root"));
			const file = a.getSessionFile()!;
			const b = SessionManager.open(file);
			a.appendMessage(user("left"));
			b.appendMessage(user("right"));
			(flushFirst ? a : b).flushSessionIndex();
			const reopened = SessionManager.open(file);
			reopened.hydrateAll();
			assert.deepEqual(reopened.getEntries(), loadIndexedEntriesFromFile(file).slice(1).map((row) => row.entry));
			assertIndexMatchesFile(file);
		}
	});
});

test("a matching size and mtime cannot hide a hole in a previously sealed index", () => {
	inTempDir((dir) => {
		const manager = SessionManager.create(dir, dir);
		manager.appendMessage(user("one"));
		manager.appendMessage(user("two"));
		manager.appendMessage(user("three"));
		manager.flushSessionIndex();
		const file = manager.getSessionFile()!;
		for (const index of [2, 3]) {
			const seal = readSeal(file);
			seal.entries.splice(index, 1);
			writeFileSync(sessionIndexPath(file), JSON.stringify(seal));
			assert.deepEqual(SessionManager.open(file).getEntries(), manager.getEntries());
			assertIndexMatchesFile(file);
		}
	});
});

test("failed file switches and appends leave the live branch and write target intact", () => {
	inTempDir((dir) => {
		const manager = SessionManager.create(dir, dir);
		const file = manager.getSessionFile()!;
		const invalid = join(dir, "invalid.jsonl");
		writeFileSync(invalid, "not a session\n");
		const first = manager.appendMessage(user("one"));
		const branch = manager.getBranch();
		const projection = manager.buildSessionProjection();
		assert.throws(() => manager.setSessionFile(invalid), /not a valid/);
		assert.equal(manager.getSessionFile(), file);
		assert.throws(() => manager.appendCustomEntry("bad", 1n), TypeError);
		assert.equal(manager.getLeafId(), first);
		assert.equal(manager.getEntryCount(), 1);
		assert.equal(manager.getBranch(), branch);
		assert.equal(manager.buildSessionProjection(), projection);
		manager.appendMessage(user("two"));
		manager.flushSessionIndex();
		assert.equal(readFileSync(invalid, "utf8"), "not a session\n");
		assert.deepEqual(SessionManager.open(file).getEntries(), manager.getEntries());
		assertIndexMatchesFile(file);
	});
});

test("a failed sidecar publish retries the same rows and resets on session switch", () => {
	inTempDir((dir) => {
		const manager = SessionManager.create(dir, dir);
		const file = manager.getSessionFile()!;
		manager.appendSessionInfo("name");
		assert.equal(existsSync(file), false);
		manager.appendMessage(user("first"));
		const idx = sessionIndexPath(file);
		rmSync(idx);
		mkdirSync(idx);
		manager.appendMessage(user("第二行"));
		manager.flushSessionIndex();
		assert.ok(statSync(idx).isDirectory());
		rmSync(idx, { recursive: true });
		manager.appendMessage(user("third"));
		manager.flushSessionIndex();
		assertIndexMatchesFile(file);
		manager.newSession();
		manager.appendMessage(user("new"));
		assertIndexMatchesFile(manager.getSessionFile()!);
		manager.setSessionFile(file);
		manager.appendSessionInfo("renamed");
		manager.flushSessionIndex();
		assertIndexMatchesFile(file);
		assert.equal(SessionManager.open(file).getSessionName(), "renamed");
	});
});

test("fork and branch preserve batched UTF-8 rows, labels and cold bodies", () => {
	inTempDir((dir) => {
		const source = SessionManager.create(dir, dir);
		const root = source.appendMessage(user("中\n文".repeat(25_000)));
		source.appendLabelChange(root, "keep");
		const child = source.appendMessage(user("next"));
		source.appendCompaction("summary", null, 100);
		const file = source.getSessionFile()!;
		const fork = SessionManager.forkFrom(file, dir, dir, { id: "another" });
		assert.equal(fork.getSessionId(), "another");
		assert.equal(fork.getHeader()?.parentSession, file);
		assert.ok(fork.getColdEntryIds().has(root));
		assertIndexMatchesFile(fork.getSessionFile()!);
		const branch = fork.createBranchedSession(child)!;
		const reopened = SessionManager.open(branch);
		assert.equal(reopened.getLabel(root), "keep");
		assert.equal(reopened.getEntry(child)?.parentId, root);
		assert.deepEqual(reopened.getEntry(root), source.getEntry(root));
		assertIndexMatchesFile(branch);
	});
});

test("a later compaction can restore a previously cold prefix without a reopen", () => {
	inTempDir((dir) => {
		const manager = SessionManager.create(dir, dir);
		const root = manager.appendMessage(user("root"));
		manager.appendCompaction("cut", null, 10);
		assert.ok(manager.getColdEntryIds().has(root));
		manager.appendCompaction("keep", root, 20);
		assert.ok(!manager.getColdEntryIds().has(root));
		const context = manager.buildSessionContext();
		assert.deepEqual(context.messages.at(-1), user("root"));
		manager.flushSessionIndex();
		assert.deepEqual(SessionManager.open(manager.getSessionFile()!).buildSessionContext(), context);
	});
});

test("a branch fails before writing a cold stub when the source is gone", () => {
	inTempDir((dir) => {
		const manager = SessionManager.create(dir, dir);
		const root = manager.appendMessage(user("root"));
		manager.appendCompaction("cut", null, 10);
		const file = manager.getSessionFile()!;
		rmSync(file);
		assert.throws(() => manager.createBranchedSession(root), /missing entry bodies/);
		assert.equal(manager.getSessionFile(), file);
		assert.ok(manager.getColdEntryIds().has(root));
	});
});

test("the first prompt exclusively creates its file and a failed creation can be retried", () => {
	inTempDir((dir) => {
		const manager = SessionManager.create(dir, dir);
		const file = manager.getSessionFile()!;
		const setup = manager.appendModelChange("test", "model");
		writeFileSync(file, "already taken\n");
		assert.throws(() => manager.appendMessage(user("conflict")), { code: "EEXIST" });
		assert.equal(readFileSync(file, "utf8"), "already taken\n");
		assert.equal(manager.getLeafId(), setup);
		rmSync(file);
		manager.appendMessage(user("retry"));
		assert.deepEqual(SessionManager.open(file).buildSessionContext().messages, [user("retry")]);
		assertIndexMatchesFile(file);
	});
});

test("the linear open path never exposes the cached branch as a mutable context array", () => {
	inTempDir((dir) => {
		const source = SessionManager.create(dir, dir);
		source.appendMessage(user("one"));
		const manager = SessionManager.open(source.getSessionFile()!);
		const branch = manager.getBranch();
		const context = manager.buildContextEntries();
		assert.notEqual(context, branch);
		context.pop();
		assert.deepEqual(manager.buildSessionContext().messages, [user("one")]);
		manager.appendMessage(user("two"));
		assert.equal(branch.length, 1);
		assert.deepEqual(manager.buildContextEntries(), manager.getEntries());
	});
});
