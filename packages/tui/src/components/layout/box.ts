import { cachedComponentLines, getRenderingContext, markComponentDirty } from "../../render/render-context.ts";
import {
	Container,
	type Component,
	type TuiMouseDispatchResult,
	type TuiMouseEvent,
} from "../../tui.ts";
import { visibleWidth } from "../../text/width.ts";
import { flattenLines } from "../../text/wrap.ts";

/**
 * Box — Container with padding and optional background.
 * Child tree / mouse layout come from Container; this only adds insets and bg.
 */
export class Box extends Container {
	private paddingX: number;
	private paddingY: number;
	private bgFn?: (text: string) => string;

	constructor(paddingX = 1, paddingY = 1, bgFn?: (text: string) => string) {
		super();
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.bgFn = bgFn;
	}

	setBgFn(bgFn?: (text: string) => string): void {
		this.bgFn = bgFn;
		markComponentDirty(this);
	}

	setPaddingX(paddingX: number): void {
		this.paddingX = paddingX;
		markComponentDirty(this);
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		const contentWidth = Math.max(1, event.width - this.paddingX * 2);
		const contentY = event.y - this.paddingY;
		const contentX = event.x - this.paddingX;
		if (contentY < 0 || contentX < 0 || contentX >= contentWidth) return undefined;
		return super.handleMouse({
			...event,
			x: contentX,
			y: contentY,
			width: contentWidth,
			height: Math.max(0, event.height - this.paddingY * 2),
		});
	}

	override render(width: number): string[] {
		if (this.children.length === 0) {
			return [];
		}

		const contentWidth = Math.max(1, width - this.paddingX * 2);
		const leftPad = " ".repeat(this.paddingX);

		const childLines: string[] = [];
		const mouseChildren: Array<{ component: Component; height: number }> = [];
		const retained = getRenderingContext();
		const base = (retained?.placementOrigin() ?? 0) + this.paddingY;
		let y = 0;
		for (const child of this.children) {
			retained?.setPlacementOrigin(base + y);
			const lines = cachedComponentLines(retained, child, contentWidth);
			retained?.place(child, base + y, lines.length);
			mouseChildren.push({ component: child, height: lines.length });
			for (const line of lines) {
				childLines.push(line);
			}
			y += lines.length;
		}
		this.setMouseLayout(contentWidth, mouseChildren);

		if (childLines.length === 0) {
			return [];
		}

		const result: string[] = [];
		for (let i = 0; i < this.paddingY; i++) {
			result.push(this.applyBg("", width));
		}
		for (const line of childLines) {
			result.push(this.applyBg(leftPad + line, width));
		}
		for (let i = 0; i < this.paddingY; i++) {
			result.push(this.applyBg("", width));
		}

		flattenLines(result);
		return result;
	}

	private applyBg(line: string, width: number): string {
		const visLen = visibleWidth(line);
		const padNeeded = Math.max(0, width - visLen);
		const padded = line + " ".repeat(padNeeded);
		return this.bgFn ? this.bgFn(padded) : padded;
	}
}
