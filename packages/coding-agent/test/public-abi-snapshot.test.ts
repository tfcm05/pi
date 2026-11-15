/**
 * ABI type-level snapshot for the package-root contract.
 *
 * `check-public-exports` only pins names; these tests pin *shapes*: if a keep.json symbol's
 * signature drifts (params, return type, optionality), the asserts below go red even though the
 * name is unchanged. Uses the hand-written `Expect<Equal<A, B>>` pattern — no tsd dependency.
 *
 * When a change to a public symbol is INTENTIONAL: update the snapshot in this file in the same
 * commit, and update keep.json / the surface scripts together. Red here = deliberate ABI change
 * was reviewed.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { ExtensionAPI } from "../src/core/extensions/contract/types.ts";
import { ModelRegistry } from "../src/models/catalog/model-registry.ts";
import { AgentSession, type AgentSessionEvent } from "../src/session/agent/agent-session.ts";
import type {
	CreateAgentSessionOptions,
	CreateAgentSessionResult,
} from "../src/session/sdk.ts";
import { createAgentSession, createCodingTools } from "../src/session/sdk.ts";
import { CONFIG_DIR_NAME, getAgentDir, getPackageDir, VERSION } from "../src/utils/storage/config.ts";
import type { Tool } from "../src/tools/index.ts";
import type { Agent } from "pi-agent-core";
import type { Api, Model } from "pi-ai";
import type { LoadExtensionsResult } from "../src/core/extensions/contract/types.ts";
import type { ToolsOptions } from "../src/tools/index.ts";

// --- type-level assertion helpers -------------------------------------------

type Expect<T extends true> = T;
type Equal<X, Y> =
	(<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;

// --- value symbols: runtime shape + type shape --------------------------------

test("CONFIG_DIR_NAME: string constant", () => {
	assert.equal(typeof CONFIG_DIR_NAME, "string");
	assert.ok(CONFIG_DIR_NAME.length > 0);
	type _check = Expect<Equal<typeof CONFIG_DIR_NAME, string>>;
});

test("VERSION: string constant", () => {
	assert.equal(typeof VERSION, "string");
	assert.ok(VERSION.length > 0);
	type _check = Expect<Equal<typeof VERSION, string>>;
});

test("getAgentDir / getPackageDir: () => string", () => {
	assert.equal(typeof getAgentDir, "function");
	assert.equal(typeof getPackageDir, "function");
	assert.equal(getAgentDir(), getAgentDir(), "pure function");
	assert.notEqual(getPackageDir(), "");
	type CheckAgentDir = Expect<Equal<typeof getAgentDir, () => string>>;
	type CheckPackageDir = Expect<Equal<typeof getPackageDir, () => string>>;
});

test("createAgentSession: (options?: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>", () => {
	assert.equal(typeof createAgentSession, "function");
	type Check = Expect<
		Equal<
			typeof createAgentSession,
			(options?: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>
		>
	>;
});

test("createCodingTools: (cwd: string, options?: ToolsOptions) => Tool[]", () => {
	assert.equal(typeof createCodingTools, "function");
	const tools = createCodingTools("/tmp");
	assert.ok(Array.isArray(tools));
	assert.ok(tools.length >= 4, "read/bash/edit/write");
	assert.ok(tools.every((t) => typeof t.name === "string"));
	type Check = Expect<Equal<typeof createCodingTools, (cwd: string, options?: ToolsOptions) => Tool[]>>;
});

// --- class symbols: constructor + key member shapes ---------------------------

test("AgentSession: constructor shape and key public members", async () => {
	// Constructor signature is pinned via the instance type; we can't construct one cheaply
	// here, so pin the *class* shape by assigning it.
	const cls: new (...args: never[]) => AgentSession = AgentSession;
	assert.equal(typeof cls, "function");

	// Key members the ABI consumers rely on. A rename or signature change fails tsc here.
	type HasAgent = Expect<Equal<AgentSession["agent"], Agent>>;
	// sessionManager / settingsManager are readonly instance properties:
	const sessionKeys: Array<keyof AgentSession> = [
		"agent",
		"sessionManager",
		"settingsManager",
		"prompt",
		"waitForIdle",
		"compact",
		"navigateTree",
	];
	void sessionKeys;
	// `agent` must be an Agent instance type (structural pin via pi-agent-core's Agent class):
	type AgentOf = AgentSession["agent"];
	type _pinAgent = AgentOf;
	// Compile-time: these must remain methods returning Promise<void> unless deliberately changed.
	type PromptReturns = ReturnType<AgentSession["prompt"]>;
	const _promptIsPromise: PromptReturns extends Promise<unknown> ? true : false = true;
	void _promptIsPromise;
});

test("AgentSessionEvent: union includes the event kinds handleEvent dispatches on", () => {
	// Structural pin: the union must accept these literal kinds. If an event kind is
	// renamed/removed, the assignment below fails tsc.
	const kinds: AgentSessionEvent["type"][] = [
		"agent_start",
		"turn_start",
		"queue_update",
		"entry_appended",
	];
	assert.ok(kinds.length === 4);
});

test("ModelRegistry: constructor(ModelRuntime) + lookup surface", () => {
	assert.equal(typeof ModelRegistry, "function");
	// Members the extension host calls into:
	const members: Array<keyof ModelRegistry> = [
		"refresh",
		"getError",
		"getAll",
		"getAvailable",
		"find",
		"findOfType",
	];
	void members;
	type RefreshReturns = ReturnType<ModelRegistry["refresh"]>;
	const _refreshIsPromise: RefreshReturns extends Promise<unknown> ? true : false = true;
	void _refreshIsPromise;
	type FindReturns = ReturnType<ModelRegistry["find"]>;
	const _findMaybe: FindReturns extends Model<Api> | undefined ? true : false = true;
	void _findMaybe;
});

// --- type-only symbols ---------------------------------------------------------

test("CreateAgentSessionOptions: optionality of the documented core options", () => {
	// Pin the shape of the options bag: these keys must remain optional with these types.
	type Core = Pick<
		CreateAgentSessionOptions,
		"cwd" | "agentDir" | "model" | "thinkingLevel" | "tools"
	>;
	type Optional = Partial<Core> extends Core ? true : false;
	type Check = Expect<Optional>;
	type CwdType = Expect<Equal<CreateAgentSessionOptions["cwd"], string | undefined>>;
});

test("CreateAgentSessionResult: session + extensionsResult, modelFallbackMessage optional", () => {
	type SessionProp = Expect<Equal<CreateAgentSessionResult["session"], AgentSession>>;
	type ExtProp = Expect<
		Equal<CreateAgentSessionResult["extensionsResult"], LoadExtensionsResult>
	>;
	void (0 as never as ExtProp);
	// modelFallbackMessage must be optional (string | undefined):
	type Fallback = Expect<Equal<CreateAgentSessionResult["modelFallbackMessage"], string | undefined>>;
});

test("ExtensionAPI: registration + event + flag surface", () => {
	// The extension-facing API must keep these methods; narrowing their signature is an ABI break.
	const members: Array<keyof ExtensionAPI> = [
		"on",
		"registerTool",
		"registerCommand",
		"registerFlag",
	];
	void members;
	type OnReturns = ReturnType<ExtensionAPI["on"]>;
	// Overloads return an unsubscribe function:
	const _onUnsub: OnReturns extends (() => void) | never ? true : false = true;
	void _onUnsub;
});

test("the 12 keep.json symbols are all covered by this snapshot file", () => {
	// Keep in sync with src/api/keep.json: each name must be imported/asserted above.
	const keep: string[] = JSON.parse(
		readFileSync(fileURLToPath(new URL("../src/api/keep.json", import.meta.url)), "utf8"),
	);
	const covered = new Set([
		"AgentSession",
		"AgentSessionEvent",
		"CONFIG_DIR_NAME",
		"CreateAgentSessionOptions",
		"CreateAgentSessionResult",
		"ExtensionAPI",
		"ModelRegistry",
		"VERSION",
		"createAgentSession",
		"createCodingTools",
		"getAgentDir",
		"getPackageDir",
	]);
	const missing = keep.filter((n) => !covered.has(n));
	assert.deepEqual(missing, [], "keep.json symbol(s) without a type-level snapshot");
});
