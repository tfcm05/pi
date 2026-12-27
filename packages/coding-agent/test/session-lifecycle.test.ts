import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { type AssistantMessage, contentText, createAssistantMessageEventStream, type Model } from "pi-ai";
import type { ExtensionAPI, SessionCompactFailedEvent } from "../src/core/extensions/index.ts";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { DefaultResourceLoader } from "../src/resources/resource-loader.ts";
import type { ExtensionBindings } from "../src/session/agent/agent-session.ts";
import { createAgentSession } from "../src/session/sdk.ts";
import { SettingsManager } from "../src/settings/settings-manager.ts";

const model: Model<"openai-responses"> = {
	id: "test", name: "test", provider: "test", api: "openai-responses", baseUrl: "",
	input: ["text"], reasoning: false, contextWindow: 1000, maxTokens: 100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function answer(input = 10): AssistantMessage {
	return {
		role: "assistant", model: model.id, provider: model.provider, api: model.api,
		content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: Date.now() + 1000,
		usage: { input, output: 1, totalTokens: input + 1, cacheRead: 0, cacheWrite: 0, cost: { ...model.cost, total: 0 } },
	};
}

function streamDone(text = "continued") {
	const response = createAssistantMessageEventStream();
	const message: AssistantMessage = { ...answer(), content: [{ type: "text", text }] };
	response.push({ type: "start", partial: { ...message, content: [] } });
	response.push({ type: "done", reason: "stop", message });
	return response;
}

async function setup(
	t: TestContext,
	register: (pi: ExtensionAPI, cwd: string) => void,
	bindings: ExtensionBindings | null = {},
) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-lifecycle-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: true, keepRecentTokens: 1, thresholdPercent: 80 },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true,
		extensionFactories: [(pi) => register(pi, cwd)],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(cwd);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, settingsManager, resourceLoader, sessionManager, model });
	t.after(() => session.dispose());
	if (bindings) await session.bindExtensions(bindings);
	return session;
}

function addHistory(manager: SessionManager): string {
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	manager.appendMessage(answer());
	return manager.appendMessage({ role: "user", content: "keep", timestamp: 3 });
}

test("late bash chunks and results stay out of a replacement in-memory session", async (t) => {
	const session = await setup(t, () => {});
	const manager = session.sessionManager;
	for (const replacement of ["fork", "new", "none"]) {
		const leaf = addHistory(manager);
		const release = Promise.withResolvers<void>();
		const chunks: string[] = [];
		const pending = session.executeBash("old", (chunk) => chunks.push(chunk), {
			operations: {
				async exec(_command, _cwd, { onData }) {
					onData(Buffer.from("before"));
					await release.promise;
					onData(Buffer.from("after"));
					return { exitCode: 0 };
				},
			},
		});
		session.abortBash();
		if (replacement === "fork") manager.createBranchedSession(leaf);
		if (replacement === "new") manager.newSession({ id: session.sessionId });
		session.refreshContext();
		release.resolve();
		assert.equal((await pending).cancelled, true);
		assert.equal(session.isBashRunning, false);
		const same = replacement === "none";
		assert.deepEqual(chunks, same ? ["before", "after"] : ["before"]);
		assert.equal(manager.getEntries().some((e) => e.type === "message" && e.message.role === "bashExecution"), same);
		assert.equal(session.messages.some((m) => m.role === "bashExecution"), same);
	}
});

test("disposing a bash command cannot append to a file reopened by another session", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-bash-reopen-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const sessionManager = SessionManager.create(cwd, cwd);
	addHistory(sessionManager);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager, model });
	const finish = Promise.withResolvers<{ exitCode: number }>();
	const pending = session.executeBash("old", undefined, { operations: { exec: () => finish.promise } });
	const path = sessionManager.getSessionFile()!;
	const reopened = SessionManager.open(path);
	session.dispose();
	const leaf = reopened.appendMessage({ role: "user", content: "new", timestamp: 4 });
	finish.resolve({ exitCode: 0 });
	assert.equal((await pending).cancelled, true);
	assert.equal(SessionManager.open(path).getLeafId(), leaf);
});

test("getCommands includes discovered templates, keeps ordering and returns fresh descriptions", async (t) => {
	let api: ExtensionAPI;
	const session = await setup(t, (pi, cwd) => {
		api = pi;
		const file = join(cwd, "late.md");
		writeFileSync(file, "late template");
		pi.registerCommand("early", { handler: async () => {} });
		pi.on("resources_discover", () => ({ promptPaths: [file] }));
	});
	assert.equal(session.promptTemplates[0].name, "late");
	const commands = api!.getCommands();
	assert.deepEqual(commands.map((c) => [c.source, c.name]), [["extension", "early"], ["prompt", "late"]]);
	assert.deepEqual(commands[1].sourceInfo, session.promptTemplates[0].sourceInfo);
	commands[1].description = "mutated";
	assert.equal(api!.getCommands()[1].description, "late template");
});

test("scoped models are live for existing command and replacement contexts", async (t) => {
	const session = await setup(t, () => {});
	const ctx = session.extensionRunner.createCommandContext();
	const replaced = session.createReplacedSessionContext();
	const initial = ctx.scopedModels;
	session.setScopedModels([{ model, thinkingLevel: "off" }]);
	assert.deepEqual(initial, []);
	assert.deepEqual(ctx.scopedModels, session.scopedModels);
	assert.deepEqual(replaced.scopedModels, session.scopedModels);
	assert.deepEqual(session.extensionRunner.createContext().scopedModels, session.scopedModels);
	session.setScopedModels([]);
	assert.deepEqual(replaced.scopedModels, []);
});

test("registerCommand refreshes without onError and partial rebinds retain unrelated callbacks", async (t) => {
	let api: ExtensionAPI;
	const calls: string[] = [];
	const session = await setup(t, (pi) => { api = pi; }, { refreshCommands: () => calls.push("first") });
	const command = { handler: async () => {} };
	api!.registerCommand("one", command);
	await session.bindExtensions({ onError: () => calls.push("error") });
	api!.registerCommand("two", command);
	await session.bindExtensions({ refreshCommands: () => calls.push("second") });
	api!.registerCommand("three", command);
	session.extensionRunner.emitError({ extensionPath: "test", event: "test", error: "expected" });
	assert.deepEqual(calls, ["first", "first", "second", "error"]);
});

test("a headless bind restarts discovery on reload, and invalidates old commands and contexts", async (t) => {
	const events: string[] = [];
	const apis: ExtensionAPI[] = [];
	const session = await setup(t, (pi, cwd) => {
		apis.push(pi);
		pi.on("session_start", ({ reason }) => { events.push(`start:${reason}`); });
		pi.on("resources_discover", ({ reason }) => {
			events.push(`discover:${reason}`);
			const file = join(cwd, `${reason}.md`);
			writeFileSync(file, reason);
			return { promptPaths: [file] };
		});
	});
	const old = session.createReplacedSessionContext();
	await session.reload({ beforeSessionStart: () => { events.push("ready"); } });
	assert.deepEqual(events, ["start:startup", "discover:startup", "ready", "start:reload", "discover:reload"]);
	assert.throws(() => old.scopedModels, /stale/);
	assert.throws(() => old.sendMessage({ customType: "old", content: "no", display: false }), /stale/);
	assert.throws(() => old.sendUserMessage("no"), /stale/);
	assert.throws(() => apis[0].getCommands(), /stale/);
	assert.deepEqual(apis[1].getCommands().map((c) => c.name), ["reload"]);
});

test("reload skips unbound sessions and drops late discovery results from a replaced runner", async (t) => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const starts: string[] = [];
	const session = await setup(t, (pi, cwd) => {
		pi.on("session_start", ({ reason }) => { starts.push(reason); });
		pi.on("resources_discover", async ({ reason }) => {
			const file = join(cwd, `${reason}.md`);
			writeFileSync(file, reason);
			if (reason === "startup") {
				entered.resolve();
				await release.promise;
			}
			return { promptPaths: [file] };
		});
	}, null);
	await session.reload();
	assert.deepEqual(starts, []);
	const binding = session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
	await entered.promise;
	await session.reload();
	release.resolve();
	await binding;
	assert.deepEqual(starts, ["startup", "reload"]);
	assert.deepEqual(session.promptTemplates.map((p) => p.name), ["reload"]);
});

test("turn_end commits drafts before notifying listeners and checks the resulting runnable context", async (t) => {
	const seen: string[] = [];
	const session = await setup(t, (pi) => {
		pi.on("turn_end", (event) => {
			seen.push(`${event.outcome}:${event.context.canContinue}`);
			event.context.contextMessages.length = 0;
			return { continue: true, entries: [{ type: "custom_message", customType: "note", content: "go", display: false }] };
		});
		pi.on("turn_end", (event) => { seen.push(`${event.context.contextMessages.length}:${event.context.canContinue}`); });
	});
	const message = answer();
	session.sessionManager.appendMessage(message);
	session.subscribe((event) => {
		if (event.type === "entry_appended") seen.push(`${event.entry.type}:${session.messages.at(-1)?.role}`);
	});
	assert.equal(await session._dispatchTurnEndBoundary(message, []), true);
	assert.deepEqual(seen, ["completed:false", "2:true", "custom_message:custom"]);
});

test("continuation follows edits made by append listeners, not the handler's last preview", async (t) => {
	const errors: string[] = [];
	const session = await setup(t, (pi) => {
		pi.on("turn_end", () => ({
			continue: true,
			entries: [{ type: "custom_message", customType: "note", content: "go", display: false }],
		}));
	}, { onError: (event) => errors.push(event.error) });
	const message = answer();
	session.sessionManager.appendMessage(message);
	session.subscribe((event) => {
		if (event.type === "entry_appended") session.sessionManager.appendContextEdit(event.entry.id, null);
	});
	assert.equal(await session._dispatchTurnEndBoundary(message, []), false);
	assert.match(errors[0], /without runnable model context/);
});

test("settlement rejects an empty continuation, honors queued input and resets after an abort", async (t) => {
	let cancel = false;
	const errors: string[] = [];
	const session = await setup(t, (pi) => {
		pi.on("agent_before_settle", (_event, ctx) => {
			if (cancel) ctx.abort();
			return { continue: true };
		});
	}, { onError: (event) => errors.push(event.error) });
	session.sessionManager.appendMessage(answer());
	assert.equal(await session._runBeforeSettleBoundary(), false);
	assert.match(errors[0], /without runnable model context/);
	await session.followUp("next");
	assert.equal(await session._runBeforeSettleBoundary(), true);
	cancel = true;
	assert.equal(await session._runBeforeSettleBoundary(), false);
	assert.equal(session._run.isBeforeSettle, false);
	assert.equal(errors.length, 1);
});

test("manual and automatic compaction report the newly stored entry even with identical summaries", async (t) => {
	const ids: string[] = [];
	const order: string[] = [];
	const session = await setup(t, (pi) => {
		pi.on("session_before_compact", ({ preparation, reason, customInstructions }) => {
			order.push(`before:${reason}:${customInstructions ?? "-"}`);
			return { compaction: { summary: "same", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: 42 } };
		});
		pi.on("session_compact", ({ compactionEntry, reason, fromExtension }) => {
			ids.push(compactionEntry.id);
			order.push(`saved:${reason}:${fromExtension}`);
		});
	});
	session.subscribe((event) => {
		if (event.type === "compaction_start" || event.type === "compaction_end") {
			order.push(`${event.type}:${event.reason}:${session.isCompacting}`);
		}
	});
	const manager = session.sessionManager;
	manager.appendCompaction("same", null, 1);
	const kept = addHistory(manager);
	const manual = await session.compact("focus");
	const first = manager.getLeafId();
	assert.equal(manual.firstKeptEntryId, kept);
	assert.equal(manual.tokensBefore, 42);
	assert.ok(manual.estimatedTokensAfter);
	addHistory(manager);
	assert.equal(await session._runAutoCompaction("threshold", false), false);
	assert.deepEqual(ids, [first, manager.getLeafId()]);
	assert.deepEqual(order, [
		"compaction_start:manual:true", "before:manual:focus", "saved:manual:true", "compaction_end:manual:false",
		"compaction_start:threshold:true", "before:threshold:-", "saved:threshold:true", "compaction_end:threshold:true",
	]);
	assert.equal(session.isIdle, true);
	assert.deepEqual(session.messages, manager.buildSessionProjection().messages);
});

test("manual cancellation rejects, automatic abort stops retry, and neither appends an entry", async (t) => {
	const failures: SessionCompactFailedEvent[] = [];
	const session = await setup(t, (pi) => {
		pi.on("session_before_compact", ({ reason }, ctx) => {
			if (reason === "manual") return { cancel: true };
			ctx.abort();
		});
		pi.on("session_compact_failed", (event) => { failures.push(event); });
	});
	const leaf = addHistory(session.sessionManager);
	await assert.rejects(session.compact(), /Compaction cancelled/);
	assert.equal(await session._runAutoCompaction("overflow", true), false);
	assert.equal(session.sessionManager.getLeafId(), leaf);
	assert.deepEqual(failures.map(({ reason, aborted, errorMessage, willRetry }) => [reason, aborted, errorMessage, willRetry]), [
		["manual", true, undefined, false], ["overflow", true, undefined, false],
	]);
	assert.equal(session.isIdle, true);
});

test("threshold checks ignore stale usage after edits, model changes and previous compaction", async (t) => {
	const reasons: string[] = [];
	const session = await setup(t, (pi) => {
		pi.on("session_before_compact", ({ reason }) => { reasons.push(reason); return { cancel: true }; });
	});
	const manager = session.sessionManager;
	const inputId = addHistory(manager);
	const message = answer(1200);
	manager.appendMessage(message);
	await session._checkCompaction(message);
	await session._checkCompaction({ ...message, model: "other" });
	manager.appendContextEdit(inputId, { content: "shorter" });
	await session._checkCompaction(message);
	assert.deepEqual(reasons, ["overflow", "threshold"]);
	manager.appendCompaction("cut", inputId, 100);
	await session._checkCompaction({ ...message, timestamp: 0 });
	session.setAutoCompactionEnabled(false);
	await session._checkCompaction(message);
	assert.equal(reasons.length, 2);
});

test("compaction checks invalidate the edit flag on branch changes and compaction", async (t) => {
	const reasons: string[] = [];
	const session = await setup(t, (pi) => {
		pi.on("session_before_compact", ({ reason }) => {
			reasons.push(reason);
			return { cancel: true };
		});
	});
	const manager = session.sessionManager;
	const inputId = addHistory(manager);
	const message = answer(850);
	const responseId = manager.appendMessage(message);
	await session._checkCompaction(message);
	const editId = manager.appendContextEdit(inputId, null);
	await session._checkCompaction(message);
	manager.appendCustomEntry("note");
	await session._checkCompaction(message);
	assert.deepEqual(reasons, ["threshold"]);
	manager.branch(responseId);
	await session._checkCompaction(message);
	manager.branch(editId);
	await session._checkCompaction(message);
	assert.deepEqual(reasons, ["threshold", "threshold"]);
	manager.appendCompaction("new", null, 1);
	addHistory(manager);
	const next = answer(850);
	manager.appendMessage(next);
	await session._checkCompaction(next);
	assert.equal(reasons.length, 3);
});

test("auto-compaction is silent without a cut and continues for input queued during the offline compiler", async (t) => {
	const events: string[] = [];
	const session = await setup(t, (pi) => {
		pi.on("session_compact", ({ fromExtension }) => { events.push(`saved:${fromExtension}`); });
	});
	session.subscribe((event) => {
		if (event.type === "compaction_start" || event.type === "compaction_end") events.push(event.type);
		if (event.type === "compaction_start") session.agent.followUp({ role: "user", content: "next", timestamp: 5 });
	});
	assert.equal(await session._runAutoCompaction("threshold", false), false);
	assert.deepEqual(events, []);
	addHistory(session.sessionManager);
	assert.equal(await session._runAutoCompaction("threshold", false), true);
	assert.deepEqual(events, ["compaction_start", "saved:false", "compaction_end"]);
	await assert.rejects(session.compact(), /Already compacted/);
	assert.equal(session.isIdle, true);
});

test("a failed manual compaction cannot release a second operation started by its failure handler", async (t) => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let next: Promise<unknown> | undefined;
	const session = await setup(t, (pi) => {
		pi.on("session_compact_failed", async () => {
			if (next) return;
			addHistory(session.sessionManager);
			next = session.compact();
			await entered.promise;
		});
		pi.on("session_before_compact", async () => {
			entered.resolve();
			await release.promise;
		});
	});
	await assert.rejects(session.compact(), /Nothing to compact/);
	assert.equal(session.isCompacting, true);
	const idle = session.waitForIdle();
	release.resolve();
	await next;
	await idle;
	assert.equal(session.isIdle, true);
});

test("truncated responses are omitted for a single compact-and-retry attempt", async (t) => {
	const failures: SessionCompactFailedEvent[] = [];
	const session = await setup(t, (pi) => {
		pi.on("session_compact_failed", (event) => { failures.push(event); });
	});
	const manager = session.sessionManager;
	addHistory(manager);
	const truncated: AssistantMessage = { ...answer(), stopReason: "length" };
	const id = manager.appendMessage(truncated);
	session.refreshContext();
	assert.equal(await session._checkCompaction(truncated), true);
	assert.equal(session._run.failedResponse, truncated);
	assert.ok(!session.messages.includes(truncated));
	assert.ok(manager.getBranch().some((e) => e.type === "context_edit" && e.targetId === id && e.replacement === null));
	const again: AssistantMessage = { ...answer(), stopReason: "length" };
	const secondId = manager.appendMessage(again);
	assert.equal(await session._checkCompaction(again), false);
	assert.equal(manager.getLeafId(), secondId);
	assert.match(failures[0].errorMessage!, /Truncated response recovery failed/);
});

test("context usage follows the model window, edits, branch position and compacted tail", async (t) => {
	const session = await setup(t, () => {});
	const manager = session.sessionManager;
	const ctx = session.extensionRunner.createContext();
	const user = manager.appendMessage({ role: "user", content: "1234567", timestamp: 1 });
	const reply = manager.appendMessage(answer(499));
	const snapshot = ctx.getContextUsage()!;
	assert.deepEqual(snapshot, { tokens: 500, contextWindow: 1000, percent: 50 });
	snapshot.tokens = -1;
	session.agent.state.model = { ...model, contextWindow: 2000 };
	assert.deepEqual(ctx.getContextUsage(), { tokens: 500, contextWindow: 2000, percent: 25 });
	manager.appendMessage({ role: "user", content: "1234567", timestamp: 2 });
	assert.equal(session.getContextUsage()?.tokens, 502);
	manager.appendContextEdit(user, null);
	assert.equal(session.getContextUsage()?.tokens, 4);
	manager.branch(reply);
	assert.equal(session.getContextUsage()?.tokens, 500);
	manager.appendCompaction("cut", reply, 500);
	const unknown = { tokens: null, contextWindow: 2000, percent: null };
	assert.deepEqual(ctx.getContextUsage(), unknown);
	manager.appendMessage({ ...answer(), stopReason: "error" });
	manager.appendMessage({ ...answer(), stopReason: "aborted" });
	manager.appendMessage({ ...answer(0), usage: { ...answer(0).usage, output: 0, totalTokens: 0 } });
	assert.deepEqual(ctx.getContextUsage(), unknown);
	const next = manager.appendMessage(answer(899));
	manager.appendCustomEntry("metadata");
	assert.equal(ctx.getContextUsage()?.tokens, 900);
	manager.appendContextEdit(next, { content: "edited" });
	const edited = ctx.getContextUsage()?.tokens;
	assert.ok(edited && edited < 900);
	manager.appendContextEdit(next, null);
	assert.deepEqual(ctx.getContextUsage(), unknown);
	manager.branch(next);
	assert.equal(ctx.getContextUsage()?.tokens, 900);
	manager.appendCompaction("again", user, 900);
	assert.deepEqual(ctx.getContextUsage(), unknown);
});

test("streaming tails do not replace the cached finalized estimate", async (t) => {
	const session = await setup(t, () => {});
	const manager = session.sessionManager;
	manager.appendMessage(answer(99));
	assert.equal(session.getContextUsage()?.tokens, 100);
	const { messages } = manager.buildSessionProjection();
	messages.push({ role: "user", content: "1234567", timestamp: 2 });
	assert.equal(session.getContextUsage()?.tokens, 102);
	messages.pop();
	assert.equal(session.getContextUsage()?.tokens, 100);
	manager.appendMessage({ role: "user", content: "x", timestamp: 3 });
	assert.equal(session.getContextUsage()?.tokens, 101);
});

test("session stats count all branches and every usage source, returning independent snapshots", async (t) => {
	const session = await setup(t, () => {});
	const manager = session.sessionManager;
	manager.resetLeaf();
	const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
	const usage = { ...answer(2).usage, cacheRead: 3, cacheWrite: 4, cost: { ...model.cost, total: 0.25 } };
	const tool = { type: "toolCall" as const, id: "t", name: "read", arguments: {} };
	manager.appendMessage({ ...answer(), content: [tool, { ...tool, id: "t2" }], usage });
	const before = session.getSessionStats();
	manager.appendMessage({ role: "toolResult", toolCallId: "t", toolName: "read", content: [], isError: false, timestamp: 2, usage });
	manager.branchWithSummary(root, "branch", undefined, true, usage);
	manager.appendUsage("extra", "test", "test", usage);
	manager.appendCustomMessageEntry("note", "custom", true);
	manager.appendMessage({ role: "system", content: "sys", timestamp: 3 });
	manager.appendCompaction("cut", null, 42, undefined, true, usage);
	assert.equal(before.totalMessages, 2);
	assert.equal(before.tokens.total, 10);
	const stats = session.getSessionStats();
	assert.deepEqual(stats, {
		sessionFile: undefined, sessionId: session.sessionId,
		userMessages: 1, assistantMessages: 1, toolCalls: 2, toolResults: 1, totalMessages: 4,
		tokens: { input: 10, output: 5, cacheRead: 15, cacheWrite: 20, total: 50 }, cost: 1.25,
		contextUsage: { tokens: null, contextWindow: 1000, percent: null },
	});
	stats.tokens.input = -1;
	stats.toolCalls = -1;
	manager.branch(root);
	manager.appendMessage({ ...answer(), content: [tool], usage });
	assert.equal(session.getSessionStats().toolCalls, 3);
	assert.equal(session.getSessionStats().tokens.input, 12);
	manager.newSession();
	assert.equal(session.getSessionStats().totalMessages, 0);
});

test("a compacted session counts cold tool calls without loading users or tool output", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-cold-stats-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const source = SessionManager.create(cwd, cwd);
	const user = source.appendMessage({ role: "user", content: "older", timestamp: 1 });
	const call = source.appendMessage({ ...answer(), content: [{ type: "toolCall", id: "t", name: "read", arguments: {} }] });
	const output = source.appendMessage({ role: "toolResult", toolCallId: "t", toolName: "read", content: [], isError: false, timestamp: 2 });
	source.appendCompaction("cut", null, 10);
	source.flushSessionIndex();
	for (const manager of [source, SessionManager.open(source.getSessionFile()!)]) {
		const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager: manager, tools: [], model });
		t.after(() => session.dispose());
		assert.ok(manager.getColdEntryIds().has(call));
		manager.getSessionFooterUsageStats();
		assert.ok(manager.getColdEntryIds().has(call));
		assert.equal(session.getSessionStats().toolCalls, 1);
		assert.ok(manager.getColdEntryIds().has(user));
		assert.ok(manager.getColdEntryIds().has(output));
		manager.hydrateAll();
		assert.equal(session.getSessionStats().toolCalls, 1);
	}
});

test("last assistant text skips only empty aborted replies and joins text blocks without separators", async (t) => {
	const session = await setup(t, () => {});
	const manager = session.sessionManager;
	manager.appendMessage({ ...answer(), content: [
		{ type: "text", text: " first" }, { type: "thinking", thinking: "omit" }, { type: "text", text: "second " },
	] });
	manager.appendMessage({ ...answer(), stopReason: "aborted", content: [] });
	manager.appendMessage({ role: "user", content: "later", timestamp: 2 });
	session.refreshContext();
	assert.equal(session.getLastAssistantText(), "firstsecond");
	manager.appendMessage({ ...answer(), stopReason: "aborted" });
	session.refreshContext();
	assert.equal(session.getLastAssistantText(), "done");
	manager.appendMessage({ ...answer(), content: [] });
	session.refreshContext();
	assert.equal(session.getLastAssistantText(), undefined);
});

test("aborting an awaited tree hook discards its late summary and label without moving the leaf", async (t) => {
	const entered = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<void>();
	let moved = false;
	const session = await setup(t, (pi) => {
		pi.on("session_before_tree", async ({ signal }) => {
			entered.resolve(signal);
			await release.promise;
			return { summary: { summary: "late" }, label: "late" };
		});
		pi.on("session_tree", () => { moved = true; });
	});
	const manager = session.sessionManager;
	const target = manager.appendMessage(answer());
	const leaf = addHistory(manager);
	const count = manager.getEntryCount();
	const pending = session.navigateTree(target, { summarize: true });
	const signal = await entered.promise;
	await assert.rejects(session.navigateTree(target), /current compaction/);
	const idle = session.waitForIdle();
	session.abortBranchSummary();
	release.resolve();
	assert.equal(signal.aborted, true);
	assert.deepEqual(await pending, { cancelled: true, aborted: true });
	await idle;
	assert.equal(manager.getLeafId(), leaf);
	assert.equal(manager.getEntryCount(), count);
	assert.equal(moved, false);
	assert.equal(session.isIdle, true);
});

test("tree hooks see the old suffix and installed context; labels follow summaries or the selected entry", async (t) => {
	const events: unknown[] = [];
	const session = await setup(t, (pi) => {
		pi.on("session_before_tree", ({ preparation }) => {
			const { commonAncestorId, entriesToSummarize, customInstructions, replaceInstructions } = preparation;
			events.push([commonAncestorId, entriesToSummarize.map((e) => e.id), customInstructions, replaceInstructions]);
			return { summary: { summary: "from hook", details: { ok: true }, usage: answer().usage }, label: "hook" };
		});
		pi.on("session_tree", ({ newLeafId, oldLeafId, summaryEntry, fromExtension }) => {
			events.push([oldLeafId, newLeafId, summaryEntry?.id, fromExtension, session.isCompacting, session.messages.at(-1)?.role]);
		});
	});
	const manager = session.sessionManager;
	const root = manager.appendMessage(answer());
	const target = manager.appendCustomMessageEntry("input", "edit me", true);
	manager.branch(root);
	const other = manager.appendMessage({ role: "user", content: "other", timestamp: 1 });
	const leaf = manager.appendMessage(answer());
	const result = await session.navigateTree(target, { summarize: true, customInstructions: "focus", replaceInstructions: true, label: "default" });
	assert.equal(result.editorText, "edit me");
	const summary = result.summaryEntry!;
	assert.equal(summary.parentId, root);
	assert.equal(summary.fromId, leaf);
	assert.deepEqual(summary.details, { ok: true });
	assert.deepEqual(summary.usage, answer().usage);
	assert.equal(manager.getLabel(summary.id), "hook");
	assert.deepEqual(events, [
		[root, [other, leaf], "focus", true], [leaf, manager.getLeafId(), summary.id, true, false, "branchSummary"],
	]);
	const next = await session.navigateTree(other);
	assert.equal(next.editorText, "other");
	assert.equal(next.summaryEntry, undefined);
	assert.equal(manager.getLabel(other), "hook");
});

test("tree navigation started by session_tree owns the new cancellation controller", async (t) => {
	const release = Promise.withResolvers<void>();
	let second: Promise<{ cancelled: boolean }> | undefined;
	let target: string;
	const session = await setup(t, (pi) => {
		pi.on("session_before_tree", async ({ preparation }) => {
			if (preparation.targetId !== target) return;
			await release.promise;
			return { cancel: true };
		});
		pi.on("session_tree", () => { second = session.navigateTree(target); });
	});
	const first = session.sessionManager.appendMessage(answer());
	target = session.sessionManager.appendMessage(answer());
	await session.navigateTree(first);
	assert.ok(second);
	assert.equal(session.isCompacting, true);
	release.resolve();
	assert.deepEqual(await second, { cancelled: true });
	assert.equal(session.isIdle, true);
});

test("default branch briefs keep global references and attach to the root for an empty user message", async (t) => {
	const events: unknown[] = [];
	const session = await setup(t, (pi) => {
		pi.on("session_tree", ({ summaryEntry, fromExtension }) => { events.push([summaryEntry?.id, fromExtension]); });
	});
	const manager = session.sessionManager;
	manager.resetLeaf();
	const root = manager.appendMessage({ role: "user", content: [], timestamp: 1 });
	const request = manager.appendMessage({ role: "user", content: "Please review file.ts", timestamp: 2 });
	const leaf = manager.appendMessage(answer());
	const position = manager.getEntries().findIndex((entry) => entry.id === request);
	const result = await session.navigateTree(root, { summarize: true, label: "saved" });
	assert.equal(result.editorText, "");
	const summary = result.summaryEntry!;
	assert.equal(summary.parentId, null);
	assert.equal(summary.fromId, leaf);
	assert.ok(summary.summary.includes(`#${position}`), summary.summary);
	assert.equal(manager.getLabel(summary.id), "saved");
	assert.deepEqual(events, [[summary.id, false]]);
});


test("continue resends the interrupted request without adding a user message", async (t) => {
	const session = await setup(t, () => {});
	session._modelRuntime.hasConfiguredAuth = () => true;
	const manager = session.sessionManager;
	manager.appendMessage({ role: "user", content: "keep going", timestamp: 1 });
	const abortedId = manager.appendMessage({ ...answer(), content: [{ type: "text", text: "half" }], stopReason: "aborted" });
	session._refreshFinalizedContext();
	const seenRoles: string[][] = [];
	let abortedSeen = false;
	session.agent.streamFunction = (_agentModel, context) => {
		seenRoles.push(context.messages.map((message) => message.role));
		abortedSeen = context.messages.some((message) => message.role === "assistant" && message.stopReason === "aborted");
		return streamDone();
	};

	assert.equal(await session._continueInterrupted(), true);
	assert.equal(seenRoles.length, 1);
	assert.deepEqual(seenRoles[0].filter((role) => role !== "system"), ["user"]);
	assert.equal(abortedSeen, false);
	const edits = manager.getEntries().filter((entry) => entry.type === "context_edit");
	assert.equal(edits.length, 1);
	assert.equal(edits[0].targetId, abortedId);
	assert.equal(edits[0].replacement, null);
	assert.ok(manager.getEntry(abortedId));
	const projected = manager.buildSessionProjection().messages;
	const users = projected.filter((message) => message.role === "user");
	assert.equal(users.length, 1);
	assert.equal(contentText(users[0].content), "keep going");
	assert.equal(projected.some((message) => message.role === "assistant" && message.stopReason === "aborted"), false);
	const final = projected.filter((message) => message.role === "assistant").at(-1);
	assert.ok(final && final.role === "assistant");
	assert.equal(final.stopReason, "stop");
	assert.equal(contentText(final.content), "continued");
});

test("continue does nothing after a completed turn", async (t) => {
	const session = await setup(t, () => {});
	session._modelRuntime.hasConfiguredAuth = () => true;
	const manager = session.sessionManager;
	manager.appendMessage({ role: "user", content: "done", timestamp: 1 });
	manager.appendMessage(answer());
	session._refreshFinalizedContext();
	let requests = 0;
	session.agent.streamFunction = () => {
		requests++;
		return streamDone();
	};

	assert.equal(await session._continueInterrupted(), false);
	assert.equal(requests, 0);
	assert.equal(manager.getEntries().some((entry) => entry.type === "context_edit"), false);
});

test("continue omits a failed response and resends the request", async (t) => {
	const session = await setup(t, () => {});
	session._modelRuntime.hasConfiguredAuth = () => true;
	const manager = session.sessionManager;
	manager.appendMessage({ role: "user", content: "retry me", timestamp: 1 });
	const errorId = manager.appendMessage({ ...answer(), content: [], stopReason: "error", errorMessage: "boom" });
	session._refreshFinalizedContext();
	let requests = 0;
	session.agent.streamFunction = () => {
		requests++;
		return streamDone();
	};

	assert.equal(await session._continueInterrupted(), true);
	assert.equal(requests, 1);
	const edits = manager.getEntries().filter((entry) => entry.type === "context_edit");
	assert.equal(edits.length, 1);
	assert.equal(edits[0].targetId, errorId);
	assert.equal(edits[0].replacement, null);
	const projected = manager.buildSessionProjection().messages;
	assert.equal(projected.some((message) => message.role === "assistant" && message.stopReason === "error"), false);
});
