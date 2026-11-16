/**
 * belowEditor factory widgets that only call requestRender must still refresh.
 * This is the pattern used by the workflow overview panel between the editor and footer.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Container,
	Text,
	TuiAltScreen,
	VStack,
	type Component,
	type Terminal,
} from "pi-tui";
import { setExtensionWidget } from "../src/modes/interactive/mode/interactive-extension-ui.ts";
import type { InteractiveExtensionUiHost } from "../src/modes/interactive/mode/interactive-host.ts";
import { initTheme } from "../src/ui-kit/theme/theme.ts";

initTheme();

class CaptureTerminal implements Terminal {
	columns: number;
	rows: number;
	readonly kittyProtocolActive = false;
	constructor(columns: number, rows: number) {
		this.columns = columns;
		this.rows = rows;
	}
	start(_onInput: (data: string) => void, _onResize: () => void): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(_data: string): void {}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}

function tick(ms = 50): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function visibleLines(tui: TuiAltScreen): string[] {
	return tui.getScreenLines().map((line) => line.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\]8;;\x07/g, "").trimEnd());
}

function indexOfInclusive(lines: string[], needle: string): number {
	return lines.findIndex((line) => line.includes(needle));
}

test("belowEditor factory widget refreshes after a bare requestRender", async () => {
	const terminal = new CaptureTerminal(80, 12);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
	const editorContainer = new Container();
	const footerContainer = new Container();
	const widgetContainerAbove = new Container();
	const widgetContainerBelow = new Container();
	editorContainer.addChild(new Text("> editor", 0, 0));
	footerContainer.addChild(new Text("STATUS", 0, 0));

	const host = {
		ui: tui,
		extensionWidgetsAbove: new Map<string, Component & { dispose?(): void }>(),
		extensionWidgetsBelow: new Map<string, Component & { dispose?(): void }>(),
		widgetContainerAbove,
		widgetContainerBelow,
	} as unknown as InteractiveExtensionUiHost;

	tui.setLayoutRoot(
		new VStack([
			{ component: new Text("transcript", 0, 0), basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: editorContainer, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
			{ component: widgetContainerBelow, basis: "auto", grow: 0, shrink: 0, minSize: 0 },
			{ component: footerContainer, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
		]),
	);

	let lines: string[] = [];
	setExtensionWidget(
		host,
		"workflow-tasks",
		(_tui) => ({
			render: () => lines,
			invalidate: () => {},
			dispose: () => {},
		}),
		{ placement: "belowEditor" },
	);

	tui.start();
	try {
		tui.renderNow();
		const first = visibleLines(tui);
		assert.ok(indexOfInclusive(first, "> editor") >= 0);
		assert.ok(indexOfInclusive(first, "STATUS") >= 0);
		assert.equal(indexOfInclusive(first, "正在运行"), -1, "first paint should be empty");

		lines = ["正在运行的工作流（1）：", "  ◆ demo  0/1 个 agent"];
		tui.requestRender();
		await tick(80);

		const after = visibleLines(tui);
		const editorRow = indexOfInclusive(after, "> editor");
		const panelRow = indexOfInclusive(after, "正在运行的工作流（1）：");
		const statusRow = indexOfInclusive(after, "STATUS");
		assert.ok(editorRow >= 0, "editor should stay visible");
		assert.ok(panelRow >= 0, "panel should appear after requestRender");
		assert.ok(statusRow >= 0, "status bar should stay visible");
		assert.ok(editorRow < panelRow && panelRow < statusRow, "panel should sit between the editor and the status bar");
		assert.ok(after.some((line) => line.includes("◆ demo  0/1 个 agent")));
	} finally {
		tui.stop();
	}
});
