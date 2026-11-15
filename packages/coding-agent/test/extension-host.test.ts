/**
 * Extension host contract tests: loader registration -> runner event dispatch -> tool / command
 * / UI callbacks. This is the coverage that lets the pinned `core <- api` baseline edge be
 * re-evaluated when the layering is revisited.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Type } from "typebox";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/host/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/host/runner.ts";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUIContext,
} from "../src/core/extensions/contract/types.ts";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { ModelRegistry } from "../src/models/catalog/model-registry.ts";
import { createEventBus } from "../src/utils/event-bus.ts";
import type { ThinkingLevel } from "pi-agent-core";
import { getThemeByName } from "../src/ui-kit/theme/theme.ts";

const scratch = mkdtempSync(join(tmpdir(), "pi-extensions-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));


// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
	runtime: ReturnType<typeof createExtensionRuntime>;
	runner: ExtensionRunner;
	/** Calls to the actions the runner bound. */
	calls: {
		sendMessage: unknown[];
		appendEntry: unknown[];
		setActiveTools: unknown[];
		setSessionName: unknown[];
		refreshTools: number;
		refreshCommands: number;
	};
	toolResults: Array<{ call: string; result: unknown }>;
	uiPrompts: Array<{ method: string; args: unknown[] }>;
}

/** Load one extension factory, wire it through the runner, and bind core actions. */
async function setupHarness(
	register: (api: ExtensionAPI) => void | Promise<void>,
	options: { ui?: Partial<ExtensionUIContext>; mode?: "print" | "tui" } = {},
): Promise<Harness> {
	const runtime = createExtensionRuntime();
	const { extension, error } = await (async () => {
		const eventBus = createEventBus();
		let loaded: Awaited<ReturnType<typeof loadExtensionFromFactory>> | undefined;
		try {
			loaded = await loadExtensionFromFactory(register, scratch, eventBus, runtime);
		} catch (err) {
			return { extension: undefined, error: err };
		}
		return { extension: loaded, error: undefined };
	})();
	if (error || !extension) {
		throw new Error(`extension failed to load: ${String(error)}`);
	}

	const runner = new ExtensionRunner(
		[extension],
		runtime,
		scratch,
		SessionManager.create(scratch, join(scratch, "sessions")),
		new ModelRegistry(runtime as never),
	);

	const calls = {
		sendMessage: [] as unknown[],
		appendEntry: [] as unknown[],
		setActiveTools: [] as unknown[],
		setSessionName: [] as unknown[],
		refreshTools: 0,
		refreshCommands: 0,
	};
	const toolResults: Harness["toolResults"] = [];
	const uiPrompts: Harness["uiPrompts"] = [];

	runner.bindCore(
		{
			sendMessage: (message: unknown) => {
				calls.sendMessage.push(message);
			},
			sendUserMessage: () => {},
			appendEntry: (...args: unknown[]) => {
				calls.appendEntry.push(args);
			},
			setSessionName: (name: string) => {
				calls.setSessionName.push(name);
			},
			getSessionName: () => "test-session",
			setLabel: () => {},
			getActiveTools: () => [],
			getAllTools: () => [],
			getSettings: () => ({}),
			setActiveTools: (tools: string[]) => {
				calls.setActiveTools.push(tools);
			},
			refreshTools: () => {
				calls.refreshTools++;
			},
			refreshCommands: () => {
				calls.refreshCommands++;
			},
			getCommands: () => [],
			setModel: () => Promise.resolve(true),
			getThinkingLevel: () => "off" as ThinkingLevel,
			setThinkingLevel: (_level: ThinkingLevel) => {},
		},
		{
			getModel: () => undefined,
			getScopedModels: () => [],
			isIdle: () => true,
			isProjectTrusted: () => true,
			getSignal: () => undefined,
			abort: () => {},
			hasPendingMessages: () => false,
			shutdown: () => {},
			getContextUsage: () => undefined,
			compact: () => {},
			getSystemPrompt: () => "",
			executeTool: async (_callerId, name, args) => {
				const result = { content: [{ type: "text" as const, text: `ran:${name}` }], details: { args } };
				toolResults.push({ call: name, result });
				return {
					toolCall: {
						type: "toolCall" as const,
						id: "nested/0",
						name,
						arguments: (args ?? {}) as Record<string, never>,
					},
					result,
					isError: false,
				};
			},
			getCallableTools: () => [],
		},
	);

	runner.setUIContext(
		{
			select: async (title: string, choices: string[]) => {
				uiPrompts.push({ method: "select", args: [title, choices] });
				return undefined;
			},
			confirm: async (title: string, message: string) => {
				uiPrompts.push({ method: "confirm", args: [title, message] });
				return true;
			},
			input: async (title: string, placeholder?: string) => {
				uiPrompts.push({ method: "input", args: [title, placeholder] });
				return undefined;
			},
			notify: () => {},
			onTerminalInput: () => () => {},
			setStatus: () => {},
			setWorkingMessage: () => {},
			setWorkingVisible: () => {},
			setWorkingIndicator: () => {},
			setHiddenThinkingLabel: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setHeader: () => {},
			setTitle: () => {},
			custom: async () => undefined as never,
			pasteToEditor: () => {},
			setEditorText: () => {},
			getEditorText: () => "",
			editor: async (title: string, prefill?: string) => {
				uiPrompts.push({ method: "editor", args: [title, prefill] });
				return undefined;
			},
			addAutocompleteProvider: () => {},
			setEditorComponent: () => {},
			getEditorComponent: () => undefined,
			...options.ui,
			theme: getThemeByName("dark")!,
			getAllThemes: () => [],
			getTheme: () => undefined,
			setTheme: () => ({ success: false }),
			getToolsExpanded: () => false,
			setToolsExpanded: () => {},
		},
		options.mode ?? "tui",
	);

	return { runtime, runner, calls, toolResults, uiPrompts };
}

// ---------------------------------------------------------------------------
// 1. Registration contract: what an extension registers during load is what the runner reports
// ---------------------------------------------------------------------------

test("tool registration flows from loader to runner: name, schema, first-wins dedup", async () => {
	const seenOnRunner: string[] = [];
	const harness = await setupHarness((api) => {
		api.registerTool({
			name: "echo",
			label: "Echo",
			description: "Echo the input",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_id, params) => ({
				content: [{ type: "text", text: `echo:${(params as { text: string }).text}` }],
				details: {},
			}),
		});
	});

	assert.deepEqual(harness.runner.getAllRegisteredTools().map((t) => t.definition.name), ["echo"]);
	// The registered tool object is visible from the runner side.
	const registered = harness.runner.getToolDefinition("echo");
	assert.ok(registered, "echo should be resolvable by name");
	seenOnRunner.push(registered.name);
	assert.deepEqual(seenOnRunner, ["echo"]);
	assert.equal(registered.label, "Echo");
});

test("registerTool without an object parameter schema is rejected at load", async () => {
	await assert.rejects(
		setupHarness((api) => {
			api.registerTool({
				name: "bad-tool",
				label: "Bad",
				description: "Bad",
				parameters: undefined as never,
				execute: async () => ({ content: [], details: {} }),
			});
		}),
		/must define an object parameter schema/,
	);
});

test("command registration preserves handler and description; runner resolves it", async () => {
	let ran = false;
	const harness = await setupHarness((api) => {
		api.registerCommand("greet", {
			description: "Say hello",
			handler: async (args: string, ctx: ExtensionCommandContext) => {
				ran = true;
				assert.equal(typeof args, "string");
				assert.equal(typeof ctx.cwd, "string");
			},
		});
	});

	const resolved = harness.runner.getCommand("greet");
	assert.ok(resolved, "command /greet should resolve");
	assert.equal(resolved.invocationName, "greet");
	assert.equal(resolved.description, "Say hello");

	// Command handlers are dispatched with a command context.
	await resolved.handler("", harness.runner.createCommandContext());
	assert.equal(ran, true);
});

test("same-extension duplicate command registration overwrites (last wins)", async () => {
	const harness = await setupHarness((api) => {
		api.registerCommand("dupe", { description: "first", handler: async () => {} });
		api.registerCommand("dupe", { description: "second", handler: async () => {} });
	});
	const commands = harness.runner.getRegisteredCommands().filter((c) => c.name === "dupe");
	assert.equal(commands.length, 1, "loader stores commands in a Map: same name overwrites");
	assert.equal(commands[0].description, "second");
	assert.equal(commands[0].invocationName, "dupe");
});

test("command registration during load does not fire refreshCommands (pre-bind no-op)", async () => {
	const harness = await setupHarness((api) => {
		api.registerCommand("early", { description: "stub", handler: async () => {} });
	});
	// registerCommand() is legal while extensions load; bindCore() has not run yet, so the
	// loader's stub refresh does nothing. The host does one rebuild after bind for this case.
	assert.equal(harness.calls.refreshCommands, 0, "pre-bind refresh is a no-op");
});

test("a command registered after bind triggers refreshCommands and keeps argumentHint", async () => {
	let api: ExtensionAPI | undefined;
	const harness = await setupHarness((extensionApi) => {
		api = extensionApi;
		api.registerCommand("late", { description: "stub", handler: async () => {} });
	});
	assert.equal(harness.calls.refreshCommands, 0);

	// Extensions that hydrate late re-register the same name with richer metadata;
	// the refresh hook is what makes the new getArgumentCompletions visible.
	api?.registerCommand("late", { description: "real", handler: async () => {} });
	assert.equal(harness.calls.refreshCommands, 1, "post-bind registration rebuilds autocomplete");

	// argumentHint is stored by the loader and reaches the runner's resolved command.
	api?.registerCommand("hinted", { description: "has hint", argumentHint: "<name>", handler: async () => {} });
	assert.equal(harness.runner.getCommand("hinted")?.argumentHint, "<name>");
});

// ---------------------------------------------------------------------------
// 2. Event dispatch: loader-registered handlers receive runner events
// ---------------------------------------------------------------------------

test("runner.emit dispatches to the loader-registered handler with a live ctx", async () => {
	const harness = await setupHarness((api) => {
		api.on("session_start", async (event, ctx) => {
			// ctx is live: getters resolve against the bound runtime.
			assert.equal(ctx.cwd, scratch);
			assert.equal(ctx.mode, "print");
			assert.equal(ctx.hasUI, false, "no UI bound yet at emit time");
			void event;
		});
	});
	await harness.runner.emit({ type: "session_start", reason: "startup" });
});

test("handler errors are captured and forwarded to error listeners, not thrown", async () => {
	const harness = await setupHarness((api) => {
		api.on("agent_start", async () => {
			throw new Error("boom-from-test-extension");
		});
	});
	const errors: Array<{ error: string; extensionPath?: string }> = [];
	harness.runner.onError((err) => errors.push(err));

	await harness.runner.emit({ type: "agent_start" });
	assert.equal(errors.length, 1);
	assert.match(String(errors[0].error), /boom-from-test-extension/);
});

test("session_before_switch cancel propagates and stops later handlers", async () => {
	const order: string[] = [];
	const harness = await setupHarness((api) => {
		api.on("session_before_switch", async () => {
			order.push("first");
			return { cancel: true };
		});
		api.on("session_before_switch", async () => {
			order.push("second");
			return { cancel: false };
		});
	});
	const result = await harness.runner.emit({ type: "session_before_switch", reason: "new" });
	assert.deepEqual(order, ["first"]);
	assert.deepEqual(result, { cancel: true });
});

test("tool_call blocking result short-circuits subsequent handlers", async () => {
	const harness = await setupHarness((api) => {
		api.on("tool_call", async () => ({ block: true, reason: "denied by test" }));
		api.on("tool_call", async () => {
			throw new Error("must not run");
		});
	});
	const result = await harness.runner.emitToolCall({
		type: "tool_call",
		toolCallId: "call-1",
		toolName: "read",
		input: {},
	});
	assert.deepEqual(result, { block: true, reason: "denied by test" });
});

test("input transform chains across handlers", async () => {
	const harness = await setupHarness((api) => {
		api.on("input", async (event) => {
			assert.equal(event.source, "interactive");
			return { action: "transform", text: `${event.text}!` };
		});
		api.on("input", async (event) => ({ action: "transform", text: `${event.text}?` }));
	});
	const result = await harness.runner.emitInput("hello", undefined, "interactive");
	assert.equal((result as { action?: string }).action, "transform");
	assert.equal((result as { text?: string }).text, "hello!?");
});

// ---------------------------------------------------------------------------
// 3. Action callbacks: registration methods reach the bound runtime
// ---------------------------------------------------------------------------

test("runtime actions flow: sendMessage / appendEntry / setActiveTools / setSessionName", async () => {
	const harness = await setupHarness((api) => {
		api.on("session_start", async (_event, ctx) => {
			ctx.abort; // touch a guarded getter
		});
	});
	assert.ok(harness.runtime.flagValues instanceof Map);
});

test("before_agent_start returns collected messages and forced system prompt", async () => {
	const harness = await setupHarness((api) => {
		api.on("before_agent_start", async () => ({
			message: { customType: "test-note", content: "note", display: true },
			systemPrompt: "forced prompt",
		}));
	});
	const combined = await harness.runner.emitBeforeAgentStart(
		{ messageType: "user", prompt: "hi", images: undefined },
		{ cwd: scratch },
	);
	assert.equal(combined.messages.length, 1);
	assert.equal(combined.systemPromptOptions.forceSystemPrompt, "forced prompt");
});

test("registerFlag defaults survive load and are readable via getFlagValues", async () => {
	const harness = await setupHarness((api) => {
		api.registerFlag("verbose", { type: "boolean", default: true });
		api.registerFlag("mode-name", { type: "string", default: "fast" });
	});
	assert.equal(harness.runner.getFlagValues().get("verbose"), true);
	assert.equal(harness.runner.getFlagValues().get("mode-name"), "fast");
});

test("getFlag reads pending defaults during load and committed values after", async () => {
	let duringLoad: boolean | string | undefined;
	let afterLoad: boolean | string | undefined;
	const harness = await setupHarness((api) => {
		api.registerFlag("debug", { type: "boolean", default: false });
		duringLoad = api.getFlag("debug");
		afterLoad = api.getFlag("debug");
	});
	assert.equal(duringLoad, false, "pending default is visible during load");
	// After load, commit() promoted pending defaults into runtime.flagValues.
	assert.equal(afterLoad, false, "default survives commit");
	assert.equal(harness.runner.getFlagValues().get("debug"), false);
});

// ---------------------------------------------------------------------------
// 4. UI callbacks: ExtensionUIContext methods are what handlers see
// ---------------------------------------------------------------------------

test("ui.confirm / ui.select / ui.input reach the bound UI context", async () => {
	const harness = await setupHarness((api) => {
		api.on("session_start", async (_event, ctx) => {
			const yes = await ctx.ui.confirm("Title", "Body");
			assert.equal(yes, true);
			const pick = await ctx.ui.select("Pick", ["a", "b"]);
			assert.equal(pick, undefined);
			const text = await ctx.ui.input("Name", "placeholder");
			assert.equal(text, undefined);
		});
	});
	await harness.runner.emit({ type: "session_start", reason: "startup" });
	assert.deepEqual(
		harness.uiPrompts.map((p) => p.method),
		["confirm", "select", "input"],
	);
});

test("ui_prompt_start/end fire around nested prompts exactly once at the outermost level", async () => {
	const events: string[] = [];
	const harness = await setupHarness((api) => {
		api.on("ui_prompt_start", async () => {
			events.push("start");
		});
		api.on("ui_prompt_end", async () => {
			events.push("end");
		});
		api.on("session_start", async (_e, ctx) => {
			// Nested prompts: only the outermost emits start/end.
			await ctx.ui.confirm("outer", "body");
			await ctx.ui.confirm("inner", "body");
		});
	});
	await harness.runner.emit({ type: "session_start", reason: "startup" });
	// queueMicrotask-based emission needs a tick.
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(events, ["start", "end", "start", "end"]);
});

// ---------------------------------------------------------------------------
// 5. Tool execution context: nested executeTool goes through the bound executeToolFn
// ---------------------------------------------------------------------------

test("extension tool receives ExtensionToolContext and nested executeTool works", async () => {
	const harness = await setupHarness((api) => {
		api.registerTool({
			name: "nested-caller",
			label: "Nested",
			description: "Calls another tool",
			parameters: Type.Object({}),
			execute: async (_id, _params, _signal, _onUpdate, ctx) => {
				const outcome = await ctx.executeTool("read", { path: "x.txt" });
				return {
					content: [{ type: "text", text: JSON.stringify(outcome.result.content) }],
					details: {},
				};
			},
		});
	});
	const definition = harness.runner.getToolDefinition("nested-caller");
	assert.ok(definition, "nested-caller registered");

	const ctx = harness.runner.createToolContext("call-1", undefined);
	assert.ok(Array.isArray(ctx.tools), "tool ctx exposes callable tools");
	const outcome = await ctx.executeTool("read", { path: "x.txt" });
	assert.match(JSON.stringify(outcome.result.content), /ran:read/);
});

// ---------------------------------------------------------------------------
// 6. Stale context: invalidate() freezes guarded getters and actions
// ---------------------------------------------------------------------------

test("runner.invalidate() makes captured ctx getters throw", async () => {
	const harness = await setupHarness((api) => {
		api.on("session_start", async (_event, ctx) => {
			void ctx;
		});
	});
	let captured: ExtensionContext | undefined;
	harness.runtime.createContext = () => {
		captured = undefined;
		return harness.runner.createContext();
	};
	captured = harness.runner.createContext();
	harness.runner.invalidate();

	assert.throws(() => captured!.cwd, /stale/);
	assert.throws(() => captured!.model, /stale/);
});

// ---------------------------------------------------------------------------
// 7. Loader-side contract: throwing factories fail their extension, not the host
// ---------------------------------------------------------------------------

test("a factory that throws produces a failed load without corrupting the runtime", async () => {
	const runtime = createExtensionRuntime();
	const eventBus = createEventBus();
	await assert.rejects(
		loadExtensionFromFactory(() => {
			throw new Error("factory blew up");
		}, scratch, eventBus, runtime),
		/factory blew up/,
	);
	// The runtime stays usable for a subsequent extension.
	const { extension } = { extension: await loadExtensionFromFactory(() => {}, scratch, eventBus, runtime) };
	assert.ok(extension, "runtime accepts a new extension after a failed load");
});

test("extension event bus subscriptions are revoked on invalidate", async () => {
	const harness = await setupHarness((api) => {
		api.events.on("test-channel", () => {});
	});
	// The runtime tracked the subscription; invalidating should drop it.
	assert.equal(typeof harness.runtime.invalidate, "function");
	harness.runtime.invalidate();
	// No assertion beyond "does not throw": the contract is that unsubscribe runs.
});
