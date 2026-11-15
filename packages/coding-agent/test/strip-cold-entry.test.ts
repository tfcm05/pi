/**
 * Cold-entry stripping: entries outside the working set become stubs. Only the heavy payload is
 * dropped; role, ids, usage and exit codes survive.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { stripColdEntry } from "../src/persistence/session-projection.ts";
import type { SessionEntry, SessionMessageEntry } from "../src/shared/schema/session-entry.ts";

const messageEntry = (message: Record<string, unknown>): SessionEntry =>
	({ type: "message", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message }) as SessionEntry;

/** The stubbed message, narrowed: stripping never changes an entry's type or role. */
const stubbedMessage = (entry: SessionEntry): SessionMessageEntry["message"] => {
	assert.equal(entry.type, "message");
	return entry.message;
};

test("assistant content is cleared, role and usage survive", () => {
	const out = stubbedMessage(
		stripColdEntry(
			messageEntry({
				role: "assistant",
				content: [{ type: "text", text: "heavy" }],
				api: "openai-responses",
				provider: "test",
				model: "test",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1,
			}),
		),
	);
	assert.equal(out.role, "assistant");
	assert.deepEqual(out.content, []);
	assert.equal((out as { usage: { totalTokens: number } }).usage.totalTokens, 2);
});

test("bashExecution output is cleared without inventing a content field", () => {
	const out = stubbedMessage(
		stripColdEntry(
			messageEntry({
				role: "bashExecution",
				command: "ls",
				output: "a".repeat(1000),
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 1,
			}),
		),
	);
	assert.equal(out.role, "bashExecution");
	assert.equal((out as { output: string }).output, "");
	assert.equal((out as { command: string }).command, "ls");
	assert.equal((out as { exitCode: number }).exitCode, 0);
	assert.ok(!("content" in out), "bashExecution has no content field; adding one misleads renderers");
});

test("a compaction entry is emptied but keeps its cut point", () => {
	const out = stripColdEntry({
		type: "compaction",
		id: "c1",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		summary: "big",
		firstKeptEntryId: "k1",
		tokensBefore: 10,
	});
	assert.equal(out.type, "compaction");
	assert.equal((out as { summary: string }).summary, "");
	assert.equal((out as { firstKeptEntryId: string }).firstKeptEntryId, "k1");
});
