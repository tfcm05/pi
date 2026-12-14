import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentMessage } from "pi-agent-core";
import {
	collapseSystemMessages,
	getCurrentSystemMessage,
	getCurrentTools,
	normalizeContext,
	resolveTranscriptTools,
	type SystemMessage,
} from "pi-ai";
import { Type } from "typebox";
import type { ExtensionFactory } from "../src/core/extensions/index.ts";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { DefaultResourceLoader } from "../src/resources/resource-loader.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	diffSystemPromptSections,
	normalizeBuildSystemPromptOptions,
} from "../src/resources/system-prompt.ts";
import { createAgentSession } from "../src/session/sdk.ts";
import { SettingsManager } from "../src/settings/settings-manager.ts";
import { createSyntheticSourceInfo } from "../src/shared/view/source-info.ts";

const sourceInfo = createSyntheticSourceInfo("<test>", { source: "test" });
const skill = {
	name: "first",
	description: "original",
	filePath: "/first/SKILL.md",
	baseDir: "/first",
	sourceInfo,
	disableModelInvocation: false,
};
const trigger = { messageType: "user", prompt: "go" } as const;
const tool = (name: string) => ({ name, description: name, parameters: Type.Object({}) });

async function setup(t: TestContext, extension: ExtensionFactory) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-prompt-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const settingsManager = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		extensionFactories: [extension],
		skillsOverride: () => ({ skills: [{ ...skill }], diagnostics: [] }),
		agentsFilesOverride: () => ({ agentsFiles: [{ path: "project", content: "base instructions" }] }),
		promptsOverride: () => ({
			prompts: [{ name: "greet", description: "", filePath: "greet.md", content: "hello $1", sourceInfo }],
			diagnostics: [],
		}),
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		settingsManager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(cwd),
		tools: ["read", "bash", "bridge"],
	});
	t.after(() => session.dispose());
	await session.bindExtensions({});
	return session;
}

test("mutable resource sections track edits, visibility, ordering and the available reader", () => {
	const base = normalizeBuildSystemPromptOptions({
		cwd: "C:\\project",
		skills: [skill, { ...skill, name: "second" }],
		contextFiles: [{ path: "a", content: "one" }, { path: "b", content: "two" }],
		toolGuidelines: { read: ["unique"] },
	});
	const first = buildSystemPromptSections(base);
	const copy = normalizeBuildSystemPromptOptions(base);
	assert.equal(diffSystemPromptSections(first, buildSystemPromptSections(copy)), undefined);
	copy.skills[0].name = "A<&>";
	copy.skills[0].filePath = "a'b\"c";
	copy.skills.reverse();
	copy.contextFiles.reverse();
	copy.contextFiles[1].path = "moved";
	copy.toolGuidelines.read.push("unique", " unique ");
	const patch = diffSystemPromptSections(first, buildSystemPromptSections(copy));
	assert.deepEqual(Object.keys(patch ?? {}), ["project_context", "skills"]);
	assert.match(patch?.skills ?? "", /second[\s\S]*A&lt;&amp;&gt;[\s\S]*a&apos;b&quot;c/);
	assert.match(patch?.project_context ?? "", /two[\s\S]*path="moved"/);
	Reflect.deleteProperty(copy.skills, 0);
	Reflect.deleteProperty(copy.contextFiles, 0);
	assert.doesNotMatch(buildSystemPrompt(copy), /second|path="b"/);
	copy.hiddenTools.push("read");
	assert.match(buildSystemPrompt(copy), /Use bash to load/);
	copy.hiddenTools.push("bash");
	assert.match(buildSystemPrompt(copy), /\nLoad a skill's file/);
	copy.skills[1].disableModelInvocation = true;
	assert.equal(diffSystemPromptSections(first, buildSystemPromptSections(copy))?.skills, null);
	assert.deepEqual(buildSystemPromptSections(base), first);
	assert.deepEqual(base.toolGuidelines.read, ["unique"]);
});

test("before_agent_start getters render nested mutations immediately without leaking into the next run", async (t) => {
	const seen: string[] = [];
	const session = await setup(t, (pi) => {
		pi.on("before_agent_start", (event, ctx) => {
			seen.push(event.systemPrompt);
			const options = event.systemPromptOptions;
			options.skills[0].description = "changed skill";
			options.contextFiles[0].content = "changed instructions";
			options.toolSnippets.read = "changed snippet";
			options.sections.extra = "run only";
			seen.push(ctx.getSystemPrompt());
		});
		pi.on("before_agent_start", (event) => { seen.push(event.systemPrompt); });
	});
	const base = session.systemPrompt;
	await session._prepareRun(trigger);
	const changed = session.systemPrompt;
	assert.match(changed, /changed snippet[\s\S]*changed instructions[\s\S]*changed skill[\s\S]*run only/);
	await session._prepareRun(trigger);
	assert.deepEqual(seen, [base, changed, changed, base, changed, changed]);
	assert.equal(buildSystemPrompt(session._baseSystemPromptOptions), base);
});

test("command options follow the live base while explicit before_agent_start tool edits win for the run", async (t) => {
	let edit = false;
	const session = await setup(t, (pi) => {
		pi.on("before_agent_start", (event) => {
			pi.setActiveTools(["bash"]);
			if (edit) event.systemPromptOptions.selectedTools = ["read", "unknown", "read"];
		});
	});
	const ctx = session.extensionRunner.createCommandContext();
	assert.deepEqual(ctx.getSystemPromptOptions().selectedTools, ["read", "bash"]);
	await session._prepareRun(trigger);
	assert.deepEqual(session.getActiveToolNames(), ["bash"]);
	assert.deepEqual(ctx.getSystemPromptOptions().selectedTools, ["bash"]);
	edit = true;
	await session._prepareRun(trigger);
	assert.deepEqual(session.getActiveToolNames(), ["read"]);
	assert.deepEqual(ctx.getSystemPromptOptions().selectedTools, ["bash"]);
	assert.match(ctx.getSystemPrompt(), /Use the read tool/);
});

test("projection filters additions and removals after context hooks, even for an empty forced prompt", async (t) => {
	const observed: string[][] = [];
	const session = await setup(t, (pi) => {
		pi.registerTool({
			...tool("bridge"),
			label: "Bridge",
			prepareLoadout: () => ({ hiddenDeclarations: ["read"] }),
			execute: async () => ({ content: [], details: {} }),
		});
		pi.on("context_with_system", ({ messages }) => {
			observed.push(getCurrentTools(messages).map((entry) => entry.name));
			messages.push({ role: "system", timestamp: 9, content: "extra", toolsAdded: [tool("late")] });
		});
		pi.on("before_agent_start", () => ({ systemPrompt: "" }));
	});
	const history: AgentMessage[] = [
		{ role: "system", content: "head", timestamp: 1, toolsAdded: [tool("read"), tool("bridge")] },
		{ role: "user", content: "question", timestamp: 2 },
		{ role: "system", content: "tail", timestamp: 3, toolsRemoved: [{ name: "read" }], toolsAdded: [tool("read")] },
	];
	const original = structuredClone(history);
	const projected = await session.agent.transformContext!(history);
	assert.deepEqual(projected[2], { role: "system", content: "tail", timestamp: 3 });
	assert.deepEqual(getCurrentTools(projected).map((entry) => entry.name), ["bridge", "late"]);
	const pending = await session._prepareRun(trigger);
	assert.ok(pending[0].role === "system" && pending[0].sections?.preamble);
	const forced = await session.agent.transformContext!(history);
	assert.deepEqual(forced, [
		{ role: "system", content: "", timestamp: 1, toolsAdded: [tool("bridge"), tool("late")] },
		history[1],
	]);
	assert.deepEqual(observed, [["bridge", "read"], ["bridge", "read"]]);
	assert.deepEqual(history, original);
});

test("queued input expands transformed templates, preserves images and isolates event snapshots", async (t) => {
	const session = await setup(t, (pi) => {
		pi.registerCommand("cmd", { handler: async () => {} });
		pi.on("input", ({ text }) =>
			text === "skip" ? { action: "handled" } : { action: "transform", text: `/greet ${text}` },
		);
	});
	await assert.rejects(session.steer("/cmd now"), /cannot be queued/);
	assert.equal(await session.followUp("skip"), "handled");
	const steer = t.mock.method(session.agent, "steer");
	const image = { type: "image" as const, mimeType: "image/png", data: "test" };
	const snapshots: (readonly string[])[] = [];
	session.subscribe((event) => {
		if (event.type === "queue_update") snapshots.push(event.followUp);
	});
	await session.steer("one", [image]);
	await session.followUp("two");
	const [message] = steer.mock.calls[0].arguments;
	assert.ok(message.role === "user");
	assert.deepEqual(message.content, [{ type: "text", text: "hello one" }, image]);
	assert.ok(session._queue.queuedMessagesWithImages.has(message));
	assert.equal(session.pendingMessageCount, 2);
	assert.deepEqual(session.clearQueue(), { steering: ["hello one"], followUp: ["hello two"] });
	assert.deepEqual(snapshots, [[], ["hello two"], []]);
	assert.equal(session.pendingMessageCount, 0);
	assert.equal(session.agent.hasQueuedMessages(), false);
});

test("prompt keeps the submitted queue route while awaiting an input handler", async (t) => {
	const resume = Promise.withResolvers<void>();
	const order: string[] = [];
	const session = await setup(t, (pi) => {
		pi.on("input", async ({ text, source, streamingBehavior }) => {
			order.push(`${source}:${streamingBehavior}`);
			await resume.promise;
			return { action: "transform", text: `/greet ${text}` };
		});
	});
	session.subscribe((event) => {
		if (event.type === "queue_update") order.push(...event.followUp);
	});
	session._run.isAgentRunActive = true;
	const pending = session.prompt("later", {
		source: "rpc",
		streamingBehavior: "followUp",
		preflightResult: (result) => order.push(result),
	});
	assert.equal(session._run.promptPreflightCount, 1);
	assert.equal(session.pendingMessageCount, 0);
	session._run.isAgentRunActive = false;
	resume.resolve();
	await pending;
	assert.equal(session._run.promptPreflightCount, 0);
	assert.deepEqual(order, ["rpc:followUp", "hello later", "queued"]);
	assert.deepEqual(session.clearQueue(), { steering: [], followUp: ["hello later"] });
});

test("transcript replay preserves section order, tool replacements and transport-specific folding", () => {
	const system = (timestamp: number, delta: Partial<SystemMessage>): SystemMessage => ({
		role: "system", content: "", timestamp, ...delta,
	});
	const user = { role: "user" as const, content: "go", timestamp: 2 };
	const context = normalizeContext({ messages: [
		system(1, { content: "first", sections: { a: "one", b: "two" }, toolsAdded: [tool("a"), tool("b")] }),
		user,
		system(3, { sections: { a: null }, toolsRemoved: [{ name: "a" }] }),
		system(4, { content: "last", sections: { a: "new" }, toolsAdded: [tool("a")] }),
		system(5, { toolsAdded: [tool("c")] }),
	] });
	const current = getCurrentSystemMessage(context.messages)!;
	assert.equal(current.content, "first\n\nlast");
	assert.equal(current.timestamp, 1);
	assert.deepEqual(Object.keys(current.sections!), ["b", "a"]);
	assert.deepEqual(collapseSystemMessages(context).messages, [current, user]);
	for (const [mode, folded, names] of [
		["none", 4, ["b", "a", "c"]],
		["additions", 3, ["b", "a"]],
		["changes", 0, []],
	] as const) {
		const result = resolveTranscriptTools(context.messages, mode);
		assert.equal(result.foldedSystemMessages, folded);
		assert.deepEqual(result.requestTools.map((entry) => entry.name), names);
	}
});
