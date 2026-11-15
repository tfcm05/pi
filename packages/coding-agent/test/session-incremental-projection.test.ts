/**
 * Equivalence matrix: SessionManager.noteAppend() maintains the memoized
 * projection, branch path, entry-id view, and footer aggregates incrementally.
 * After every op in randomized sequences — including the StubbedMessage boundary
 * of a cold working set — the live views must equal a from-scratch rebuild.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AssistantMessage, Usage, UserMessage } from "pi-ai";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { buildEntryIdsByMessage, buildSessionProjection } from "../src/persistence/session-projection.ts";
import { createUsageTotals, addUsageToTotals } from "../src/shared/view/usage-totals.ts";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const BLOB = "x".repeat(4096);

const USAGE: Usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "test",
		model: "test",
		usage: USAGE,
		stopReason: "stop",
		timestamp: 1,
	};
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** The live manager views must match a from-scratch rebuild over the same state. */
function assertEquivalence(manager: SessionManager, ctx: string): void {
	const entries = manager.getEntries();
	const byId = new Map(entries.map((entry) => [entry.id, entry]));

	const expected = buildSessionProjection([], manager.getLeafId(), byId);
	const actual = manager.buildSessionProjection();
	assert.deepEqual(actual, expected, `${ctx}: projection`);
	assert.deepEqual(manager.buildSessionContext(), {
		messages: expected.messages,
		thinkingLevel: expected.thinkingLevel,
		model: expected.model,
	});

	// Branch path equals a manual parent walk.
	const walked: string[] = [];
	let current = manager.getLeafId() ? byId.get(manager.getLeafId()!) : undefined;
	while (current) {
		walked.push(current.id);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	walked.reverse();
	assert.deepEqual(
		manager.getBranch().map((entry) => entry.id),
		walked,
		`${ctx}: branch path`,
	);

	// Every projected message resolves to the id of its owning entry; foreign objects do not.
	const idsByMessage = buildEntryIdsByMessage(actual);
	for (const message of actual.messages) {
		assert.equal(manager.getEntryIdByMessage(message), idsByMessage.get(message), `${ctx}: entry id`);
	}
	assert.equal(manager.getEntryIdByMessage({}), undefined, `${ctx}: foreign message`);

	// Footer aggregates equal a direct scan of the same entries.
	const totals = createUsageTotals();
	let cacheHitRate: number | undefined;
	for (const entry of entries) {
		if (entry.type === "usage") {
			addUsageToTotals(totals, entry.usage);
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			addUsageToTotals(totals, entry.message.usage);
			const prompt = entry.message.usage.input + entry.message.usage.cacheRead + entry.message.usage.cacheWrite;
			cacheHitRate = prompt > 0 ? (entry.message.usage.cacheRead / prompt) * 100 : undefined;
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
			addUsageToTotals(totals, entry.message.usage);
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			addUsageToTotals(totals, entry.usage);
		}
	}
	const stats = manager.getSessionFooterUsageStats();
	assert.deepEqual(stats.usageTotals, totals, `${ctx}: footer totals`);
	assert.equal(stats.latestCacheHitRate, cacheHitRate, `${ctx}: footer cache hit rate`);
}

type Op = (manager: SessionManager, rand: () => number) => string | void;

function runRandomOps(manager: SessionManager, seed: number, opCount: number, extraOps: Op[] = []): void {
	const rand = mulberry32(seed);
	let n = 0;
	const pick = <T>(items: T[]): T => items[Math.floor(rand() * items.length)];
	const branchIds = (): string[] => manager.getBranch().map((entry) => entry.id);
	const editableTarget = (): string | undefined => {
		const editable = manager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom_message" ||
					(entry.type === "message" &&
						(entry.message.role === "user" ||
							entry.message.role === "assistant" ||
							entry.message.role === "toolResult")),
			);
		return editable.length > 0 ? pick(editable).id : undefined;
	};

	const ops: Op[] = [
		(m) => m.appendMessage(user(`u-${++n} ${BLOB.slice(0, 32)}`)),
		(m) => m.appendMessage(user(`u-${++n}`)),
		(m) => m.appendMessage(assistant(`a-${++n}`)),
		(m) => m.appendMessage(assistant(`a-${++n} ${BLOB.slice(0, 32)}`)),
		(m) => m.appendThinkingLevelChange(pick(["off", "minimal", "low", "medium", "high"])),
		(m) => m.appendModelChange("test", `m-${Math.floor(rand() * 5)}`),
		(m) => m.appendCustomMessageEntry("note", `custom-${++n}`, true),
		(m) => m.appendCustomEntry("ext", { n: ++n }),
		(m) => m.appendSessionInfo(`session-${++n}`),
		(m) => m.appendUsage(pick(["cache_warm", "other"]), "test", "test", USAGE).id,
		(m) => {
			const target = editableTarget();
			return target ? m.appendContextEdit(target, rand() < 0.5 ? { content: `edited-${++n}` } : null) : undefined;
		},
		(m) => {
			const ids = branchIds();
			if (ids.length === 0) return undefined;
			const firstKept = rand() < 0.7 ? pick(ids) : null;
			return m.appendCompaction(`summary-${++n}`, firstKept, 1000 + Math.floor(rand() * 1000));
		},
		(m) => {
			const ids = branchIds();
			if (ids.length > 0) m.branch(pick(ids));
		},
		(m) => {
			const ids = branchIds();
			const fromId = ids.length > 0 && rand() < 0.8 ? pick(ids) : null;
			return m.branchWithSummary(fromId, `branch-${++n}`);
		},
		(m) => m.resetLeaf(),
		...extraOps,
	];

	for (let i = 0; i < opCount; i++) {
		pick(ops)(manager, rand);
		assertEquivalence(manager, `seed=${seed} op=${i}`);
	}
}

function inMemoryManager(): SessionManager {
	const manager = SessionManager.inMemory("/tmp/pi-incremental-projection");
	manager.newSession();
	return manager;
}

for (const seed of [1, 42, 1337]) {
	test(`incremental views equal full rebuilds across random ops (seed ${seed})`, () => {
		runRandomOps(inMemoryManager(), seed, 150);
	});
}

/** A cold working set: stubs outside the kept window, live tail after compaction. */
function buildColdFixture(dir: string): string {
	const path = join(dir, "long.jsonl");
	const lines: string[] = [];
	let n = 1;
	let prev: string | null = null;
	const nextId = () => (n++).toString(16).padStart(8, "0");
	lines.push(
		JSON.stringify({ type: "session", version: 3, id: "00000000-0000-7000-8000-0000000000c1", timestamp: TIMESTAMP, cwd: dir }),
	);
	const push = (role: "user" | "assistant", text: string): string => {
		const id = nextId();
		const message =
			role === "assistant"
				? { ...assistant(text), timestamp: 1 }
				: { role, content: text, timestamp: 1 };
		lines.push(JSON.stringify({ type: "message", id, parentId: prev, timestamp: TIMESTAMP, message }));
		prev = id;
		return id;
	};
	for (let i = 0; i < 30; i++) {
		push("user", `pre-user-${i} ${BLOB}`);
		push("assistant", `pre-assistant-${i} ${BLOB}`);
	}
	const firstKept = push("user", "kept-user short");
	push("assistant", "kept-assistant short");
	lines.push(
		JSON.stringify({
			type: "compaction",
			id: nextId(),
			parentId: prev,
			timestamp: TIMESTAMP,
			summary: "Earlier work.",
			firstKeptEntryId: firstKept,
			tokensBefore: 99999,
		}),
	);
	prev = nextId();
	push("user", "after-user");
	writeFileSync(path, `${lines.join("\n")}\n`);
	return path;
}

test("incremental views stay equal across the cold-stub boundary and hydration", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-incremental-cold-"));
	try {
		const fixture = buildColdFixture(dir);
		const manager = SessionManager.open(fixture, dir);
		assert.ok(manager.getColdEntryIds().size > 0, "fixture must produce cold stubs");
		assertEquivalence(manager, "cold-open");

		const rand = mulberry32(7);
		const hydrateOp: Op = (m) => {
			const cold = [...m.getColdEntryIds()];
			if (cold.length > 0) m.hydrateEntry(cold[Math.floor(rand() * cold.length)]);
		};
		runRandomOps(manager, 7, 60, [hydrateOp, hydrateOp]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
