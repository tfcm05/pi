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
	sessionIndexPath,
} from "../src/persistence/session-store.ts";
import type { SessionEntry } from "../src/shared/schema/session-entry.ts";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const BLOB = "x".repeat(4096);

/** A session shaped like a real long one: large pre-compaction region, small kept window, live tail. */
function buildFixture(dir: string): string {
	const path = join(dir, "long.jsonl");
	const lines: string[] = [];
	let n = 1;
	let prev: string | null = null;
	const nextId = () => (n++).toString(16).padStart(8, "0");

	lines.push(JSON.stringify({ type: "session", version: 3, id: "00000000-0000-7000-8000-000000000001", timestamp: TIMESTAMP, cwd: dir }));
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
	lines.push(
		JSON.stringify({ type: "compaction", id: nextId(), parentId: prev, timestamp: TIMESTAMP, summary: "Earlier work.", firstKeptEntryId: firstKept, tokensBefore: 99999 }),
	);
	prev = nextId();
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
		const expected = buildContextEntries(fullSession.at(-1)?.id ?? null, byId as never);
		assert.deepEqual(context.map((e) => e.id), expected.map((e) => e.id));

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

test("a corrupt index fails closed instead of surfacing empty bodies", () => {
	inTempDir((dir) => {
		const fixture = buildFixture(dir);
		const baseline = join(dir, "baseline.jsonl");
		copyFileSync(fixture, baseline);
		loadWorkingSetFromFile(baseline);

		const goodIdx = readFileSync(sessionIndexPath(baseline), "utf8");
		const reference = SessionManager.open(baseline, dir);
		const expectedIds = JSON.stringify(reference.buildContextEntries().map((e) => e.id));

		// A broken cut point and a dropped role: both must end in ids with real bodies.
		for (const [name, mutate] of [
			["omit-firstKept", (idx: { entries: Array<Record<string, unknown>> }) => {
				for (const e of idx.entries) if (e.type === "compaction") delete e.firstKeptEntryId;
			}],
			["omit-role", (idx: { entries: Array<Record<string, unknown>> }) => {
				for (const e of idx.entries) if (e.type === "message") delete e.role;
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
		for (const id of shifted) {
			const entry = sm.getEntry(id);
			assert.equal(entry?.id, id, `${id}: hydration returned another entry`);
			assert.ok(hasContent(entry), `${id}: shifted offset must be repaired, not emptied`);
		}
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
