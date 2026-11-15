/**
 * Restoring the tool loadout from the transcript must not apply a cold system
 * stub. If hydration fails, the current default tools stay in place.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSession } from "../src/session/agent/agent-session.ts";
import { AgentSession as AgentSessionClass } from "../src/session/agent/agent-session.ts";

function builtinTool(name: string) {
	return { name, description: `${name} tool`, parameters: {} };
}

function sessionForRestore(options: {
	branch: unknown[];
	getEntry: (id: string) => unknown;
	getColdEntryIds: () => Set<string>;
}): AgentSession & Record<string, unknown> {
	const session = Object.create(AgentSessionClass.prototype) as AgentSession & Record<string, unknown>;
	const setActiveCalls: string[][] = [];
	const defaultTools = [builtinTool("read"), builtinTool("bash")];
	Object.assign(session, {
		sessionManager: {
			getBranch: () => options.branch,
			getEntry: options.getEntry,
			getColdEntryIds: options.getColdEntryIds,
		},
		_pendingToolNames: new Set<string>(),
		_toolRegistry: new Map(defaultTools.map((tool) => [tool.name, tool])),
		_baseToolDefinitions: new Map(defaultTools.map((tool) => [tool.name, tool])),
		_isActivatedOnRegistration: () => true,
		_isAllowedTool: () => true,
		agent: { state: { tools: defaultTools } },
		_setActiveTools(names: string[]) {
			setActiveCalls.push(names);
			(session.agent as { state: { tools: unknown[] } }).state.tools = names.map((name) => builtinTool(name));
		},
		setActiveCalls,
	});
	return session;
}

test("hydrate failure keeps default tools instead of writing an empty loadout", () => {
	const coldIds = new Set(["sys-1"]);
	const stub = {
		type: "message",
		id: "sys-1",
		message: { role: "system", usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1 } },
	};
	const session = sessionForRestore({
		branch: [stub],
		getEntry: (id) => (id === "sys-1" ? stub : undefined),
		getColdEntryIds: () => coldIds,
	});

	(session as unknown as { _restoreToolsFromTranscript(modifiers?: readonly string[]): void })._restoreToolsFromTranscript();

	assert.deepEqual(
		(session.agent as { state: { tools: Array<{ name: string }> } }).state.tools.map((tool) => tool.name),
		["read", "bash"],
		"default tools must be preserved when the system message stays cold",
	);
	assert.equal((session.setActiveCalls as string[][]).length, 0, "must not write back a loadout after hydrate failure");
	assert.ok(coldIds.has("sys-1"), "failed hydrate must leave the entry cold");
});

test("a hydrated system message still restores its recorded loadout", () => {
	const coldIds = new Set(["sys-1"]);
	const stub = {
		type: "message",
		id: "sys-1",
		message: { role: "system", usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1 } },
	};
	const hydrated = {
		type: "message",
		id: "sys-1",
		message: {
			role: "system",
			content: "",
			timestamp: 1,
			toolsAdded: [builtinTool("read")],
		},
	};
	const session = sessionForRestore({
		branch: [stub],
		getEntry: (id) => {
			if (id !== "sys-1") return undefined;
			coldIds.delete("sys-1");
			return hydrated;
		},
		getColdEntryIds: () => coldIds,
	});

	(session as unknown as { _restoreToolsFromTranscript(modifiers?: readonly string[]): void })._restoreToolsFromTranscript();

	assert.deepEqual((session.setActiveCalls as string[][])[0], ["read"]);
	assert.deepEqual(
		(session.agent as { state: { tools: Array<{ name: string }> } }).state.tools.map((tool) => tool.name),
		["read"],
	);
	assert.equal(coldIds.size, 0);
});
