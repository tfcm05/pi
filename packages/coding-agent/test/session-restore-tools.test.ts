import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Type } from "typebox";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { createAgentSession } from "../src/session/sdk.ts";
import { DEFAULT_TOOL_NAMES } from "../src/settings/settings-manager.ts";

function sessionForRestore(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-restore-tools-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const source = SessionManager.create(cwd, cwd);
	source.appendThinkingLevelChange("off");
	const root = source.appendMessage({
		role: "system",
		content: "",
		timestamp: 1,
		toolsAdded: ["read", "bash"].map((name) => ({ name, description: name, parameters: Type.Object({}) })),
	});
	const sibling = source.appendMessage({ role: "user", content: "other branch", timestamp: 2 });
	source.branch(root);
	const prior = source.appendMessage({ role: "user", content: "previous turn", timestamp: 3 });
	source.appendMessage({ role: "system", content: "", timestamp: 4, toolsRemoved: [{ name: "bash" }] });
	const kept = source.appendMessage({ role: "user", content: "kept", timestamp: 5 });
	source.appendCompaction("summary", kept, 100);
	source.flushSessionIndex();
	const file = source.getSessionFile()!;
	const sessionManager = SessionManager.open(file, cwd);
	assert.ok(sessionManager.getColdEntryIds().has(root));
	return { cwd, file, sessionManager, root, sibling, prior };
}

test("restore replays pre-compaction deltas and batches only the current branch", async (t) => {
	const { cwd, sessionManager, sibling, prior } = sessionForRestore(t);
	const coldBranch = sessionManager.getBranch();
	const individual = t.mock.method(sessionManager, "hydrateEntry");
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	assert.deepEqual(session.getActiveToolNames(), ["read"]);
	assert.equal(individual.mock.callCount(), 0);
	assert.deepEqual([...sessionManager.getColdEntryIds()], [sibling]);
	const entry = sessionManager.getBranch().find((item) => item.id === prior);
	assert.ok(entry?.type === "message" && entry.message.role === "user");
	assert.equal(entry.message.content, "previous turn");
	assert.notEqual(sessionManager.getBranch(), coldBranch);
});

test("an unreadable cold system message leaves the default loadout intact", async (t) => {
	const { cwd, file, sessionManager, root } = sessionForRestore(t);
	rmSync(file);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	assert.deepEqual(session.getActiveToolNames(), DEFAULT_TOOL_NAMES);
	assert.ok(sessionManager.getColdEntryIds().has(root));
});
