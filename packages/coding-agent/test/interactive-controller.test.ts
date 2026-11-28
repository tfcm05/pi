/**
 * Interactive controller event-flow tests: agent-session events → chat rendering, keyboard
 * handling on the CustomEditor, and editor-slot selector lifecycle. These run against a minimal
 * `InteractiveHost`-shaped object, real `TuiMainScreen`,
 * and real `CustomEditor` — no PTY, no real session.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { Container, TuiMainScreen } from "pi-tui";
import { CustomEditor } from "../src/modes/interactive/components/editors/custom-editor.ts";
import type { InteractiveEditorHost, InteractiveEventHost } from "../src/modes/interactive/mode/interactive-host.ts";
import {
	addMessageToChat,
	handleEvent,
	setupKeyHandlers,
} from "../src/modes/interactive/mode/interactive-controller.ts";
import {
	clearAllQueues,
	getAllQueuedMessages,
	isExtensionCommand,
	restoreQueuedMessagesToEditor,
	showStatus,
	queueCompactionMessage,
} from "../src/modes/interactive/mode/interactive-ui-helpers.ts";
import { KeybindingsManager } from "../src/settings/keybindings.ts";
import { getEditorTheme, initTheme } from "../src/ui-kit/theme/theme.ts";

initTheme();

function makeHost() {
	// TuiMainScreen with an inert terminal so render frames never touch the real stdout.
	const terminal = {
		write: () => {},
		setProgramStatus: () => {},
		start: () => {},
		stop: () => {},
		hideCursor: () => {},
		showCursor: () => {},
	};
	const ui = new TuiMainScreen(terminal as never, false, undefined);
	const chatContainer = new Container();
	const keybindings = new KeybindingsManager();
	const editor = new CustomEditor(ui, getEditorTheme(), keybindings);

	const host: Record<string, unknown> = {
		ui,
		chatContainer,
		pendingMessagesContainer: new Container(),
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
	const { setupEditorSubmitHandler } = await import("../src/modes/interactive/mode/interactive-controller.ts");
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
