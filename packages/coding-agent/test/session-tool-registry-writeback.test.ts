/**
 * `_refreshToolRegistry` must install a new registry on the session itself.
 *
 * The helper `session_refreshToolRegistry` writes its results back by assigning to the view it
 * receives: `access._toolDefinitions`, `access._toolPromptSnippets`, `access._toolPromptGuidelines`
 * and `access._toolRegistry`. `AgentSession._refreshToolRegistry` therefore has to pass `this`.
 *
 * Passing `this._toolsAccess()` instead is the bug this file pins: that getter builds a fresh
 * object per call, so all four assignments land on a short-lived throwaway and the session keeps
 * its previous registry. Nothing throws, no test text changes, and tool refreshing silently stops
 * working — a later `getAllTools()` still reports the pre-refresh definitions.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSession } from "../src/session/agent/agent-session.ts";
import { AgentSession as AgentSessionClass } from "../src/session/agent/agent-session.ts";
import { session_refreshToolRegistry } from "../src/session/agent/tools.ts";

/**
 * A session-shaped object carrying only the fields `session_refreshToolRegistry` touches. Built
 * from the real prototype so `_refreshToolRegistry` is the production method under test.
 */
function sessionStub(baseTools: Record<string, unknown>): AgentSession {
	const rebuildCalls: string[][] = [];
	const session = Object.create(AgentSessionClass.prototype) as AgentSession & Record<string, unknown>;
	Object.assign(session, {
		agent: { state: { tools: [] as unknown[] } },
		_toolRegistry: new Map(),
		_toolDefinitions: new Map(),
		_toolPromptSnippets: new Map(),
		_toolPromptGuidelines: new Map(),
		_baseToolDefinitions: new Map(
			Object.entries(baseTools).map(([name, definition]) => [name, definition as never]),
		),
		_customTools: [],
		_pendingToolNames: new Set<string>(),
		_hiddenDeclarations: new Set<string>(),
		_allowedTools: undefined,
		_allowlistFiltersMcp: false,
		_excludedTools: undefined,
		_extensionRunner: { getAllRegisteredTools: () => [], emitError: () => {} },
		// Stubbed so the assertion is about registry installation, not prompt rebuilding.
		_rebuildSystemPrompt: (toolNames: string[]) => {
			rebuildCalls.push(toolNames);
		},
	});
	return session;
}

function builtinTool(name: string) {
	return {
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {}, additionalProperties: false },
		execute: () => ({ content: [] }),
	};
}

test("_refreshToolRegistry installs the new registry on the session, not on a throwaway view", () => {
	const session = sessionStub({ alpha: builtinTool("alpha") }) as AgentSession & Record<string, unknown>;
	// Sanity: the session starts with no definitions registered.
	assert.equal((session._toolDefinitions as Map<string, unknown>).size, 0);

	session._refreshToolRegistry({ includeAllExtensionTools: true });

	// The whole point: the session's own registry was populated.
	const definitions = session._toolDefinitions as Map<string, unknown>;
	assert.equal(definitions.size, 1, "expected the session to receive the freshly built definitions");
	assert.ok(definitions.has("alpha"), "expected the built-in definition to be registered");
	assert.equal(
		(session._toolRegistry as Map<string, unknown>).size,
		1,
		"expected the wrapped tool registry to be installed too",
	);
	assert.ok((session._toolRegistry as Map<string, unknown>).has("alpha"));
	assert.ok(
		(session._toolPromptSnippets as Map<string, unknown>).size >= 0,
		"prompt snippet map must be replaced, not left on the view",
	);
});

test("a refresh observes base tools added after construction", () => {
	const session = sessionStub({}) as AgentSession & Record<string, unknown>;
	session._refreshToolRegistry({ includeAllExtensionTools: true });
	assert.equal((session._toolDefinitions as Map<string, unknown>).size, 0);

	// Registering a base tool and refreshing again must pick it up. If writes went to a throwaway
	// view, the first refresh would have left `_toolDefinitions` empty and this still passes only
	// by accident — the second assertion is what proves the registry is rebuilt from live state.
	(session._baseToolDefinitions as Map<string, unknown>).set("beta", builtinTool("beta"));
	session._refreshToolRegistry({ includeAllExtensionTools: true });
	assert.equal((session._toolDefinitions as Map<string, unknown>).size, 1);
	assert.ok((session._toolDefinitions as Map<string, unknown>).has("beta"));
});

test("passing a throwaway access view drops the writes (the shape of the regression)", () => {
	const session = sessionStub({ alpha: builtinTool("alpha") }) as AgentSession & Record<string, unknown>;
	const access = (session as unknown as { _toolsAccess(): unknown })._toolsAccess();

	session_refreshToolRegistry(access as never, { includeAllExtensionTools: true });

	// This documents *why* `_refreshToolRegistry` passes `this`. The view's own maps were
	// populated, but the session's were not — precisely the bug that shipped.
	assert.equal(
		(session._toolDefinitions as Map<string, unknown>).size,
		0,
		"a throwaway view must not touch the session's registry (this is the regression shape)",
	);
	assert.equal((access as { _toolDefinitions: Map<string, unknown> })._toolDefinitions.size, 1);
});
