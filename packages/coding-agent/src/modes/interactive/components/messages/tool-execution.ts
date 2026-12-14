import type { AgentToolResult } from "pi-agent-core";
import {
	Box,
	type Component,
	Container,
	getCapabilities,
	Image,
	markComponentDirty,
	MouseRegion,
	Spacer,
	Text,
	type TUI,
	type TuiMouseEvent,
} from "pi-tui";
import type { ToolDefinition, ToolRenderContext, ToolRenderers } from "../../../../core/extensions/contract/types.ts";

/** What this component needs from a tool: how to draw it, without executing it. */
export type { ToolRenderers };

import {
	formatToolCallWithArgs,
	freezeToolTimer as freezeToolTimerState,
	getTextOutput as getRenderedTextOutput,
	moreLinesHint,
} from "../../../../tools/renderers/render-utils.ts";
import { ensurePngTranscoder } from "../../../../utils/image/image-convert.ts";
import { DeferredDisplay } from "../../view/streaming-content-coalesce.ts";
import { theme } from "../../../../ui-kit/theme/theme.ts";

const FALLBACK_PREVIEW_LINES = 10;

export interface ToolExecutionOptions {
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
}

export class ToolExecutionComponent extends Container {
	private readonly shell: Container | Text;
	private selfRenderHeight = 0;
	private callRendererComponent?: Component;
	private resultRendererComponent?: Component;
	private readonly rendererState = {};
	private readonly images: Array<{
		data: string;
		mimeType: string;
		widthCells: number;
		spacer: Spacer;
		component: Image;
	}> = [];
	private toolName: string;
	private toolCallId: string;
	private args: unknown;
	private expanded = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private outputPad: number;
	private isPartial = true;
	private toolDefinition?: ToolRenderers;
	private ui: TUI;
	private deferredDisplay: DeferredDisplay;
	private cwd: string;
	private executionStarted = false;
	private argsComplete = false;
	private result?: Parameters<ToolExecutionComponent["updateResult"]>[0];

	constructor(
		toolName: string,
		toolCallId: string,
		args: any,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolRenderers | ToolDefinition<any, any, any> | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.args = args;
		this.toolDefinition = toolDefinition;
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.outputPad = options.outputPad ?? 1;
		this.ui = ui;
		this.deferredDisplay = new DeferredDisplay(
			() => this.ui.requestRender(),
			() => this.updateDisplay(),
			() => markComponentDirty(this),
		);
		this.cwd = cwd;

		this.addChild(new Spacer(1));
		if (toolDefinition) {
			this.shell = toolDefinition.renderShell === "self" ? new Container() : new Box(this.outputPad, 1);
			this.addChild(this.shell);
		} else {
			this.shell = new Text("", this.outputPad, 1);
			this.addChild(this.createResultRegion(this.shell));
		}
		this.updateDisplay();
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
		return {
			args: this.args,
			toolCallId: this.toolCallId,
			invalidate: () => {
				this.invalidate();
				this.ui.requestRender();
			},
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionStarted,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.expanded,
			showImages: this.showImages,
			isError: this.result?.isError ?? false,
			durationMs: this.isPartial ? undefined : this.result?.durationMs,
			outputPad: this.outputPad,
		};
	}

	private createResultFallback(): Component | undefined {
		const output = this.getTextOutput();
		if (!output) {
			return undefined;
		}

		const lines = output.split("\n");
		const displayLines = this.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
		const remaining = lines.length - displayLines.length;
		let text = displayLines.map((line) => theme.fg("toolOutput", line)).join("\n");
		if (remaining > 0) text += `\n${moreLinesHint(remaining, theme)}`;
		return new Text(text, 0, 0);
	}

	private createResultRegion(component: Component): MouseRegion {
		return new MouseRegion(component, (event) => {
			if (!this.result || event.type !== "click" || event.button !== "left") return undefined;
			this.setExpanded(!this.expanded);
			return { handled: true };
		});
	}

	updateArgs(args: any): void {
		this.args = args;
		this.deferredDisplay.defer();
	}

	markExecutionStarted(): void {
		this.executionStarted = true;
		this.deferredDisplay.flush();
		this.ui.requestRender();
	}

	setArgsComplete(): void {
		this.argsComplete = true;
		this.deferredDisplay.flush();
		this.ui.requestRender();
	}

	updateResult(
		result: {
			content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			details?: any;
			isError: boolean;
			/** Execution time of a final result. */
			durationMs?: number;
		},
		isPartial = false,
	): void {
		this.result = result;
		this.isPartial = isPartial;
		if (!isPartial) this.freezeToolTimer();
		if (isPartial) this.deferredDisplay.defer();
		else this.deferredDisplay.flush();
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.deferredDisplay.flush();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		if (this.shell instanceof Text || this.shell instanceof Box) this.shell.setPaddingX(outputPad);
		this.deferredDisplay.flush();
	}

	setShowImages(show: boolean): void {
		this.showImages = show;
		this.deferredDisplay.flush();
	}

	setImageWidthCells(width: number): void {
		this.imageWidthCells = Math.max(1, Math.floor(width));
		this.deferredDisplay.flush();
	}

	/** Paint a deferred streaming frame now. Used when the turn ends and the row stays on screen. */
	flushPendingPaint(): void {
		this.deferredDisplay.applyIfDirty();
	}

	/** Drop a deferred frame. Used when the row is about to be discarded. */
	cancelPendingPaint(): void {
		this.deferredDisplay.drop();
	}

	/** Stop the row clock without waiting for another paint. */
	freezeToolTimer(): void {
		freezeToolTimerState(this.rendererState);
	}

	override invalidate(): void {
		super.invalidate();
		this.deferredDisplay.flush();
	}

	override render(width: number): string[] {
		this.deferredDisplay.applyIfDirty();
		if (this.shell instanceof Text || this.shell instanceof Box) return super.render(width);

		// A self-framed tool can suppress its row entirely, including the leading spacer.
		const lines = this.shell.render(width);
		this.selfRenderHeight = lines.length;
		if (lines.length) lines.unshift("");
		for (const { component } of this.images) {
			lines.push("");
			for (const line of component.render(width)) lines.push(line);
		}
		return lines;
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (this.shell instanceof Text || this.shell instanceof Box) return super.handleMouse(event);
		if (event.y <= 0 || event.y > this.selfRenderHeight) return undefined;
		return this.shell.handleMouse({
			...event,
			y: event.y - 1,
			height: this.selfRenderHeight,
		});
	}

	private updateDisplay(): void {
		const bg = this.isPartial ? "toolPendingBg" : this.result?.isError ? "toolErrorBg" : "toolSuccessBg";
		const { shell } = this;
		if (shell instanceof Text) {
			shell.setCustomBgFn((text) => theme.bg(bg, text));
			shell.setText(this.formatToolExecution());
		} else {
			if (shell instanceof Box) shell.setBgFn((text) => theme.bg(bg, text));
			shell.clear();
			const renderCall = this.toolDefinition?.renderCall;
			try {
				this.callRendererComponent = renderCall?.(this.args, theme, this.getRenderContext(this.callRendererComponent));
			} catch {
				this.callRendererComponent = undefined;
			}
			const call =
				this.callRendererComponent ?? new Text(formatToolCallWithArgs(this.toolName, this.args, theme, this.expanded), 0, 0);
			shell.addChild(this.createResultRegion(call));

			if (this.result) {
				const { content, details } = this.result;
				const renderResult = this.toolDefinition?.renderResult;
				try {
					this.resultRendererComponent = renderResult?.(
						{ content: content as AgentToolResult<unknown>["content"], details },
						{ expanded: this.expanded, isPartial: this.isPartial },
						theme,
						this.getRenderContext(this.resultRendererComponent),
					);
				} catch {
					this.resultRendererComponent = undefined;
				}
				const result = this.resultRendererComponent ?? this.createResultFallback();
				if (result) shell.addChild(this.createResultRegion(result));
			}
		}
		this.updateImages();
	}

	private updateImages(): void {
		// Keep matching images mounted, including their converted PNG data.
		let count = 0;
		if (this.result && this.showImages && getCapabilities().images) {
			const widthCells = this.imageWidthCells;
			for (const { type, data, mimeType } of this.result.content) {
				if (type !== "image" || !data || !mimeType) continue;
				const previous = this.images[count];
				if (previous?.data !== data || previous.mimeType !== mimeType || previous.widthCells !== widthCells) {
					const component = new Image(
						data,
						mimeType,
						{ fallbackColor: (s) => theme.fg("toolOutput", s) },
						{ maxWidthCells: widthCells },
					);
					const spacer = previous?.spacer ?? new Spacer(1);
					if (previous) this.replaceChild(this.children.indexOf(previous.component), component);
					else {
						this.addChild(spacer);
						this.addChild(component);
					}
					this.images[count] = { data, mimeType, widthCells, component, spacer };
					if (mimeType !== "image/png") {
						ensurePngTranscoder(() => {
							this.invalidate();
							this.ui.requestRender();
						});
					}
				}
				count++;
			}
		}
		while (this.images.length > count) {
			const { spacer, component } = this.images.pop()!;
			this.removeChild(component);
			this.removeChild(spacer);
		}
	}

	private getTextOutput(): string {
		return getRenderedTextOutput(this.result, this.showImages);
	}

	private formatToolExecution(): string {
		let text = theme.fg("toolTitle", theme.bold(this.toolName));
		const content = JSON.stringify(this.args, null, 2);
		if (content) {
			text += `\n\n${content}`;
		}
		const output = this.getTextOutput();
		if (output) {
			text += `\n${output}`;
		}
		return text;
	}
}
