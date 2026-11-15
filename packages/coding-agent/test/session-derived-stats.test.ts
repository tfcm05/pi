/**
 * 派生统计（页脚用量 + 缓存扫描尾巴 + miss 表）是懒算的：
 *  - 只有「条目集合或 usage 变了」才作废；移动叶子（branch / resetLeaf）不受影响；
 *  - 冷条目补水不影响：stripColdEntry 只剥 content，usage 留着；
 *  - 追加走增量，作废后下一次读取再全量重算一次。
 *
 * 这些用例把上面三条钉住，防止以后把重算随手塞回 invalidateProjection()。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AssistantMessage, Usage } from "pi-ai";
import { SessionManager } from "../src/persistence/session-manager.ts";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const BLOB = "x".repeat(4096);

const NO_PRICES = { getModel: () => undefined };

function usageOf(input: number, cacheRead: number): Usage {
	return {
		input,
		output: 5,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + cacheRead + 5,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistant(text: string, usage: Usage, timestamp = 1): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "test",
		model: "test",
		usage,
		stopReason: "stop",
		timestamp,
	};
}

test("appends accumulate into the footer totals", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage(assistant("a", usageOf(10, 10)));
	manager.appendMessage(assistant("b", usageOf(20, 60)));
	const stats = manager.getSessionFooterUsageStats();
	assert.equal(stats.usageTotals.input, 30);
	assert.equal(stats.usageTotals.cacheRead, 70);
	// The hit rate belongs to the last assistant turn: 60 / (20 + 60).
	assert.equal(stats.latestCacheHitRate, 75);
});

test("moving the leaf neither rebuilds nor changes the derived stats", () => {
	const manager = SessionManager.inMemory();
	const first = manager.appendMessage(assistant("a", usageOf(10, 10)));
	manager.appendMessage(assistant("b", usageOf(20, 60)));

	const before = manager.getSessionFooterUsageStats();
	const scanBefore = manager.getCacheMissScanPrev();
	const missesBefore = manager.collectCachedCacheMisses(NO_PRICES);

	manager.branch(first);
	manager.resetLeaf();

	assert.equal(manager.getSessionFooterUsageStats(), before, "footer stats are the same object");
	assert.equal(manager.getCacheMissScanPrev(), scanBefore, "cache-scan tail unchanged");
	assert.equal(manager.collectCachedCacheMisses(NO_PRICES), missesBefore, "cache misses unchanged");
});

test("appends after a leaf move keep accumulating incrementally", () => {
	const manager = SessionManager.inMemory();
	const first = manager.appendMessage(assistant("a", usageOf(10, 10)));
	manager.appendMessage(assistant("b", usageOf(20, 60)));
	const before = manager.getSessionFooterUsageStats();

	manager.branch(first);
	manager.appendMessage(assistant("c", usageOf(5, 15)));

	// Footer totals span the whole session, not the current branch: b still counts.
	const after = manager.getSessionFooterUsageStats();
	assert.equal(after, before, "still the same object");
	assert.equal(after.usageTotals.input, 35);
	assert.equal(after.usageTotals.cacheRead, 85);
	assert.equal(after.latestCacheHitRate, 75);
});

test("a compaction drops the derived stats and the rebuild counts its usage", () => {
	const manager = SessionManager.inMemory();
	const first = manager.appendMessage(assistant("a", usageOf(10, 10)));
	const before = manager.getSessionFooterUsageStats();

	manager.appendCompaction("summary", first, 100, undefined, false, usageOf(7, 3));

	const after = manager.getSessionFooterUsageStats();
	assert.notEqual(after, before, "rebuilt");
	assert.equal(after.usageTotals.input, 17);
	assert.equal(after.usageTotals.cacheRead, 13);
});

test("hydration leaves the numbers alone: cold stubs keep their usage", () => {
	const dir = mkdtempSync(join(tmpdir(), "derived-stats-"));
	try {
		const path = join(dir, "cold.jsonl");
		const lines: string[] = [
			JSON.stringify({ type: "session", version: 3, id: "sess-cold", timestamp: TIMESTAMP, cwd: dir }),
		];
		let parentId: string | null = null;
		const push = (id: string, message: unknown) => {
			lines.push(JSON.stringify({ type: "message", id, parentId, timestamp: TIMESTAMP, message }));
			parentId = id;
		};
		for (let i = 0; i < 20; i++) {
			push(`u${i}`, { role: "user", content: `pre-${i} ${BLOB}`, timestamp: 1 });
			push(`a${i}`, assistant(`pre-${i} ${BLOB}`, usageOf(10, 30)));
		}
		const firstKept = "u19";
		lines.push(
			JSON.stringify({
				type: "compaction",
				id: "c1",
				parentId,
				timestamp: TIMESTAMP,
				summary: "Earlier work.",
				firstKeptEntryId: firstKept,
				tokensBefore: 99999,
			}),
		);
		parentId = "c1";
		push("u99", { role: "user", content: "live tail", timestamp: 1 });
		push("a99", assistant("live tail", usageOf(4, 8)));
		writeFileSync(path, `${lines.join("\n")}\n`);

		const manager = SessionManager.open(path);
		assert.ok(manager.getColdEntryIds().size > 0, "fixture must open with cold stubs");

		const cold = manager.getSessionFooterUsageStats();
		manager.hydrateAll("test");
		const warm = manager.getSessionFooterUsageStats();
		assert.equal(manager.getColdEntryIds().size, 0, "fully hydrated");
		assert.equal(warm, cold, "same cached object across hydration");
		assert.deepEqual(warm.usageTotals, cold.usageTotals);
		// 21 assistant turns in total (20 pre-compaction + the live tail).
		assert.equal(warm.usageTotals.input, 20 * 10 + 4);
		assert.equal(warm.usageTotals.cacheRead, 20 * 30 + 8);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
