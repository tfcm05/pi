import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { UserMessage } from "pi-ai";
import type { ExtensionError, ExtensionFactory } from "../src/core/extensions/contract/types.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/host/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/host/runner.ts";
import { ModelRegistry } from "../src/models/catalog/model-registry.ts";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { createEventBus } from "../src/utils/event-bus.ts";

const scratch = mkdtempSync(join(tmpdir(), "pi-emit-context-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

async function runnerFor(...factories: ExtensionFactory[]): Promise<ExtensionRunner> {
	const runtime = createExtensionRuntime();
	const bus = createEventBus();
	const extensions = [];
	for (const factory of factories) {
		extensions.push(await loadExtensionFromFactory(factory, scratch, bus, runtime, `ext-${extensions.length}`));
	}
	return new ExtensionRunner(
		extensions,
		runtime,
		scratch,
		SessionManager.inMemory(scratch),
		new ModelRegistry(runtime as never),
	);
}

test("emitContext returns the input array when no context handler is subscribed", async () => {
	const runner = await runnerFor();
	const original = user("hi");
	const messages = [original];
	const result = await runner.emitContext(messages);
	assert.equal(result, messages);
	assert.equal(result[0], original);
	assert.equal(original.content, "hi");
});

test("emitContext clones before a context handler edits messages in place", async () => {
	const runner = await runnerFor((api) => {
		api.on("context", (event) => {
			const message = event.messages[0];
			if (message?.role === "user") message.content = "changed";
		});
	});
	const original = user("hi");
	const messages = [original];
	const result = await runner.emitContext(messages);
	assert.notEqual(result, messages);
	assert.equal(messages[0], original);
	assert.equal(original.content, "hi");
	assert.notEqual(result[0], original);
	const changed = result[0];
	if (!changed || changed.role !== "user") {
		assert.fail("expected the cloned user message");
	}
	assert.equal(changed.content, "changed");
});

test("dispatch snapshots all extensions and creates one fresh context only for subscribed events", async (t) => {
	const contexts: object[] = [];
	let remove = () => {};
	const runner = await runnerFor(
		(api) => {
			api.on("agent_start", (_event, ctx) => {
				contexts.push(ctx);
				remove();
			});
		},
		(api) => {
			remove = api.on("agent_start", (_event, ctx) => {
				contexts.push(ctx);
			});
		},
	);
	const create = t.mock.method(runner, "createContext");
	await runner.emit({ type: "message_start", message: user("hi") });
	await runner.emitMessageEnd({ type: "message_end", message: user("hi") });
	assert.deepEqual(await runner.emitInput("hi", undefined, "rpc"), { action: "continue" });
	const payload = {};
	assert.equal(await runner.emitBeforeProviderRequest(payload), payload);
	assert.equal(await runner.emitBeforeProviderHeaders(payload), payload);
	const call = { toolCallId: "id", toolName: "demo", input: {} };
	assert.equal(await runner.emitToolCall({ type: "tool_call", ...call }), undefined);
	await runner.emitToolResult({ type: "tool_result", ...call, content: [], details: {}, isError: false });
	await runner.emitUserBash({ type: "user_bash", command: "demo", cwd: scratch, excludeFromContext: false });
	await runner.emitResourcesDiscover(scratch, "startup");
	await runner.emitCacheWarmingDecision({
		type: "cache_warming_decision",
		action: "stop",
		warmCost: 0,
		missCost: 0,
		continuationProbability: 0,
	});
	assert.equal(create.mock.callCount(), 0);
	await runner.emit({ type: "agent_start" });
	await runner.emit({ type: "agent_start" });
	assert.equal(create.mock.callCount(), 2);
	assert.equal(contexts.length, 3);
	assert.equal(contexts[0], contexts[1]);
	assert.notEqual(contexts[1], contexts[2]);
});

test("context preserves interleaved system messages until the visible sequence changes", async () => {
	const messages = [
		{ role: "system" as const, content: "base", timestamp: 1 },
		user("old"),
		{ role: "system" as const, content: "update", timestamp: 2 },
		user("new"),
	];
	let prune = false;
	const runner = await runnerFor((api) => {
		api.on("context", (event) => ({ messages: event.messages.slice() }));
		api.on("context", (event) => {
			if (prune) event.messages.shift();
		});
	});
	assert.deepEqual(await runner.emitContext(messages), messages);
	prune = true;
	assert.deepEqual(await runner.emitContext(messages), [
		{ role: "system", content: "base\n\nupdate", timestamp: 1 },
		user("new"),
	]);
});

test("context takes a new snapshot for the system phase but shares the dispatch context", async () => {
	const seen: object[] = [];
	const runner = await runnerFor((api) => {
		api.on("context", (_event, ctx) => {
			seen.push(ctx);
			api.on("context_with_system", (_event, next) => {
				seen.push(next);
			});
		});
	});
	await runner.emitContext([user("hi")]);
	assert.equal(seen.length, 2);
	assert.equal(seen[0], seen[1]);
});

test("handler errors retain source and stack without changing fail-fast policies", async () => {
	const failure = new Error("denied");
	const errors: ExtensionError[] = [];
	const runner = await runnerFor(
		(api) => {
			api.on("before_provider_request", () => {
				throw "invalid";
			});
			api.on("tool_call", () => {
				throw failure;
			});
		},
		(api) => {
			api.on("before_provider_request", () => null);
			api.on("user_bash", async () => {
				throw failure;
			});
		},
	);
	runner.onError((error) => errors.push(error));
	assert.equal(await runner.emitBeforeProviderRequest({}), null);
	await assert.rejects(
		runner.emitToolCall({ type: "tool_call", toolCallId: "id", toolName: "demo", input: {} }),
		(error) => error === failure,
	);
	await assert.rejects(
		runner.emitUserBash({ type: "user_bash", command: "demo", cwd: scratch, excludeFromContext: false }),
		(error) => error === failure,
	);
	assert.deepEqual(errors, [
		{ extensionPath: "ext-0", event: "before_provider_request", error: "invalid", stack: undefined },
		{ extensionPath: "ext-1", event: "user_bash", error: failure.message, stack: failure.stack },
	]);
});

test("a pending user_bash cannot authorize local execution after the runner is invalidated", async () => {
	const wait = Promise.withResolvers<void>();
	const runner = await runnerFor((api) => {
		api.on("user_bash", () => wait.promise);
	});
	const event = { type: "user_bash", command: "demo", cwd: scratch, excludeFromContext: false } as const;
	const errors: ExtensionError[] = [];
	runner.onError((error) => errors.push(error));
	const pending = runner.emitUserBash(event);
	runner.invalidate("session replaced");
	wait.resolve();
	await assert.rejects(pending, /session replaced/);
	await assert.rejects(runner.emitUserBash(event), /session replaced/);
	assert.deepEqual(errors, []);
});

test("tool_result handlers see prior changes and cannot leave stale structured content", async () => {
	const runner = await runnerFor((api) => {
		api.on("tool_result", () => ({ content: [{ type: "text", text: "edited" }] }));
		api.on("tool_result", (event) => ({ details: event.content, isError: event.structuredContent !== undefined }));
	});
	const result = await runner.emitToolResult({
		type: "tool_result",
		toolCallId: "id",
		toolName: "demo",
		input: {},
		content: [],
		details: {},
		structuredContent: { value: "old" },
		isError: true,
	});
	assert.deepEqual(result?.details, [{ type: "text", text: "edited" }]);
	assert.equal(result?.structuredContent, undefined);
	assert.equal(result?.isError, false);
});
