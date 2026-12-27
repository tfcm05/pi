/**
 * Interactive controller event-flow tests: agent-session events → chat rendering, keyboard
 * handling on the CustomEditor, and editor-slot selector lifecycle. These run against a minimal
 * `InteractiveHost`-shaped object, real `TuiMainScreen` and real `CustomEditor`, without a PTY.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Container, ScrollView, TranscriptContainer, TuiMainScreen } from "pi-tui";
import { runWithCapturedExit } from "../src/cli/daemon-server.ts";
import { CustomEditor } from "../src/modes/interactive/components/editors/custom-editor.ts";
import { createMermaidMarkdownTransformer, ensureLovelyMermaidLoaded } from "../src/modes/interactive/components/render/mermaid.ts";
import type { InteractiveEditorHost, InteractiveEventHost } from "../src/modes/interactive/mode/interactive-host.ts";
import {
	addMessageToChat,
	handleBashCommand,
	handleEvent,
	handleSessionCommand,
	loadOlderContextUi,
	mountContextUiWindow,
	recalibrateTranscriptFromLayout,
	renderCurrentSessionState,
	renderInitialMessages,
	setupEditorSubmitHandler,
	setupKeyHandlers,
	shutdown,
	syncContextUiState,
} from "../src/modes/interactive/mode/interactive-controller.ts";
import {
	clearAllQueues,
	flushPendingBashComponents,
	getAllQueuedMessages,
	isExtensionCommand,
	restoreQueuedMessagesToEditor,
	showStatus,
	queueCompactionMessage,
	updatePendingMessagesDisplay,
} from "../src/modes/interactive/mode/interactive-ui-helpers.ts";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { createAgentSession } from "../src/session/sdk.ts";
import { KeybindingsManager } from "../src/settings/keybindings.ts";
import type { SessionEntry } from "../src/shared/schema/session-entry.ts";
import { getEditorTheme, getMarkdownTheme, initTheme, onThemeChange, setTheme } from "../src/ui-kit/theme/theme.ts";

initTheme();

function makeHost() {
	// TuiMainScreen with an inert terminal so render frames never touch the real stdout.
	const terminal = {
		columns: 80,
		write: () => {},
		setProgramStatus: () => {},
		start: () => {},
		stop: () => {},
		hideCursor: () => {},
		showCursor: () => {},
	};
	const ui = new TuiMainScreen(terminal as never, false, undefined);
	const chatContainer = new TranscriptContainer();
	const keybindings = new KeybindingsManager();
	const editor = new CustomEditor(ui, getEditorTheme(), keybindings);

	const host: Record<string, unknown> = {
		ui,
		chatContainer,
		pendingMessagesContainer: new Container(),
		pendingBashComponents: [],
		loadedResourcesContainer: new Container(),
		footerContainer: new Container(),
		footer: { invalidate: () => {} },
		customFooter: undefined,
		lastStatusMessage: "",
		lastStatusText: undefined,
		lastStatusSpacer: undefined,
		outputPad: 1,
		hideThinkingBlock: false,
		hiddenThinkingLabel: "Thinking...",
		toolOutputExpanded: true,
		workingVisible: false,
		isBashMode: false,
		lastEscapeTime: 0,
		anthropicSubscriptionWarningShown: false,
		autoTrustOnReloadCwd: undefined,
		getBuiltInCommandConflictDiagnostics: () => [],
		switchTuiMode: () => true,
		lastSigintTime: 0,
		managedToolStatusStarted: false,
		shutdownRequested: false,
		pendingTools: new Map(),
		contextUiRowMeans: { user: 3, assistant: 8, tool: 4, notice: 2 },
		compactionQueuedMessages: [] as Array<{ text: string; mode: "steer" | "followUp" }>,
		pendingUserInputs: [] as string[],
		entriesRenderedByBoundaryCompaction: new Set<string>(),
		defaultEditor: editor,
		editor,
		keybindings,
		extensionDialogs: [],
		streamingComponent: undefined,
		streamingMessage: undefined,
		streamingContentCoalescer: { cancel: () => {}, schedule: () => {} },
		getMarkdownThemeWithSettings: () => ({}) as never,
		mermaidMarkdownTransformer: (text: string) => text,
		settingsManager: {
			getShowTerminalProgress: () => false,
			isProjectTrusted: () => true,
			getShowImages: () => false,
			getImageWidthCells: () => undefined,
			getNotices: () => ({
				cacheMisses: false,
				cacheWarming: false,
				compactionCosts: false,
				reasoningDrops: false,
			}),
			getDoubleEscapeAction: () => "none",
		},
		programStatus: { handleEvent: () => {}, setBlocked: () => {} },
		activeStatusIndicator: undefined,
		statusIndicator: undefined,
		updateTerminalTitle: () => {},
		isInitialized: true,
		session: {
			_queue: { bashAbortControllers: new Set() },
			sessionManager: SessionManager.inMemory(),
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			isBashRunning: false,
			getSteeringMessages: () => [] as readonly string[],
			getFollowUpMessages: () => [] as readonly string[],
			clearQueue: () => ({ steering: [] as string[], followUp: [] as string[] }),
			extensionRunner: {
				getMarkdownTransformers: () => [],
				getMessageRenderer: () => undefined,
				getEntryRenderer: () => undefined,
				resolveToolRenderers: (_name: string, fallback: () => unknown) => fallback(),
				getCommand: () => undefined,
			},
			getToolDefinition: () => undefined,
		},
		sessionManager: { getCwd: () => "/tmp", getEntries: () => [] },
	};
	return {
		host: host as never as InteractiveEventHost & InteractiveEditorHost,
		chatContainer,
		ui,
		editor,
		keybindings,
	};
}

const ESC_KEY = "\x1b";
const ANSI_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const ANSI_COLOR_RE = new RegExp("\\u001b\\[[0-9;]*m", "g");

function stripAnsi(lines: string[]): string {
	return lines.join("\n").replace(ANSI_RE, "").replace(/\u001b\\\\/g, "").replace(ANSI_COLOR_RE, "").trim();
}

function chatText(chatContainer: Container): string {
	return chatContainer.children
		.map((child) => {
			try {
				return stripAnsi(child.render(80) as string[]);
			} catch {
				return "";
			}
		})
		.filter(Boolean)
		.join("\n");
}

test("only top-level diagrams schedule a Mermaid repaint, once per transformer", async () => {
	let ready = 0;
	const transform = createMermaidMarkdownTransformer({ getMode: () => "streaming", onReady: () => ready++ });
	const context = { messageType: "assistant", isStreaming: false, availableWidth: 80 } as const;
	const prose = "see [link]\r\n\r\n[link]: /test\r\n\r\n```js\n// mermaid\n```";
	const nested = "> ```mermaid\n> graph LR\n> A-->B\n> ```";
	const diagram = "~~~Mermaid example\ngraph LR\nA-->B\n~~~";
	for (const text of [prose, nested]) assert.equal(transform(text, context), text);
	assert.equal(transform(diagram, context), diagram);
	assert.equal(transform(diagram, context), diagram);
	await ensureLovelyMermaidLoaded();
	assert.equal(ready, 1);
	assert.notEqual(transform(diagram, context), diagram);
	assert.equal(transform(diagram, { ...context, availableWidth: 1 }), diagram);
	for (const text of [prose, nested]) assert.equal(transform(text, context), text);
});

test("interactive and signal shutdown both finish async disposal before releasing the daemon client", async () => {
	for (const fromSignal of [false, true]) {
		const { host, ui } = makeHost();
		const order: string[] = [];
		Object.assign(ui.terminal, { drainInput: async () => order.push("drain") });
		Object.assign(host, {
			runtimeHost: {
				async dispose() {
					await new Promise<void>((resolve) => setImmediate(resolve));
					order.push("disposed");
				},
			},
			settingsManager: { getFullscreenExitOutput: () => "transcript", getShowTerminalProgress: () => false },
			sessionManager: SessionManager.inMemory(),
			themeController: { disableAutoSync() {} },
			extensionTerminalInputSubscriptions: new Set(),
			statusContainer: new Container(),
			footer: { dispose() {} },
			footerDataProvider: { dispose() {} },
			signalCleanupHandlers: [],
			programResume: { clear: () => order.push("clear") },
			stopInteractiveTui: () => order.push("stop"),
			markTerminalRestored: () => order.push("release"),
		});
		assert.equal(await runWithCapturedExit(() => shutdown(host, { fromSignal })), 0);
		assert.deepEqual(
			order,
			fromSignal ? ["disposed", "drain", "stop", "release"] : ["drain", "clear", "stop", "disposed", "release"],
		);
	}
});

test("a stopped theme listener cannot repaint a later client or clear its replacement", (t) => {
	const calls: string[] = [];
	const first = onThemeChange(() => calls.push("first"));
	const second = onThemeChange(() => calls.push("second"));
	t.after(() => {
		second();
		initTheme();
	});
	first();
	setTheme("dark");
	second();
	setTheme("light");
	assert.deepEqual(calls, ["second"]);
});

test("first paint and /session count the whole file without opening compacted history", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-restore-ui-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const source = SessionManager.create(cwd, cwd);
	const old = source.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
	source.appendCompaction("abandoned", null, 10);
	source.branch(old);
	source.appendCompaction("current", null, 20);
	source.appendMessage({ role: "user", content: "live prompt", timestamp: 2 });
	source.flushSessionIndex();
	const sessionManager = SessionManager.open(source.getSessionFile()!);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	const { host, chatContainer } = makeHost();
	Object.assign(host, {
		session, sessionManager, settingsManager: session.settingsManager, getMarkdownThemeWithSettings: getMarkdownTheme,
	});
	renderInitialMessages(host);
	handleSessionCommand(host);
	const text = chatText(chatContainer);
	assert.match(text, /Session compacted 2 times/);
	assert.match(text, /User: 2/);
	assert.match(text, /live prompt/);
	assert.doesNotMatch(text, /old prompt/);
	assert.ok(sessionManager.getColdEntryIds().has(old));
});

test("boundary compaction renders retained and appended entries once without a history read", async (t) => {
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendMessage({ role: "user", content: "discarded", timestamp: 1 });
	const kept = sessionManager.appendMessage({ role: "user", content: "retained", timestamp: 2 });
	sessionManager.appendMessage({ role: "system", content: "omitted", timestamp: 3 });
	const branch = t.mock.method(sessionManager, "getBranch");
	const { host, chatContainer } = makeHost();
	Object.assign(host, { sessionManager, getMarkdownThemeWithSettings: getMarkdownTheme });
	const cut = sessionManager.appendCompaction("checkpoint", kept, 42);
	const one = sessionManager.appendCustomMessageEntry("note", "after one", true);
	const two = sessionManager.appendCustomMessageEntry("note", "after two", true);
	for (const id of [cut, one, two]) {
		await handleEvent(host, { type: "entry_appended", entry: sessionManager.getEntry(id)! });
	}
	const text = chatText(chatContainer);
	assert.match(text, /retained.*checkpoint.*after one.*after two/s);
	assert.doesNotMatch(text, /discarded|omitted/);
	assert.equal(text.match(/after /g)?.length, 2);
	assert.equal(host.entriesRenderedByBoundaryCompaction.size, 0);
	const last = sessionManager.appendCompaction("final cut", two, 53);
	await handleEvent(host, { type: "entry_appended", entry: sessionManager.getEntry(last)! });
	assert.match(chatText(chatContainer), /after two.*final cut/s);
	assert.equal(branch.mock.callCount(), 0);
});

test("completed compaction shows one billing notice after the summary and preserves model order", async () => {
	const sessionManager = SessionManager.inMemory();
	const firstKeptEntryId = sessionManager.appendMessage({ role: "user", content: "retained", timestamp: 1 });
	const usage = {
		input: 30, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 42,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const id = sessionManager.appendCompaction("checkpoint", firstKeptEntryId, 81, undefined, true, usage);
	const { host, chatContainer } = makeHost();
	Object.assign(host, { sessionManager, getMarkdownThemeWithSettings: getMarkdownTheme });
	Object.assign(host.settingsManager, { getNotices: () => ({ compactionCosts: true }) });
	await handleEvent(host, {
		type: "compaction_end", reason: "manual", aborted: false, willRetry: false,
		result: { firstKeptEntryId, summary: "checkpoint", tokensBefore: 81, usage },
	});
	const text = chatText(chatContainer);
	assert.match(text, /retained.*checkpoint.*Compaction: 42 tokens billed/s);
	assert.equal(text.match(/tokens billed/g)?.length, 1);
	assert.deepEqual(host.contextUiEntries.map((entry) => entry.id), [id, firstKeptEntryId]);
});

const assistantMessage = (content: object[]) =>
	({
		role: "assistant",
		content,
		api: "test",
		provider: "test",
		model: "test",
		usage: {},
		stopReason: "toolUse",
		timestamp: 0,
	}) as never;

test("message_start assistant creates a streaming component and mounts it", async () => {
	const { host, chatContainer } = makeHost();
	await handleEvent(host, {
		type: "message_start",
		message: assistantMessage([{ type: "text", text: "Working on it" }]),
	});
	assert.ok((host as { streamingComponent?: unknown }).streamingComponent, "streaming component set");
	assert.match(chatText(chatContainer), /Working on it/);
});

test("tool lifecycle: start adds a pending row, end removes it from pendingTools", async () => {
	const { host, chatContainer } = makeHost();
	const message = assistantMessage([
		{ type: "text", text: "Reading" },
		{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } },
	]);
	await handleEvent(host, { type: "message_start", message });
	const pending = (host as { pendingTools: Map<string, unknown> }).pendingTools;
	assert.equal(pending.size, 0, "tool row only appears on tool_execution_start, not on message_start");

	await handleEvent(host, { type: "tool_execution_start", toolCallId: "tc1", toolName: "read", args: { path: "a.ts" } });
	assert.ok(pending.has("tc1"), "start registers a pending tool row");
	assert.match(chatText(chatContainer), /read a\.ts/);

	await handleEvent(host, {
		type: "tool_execution_end",
		toolCallId: "tc1",
		toolName: "read",
		result: { content: [{ type: "text", text: "file content" }] },
		isError: false,
	});
	assert.equal(pending.size, 0, "end clears the pending row");
});

test("a tool delta updates its own row and still mounts new calls in the live partial", async (t) => {
	const { host, chatContainer } = makeHost();
	const calls = ["a", "b"].map((id) => ({ type: "toolCall", id, name: "read", arguments: { path: id } }));
	const message = assistantMessage(calls);
	await handleEvent(host, { type: "message_start", message });
	const delta = (contentIndex: number) =>
		handleEvent(host, {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "toolcall_delta", contentIndex, partial: message, delta: "" },
		});
	await delta(0);
	const first = host.pendingTools.get("a");
	assert.ok(first);
	const updates = t.mock.method(first, "updateArgs");
	calls[1].arguments = { path: "updated.ts" };
	calls.push({ type: "toolCall", id: "c", name: "read", arguments: { path: "next.ts" } });
	await delta(1);
	assert.equal(updates.mock.callCount(), 0);
	assert.deepEqual([...host.pendingTools.keys()], ["a", "b", "c"]);
	assert.match(chatText(chatContainer), /updated\.ts[\s\S]*next\.ts/);
	calls[0].arguments.path = "edited.ts";
	await delta(0);
	assert.match(chatText(chatContainer), /edited\.ts/);
});

test("restored tool failures and live aborts use the same retry count without leaving pending rows", async () => {
	const { host, chatContainer } = makeHost();
	Object.assign(host.session, { retryAttempt: 2 });
	const call = { type: "toolCall", id: "read1", name: "read", arguments: { path: "bad.ts" } };
	const message = assistantMessage([call]);
	await handleEvent(host, { type: "message_start", message });
	await handleEvent(host, { type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
	Object.assign(message, { stopReason: "aborted" });
	await handleEvent(host, { type: "message_end", message });
	assert.match(chatText(chatContainer), /Aborted after 2 retry attempts/);
	assert.equal(host.pendingTools.size, 0);
	chatContainer.clear();
	host.contextUiEntries = [{ type: "message", id: "a", parentId: null, timestamp: new Date(0).toISOString(), message }];
	host.contextUiStart = 0;
	mountContextUiWindow(host);
	assert.match(chatText(chatContainer), /Aborted after 2 retry attempts/);
	assert.equal(host.pendingTools.size, 0);
});

test("scrollbar calibration consumes measured transcript heights without rendering messages", (t) => {
	const { host, chatContainer } = makeHost();
	const entries = Array.from({ length: 52 }, (_, i): SessionEntry => ({
		type: "message", id: String(i), parentId: null, timestamp: new Date(0).toISOString(),
		message: { role: "user", content: `q${i}`, timestamp: i },
	}));
	syncContextUiState(host, entries, false);
	mountContextUiWindow(host);
	const index = chatContainer.transcriptIndex;
	index.beginLayout(80);
	const render = t.mock.method(chatContainer.children[2]!, "render");
	recalibrateTranscriptFromLayout(host);
	assert.equal(render.mock.callCount(), 0);
	assert.equal(host.contextUiMeasuredWidth, 0);
	const rows = chatContainer.render(80).length;
	recalibrateTranscriptFromLayout(host);
	assert.equal(render.mock.callCount(), 1);
	assert.equal(host.contextUiMeasuredWidth, 80);
	assert.equal(host.transcriptVirtualAbove, (rows - index.prefix(2)) / 48 * 4);
	syncContextUiState(host, entries, false);
	assert.equal(host.contextUiMeasuredWidth, 0, "a new window at the same width must recalibrate");
});

test("prepending history cannot freeze or replace a pending tool, even with a reused call id", async (t) => {
	const { host, chatContainer } = makeHost();
	host.contextUiStart = 1;
	host.contextUiEntries = [
		{
			type: "message",
			id: "old",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message: assistantMessage([{ type: "toolCall", id: "id", name: "read", arguments: { path: "old.ts" } }]),
		},
		{ type: "custom", id: "recent", parentId: "old", timestamp: new Date(1).toISOString(), customType: "metadata" },
	];
	mountContextUiWindow(host);
	const call = { toolCallId: "id", toolName: "read", args: { path: "live.ts" } };
	await handleEvent(host, { type: "tool_execution_start", ...call });
	const row = host.pendingTools.get("id");
	assert.ok(row);
	const freeze = t.mock.method(row, "freezeToolTimer");
	loadOlderContextUi(host);
	assert.equal(freeze.mock.callCount(), 0);
	assert.equal(host.pendingTools.get("id"), row);
	const result = { content: [{ type: "text", text: "finished" }] };
	await handleEvent(host, { type: "tool_execution_end", ...call, result, isError: false });
	assert.equal(host.pendingTools.size, 0);
	assert.match(chatText(chatContainer), /old\.ts[\s\S]*live\.ts[\s\S]*finished/);
});

test("both the initial window and a prepended page keep the call for a leading tool result", () => {
	const { host, chatContainer } = makeHost();
	const entries: SessionEntry[] = [];
	const entry = () => ({ id: String(entries.length), parentId: null, timestamp: new Date(0).toISOString() });
	for (const [id, size] of [["older", 24], ["recent", 48]] as const) {
		entries.push({
			...entry(),
			type: "message",
			message: assistantMessage([{ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } }]),
		});
		entries.push({ ...entry(), type: "custom", customType: "metadata" });
		entries.push({
			...entry(),
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [{ type: "text", text: `${id} result` }],
				isError: false,
				timestamp: 0,
			},
		});
		for (let i = 1; i < size; i++) {
			entries.push({ ...entry(), type: "message", message: { role: "user", content: "next", timestamp: i } });
		}
	}
	syncContextUiState(host, entries, false);
	mountContextUiWindow(host);
	assert.match(chatText(chatContainer), /recent result/);
	assert.doesNotMatch(chatText(chatContainer), /older result/);
	const view = new ScrollView(chatContainer);
	host.transcriptScrollView = view;
	const before = chatContainer.render(80);
	view.updateLayout(before.length, 10, () => {});
	view.scrollTo(2); // first row after the hint and its spacer
	loadOlderContextUi(host);
	assert.ok(chatContainer.transcriptIndex.allMeasured());
	assert.equal(chatContainer.transcriptIndex.totalHeight(), view.contentHeight);
	const after = chatContainer.render(80);
	assert.equal(view.contentHeight, after.length);
	assert.deepEqual(after.slice(view.scrollTop), before.slice(2));
	assert.deepEqual(chatText(chatContainer).match(/\w+ result/g), ["older result", "recent result"]);
	assert.equal(host.contextUiStart, 0);
	assert.equal(host.pendingTools.size, 0);
});

test("agent_start clears pending tools and restores the escape handler", async () => {
	const { host } = makeHost();
	const h = host as {
		pendingTools: Map<string, unknown>;
		retryEscapeHandler?: () => void;
		defaultEditor: { onEscape?: () => void };
	};
	h.pendingTools.set("stale", { freezeToolTimer() {} });
	const retryHandler = () => {};
	h.retryEscapeHandler = retryHandler;

	await handleEvent(host, { type: "agent_start" });

	assert.equal(h.pendingTools.size, 0, "agent_start clears pendingTools");
	assert.equal(h.defaultEditor.onEscape, retryHandler, "main escape handler restored");
	assert.equal(h.retryEscapeHandler, undefined, "retry handler consumed");
});

test("user message_start renders the text and updates pending display", async () => {
	const { host, chatContainer } = makeHost();
	await handleEvent(host, {
		type: "message_start",
		message: { role: "user", content: [{ type: "text", text: "hi there" }], timestamp: 0 } as never,
	});
	assert.match(chatText(chatContainer), /hi there/);
});

test("addMessageToChat renders a user message", () => {
	const { host, chatContainer } = makeHost();
	addMessageToChat(host, { role: "user", content: "plain hello", timestamp: 0 } as never);
	assert.match(chatText(chatContainer), /plain hello/);
});

test("isExtensionCommand consults the session's extension runner", () => {
	const { host } = makeHost();
	assert.equal(isExtensionCommand(host, "not a command"), false);
	assert.equal(isExtensionCommand(host, "/unknown"), false);
});

test("showStatus appends a dim status line to the chat", () => {
	const { host, chatContainer } = makeHost();
	showStatus(host, "some status");
	assert.match(chatText(chatContainer), /some status/);
});

test("steering/follow-up queue helpers round-trip through session + compaction queues", () => {
	const { host } = makeHost();
	const h = host as {
		session: {
			getSteeringMessages: () => readonly string[];
			getFollowUpMessages: () => readonly string[];
			clearQueue: () => { steering: string[]; followUp: string[] };
		};
		compactionQueuedMessages: Array<{ text: string; mode: "steer" | "followUp" }>;
	};

	h.compactionQueuedMessages.push({ text: "steer-1", mode: "steer" }, { text: "follow-1", mode: "followUp" });
	const all = getAllQueuedMessages(host);
	assert.deepEqual(all.steering, ["steer-1"]);
	assert.deepEqual(all.followUp, ["follow-1"]);

	const cleared = clearAllQueues(host);
	assert.deepEqual(cleared, { steering: ["steer-1"], followUp: ["follow-1"] });
	assert.equal(h.compactionQueuedMessages.length, 0);
});

test("queueCompactionMessage parks text until compaction ends and reports status", () => {
	const { host, chatContainer } = makeHost();
	queueCompactionMessage(host, "later-message", "steer");
	const h = host as { compactionQueuedMessages: Array<{ text: string; mode: string }> };
	assert.deepEqual(h.compactionQueuedMessages, [{ text: "later-message", mode: "steer" }]);
	assert.match(chatText(chatContainer), /Queued message for after compaction/);
});

test("restoreQueuedMessagesToEditor with empty queues reports 0 and does not touch the editor", () => {
	const { host } = makeHost();
	let setTextCalls = 0;
	const h = host as { editor: { setText: (t: string) => void } };
	const original = h.editor.setText;
	h.editor.setText = (t: string) => {
		setTextCalls++;
		original(t);
	};
	assert.equal(restoreQueuedMessagesToEditor(host), 0);
	assert.equal(setTextCalls, 0, "empty queues never rewrite the editor");
});

test("bash mode follows the first nonblank character in the default editor and copied change callbacks", () => {
	const { host, editor } = makeHost();
	setupKeyHandlers(host);
	const change = editor.onChange!;
	editor.setText(" \n\u3000\n  !echo\ntail");
	assert.equal(host.isBashMode, true);
	const border = editor.borderColor;
	editor.handleInput("x");
	assert.equal(editor.borderColor, border);
	editor.handleInput("\r");
	assert.equal(host.isBashMode, false);

	// A custom editor can invoke the copied callback with text unrelated to the default editor.
	change("\n\t!!pwd");
	assert.equal(host.isBashMode, true);
	change(" \n\u3000");
	assert.equal(host.isBashMode, false);
	const changes: string[] = [];
	editor.onChange = (text) => {
		changes.push(text);
		change(text);
	};
	editor.setText("first\n!second");
	editor.handleInput("x");
	assert.deepEqual(changes, ["first\n!second", "first\n!secondx"]);
	assert.equal(host.isBashMode, false);

	editor.onChange = change;
	editor.getText = () => "!overridden";
	editor.handleInput("y");
	assert.equal(host.isBashMode, true);
});

test("waiting for user_bash blocks a second submission and Escape prevents late local execution", async (t) => {
	const { host, editor, chatContainer } = makeHost();
	const cwd = mkdtempSync(join(tmpdir(), "pi-bash-gate-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const sessionManager = SessionManager.inMemory(cwd);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager });
	t.after(() => session.dispose());
	Object.assign(host, { session, sessionManager });
	setupKeyHandlers(host);
	setupEditorSubmitHandler(host);
	const decision = Promise.withResolvers<undefined>();
	const hook = t.mock.method(session.extensionRunner, "emitUserBash", () => decision.promise);
	const execute = t.mock.method(session, "executeBash", async () => ({ output: "", exitCode: 0, cancelled: false, truncated: false }));
	const first = editor.onSubmit!("!first");
	assert.equal(session.isBashRunning, true);
	await editor.onSubmit!("!!second");
	assert.equal(editor.getText(), "!!second");
	assert.match(chatText(chatContainer), /already running/);
	assert.equal(hook.mock.callCount(), 1);
	editor.handleInput(ESC_KEY);
	await first;
	assert.equal(session.isBashRunning, false);
	decision.resolve(undefined);
	await editor.onSubmit!("!!second");
	assert.equal(execute.mock.callCount(), 1);
	assert.equal(execute.mock.calls[0].arguments[0], "second");
	assert.equal(host.bashComponent, undefined);
});

test("switching sessions discards queued bash output and late extension decisions", async () => {
	const { host, editor, chatContainer } = makeHost();
	setupKeyHandlers(host);
	setupEditorSubmitHandler(host);
	const recorded: string[] = [];
	const response = { result: { output: "old output", exitCode: 0, cancelled: false, truncated: false } };
	const wait = Promise.withResolvers<typeof response>();
	Object.assign(host.session, {
		isStreaming: true,
		recordBashResult: (command: string) => recorded.push(command),
		extensionRunner: { emitUserBash: async () => response },
	});
	await handleBashCommand(host, "queued");
	assert.equal(host.pendingBashComponents.length, 1);
	assert.match(chatText(host.pendingMessagesContainer), /old output/);
	queueCompactionMessage(host, "later", "steer");
	updatePendingMessagesDisplay(host);
	assert.match(chatText(host.pendingMessagesContainer), /Steering: later/);
	assert.equal(chatText(host.pendingMessagesContainer).match(/old output/g)?.length, 1);
	clearAllQueues(host);
	updatePendingMessagesDisplay(host);
	assert.deepEqual(host.pendingMessagesContainer.children, host.pendingBashComponents);
	Object.assign(host.session.extensionRunner, { emitUserBash: () => wait.promise });
	const pending = editor.onSubmit!("!!late");
	Object.assign(host, { session: { ...host.session, isStreaming: false }, sessionManager: SessionManager.inMemory() });
	renderCurrentSessionState(host);
	editor.setText("!new input");
	flushPendingBashComponents(host);
	wait.resolve(response);
	await pending;
	assert.deepEqual(recorded, ["queued"]);
	assert.doesNotMatch(chatText(chatContainer), /queued|late|old output/);
	assert.equal(host.isBashMode, true);
});

test("late bash output and completion cannot target the replacement command", async (t) => {
	const { host, chatContainer } = makeHost();
	const result = { output: "", exitCode: 0, cancelled: false, truncated: false };
	const old = Promise.withResolvers<typeof result>();
	const current = Promise.withResolvers<typeof result>();
	const oldStarted = Promise.withResolvers<(chunk: string) => void>();
	const currentStarted = Promise.withResolvers<(chunk: string) => void>();
	Object.assign(host.session, {
		extensionRunner: { emitUserBash: async () => undefined },
		executeBash(command: string, onChunk: (chunk: string) => void) {
			(command === "old" ? oldStarted : currentStarted).resolve(onChunk);
			return command === "old" ? old.promise : current.promise;
		},
	});
	const first = handleBashCommand(host, "old");
	const oldChunk = await oldStarted.promise;
	const oldRow = host.bashComponent;
	t.after(() => oldRow?.setComplete(undefined, true));
	assert.match(chatText(chatContainer), /Running/);
	Object.assign(host, { session: { ...host.session }, sessionManager: SessionManager.inMemory() });
	renderCurrentSessionState(host);
	assert.equal(host.bashComponent, undefined);
	assert.ok(oldRow);
	assert.doesNotMatch(stripAnsi(oldRow.render(80)), /Running/);
	const second = handleBashCommand(host, "current");
	const currentChunk = await currentStarted.promise;
	oldChunk("old output");
	old.resolve({ ...result, exitCode: 9 });
	await first;
	currentChunk("new output");
	current.resolve(result);
	await second;
	assert.match(chatText(chatContainer), /new output/);
	assert.doesNotMatch(chatText(chatContainer), /old output|exit 9|Running/);
});

test("double escape with action=none never opens a selector", async () => {
	const { host, editor, keybindings } = makeHost();
	const h = host as {
		defaultEditor: CustomEditor;
		settingsManager: { getDoubleEscapeAction: () => string };
		extensionDialogs: unknown[];
	};
	h.settingsManager.getDoubleEscapeAction = () => "none";

	setupKeyHandlers(host);
	editor.handleInput(ESC_KEY);
	await new Promise((r) => setTimeout(r, 10));
	editor.handleInput(ESC_KEY);
	await new Promise((r) => setTimeout(r, 10));

	assert.equal(h.extensionDialogs.length, 0, "no dialog stack entry");
});

test("escape while bash is running aborts bash instead of opening selectors", async () => {
	const { host, editor, keybindings } = makeHost();
	let aborted = 0;
	const h = host as { session: { isStreaming: boolean; isBashRunning: boolean; abortBash: () => void } };
	h.session.isBashRunning = true;
	h.session.abortBash = () => {
		aborted++;
	};

	setupKeyHandlers(host);
	editor.handleInput(ESC_KEY);

	assert.equal(aborted, 1);
});

test("editor submit while streaming steers through session.prompt", async () => {
	const { host, editor } = makeHost();
	const h = host as {
		session: { isStreaming: boolean; isCompacting: boolean; prompt: (text: string, options?: unknown) => Promise<void> };
	};
	const prompts: Array<{ text: string; options?: unknown }> = [];
	h.session.isStreaming = true;
	h.session.prompt = async (text, options) => {
		prompts.push({ text, options });
	};

	// Use the exported submit handler wiring instead of the full setup (which needs more UI).
	setupEditorSubmitHandler(host);
	editor.setText("steer me");
	await editor.onSubmit?.("steer me");

	assert.equal(prompts.length, 1);
	assert.deepEqual(prompts[0], { text: "steer me", options: { streamingBehavior: "steer" } });
});

test("queue_update event refreshes the pending messages display", async () => {
	const { host, chatContainer } = makeHost();
	const h = host as {
		session: { getSteeringMessages: () => readonly string[]; getFollowUpMessages: () => readonly string[] };
		pendingMessagesContainer: Container;
	};
	h.session.getSteeringMessages = () => ["queued-one"];

	await handleEvent(host, { type: "queue_update", steering: ["queued-one"], followUp: [] });

	const text = [...h.pendingMessagesContainer.children]
		.map((c) => stripAnsi((c as { render: (w: number) => string[] }).render(80)))
		.join("\n");
	assert.match(text, /Steering: queued-one/);
	assert.match(text, /to edit all queued messages/);
	assert.ok(chatContainer.children.length >= 0);
});

test("/continue resumes the interrupted turn without adding a message", async () => {
	const { host, editor } = makeHost();
	Object.assign(host, { statusContainer: new Container() });
	const h = host as { pendingUserInputs: string[] };
	let calls = 0;
	Object.assign(host.session, {
		async _continueInterrupted() {
			calls++;
			return true;
		},
	});
	setupEditorSubmitHandler(host);
	editor.setText("/continue");
	await editor.onSubmit?.("/continue");
	assert.equal(editor.getText(), "");
	assert.equal(calls, 1);
	assert.deepEqual(h.pendingUserInputs, []);
});

test("/continue warns when there is nothing to continue", async () => {
	const { host, editor, chatContainer } = makeHost();
	Object.assign(host, { statusContainer: new Container() });
	Object.assign(host.session, { async _continueInterrupted() { return false; } });
	setupEditorSubmitHandler(host);
	editor.setText("/continue");
	await editor.onSubmit?.("/continue");
	assert.match(chatText(chatContainer), /Nothing to continue/);
});
