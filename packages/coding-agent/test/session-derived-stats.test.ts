/**
 * 页脚和缓存基线按文件增量统计，不随叶子移动而重算。补齐旧索引时保留页脚对象，
 * 但缺失的工具计数、请求信息和以消息对象为键的缓存未命中表必须跟随正文更新。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AssistantMessage, Usage } from "pi-ai";
import { createVirtualModel, getBranchSelection } from "../src/models/routing/virtual-models.ts";
import {
	getSessionMessageCounts,
	SessionManager,
	sessionIndexPath,
	type SessionIndexEntry,
} from "../src/persistence/session-manager.ts";
import { getSessionCostReport } from "../src/session/usage-totals.ts";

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

function persisted(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-index-stats-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return SessionManager.create(dir, dir);
}

function editIndex(file: string, edit: (entries: SessionIndexEntry[]) => void) {
	const path = sessionIndexPath(file);
	const seal: { entries: SessionIndexEntry[] } = JSON.parse(readFileSync(path, "utf8"));
	edit(seal.entries);
	writeFileSync(path, JSON.stringify(seal));
}

function compacted(t: TestContext) {
	const manager = persisted(t);
	const root = manager.appendMessage({ role: "user", content: "old question", timestamp: 0 });
	const first = manager.appendMessage(assistant(BLOB, usageOf(100, 4000), 100));
	const reply = assistant("sensitive output", usageOf(4000, 0), 250);
	reply.responseModel = "routed";
	reply.usage.cost.input = reply.usage.cost.total = 0.02;
	for (const id of ["a", "b"]) {
		reply.content.push({ type: "toolCall", name: "read", id, arguments: { path: "private.txt" } });
	}
	const second = manager.appendMessage(reply);
	manager.appendCompaction("summary", null, 100);
	manager.appendMessage(assistant("live", usageOf(10, 20), 300));
	manager.flushSessionIndex();
	return { manager, file: manager.getSessionFile()!, root, first, second };
}

test("live compaction, JSONL rescan and indexed opens count calls without hydrating historical messages", (t) => {
	const { manager, file, first, second } = compacted(t);
	const idx = sessionIndexPath(file);
	assert.doesNotMatch(readFileSync(idx, "utf8"), /sensitive output|private\.txt|old question/);
	rmSync(idx);
	for (const session of [manager, SessionManager.open(file), SessionManager.open(file)]) {
		const cold = new Set(session.getColdEntryIds());
		assert.ok(cold.has(first) && cold.has(second));
		const projection = session.buildSessionProjection();
		assert.equal(getSessionMessageCounts(session).toolCalls, 2);
		assert.deepEqual(session.getColdEntryIds(), cold);
		assert.equal(session.buildSessionProjection(), projection);
		session.getEntry(second);
		assert.equal(getSessionMessageCounts(session).toolCalls, 2);
		session.hydrateAll();
		assert.equal(getSessionMessageCounts(session).toolCalls, 2);
	}
});

test("indexed cache misses retain request time, provider and pricing before and after hydration", (t) => {
	const { file, second } = compacted(t);
	const session = SessionManager.open(file);
	const prices = {
		getModel(provider: string, id: string) {
			assert.deepEqual([provider, id], ["test", "test"]);
			return { cost: { cacheRead: 1 } };
		},
	};
	const misses = session.collectCachedCacheMisses(prices);
	const [[stub, miss]] = misses;
	assert.equal(stub.responseModel, "routed");
	assert.equal(miss.idleMs, 150);
	assert.equal(miss.modelChanged, false);
	assert.equal(miss.missedTokens, 4000);
	assert.ok(Math.abs(miss.missedCost - 0.016) < 1e-12);
	assert.ok(session.getColdEntryIds().has(second));
	const restored = session.getEntry(second);
	assert.ok(restored?.type === "message" && restored.message.role === "assistant");
	const warm = session.collectCachedCacheMisses(prices);
	assert.ok(!warm.has(stub));
	assert.deepEqual(warm.get(restored.message), miss);
});

test("re-sealing a compacted session preserves calls across appends, edits, branches and another cut", (t) => {
	const { file, root, second } = compacted(t);
	const session = SessionManager.open(file);
	session.appendContextEdit(second, null);
	session.branch(root);
	session.appendMessage(assistant("other", usageOf(10, 0)));
	session.appendCompaction("second cut", null, 300);
	session.flushSessionIndex();
	const reopened = SessionManager.open(file);
	assert.equal(getSessionMessageCounts(reopened).toolCalls, 2);
	assert.ok(reopened.getColdEntryIds().has(second));
	reopened.branch(second);
	assert.equal(getSessionMessageCounts(reopened).toolCalls, 2);
	assert.deepEqual(reopened.buildSessionContext().model, { provider: "test", modelId: "test" });
	reopened.newSession();
	assert.equal(getSessionMessageCounts(reopened).toolCalls, 0);
});

test("cache misses are priced by the requested model source, not a previous one", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage(assistant("a", usageOf(100, 4000)));
	const message = assistant("b", usageOf(4000, 0));
	message.usage.cost.input = 0.02;
	manager.appendMessage(message);
	const model = { cost: { cacheRead: 1 } };
	const priced = { getModel: () => model };
	assert.equal(manager.collectCachedCacheMisses(NO_PRICES).get(message)?.missedCost, 0.02);
	const first = manager.collectCachedCacheMisses(priced);
	assert.equal(first.get(message)?.missedCost.toFixed(3), "0.016");
	manager.appendSessionInfo("renamed");
	assert.equal(manager.collectCachedCacheMisses(priced), first);
	model.cost.cacheRead = 3;
	assert.equal(manager.collectCachedCacheMisses(priced).get(message)?.missedCost.toFixed(3), "0.008");
	assert.equal(first.get(message)?.missedCost.toFixed(3), "0.016");
});

test("legacy sidecar rows stay lazy and only missing counts require a body after reseal", (t) => {
	const { file, first, second } = compacted(t);
	editIndex(file, (rows) => {
		delete rows.find((entry) => entry.id === second)!.assistant;
	});
	const manager = SessionManager.open(file);
	manager.getSessionFooterUsageStats();
	manager.appendSessionInfo("rename");
	manager.flushSessionIndex();
	assert.ok(manager.getColdEntryIds().has(second));
	const reopened = SessionManager.open(file);
	assert.equal(getSessionMessageCounts(reopened).toolCalls, 2);
	assert.equal(getSessionMessageCounts(manager).toolCalls, 2);
	assert.ok(reopened.getColdEntryIds().has(first));
	assert.ok(!reopened.getColdEntryIds().has(second));
	// This writer has already sealed a prefix containing the legacy row.
	manager.appendSessionInfo("again");
	manager.flushSessionIndex();
	const upgraded = SessionManager.open(file);
	assert.equal(getSessionMessageCounts(upgraded).toolCalls, 2);
	assert.ok(upgraded.getColdEntryIds().has(second));
});

test("legacy cache scans resolve missing requests on an abandoned branch without loading other messages", (t) => {
	const source = persisted(t);
	const root = source.appendMessage({ role: "user", content: "root", timestamp: 1 });
	const first = source.appendMessage(assistant("first", usageOf(100, 4000), 100));
	const second = source.appendMessage(assistant("second", usageOf(4000, 0), 250));
	source.branch(root);
	source.appendMessage({ role: "user", content: "other branch", timestamp: 400 });
	source.flushSessionIndex();
	const file = source.getSessionFile()!;
	editIndex(file, (rows) => {
		for (const row of rows) delete row.assistant;
	});

	const session = SessionManager.open(file);
	const footer = session.getSessionFooterUsageStats();
	assert.deepEqual([...session.getColdEntryIds()], [first, second]);
	assert.deepEqual(session.getCacheMissScanPrev(), source.getCacheMissScanPrev());
	assert.ok(session.getColdEntryIds().has(first));
	const expected = [...source.collectCachedCacheMisses(NO_PRICES).values()];
	assert.deepEqual([...session.collectCachedCacheMisses(NO_PRICES).values()], expected);
	assert.equal(session.getSessionFooterUsageStats(), footer);
	const restored = SessionManager.open(file);
	restored.getSessionFooterUsageStats();
	getSessionMessageCounts(restored);
	assert.deepEqual(restored.getCacheMissScanPrev(), source.getCacheMissScanPrev());
});

test("a malformed assistant tuple falls back to JSONL, never a partial count", (t) => {
	const { file, second } = compacted(t);
	const idx = sessionIndexPath(file);
	const original = readFileSync(idx, "utf8");
	for (const value of [null, {}, [], [-1, 0, "p", "m"], [1.1, 0, "p", "m"], [3, null, "p", "m"], [0, 0, "p", "m", 7]]) {
		const seal: { entries: Array<{ id: string; assistant?: unknown }> } = JSON.parse(original);
		seal.entries.find((entry) => entry.id === second)!.assistant = value;
		writeFileSync(idx, JSON.stringify(seal));
		const manager = SessionManager.open(file);
		assert.equal(getSessionMessageCounts(manager).toolCalls, 2);
		assert.ok(manager.getColdEntryIds().has(second));
	}
});

test("accounting metadata cannot select a different model on resume or direct branch", (t) => {
	const { manager, file } = compacted(t);
	const corrupt = (rows: SessionIndexEntry[]) => {
		for (const row of rows) if (row.role === "assistant") row.assistant = [0, 1, "wrong", "wrong"];
	};
	const cut = manager.appendCompaction("all", null, 100);
	manager.flushSessionIndex();
	editIndex(file, corrupt);
	const reopened = SessionManager.open(file);
	assert.deepEqual(reopened.buildSessionContext().model, { provider: "test", modelId: "test" });
	reopened.resetLeaf();
	reopened.appendModelChange("other", "other");
	reopened.flushSessionIndex();
	editIndex(file, corrupt);
	const other = SessionManager.open(file);
	other.branch(cut);
	assert.deepEqual(other.buildSessionContext().model, { provider: "test", modelId: "test" });
	const missing = SessionManager.open(file);
	rmSync(file);
	missing.branch(cut);
	assert.equal(missing.buildSessionContext().model, null);
});

test("a failed virtual route falls back to the actual physical response, never its accounting tuple", (t) => {
	const source = persisted(t);
	const router = createVirtualModel({ provider: "routes", id: "auto", name: "Auto" });
	source.appendModelChange(router.provider, router.id);
	const physical = source.appendMessage(assistant("physical", usageOf(2000, 0)));
	source.appendMessage({
		...assistant("failed", usageOf(0, 0)),
		api: router.api,
		provider: router.provider,
		model: router.id,
		stopReason: "error",
	});
	source.appendCompaction("summary", null, 100);
	source.flushSessionIndex();
	const file = source.getSessionFile()!;
	editIndex(file, (rows) => {
		rows.find((row) => row.id === physical)!.assistant = [0, 1, "wrong", "wrong"];
	});
	const session = SessionManager.open(file);
	assert.deepEqual(getBranchSelection(session.getBranch(), () => router, session), { provider: "routes", modelId: "auto" });
	assert.ok(session.getColdEntryIds().has(physical));
	assert.deepEqual(getBranchSelection(session.getBranch(), () => undefined, session), { provider: "test", modelId: "test" });
});

test("/session reconciles routed, auxiliary and unattributed usage and reprices only actual misses", (t) => {
	const { file } = compacted(t);
	const manager = SessionManager.open(file);
	const cold = new Set(manager.getColdEntryIds());
	const usage = usageOf(1, 2);
	usage.cost.total = 0.5;
	manager.appendMessage({
		role: "toolResult", toolName: "read", toolCallId: "a", content: [], isError: false, timestamp: 2, usage,
	});
	manager.appendUsage("extra", "aux", "small", usage);
	manager.branchWithSummary(null, "branch", undefined, false, usage);
	manager.appendCompaction("new", null, 100, undefined, false, usage);
	const prices = { getModel: () => ({ cost: { cacheRead: 1 } }) };
	const report = getSessionCostReport(manager.getEntries(), prices);
	assert.deepEqual(report.usageBreakdown, [
		{ key: "Tools/summaries", cost: 1.5, tokens: 24 },
		{ key: "aux/small", cost: 0.5, tokens: 8 },
		{ key: "test/routed", cost: 0.02, tokens: 4005 },
		{ key: "test/test", cost: 0, tokens: 4140 },
	]);
	assert.equal(report.cacheWaste.missCount, 1);
	assert.equal(report.cacheWaste.missedTokens, 4000);
	assert.equal(report.cacheWaste.missedCost.toFixed(3), "0.016");
	assert.equal(getSessionCostReport(manager.getEntries(), NO_PRICES).cacheWaste.missedCost, 0.02);
	for (const id of cold) assert.ok(manager.getColdEntryIds().has(id));
	manager.hydrateAll();
	assert.deepEqual(getSessionCostReport(manager.getEntries(), prices), report);
});
