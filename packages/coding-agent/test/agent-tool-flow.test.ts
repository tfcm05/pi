import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Agent, type AgentTool, type AgentToolUpdateCallback, runToolCall } from "pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	getToolStateChanges,
	type ToolCall,
	type ToolResultMessage,
} from "pi-ai";
import { Type } from "typebox";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { DefaultResourceLoader } from "../src/resources/resource-loader.ts";
import { NestedToolCallRunner } from "../src/session/nested-tool-calls.ts";
import { createAgentSession } from "../src/session/sdk.ts";
import { SettingsManager } from "../src/settings/settings-manager.ts";

const tool = { name: "example", label: "Example", description: "Example", parameters: Type.Object({}) };
const call = (id: string): ToolCall => ({ type: "toolCall", id, name: tool.name, arguments: {} });
const answer = (content: ToolCall[]): AssistantMessage => ({
	role: "assistant",
	content,
	api: "openai-responses",
	provider: "test",
	model: "test",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: content.length ? "toolUse" : "stop",
	timestamp: 1,
});

function stream(...ids: string[]) {
	const response = createAssistantMessageEventStream();
	const message = answer(ids.map(call));
	response.push({ type: "start", partial: answer([]) });
	response.push({ type: "done", reason: ids.length ? "toolUse" : "stop", message });
	return response;
}

test("tool changes compare the wire schema, preserve duplicate ordering and snapshot added parameters", () => {
	const a = { ...tool, parameters: Type.Object({ field: Type.String() }) };
	const b = { ...a, constrainedSampling: false as const };
	const persisted = JSON.parse(JSON.stringify(a)) as typeof a;
	assert.deepEqual(getToolStateChanges([persisted], [a]), { toolsAdded: [], toolsRemoved: [] });
	const delta = getToolStateChanges([a, b], [b, a]);
	assert.deepEqual(delta.toolsRemoved, [{ name: a.name }]);
	assert.equal(delta.toolsAdded.length, 1);
	assert.equal("label" in delta.toolsAdded[0], false);
	assert.notEqual(delta.toolsAdded[0].parameters, a.parameters);
	Object.assign(a.parameters.properties.field, { description: "changed" });
	assert.deepEqual(delta.toolsAdded[0].parameters, persisted.parameters);
	assert.equal(getToolStateChanges([persisted], [a]).toolsAdded.length, 1);
});

test("parallel calls preflight in order, end on completion, and publish results in source order", async () => {
	const order: string[] = [];
	let requests = 0;
	const execute: AgentTool["execute"] = async (id) => {
		order.push(`run:${id}`);
		if (id === "a") await setImmediate();
		return { content: [], details: id, terminate: true };
	};
	const agent = new Agent({
		initialState: { tools: [{ ...tool, execute }] },
		beforeToolCall: async ({ toolCall }) => {
			order.push(`check:${toolCall.id}`);
			return toolCall.id === "b" ? { block: true, terminate: true } : undefined;
		},
		streamFn: () => (requests++ === 0 ? stream("a", "b", "c") : stream()),
	});
	agent.subscribe((event) => {
		if (event.type === "tool_execution_end") order.push(`end:${event.toolCallId}`);
		if (event.type === "message_end" && event.message.role === "toolResult") {
			order.push(`message:${event.message.toolCallId}`);
		}
	});
	await agent.prompt("go");
	assert.equal(requests, 1);
	assert.deepEqual(order, [
		"check:a", "check:b", "end:b", "check:c",
		"run:a", "run:c", "end:c", "end:a",
		"message:a", "message:b", "message:c",
	]);
});

for (const sequential of [false, true]) {
	test(`preflight cancellation closes started calls without starting the tail (sequential=${sequential})`, async () => {
		const executed: string[] = [];
		const execute: AgentTool["execute"] = async (id) => {
			executed.push(id);
			return { content: [], details: {} };
		};
		const agent = new Agent({
			initialState: { tools: [{ ...tool, execute, executionMode: sequential ? "sequential" : "parallel" }] },
			beforeToolCall: async ({ toolCall }) => {
				if (toolCall.id === "b") agent.abort();
				return undefined;
			},
			finishTurn: () => ({ action: "end" }),
			streamFn: () => stream("a", "b", "c"),
		});
		await agent.prompt("go");
		assert.deepEqual(executed, sequential ? ["a"] : []);
		const results = agent.state.messages.filter((m) => m.role === "toolResult");
		assert.deepEqual(results.map((m) => [m.toolCallId, m.isError]), [["a", !sequential], ["b", true]]);
		assert.equal(results[1].durationMs, undefined);
	});
}

test("async tool updates drain before the after hook; updates after execute settles are ignored", async () => {
	let late: AgentToolUpdateCallback | undefined;
	const seen: string[] = [];
	const result = { content: [], details: {}, structuredContent: { key: 1 } };
	const execute: AgentTool["execute"] = async (_id, _args, _signal, update) => {
		late = update;
		update?.({ content: [], details: "slow" });
		update?.({ content: [], details: "fast" });
		return result;
	};
	const outcome = await runToolCall(call("a"), {
		assistantMessage: answer([]),
		context: { messages: [] },
		tools: [{ ...tool, execute }],
		onUpdate: async ({ details }) => {
			if (details === "slow") {
				await setImmediate();
				late?.({ content: [], details: "late" });
			}
			seen.push(details);
		},
		afterToolCall: async () => {
			seen.push("after");
			return { content: [] };
		},
	});
	assert.deepEqual(seen, ["fast", "slow", "after"]);
	assert.equal("structuredContent" in outcome.result, false);
	assert.deepEqual(result.structuredContent, { key: 1 });
});

test("an async update rejection is observed while the tool is still running", async () => {
	const execute: AgentTool["execute"] = async (_id, _args, _signal, update) => {
		update?.({ content: [], details: {} });
		await setImmediate();
		return { content: [], details: {} };
	};
	await assert.rejects(
		runToolCall(call("a"), {
			assistantMessage: answer([]),
			context: { messages: [] },
			tools: [{ ...tool, execute }],
			onUpdate: async () => {
				throw new Error("listener failure");
			},
		}),
		/listener failure/,
	);
});

test("nested results read only the error prefix and omit oversized UTF-8 arguments", async () => {
	const unread = {
		type: "text" as const,
		get text(): string {
			throw new Error("read past the prefix");
		},
	};
	const runner = new NestedToolCallRunner({
		getTools: () => [],
		isSequential: () => false,
		emit: async () => {},
		runToolCall: async (toolCall) => ({
			toolCall,
			isError: toolCall.name === "fail",
			result: {
				details: {},
				content: toolCall.name === "ok" ? [unread] : [
					{ type: "text", text: "" },
					{ type: "image", mimeType: "image/png", data: "" },
					{ type: "text", text: "x".repeat(1024) },
					unread,
				],
			},
		}),
	});
	const args = { value: "文".repeat(3000) };
	await runner.execute("p", "ok", {}, {});
	await runner.execute("p", "fail", args, {});
	const calls = runner.takeRecord("p")?.calls;
	assert.equal(calls?.complete, false);
	assert.equal(calls?.calls[0].error, undefined);
	assert.equal(calls?.calls[1].error, `\n${"x".repeat(499)}`);
	assert.equal(calls?.calls[1].argumentsBytes, Buffer.byteLength(JSON.stringify(args)));
});

test("session isolates event envelopes and persists the tool message replaced by extensions", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-tool-flow-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const settingsManager = SettingsManager.inMemory();
	const sessionManager = SessionManager.inMemory(cwd);
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		extensionFactories: [
			(pi) => {
				pi.registerTool({ ...tool, execute: async () => ({ content: [], details: {}, terminate: true }) });
				pi.on("tool_result", () => ({ content: [{ type: "text", text: "hook" }] }));
				pi.on("tool_execution_end", (event) => {
					event.toolCallId = "private";
				});
				pi.on("message_end", ({ message }) => {
					if (message.role === "toolResult") return { message: { ...message, details: "replaced" } };
				});
			},
		],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		settingsManager,
		sessionManager,
		resourceLoader,
		tools: [tool.name],
	});
	t.after(() => session.dispose());
	await session.bindExtensions({});
	let requests = 0;
	session.agent.streamFunction = (_model, context) => {
		assert.ok(getCurrentTools(context.messages).some((t) => t.name === tool.name));
		return requests++ === 0 ? stream("a") : stream();
	};
	let observed: ToolResultMessage | undefined;
	const ids: string[] = [];
	session.subscribe((event) => {
		if (event.type === "tool_execution_end") ids.push(event.toolCallId);
		if (event.type === "message_end" && event.message.role === "toolResult") observed = event.message;
	});
	await session.agent.prompt("go");
	assert.equal(session.agent.state.errorMessage, undefined);
	assert.deepEqual(ids, ["a"]);
	assert.ok(observed);
	assert.equal(observed.details, "replaced");
	assert.deepEqual(observed.content, [{ type: "text", text: "hook" }]);
	assert.ok(session.agent.state.messages.includes(observed));
	assert.ok(sessionManager.buildSessionProjection().messages.includes(observed));
});

test("prepareLoadout hides declarations on the current request, never in the persisted loadout", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-tool-projection-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	let hide = false;
	const sessionManager = SessionManager.inMemory(cwd);
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		sessionManager,
		tools: ["read", tool.name],
		customTools: [{
			...tool,
			prepareLoadout: () => ({ hiddenDeclarations: hide ? ["read"] : [] }),
			execute: async () => {
				hide = !hide;
				return { content: [], details: {} };
			},
		}],
	});
	t.after(() => session.dispose());
	const seen: boolean[][] = [];
	session.agent.streamFunction = (_model, { messages }) => {
		seen.push([
			getCurrentTools(messages).some((entry) => entry.name === "read"),
			/^- read: /m.test(getCurrentSystemPrompt(messages)),
			/^- read: /m.test(session.systemPrompt),
			session.getCallableToolNames().includes("read"),
		]);
		return seen.length < 3 ? stream(`call-${seen.length}`) : stream();
	};
	hide = true;
	await session._startRun({ messageType: "user", prompt: "go" });
	assert.equal(session.agent.state.errorMessage, undefined);
	assert.deepEqual(seen, [[false, false, false, true], [true, true, true, true], [false, false, false, true]]);
	assert.deepEqual(session.getActiveToolNames(), ["read", tool.name]);
	const persisted = sessionManager.buildSessionProjection().messages;
	assert.deepEqual(getCurrentTools(persisted).map((entry) => entry.name), ["read", tool.name]);
});
