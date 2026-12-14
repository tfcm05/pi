import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import type { ToolDefinition } from "../src/core/extensions/index.ts";
import { AgentSession } from "../src/session/agent/agent-session.ts";
import { createSyntheticSourceInfo } from "../src/shared/view/source-info.ts";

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
