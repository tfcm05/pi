import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Type } from "typebox";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { DefaultResourceLoader } from "../src/resources/resource-loader.ts";
import { collectEntriesForBranchSummary } from "../src/session/compaction/branch-summarization.ts";
import { createAgentSession } from "../src/session/sdk.ts";
import { DEFAULT_TOOL_NAMES, SettingsManager } from "../src/settings/settings-manager.ts";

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
	return { cwd, file, sessionManager, root, sibling, prior, kept };
}

test("restore batches only current-branch system messages until the SDK reads history", async (t) => {
	const { cwd, sessionManager, sibling, prior } = sessionForRestore(t);
	const coldBranch = sessionManager.getBranch();
	const projection = sessionManager.buildSessionProjection();
	const individual = t.mock.method(sessionManager, "hydrateEntry");
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	assert.deepEqual(session.getActiveToolNames(), ["read"]);
	assert.equal(individual.mock.callCount(), 0);
	assert.deepEqual([...sessionManager.getColdEntryIds()], [sibling, prior]);
	assert.equal(sessionManager.buildSessionProjection(), projection);
	const entry = sessionManager.getBranch().find((item) => item.id === prior);
	assert.ok(entry?.type === "message" && entry.message.role === "user");
	assert.equal(entry.message.content, "previous turn");
	assert.notEqual(sessionManager.getBranch(), coldBranch);
	assert.equal(sessionManager.buildSessionProjection(), projection);
	const summary = projection.messages.find((message) => message.role === "compactionSummary")!;
	assert.equal(sessionManager.getEntryIdByMessage(summary), sessionManager.getLeafId());
	assert.deepEqual([...sessionManager.getColdEntryIds()], [sibling]);
	assert.equal(individual.mock.callCount(), 0);
});

test("extension history reads preserve manager identity, file order and the restored branch after appends", async (t) => {
	const { cwd, sessionManager, sibling, prior } = sessionForRestore(t);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	const ctx = session.extensionRunner.createContext();
	assert.equal(ctx.sessionManager, sessionManager);
	assert.equal(ctx.sessionManager.getLeafId(), sessionManager.getLeafId());
	const tail = sessionManager.appendCustomEntry("test", { value: 1 });
	session.getSessionStats();
	assert.ok(sessionManager.getColdEntryIds().has(prior));
	const live = ctx.sessionManager.buildSessionProjection();
	const all = ctx.sessionManager.getEntries();
	assert.equal(ctx.sessionManager.buildSessionProjection(), live);
	const entry = all[all.findIndex((e) => e.id === sibling) + 1];
	assert.ok(entry.id === prior && entry.type === "message" && entry.message.role === "user");
	assert.equal(entry.message.content, "previous turn");
	assert.deepEqual([...sessionManager.getColdEntryIds()], [sibling]);
	const path = ctx.sessionManager.getBranch();
	assert.equal(path, sessionManager.getBranch());
	assert.equal(path.find((e) => e.id === prior), entry);
	assert.equal(path.at(-1)?.id, tail);
	all.length = 0;
	sessionManager.appendCustomEntry("later");
	assert.equal(path.at(-1)?.id, tail);
	assert.equal(ctx.sessionManager.getEntries().length, path.length + 2);
});

test("a path or child lookup loads only the requested part of restored history", async (t) => {
	const { cwd, sessionManager: source, root, prior, sibling } = sessionForRestore(t);
	const hidden = source.appendCustomMessageEntry("hidden", "details", false, { restored: true });
	source.appendCompaction("again", null, 100);
	source.flushSessionIndex();
	for (const children of [false, true]) {
		const manager = SessionManager.open(source.getSessionFile()!);
		const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager: manager });
		t.after(() => session.dispose());
		assert.ok(manager.getColdEntryIds().has(prior));
		const entries = children ? manager.getChildren(root) : manager.getBranch(prior);
		const entry = entries.find((e) => e.id === prior);
		assert.ok(entry?.type === "message" && entry.message.role === "user");
		assert.equal(entry.message.content, "previous turn");
		assert.ok(manager.getColdEntryIds().has(hidden));
		assert.ok(manager.getColdEntryIds().has(sibling));
		const custom = session.extensionRunner.createContext().sessionManager.getBranch().find((e) => e.id === hidden);
		assert.ok(custom?.type === "custom_message");
		assert.deepEqual(custom.details, { restored: true });
		assert.deepEqual([...manager.getColdEntryIds()], [sibling]);
	}
});

test("navigation keeps an abandoned restored branch lazy but available to file-order history", async (t) => {
	const { cwd, sessionManager, root, prior, sibling } = sessionForRestore(t);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	await session.navigateTree(root);
	assert.deepEqual(session.getActiveToolNames(), ["read", "bash"]);
	assert.equal(sessionManager.getBranch().at(-1)?.id, root);
	assert.ok(sessionManager.getColdEntryIds().has(prior));
	const entry = sessionManager.getEntries().find((e) => e.id === prior);
	assert.ok(entry?.type === "message" && entry.message.role === "user");
	assert.equal(entry.message.content, "previous turn");
	assert.deepEqual([...sessionManager.getColdEntryIds()], [sibling]);
});

async function restoreWithToolCall(t: TestContext) {
	const { cwd, sessionManager: source, root, prior, sibling } = sessionForRestore(t);
	const index = source.getEntryCount();
	source.appendMessage({
		role: "assistant", api: "openai-responses", provider: "test", model: "test", timestamp: 6, stopReason: "toolUse",
		content: [{ type: "toolCall", name: "read", id: "call", arguments: { path: "sample" } }],
		usage: {
			input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	source.appendCustomEntry("between");
	const resultId = source.appendMessage({
		role: "toolResult", toolCallId: "call", toolName: "read", timestamp: 7, isError: false,
		content: [{ type: "text", text: "paired body" }],
	});
	source.appendCompaction("cut", null, 200);
	source.flushSessionIndex();
	const sessionManager = SessionManager.open(source.getSessionFile()!);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	const tool = session.getToolDefinition("recall")!;
	const ctx = session.extensionRunner.createToolContext("recall", undefined);
	return { session, sessionManager, tool, ctx, root, prior, sibling, index, resultId };
}

test("recall batches non-adjacent tool results without reading the rest of restored history", async (t) => {
	const { sessionManager, tool, ctx, index, prior, sibling } = await restoreWithToolCall(t);
	const individual = t.mock.method(sessionManager, "hydrateEntry");
	const result = await tool.execute("expand", { expand: [index] }, undefined, undefined, ctx);
	assert.match(JSON.stringify(result.content), /paired body/);
	assert.equal(individual.mock.callCount(), 0);
	assert.ok(sessionManager.getColdEntryIds().has(prior));
	assert.ok(sessionManager.getColdEntryIds().has(sibling));
	const offPath = await tool.execute("search", { query: "other branch" }, undefined, undefined, ctx);
	assert.match(JSON.stringify(offPath.content), /Nothing on this conversation path/);
});

test("recall keeps file references from the restored branch after navigation, without reading results", async (t) => {
	const { session, sessionManager, tool, ctx, root, index, prior, resultId } = await restoreWithToolCall(t);
	await session.navigateTree(root);
	const files = await tool.execute("files", { mode: "touched" }, undefined, undefined, ctx);
	assert.match(JSON.stringify(files.content), new RegExp(`sample.*#${index} `));
	assert.ok(sessionManager.getColdEntryIds().has(prior));
	assert.ok(sessionManager.getColdEntryIds().has(resultId));
});

test("a later cut preserves the metadata of stripped history without keeping its bodies", async (t) => {
	const { cwd, sessionManager, sibling, prior, kept } = sessionForRestore(t);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	const individual = t.mock.method(sessionManager, "hydrateEntry");
	sessionManager.appendCompaction("another cut", null, 100);
	const entries = sessionManager.getBranch();
	const entry = entries.find((e) => e.id === prior);
	assert.ok(entry?.type === "message" && entry.message.role === "user");
	assert.deepEqual(entry.message, { role: "user", content: [], timestamp: 3 });
	assert.equal(sessionManager.getEntries().find((e) => e.id === prior), entry);
	assert.equal(individual.mock.callCount(), 0);
	assert.ok(sessionManager.getColdEntryIds().has(prior));
	assert.ok(sessionManager.getColdEntryIds().has(kept));
	assert.ok(sessionManager.getColdEntryIds().has(sibling));
	const full = sessionManager.getEntry(prior);
	assert.ok(full?.type === "message" && full.message.role === "user");
	assert.equal(full.message.content, "previous turn");
	assert.deepEqual(entry.message.content, []);
});

test("restoring another branch after a cut promotes history back to full entries", async (t) => {
	const { cwd, sessionManager, prior, kept, sibling } = sessionForRestore(t);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	const leaf = sessionManager.getLeafId()!;
	sessionManager.appendCompaction("again", null, 100);
	await session.navigateTree(leaf);
	assert.ok(sessionManager.getColdEntryIds().has(prior));
	const entry = sessionManager.getEntries().find((e) => e.id === prior);
	assert.ok(entry?.type === "message" && entry.message.role === "user");
	assert.equal(entry.message.content, "previous turn");
	assert.ok(!sessionManager.getColdEntryIds().has(kept));
	assert.ok(sessionManager.getColdEntryIds().has(sibling));
});

test("an empty loadout, no transcript loadout and explicit tools stay distinct", async (t) => {
	const { cwd } = sessionForRestore(t);
	for (const empty of [false, true]) {
		const manager = SessionManager.create(cwd, cwd);
		if (empty) manager.appendMessage({ role: "system", content: "prompt", timestamp: 1 });
		const old = manager.appendMessage({ role: "user", content: "old", timestamp: 2 });
		manager.appendCompaction("summary", null, 100);
		const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager: manager });
		t.after(() => session.dispose());
		assert.deepEqual(session.getActiveToolNames(), empty ? [] : DEFAULT_TOOL_NAMES);
		assert.ok(manager.getColdEntryIds().has(old));
		manager.appendCompaction("new cut", null, 100);
		manager.getEntries();
		assert.ok(manager.getColdEntryIds().has(old), "a new cut releases the earlier working set");
	}
	const { sessionManager, root, prior } = sessionForRestore(t);
	const { session } = await createAgentSession({ agentDir: cwd, sessionManager, tools: ["bash"] });
	t.after(() => session.dispose());
	assert.deepEqual(session.getActiveToolNames(), ["bash"]);
	sessionManager.getBranch();
	assert.ok(sessionManager.getColdEntryIds().has(root));
	assert.ok(sessionManager.getColdEntryIds().has(prior));
});

test("a before-compact handler gets complete restored history, not the structural view", async (t) => {
	const { cwd, sessionManager, prior, sibling } = sessionForRestore(t);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, keepRecentTokens: 1 } });
	let text: unknown;
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true,
		extensionFactories: [(pi) => {
			pi.on("session_before_compact", ({ branchEntries }) => {
				const entry = branchEntries.find((e) => e.id === prior);
				if (entry?.type === "message" && entry.message.role === "user") text = entry.message.content;
				return { cancel: true };
			});
		}],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager, settingsManager, resourceLoader });
	t.after(() => session.dispose());
	await session.bindExtensions({});
	sessionManager.appendMessage({ role: "user", content: "tail", timestamp: 10 });
	assert.ok(sessionManager.getColdEntryIds().has(prior));
	await assert.rejects(session.compact(), /Compaction cancelled/);
	assert.equal(text, "previous turn");
	assert.deepEqual([...sessionManager.getColdEntryIds()], [sibling]);
});

test("an unreadable cold system message leaves the default loadout intact", async (t) => {
	const { cwd, file, sessionManager, root } = sessionForRestore(t);
	rmSync(file);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	assert.deepEqual(session.getActiveToolNames(), DEFAULT_TOOL_NAMES);
	assert.ok(sessionManager.getColdEntryIds().has(root));
});

test("boundary previews isolate arrays and edits without loading sibling branches", async (t) => {
	const { cwd, sessionManager, prior, sibling, kept } = sessionForRestore(t);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	sessionManager.appendContextEdit(kept, { content: "edited" });
	const live = sessionManager.buildSessionProjection();
	const first = session._buildBoundaryContext([], "turn_end");
	assert.deepEqual(first.contextMessages, live.messages);
	assert.notEqual(first.contextMessages.at(-1), live.messages.at(-1));
	first.contextEntries[0].messages.length = 0;
	first.contextMessages.length = 0;
	const second = session._buildBoundaryContext([], "agent_before_settle");
	assert.deepEqual(second.contextMessages, live.messages);
	assert.deepEqual(second.contextEntries, live.entries);
	assert.ok(second.contextEntries[0].messages.length);
	assert.ok(sessionManager.getColdEntryIds().has(sibling));
	const count = sessionManager.getEntryCount();
	const draft = session._buildBoundaryContext([{ type: "context_edit", targetId: kept, replacement: null }], "turn_end");
	assert.equal(draft.contextMessages.length, live.messages.length - 1);
	assert.equal(sessionManager.getEntryCount(), count);
	assert.ok(sessionManager.getColdEntryIds().has(sibling));
	assert.ok(sessionManager.getColdEntryIds().has(prior));
	// An untyped handler's invalid result must still reach the normal draft validation path.
	assert.throws(() => Reflect.apply(session._buildBoundaryContext, session, [{}, "turn_end"]), TypeError);
});

test("ordinary boundary drafts keep earlier bodies cold until a draft moves the cut", async (t) => {
	const { cwd, sessionManager, sibling, prior, kept } = sessionForRestore(t);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager, tools: [] });
	t.after(() => session.dispose());
	assert.ok(sessionManager.getColdEntryIds().has(prior));
	const preview = session._buildBoundaryContext([
		{ type: "context_edit", targetId: kept, replacement: null },
		{ type: "custom_message", customType: "note", content: "more", display: false },
	], "turn_end");
	assert.equal(preview.contextMessages.at(-1)?.role, "custom");
	assert.ok(sessionManager.getColdEntryIds().has(prior));
	const expanded = session._buildBoundaryContext([
		{ type: "compaction", firstKeptEntryId: prior, summary: "earlier" },
	], "turn_end");
	assert.ok(expanded.contextMessages.some((m) => m.role === "user" && m.content === "previous turn"));
	assert.ok(sessionManager.getColdEntryIds().has(sibling));
});

test("fork choices read only user bodies in file order, including abandoned branches", async (t) => {
	const { cwd, sessionManager, sibling, prior, kept, root } = sessionForRestore(t);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager, tools: [] });
	t.after(() => session.dispose());
	sessionManager.appendMessage({ role: "user", content: [], timestamp: 6 });
	const individual = t.mock.method(sessionManager, "hydrateEntry");
	assert.deepEqual(session.getUserMessagesForForking(), [
		{ entryId: sibling, text: "other branch" }, { entryId: prior, text: "previous turn" }, { entryId: kept, text: "kept" },
	]);
	assert.equal(individual.mock.callCount(), 0);
	assert.ok(sessionManager.getColdEntryIds().has(root));
});

test("branch summary reads the abandoned suffix in a batch without hydrating shared or target rows", (t) => {
	const { sessionManager: manager, sibling, prior, root } = sessionForRestore(t);
	const leaf = manager.getLeafId()!;
	const coldPath = manager.getBranch();
	const individual = t.mock.method(manager, "hydrateEntry");
	const { entries, commonAncestorId } = collectEntriesForBranchSummary(manager, leaf, sibling);
	assert.equal(commonAncestorId, root);
	assert.deepEqual(entries.map((e) => e.id), coldPath.slice(2).map((e) => e.id));
	assert.equal(entries[0].id, prior);
	assert.ok(entries[0].type === "message" && entries[0].message.role === "user");
	assert.equal(entries[0].message.content, "previous turn");
	assert.equal(individual.mock.callCount(), 0);
	assert.ok(manager.getColdEntryIds().has(root));
	assert.ok(manager.getColdEntryIds().has(sibling));
	assert.deepEqual(collectEntriesForBranchSummary(manager, prior, leaf), { entries: [], commonAncestorId: prior });
	assert.deepEqual(collectEntriesForBranchSummary(manager, null, leaf), { entries: [], commonAncestorId: null });
});

test("plain navigation skips the abandoned branch when nobody consumes a summary", async (t) => {
	const { cwd, sessionManager, root, prior } = sessionForRestore(t);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager, tools: [] });
	t.after(() => session.dispose());
	const result = await session.navigateTree(root);
	assert.equal(result.cancelled, false);
	assert.equal(sessionManager.getLeafId(), root);
	assert.ok(sessionManager.getColdEntryIds().has(prior));
});
