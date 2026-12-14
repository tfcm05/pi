/**
 * Working-set loading: on open, entries before the compaction cut point become stubs and bodies
 * are recovered by seeking into the file through a sidecar offset index.
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { createRecallToolDefinition } from "../src/tools/recall.ts";
import { buildContextEntries } from "../src/persistence/session-context-entries.ts";
import {
	loadEntriesFromFile,
	loadWorkingSetFromFile,
	readEntriesAtLocations,
	sessionIndexPath,
} from "../src/persistence/session-store.ts";
import type { SessionEntry } from "../src/shared/schema/session-entry.ts";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const BLOB = "x".repeat(4096);

/** A session shaped like a real long one: large pre-compaction region, small kept window, live tail. */
function buildFixture(dir: string, version = 3): string {
	const path = join(dir, "long.jsonl");
	const lines: string[] = [];
	let n = 1;
	let prev: string | null = null;
	const nextId = () => (n++).toString(16).padStart(8, "0");

	lines.push(JSON.stringify({ type: "session", version, id: "00000000-0000-7000-8000-000000000001", timestamp: TIMESTAMP, cwd: dir }));
	const push = (role: "user" | "assistant", text: string) => {
		const id = nextId();
		const message =
			role === "assistant"
				? {
						role,
						content: [{ type: "text", text }],
						api: "openai-responses",
						provider: "test",
						model: "test",
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "stop",
						timestamp: 1,
					}
				: { role, content: text, timestamp: 1 };
		lines.push(JSON.stringify({ type: "message", id, parentId: prev, timestamp: TIMESTAMP, message }));
		prev = id;
		return id;
	};

	for (let i = 0; i < 40; i++) {
		push("user", `pre-user-${i} ${BLOB}`);
		push("assistant", `pre-assistant-${i} ${BLOB}`);
	}
	const firstKept = push("user", "kept-user short");
	push("assistant", "kept-assistant short");
	const cut = nextId();
	lines.push(JSON.stringify({
		type: "compaction", id: cut, parentId: prev, timestamp: TIMESTAMP,
		summary: "Earlier work.", firstKeptEntryId: firstKept, tokensBefore: 99999,
	}));
	prev = cut;
	push("user", "after-user");

	writeFileSync(path, `${lines.join("\n")}\n`);
	return path;
}

/** A message entry that would be useless to the model: its payload is gone. */
const hasContent = (e: SessionEntry | undefined) => {
	if (e?.type !== "message") return false;
	const m = e.message;
	if ("output" in m) return m.output.length > 0;
	if ("content" in m) return m.content.length > 0;
	return m.summary.length > 0;
};

/** Re-seal the sidecar's size/mtime after a mutation, so the staleness check does not trip first. */
function reseal(path: string) {
	const idx = JSON.parse(readFileSync(sessionIndexPath(path), "utf8"));
	const st = statSync(path);
	writeFileSync(sessionIndexPath(path), `${JSON.stringify({ ...idx, jsonlSize: st.size, jsonlMtimeMs: st.mtimeMs })}\n`);
}

function inTempDir(fn: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "pi-working-set-"));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("opening a long session keeps the resident set small and the context honest", () => {
	inTempDir((dir) => {
		const fixture = buildFixture(dir);
		const fullSession = loadEntriesFromFile(fixture).filter((e) => e.type !== "session");

		const sm = SessionManager.open(fixture, dir);
		const context = sm.buildContextEntries();
		const cold = sm.getColdEntryIds();

		// Stubbing must not change the rebuilt context.
		const byId = new Map(fullSession.map((e) => [e.id, e]));
		const expected = buildContextEntries(fullSession.at(-1)?.id ?? null, byId);
		assert.equal(context[0].type, "compaction");
		assert.deepEqual(context, expected);

		// Nothing the model reads may be a hollow stub.
		for (const e of context) {
			if (e.type === "message") assert.ok(hasContent(e), `${e.id} has no content`);
			if (e.type === "compaction") assert.ok(e.summary, `${e.id} lost its summary`);
		}
		assert.ok(cold.size > 0);
		const resident = sm.getHeader() ? [sm.getHeader(), ...sm.getEntries()] : sm.getEntries();
		assert.ok(
			Buffer.byteLength(JSON.stringify(resident)) / Buffer.byteLength(JSON.stringify(loadEntriesFromFile(fixture))) < 0.5,
		);

		assert.ok(hasContent(sm.getEntry([...cold][0])), "a cold entry hydrates on demand");
	});
});

test("branching into a compacted prefix restores only the newly active history", () => {
	inTempDir((dir) => {
		const fixture = buildFixture(dir);
		const original = loadEntriesFromFile(fixture).filter((entry) => entry.type !== "session");
		for (const summary of [false, true]) {
			const sm = SessionManager.open(fixture, dir);
			const before = sm.getColdEntryIds().size;
			if (summary) sm.branchWithSummary(original[3].id, "branch summary");
			else sm.branch(original[3].id);
			assert.deepEqual(sm.buildContextEntries().slice(0, 4), original.slice(0, 4));
			assert.equal(sm.getColdEntryIds().size, before - 4);
			sm.hydrateAll();
			assert.deepEqual(sm.getEntries().slice(0, original.length), original);
		}
	});
});

test("an indexed session restores the last model even if all assistant replies were compacted", () => {
	inTempDir((dir) => {
		const path = buildFixture(dir);
		const rows = loadEntriesFromFile(path);
		const cut = rows.find((row) => row.type === "compaction");
		assert.ok(cut);
		cut.firstKeptEntryId = cut.id;
		writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n"));
		const first = SessionManager.open(path, dir).buildSessionContext();
		assert.deepEqual(first.model, { provider: "test", modelId: "test" });
		const indexed = SessionManager.open(path, dir);
		assert.deepEqual(indexed.buildSessionContext(), first);
		assert.equal(indexed.getColdEntryIds().size, rows.indexOf(cut) - 1);

		// Move the saved leaf to another branch. The old model source now starts as a bare stub.
		const other = { type: "model_change", id: "other", parentId: null, timestamp: TIMESTAMP, provider: "x", modelId: "y" };
		writeFileSync(path, [...rows, other].map((row) => JSON.stringify(row)).join("\n"));
		loadWorkingSetFromFile(path);
		const branched = SessionManager.open(path, dir);
		assert.deepEqual(branched.buildSessionContext().model, { provider: "x", modelId: "y" });
		branched.branch(rows.at(-1)!.id);
		assert.deepEqual(branched.buildSessionContext(), first);
	});
});

test("v2 migration rewrites original bodies, never cold stubs from a valid index", () => {
	inTempDir((dir) => {
		const path = buildFixture(dir, 2);
		const original = loadWorkingSetFromFile(path).entries;
		assert.ok(readFileSync(sessionIndexPath(path)).length);
		assert.equal(SessionManager.open(path, dir).getHeader()?.version, 3);
		const migrated = loadEntriesFromFile(path);
		assert.deepEqual(migrated[0], { ...original[0], version: 3 });
		assert.deepEqual(migrated.slice(1), original.slice(1));
	});
});

test("scanning and indexed reads preserve a multi-chunk UTF-8 row and the shorter tail", () => {
	inTempDir((dir) => {
		const path = join(dir, "multi.jsonl");
		const timestamp = TIMESTAMP;
		const rows = [
			{ type: "session", version: 3, id: "large", timestamp, cwd: dir },
			{ type: "message", id: "one", parentId: null, timestamp, message: { role: "user", content: "中a".repeat(530_000), timestamp: 1 } },
			{ type: "message", id: "two", parentId: "one", timestamp, message: { role: "user", content: "tail", timestamp: 2 } },
		];
		writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\r\n"));
		assert.deepEqual(loadWorkingSetFromFile(path).entries, rows);
		assert.deepEqual(loadWorkingSetFromFile(path).entries, rows);
	});
});

test("batched reads preserve sparse order, UTF-8 boundaries and complete rows before a short read", () => {
	inTempDir((dir) => {
		const path = join(dir, "ranges.jsonl");
		const entries = ["first", "第二", "third", "last"].map((name) => ({ type: "session_info", name }));
		const lines = entries.map((entry) => JSON.stringify(entry));
		let offset = 0;
		const ranges = lines.map((line) => {
			const range = { offset, length: Buffer.byteLength(line) };
			offset += range.length + 1;
			return range;
		});
		writeFileSync(path, lines.join("\n").slice(0, -1));
		const selection = [ranges[0], ranges[2], ...ranges, { offset: 0, length: 0 }, ranges[1]];
		assert.deepEqual(readEntriesAtLocations(path, selection), [
			entries[0], entries[2], entries[0], entries[1], entries[2], null, null, entries[1],
		]);
	});
});

test("a corrupt index fails closed instead of surfacing empty bodies", () => {
	inTempDir((dir) => {
		const fixture = buildFixture(dir);
		const baseline = join(dir, "baseline.jsonl");
		copyFileSync(fixture, baseline);
		loadWorkingSetFromFile(baseline);

		const goodIdx = readFileSync(sessionIndexPath(baseline), "utf8");
		const reference = SessionManager.open(baseline, dir);
		const expectedIds = JSON.stringify(reference.buildContextEntries().map((e) => e.id));

		// Missing and incorrect metadata must both fall back to the original JSONL.
		for (const [name, mutate] of [
			["omit-firstKept", (idx: { entries: Array<Record<string, unknown>> }) => {
				for (const e of idx.entries) if (e.type === "compaction") delete e.firstKeptEntryId;
			}],
			["omit-role", (idx: { entries: Array<Record<string, unknown>> }) => {
				for (const e of idx.entries) if (e.type === "message") delete e.role;
			}],
			["wrong-cut", (idx: { entries: Array<Record<string, unknown>> }) => {
				for (const e of idx.entries) if (e.type === "compaction") e.firstKeptEntryId = "00000001";
			}],
			["wrong-leaf-type", (idx: { entries: Array<Record<string, unknown>> }) => {
				idx.entries[idx.entries.length - 1].type = "label";
			}],
		] as const) {
			const path = join(dir, `${name}.jsonl`);
			copyFileSync(fixture, path);
			writeFileSync(sessionIndexPath(path), goodIdx);
			const idx = JSON.parse(goodIdx);
			mutate(idx);
			writeFileSync(sessionIndexPath(path), `${JSON.stringify(idx)}\n`);
			reseal(path);

			const opened = SessionManager.open(path, dir);
			assert.equal(JSON.stringify(opened.buildContextEntries().map((e) => e.id)), expectedIds, `${name}: ids`);
			for (const e of opened.buildContextEntries()) {
				if (e.type === "message") assert.ok(hasContent(e), `${name}: ${e.id} left hollow`);
			}
		}
	});
});

test("an in-bounds wrong offset still recovers the real body", () => {
	inTempDir((dir) => {
		const shiftedPath = join(dir, "shifted.jsonl");
		copyFileSync(buildFixture(dir), shiftedPath);
		loadWorkingSetFromFile(shiftedPath);

		const working = new Set(SessionManager.open(shiftedPath, dir).buildContextEntries().map((e) => e.id));
		const idx = JSON.parse(readFileSync(sessionIndexPath(shiftedPath), "utf8"));
		// A wrong-but-in-bounds offset still seeks successfully.
		const shifted: string[] = [];
		for (const e of idx.entries) {
			if (e.type === "message" && !working.has(e.id) && shifted.length < 3) {
				e.offset += 11;
				shifted.push(e.id);
			}
		}
		writeFileSync(sessionIndexPath(shiftedPath), `${JSON.stringify(idx)}\n`);
		reseal(shiftedPath);
		assert.ok(shifted.length > 0);

		const sm = SessionManager.open(shiftedPath, dir);
		// Open both before either reader repairs the on-disk index.
		const batch = SessionManager.open(shiftedPath, dir);
		for (const id of shifted) {
			const entry = sm.getEntry(id);
			assert.equal(entry?.id, id, `${id}: hydration returned another entry`);
			assert.ok(hasContent(entry), `${id}: shifted offset must be repaired, not emptied`);
		}
		batch.hydrateAll();
		assert.ok(batch.isFullyHydrated());
		assert.deepEqual(batch.getEntries(), loadEntriesFromFile(shiftedPath).slice(1));
	});
});

const recallText = (result: { content: Array<{ type: string; text?: string }> }): string => {
	const block = result.content[0];
	assert.equal(block?.type, "text");
	assert.equal(typeof block.text, "string");
	return block.text ?? "";
};

test("recall hydrates a released cold stub before search or expand", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-working-set-"));
	try {
		const fixture = buildFixture(dir);
		const sm = SessionManager.open(fixture, dir);
		assert.ok(sm.getColdEntryIds().size > 0);
		const stub = sm.getEntries()[0];
		assert.ok(stub && !hasContent(stub), "the first pre-compaction entry starts as a cold stub");

		const tool = createRecallToolDefinition({
			getEntries: () => sm.getEntries(),
			hydrateEntry: (id) => sm.getEntry(id),
			hydrateAll: () => sm.hydrateAll("recall"),
			getCwd: () => dir,
		});

		const expanded = recallText(await tool.execute("expand-cold", { expand: [0] }, undefined, undefined, { cwd: dir }));
		assert.match(expanded, /^#0 \[user\] /, expanded);
		assert.match(expanded, /pre-user-0 /, expanded);
		assert.ok(hasContent(sm.getEntries()[0]), "expand hydrates the requested entry");
		assert.ok(sm.getColdEntryIds().size > 0, "expand does not hydrate the whole cold set");

		const searched = recallText(await tool.execute("search-cold", { query: "pre-user-5" }, undefined, undefined, { cwd: dir }));
		assert.match(searched, /pre-user-5 /, searched);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
