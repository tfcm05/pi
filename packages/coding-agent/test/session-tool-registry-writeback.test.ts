import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import type { ExtensionAPI, ToolDefinition } from "../src/core/extensions/index.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/host/loader.ts";
import { createToolRefreshHandler, findToolInfo, registerToolBatch } from "../src/core/extensions/host/registrations.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import { createToolSearchToolDefinition } from "../src/extensions/tool-search/tool.ts";
import { AgentSession } from "../src/session/agent/agent-session.ts";
import { createSyntheticSourceInfo } from "../src/shared/view/source-info.ts";
import { sessionBindToolLookup, session_refreshToolRegistry } from "../src/session/agent/tools.ts";
import { createEventBus } from "../src/utils/event-bus.ts";

function builtinTool(name: string): ToolDefinition {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: {} }),
	};
}

/** Exercise the production registry and loadout methods without building a prompt. */
function sessionStub(baseTools: ToolDefinition[], extensions: ToolDefinition[] = []): AgentSession {
	const session = Object.create(AgentSession.prototype) as AgentSession;
	Object.assign(session, {
		agent: { state: { tools: [] } },
		_toolRegistry: new Map(),
		_toolDefinitions: new Map(),
		_toolPromptSnippets: new Map(),
		_toolPromptGuidelines: new Map(),
		_baseToolDefinitions: new Map(baseTools.map((definition) => [definition.name, definition])),
		_customTools: [],
		_pendingToolNames: new Set<string>(),
		_allowlistFiltersMcp: false,
		_extensionRunner: {
			getAllRegisteredTools: () => extensions.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo("<inline:test>", { source: "inline" }),
			})),
		},
		_rebuildSystemPrompt: () => {},
	});
	return session;
}

test("refresh installs definitions, wrappers and normalized prompt metadata on the live session", () => {
	const alpha = builtinTool("alpha");
	alpha.promptSnippet = "  text\r\n  here ";
	alpha.promptGuidelines = [" first ", "", "first", "second"];
	const session = sessionStub([alpha]);
	session._refreshToolRegistry({ activeToolNames: ["alpha"] });
	assert.equal(session.getToolDefinition("alpha"), alpha);
	assert.equal(session._toolRegistry.get("alpha"), session.agent.state.tools[0]);
	assert.equal(session._toolPromptSnippets.get("alpha"), "text here");
	assert.deepEqual(session._toolPromptGuidelines.get("alpha"), ["first", "second"]);

	session._baseToolDefinitions.clear();
	session._baseToolDefinitions.set("beta", builtinTool("beta"));
	session._refreshToolRegistry();
	assert.deepEqual(session.getActiveToolNames(), ["beta"]);
	assert.deepEqual([...session._toolRegistry.keys()], ["beta"]);
	assert.deepEqual(session.getAllTools().map((tool) => tool.name), ["beta"]);
	assert.equal(session._toolPromptSnippets.size, 0);
	assert.equal(session._toolPromptGuidelines.size, 0);
});

test("overrides keep registry order, activation order and the winning hook and metadata", () => {
	const base = { ...builtinTool("read"), promptSnippet: "old" };
	const extensions = [builtinTool("extra"), builtinTool("read")];
	const session = sessionStub([base, builtinTool("bash")], extensions);
	const hooks: string[][] = [];
	session._customTools.push({
		...builtinTool("read"),
		description: "SDK read",
		promptGuidelines: ["sdk"],
		prepareLoadout({ declared }) {
			hooks.push(declared.map((tool) => tool.name));
			return { descriptions: { read: "declared read" }, hiddenDeclarations: ["extra"] };
		},
	});
	session._refreshToolRegistry({ activeToolNames: ["bash"], includeAllExtensionTools: true });
	assert.deepEqual(session.getAllTools().map((tool) => tool.name), ["read", "bash", "extra"]);
	assert.deepEqual(hooks, [["bash", "extra", "read"]]);
	assert.deepEqual(session.getCallableToolNames(), ["read", "bash", "extra"]);
	assert.equal(session.getAllTools()[0].sourceInfo.source, "sdk");
	assert.equal(session._toolRegistry.get("read")?.description, "SDK read");
	assert.equal(session.agent.state.tools[2].description, "declared read");
	assert.deepEqual([...session._hiddenDeclarations], ["extra"]);
	assert.equal(session._toolPromptSnippets.has("read"), false);
	assert.deepEqual(session._toolPromptGuidelines.get("read"), ["sdk"]);
});

test("live registration activates new tools but respects disabled, hidden, pending and excluded names", () => {
	const extensions = [builtinTool("first")];
	const session = sessionStub([], extensions);
	session._excludedTools = (name) => name === "excluded";
	session._refreshToolRegistry({ includeAllExtensionTools: true });
	session.setActiveToolsByName([]);
	session._pendingToolNames.add("pending");
	extensions.push(
		builtinTool("second"),
		{ ...builtinTool("deferred"), exposure: "deferred" },
		{ ...builtinTool("hidden"), exposure: "hidden" },
		{ ...builtinTool("pending"), defaultActive: false },
		builtinTool("excluded"),
	);
	session._refreshToolRegistry();
	assert.deepEqual(session.getActiveToolNames(), ["second", "pending"]);
	assert.deepEqual(session.getCallableToolNames(), ["second", "deferred", "pending"]);
	assert.equal(session._pendingToolNames.size, 0);
	assert.equal(session.getToolDefinition("excluded"), undefined);
});

test("live batches keep registration order on reconnect; individual registrations remain synchronous", async () => {
	const runtime = createExtensionRuntime();
	let pi!: ExtensionAPI;
	const extension = await loadExtensionFromFactory((api) => {
		pi = api;
	}, process.cwd(), createEventBus(), runtime);
	const session = sessionStub([]);
	session._extensionRunner.getAllRegisteredTools = () => [...extension.tools.values()];
	let refreshes = 0;
	runtime.refreshTools = createToolRefreshHandler((registrationOrder) => {
		refreshes++;
		session_refreshToolRegistry(session, { registrationOrder });
	});
	runtime.getAllTools = () => session.getAllTools();
	runtime.getActiveTools = () => session.getActiveToolNames();
	pi.registerTool(builtinTool("single"));
	assert.deepEqual(pi.getActiveTools(), ["single"]);
	assert.deepEqual(pi.getAllTools().map((tool) => tool.name), ["single"]);
	registerToolBatch(pi, ["a", "b"].map((name) => ({ ...builtinTool(name), exposure: "hidden" })));
	session._pendingToolNames.add("pending");
	registerToolBatch(pi, [builtinTool("b"), { ...builtinTool("pending"), exposure: "deferred" }, builtinTool("a")]);
	assert.equal(refreshes, 3);
	assert.deepEqual(pi.getActiveTools(), ["single", "b", "pending", "a"]);
	assert.deepEqual(pi.getAllTools().map((tool) => tool.name), ["single", "a", "b", "pending"]);
	assert.throws(
		() => registerToolBatch(pi, [builtinTool("valid"), { ...builtinTool("bad"), parameters: null as never }]),
		/must define an object parameter schema/,
	);
	assert.equal(pi.getActiveTools().at(-1), "valid");
	pi.registerTool(builtinTool("after"));
	assert.equal(pi.getActiveTools().at(-1), "after");
	assert.equal(refreshes, 5);
});

test("single-tool lookup keeps SDK aliases, wrapped readers and stale API checks", async () => {
	const runtime = createExtensionRuntime();
	let pi!: ExtensionAPI;
	await loadExtensionFromFactory((api) => {
		pi = api;
	}, process.cwd(), createEventBus(), runtime);
	const session = sessionStub([], [builtinTool("actual")]);
	session._baseToolDefinitions.set("alias", { ...builtinTool("actual"), description: "first" });
	session._refreshToolRegistry();
	runtime.getAllTools = () => session.getAllTools();
	sessionBindToolLookup(session, runtime);
	assert.equal(findToolInfo(pi, "alias"), undefined);
	assert.equal(findToolInfo(pi, "actual")?.description, "first");
	session._baseToolDefinitions.clear();
	session._refreshToolRegistry();
	sessionBindToolLookup(session, runtime);
	assert.equal(findToolInfo(pi, "actual")?.description, "actual tool");
	runtime.getAllTools = () => [];
	assert.equal(findToolInfo(pi, "actual"), undefined);
	runtime.invalidate();
	assert.throws(() => findToolInfo(pi, "actual"), /stale/);
});

test("codemode reads one live namespace snapshot per query and only searches callable tools", async () => {
	const tools = ["find-one", "find-two", "find-hidden"].map(builtinTool);
	tools[0].promptGuidelines = ["Use a narrow query"];
	const session = sessionStub(tools);
	session._refreshToolRegistry({ activeToolNames: ["find-one", "find-two"] });
	const runtime = createExtensionRuntime();
	let reads = 0;
	runtime.getAllTools = () => {
		reads++;
		return session.getAllTools().map((tool) => ({
			...tool,
			namespace: { name: `catalog_${reads}`, aliases: ["docs-app"] },
		}));
	};
	const extension = await loadExtensionFromFactory(
		createCodemodeExtension({ models: false }), process.cwd(), createEventBus(), runtime,
	);
	const codemode = extension.tools.get("codemode")!.definition;
	const code = `const found = await searchTools("find", {namespace: "docs_app"});
		const ns = await describeNamespace("docs-app");
		return [found.map(t => t.name), found[0].description.includes("Use a narrow query"), ns.name, ns.tools];`;
	const result = await codemode.execute("search", { code }, undefined, undefined, {
		tools: session._getCallableTools(),
		sessionManager: { getBranch: () => [] },
	} as never);
	assert.ok(!result.isError, JSON.stringify(result.content));
	const output = result.content.at(-1);
	assert.ok(output?.type === "text");
	const expected = ["find_one", "find_two"];
	assert.deepEqual(JSON.parse(output.text), [expected, true, "catalog_3", expected]);
	assert.equal(reads, 3); // Guidelines, search, namespace lookup.
});

test("tool_search matches shared namespace instructions in order, skipping active and hidden tools", async () => {
	const tools = ["active", "first", "hidden", "second"].map(builtinTool);
	for (const tool of tools) {
		tool.exposure = tool.name === "hidden" ? "hidden" : "deferred";
		tool.namespace = { name: "docs", instructions: "Project wiki" };
	}
	const session = sessionStub(tools);
	session._refreshToolRegistry({ activeToolNames: ["active"] });
	const search = createToolSearchToolDefinition({
		tools: {
			getAllTools: () => session.getAllTools(),
			getActiveTools: () => session.getActiveToolNames(),
			setActiveTools: (names) => session.setActiveToolsByName(names),
		},
	});
	const result = await search.execute("search", { query: "wiki" }, undefined, undefined, {} as never);
	assert.deepEqual(result.details.loaded, ["first", "second"]);
	assert.deepEqual(session.getActiveToolNames(), ["active", "first", "second"]);
});
