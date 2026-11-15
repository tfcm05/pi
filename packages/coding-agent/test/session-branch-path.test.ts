/**
 * createBranchedSession 的两块纯逻辑：把路径上的 label 摘掉后重新串接，以及按路径重放 label 条目。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CompactionEntry, LabelEntry, SessionEntry } from "../src/shared/schema/session-entry.ts";
import { buildLabelEntries, rechainPathWithoutLabels } from "../src/persistence/session-projection.ts";

function message(id: string, parentId: string | null): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: [{ type: "text", text: id }], timestamp: 0 },
	} as SessionEntry;
}

function label(id: string, parentId: string | null, targetId: string): LabelEntry {
	return { type: "label", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", targetId, label: "L" };
}

test("rechain: labels are dropped and the children that pointed at them are re-parented", () => {
	const path: SessionEntry[] = [message("a", null), message("b", "a"), label("l1", "b", "a"), message("c", "l1")];
	const kept = rechainPathWithoutLabels(path);
	assert.deepEqual(
		kept.map((e) => [e.id, e.parentId]),
		[
			["a", null],
			["b", "a"],
			["c", "b"],
		],
	);
	assert.ok(kept.every((e) => e.type !== "label"));
});

test("rechain: a compaction firstKeptEntryId that named a removed label follows its replacement", () => {
	const compaction = {
		type: "compaction",
		id: "c1",
		parentId: "b",
		timestamp: "2026-01-01T00:00:00.000Z",
		summary: "s",
		firstKeptEntryId: "l1",
		tokensBefore: 10,
	} as CompactionEntry;
	const path: SessionEntry[] = [message("a", null), message("b", "a"), label("l1", "b", "a"), compaction];
	const kept = rechainPathWithoutLabels(path);
	const keptCompaction = kept.find((e) => e.type === "compaction") as CompactionEntry;
	assert.equal(keptCompaction.parentId, "b");
	assert.equal(keptCompaction.firstKeptEntryId, "c1");
});

test("rechain: a compaction whose firstKeptEntryId is itself stays itself", () => {
	const compaction = {
		type: "compaction",
		id: "c1",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		summary: "s",
		firstKeptEntryId: "c1",
		tokensBefore: 10,
	} as CompactionEntry;
	const kept = rechainPathWithoutLabels([compaction]);
	assert.equal((kept[0] as CompactionEntry).firstKeptEntryId, "c1");
	assert.equal(kept[0]!.parentId, null);
});

test("buildLabelEntries: chains each label after the previous one and keeps the ids taken", () => {
	const taken = new Set<string>();
	const entries = buildLabelEntries(
		[
			{ targetId: "a", label: "first", timestamp: "2026-01-01T00:00:01.000Z" },
			{ targetId: "b", label: "second", timestamp: "2026-01-01T00:00:02.000Z" },
		],
		taken,
		"leaf",
	);
	assert.equal(entries.length, 2);
	assert.equal(entries[0]!.parentId, "leaf");
	assert.equal(entries[1]!.parentId, entries[0]!.id);
	assert.equal(entries[0]!.targetId, "a");
	assert.equal(entries[1]!.label, "second");
	assert.deepEqual([...taken], entries.map((e) => e.id));
});

test("buildLabelEntries: an empty label list adds nothing", () => {
	const taken = new Set<string>();
	assert.deepEqual(buildLabelEntries([], taken, "leaf"), []);
	assert.equal(taken.size, 0);
});
