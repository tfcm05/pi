import { markComponentDirty } from "../../render/render-context.ts";
import type { Component } from "../../tui.ts";
import { visibleWidth } from "../../text/width.ts";
import { flattenLines, wrapTextWithAnsi } from "../../text/wrap.ts";
import { applyBackgroundToLine, truncateToWidth } from "../../text/truncate.ts";

export type TextOverflow = "wrap" | "clip";

export type TextOptions = {
	background?: (text: string) => string;
	overflow?: TextOverflow;
};

/**
 * Text component — one class for wrap and clip.
 * Retained line cache lives in RenderContext; this class has no private line cache.
 */
export class Text implements Component {
	private text: string;
	private paddingX: number;
	private paddingY: number;
	private customBgFn?: (text: string) => string;
	private overflow: TextOverflow;

	constructor(
		text: string = "",
		paddingX: number = 1,
		paddingY: number = 1,
		backgroundOrOptions?: ((text: string) => string) | TextOptions,
	) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		if (typeof backgroundOrOptions === "function") {
			this.customBgFn = backgroundOrOptions;
			this.overflow = "wrap";
		} else {
			this.customBgFn = backgroundOrOptions?.background;
			this.overflow = backgroundOrOptions?.overflow ?? "wrap";
		}
	}

	setText(text: string): void {
		// Renderers often set the same text on every update; keep the wrapped lines then.
		if (text === this.text) return;
		this.text = text;
		// Mark dirty directly — do not call polymorphic invalidate().
		// Loader.invalidate → updateDisplay → setText would otherwise recurse.
		markComponentDirty(this);
	}

	setCustomBgFn(customBgFn?: (text: string) => string): void {
		this.customBgFn = customBgFn;
		markComponentDirty(this);
	}

	setOverflow(overflow: TextOverflow): void {
		this.overflow = overflow;
		markComponentDirty(this);
	}

	setPaddingX(paddingX: number): void {
		this.paddingX = paddingX;
		markComponentDirty(this);
	}

	invalidate(): void {
		markComponentDirty(this);
	}

	render(width: number): string[] {
		if (!this.text || this.text.trim() === "") {
			return [];
		}

		const normalizedText = this.text.replace(/\t/g, "   ");
		const paddingX = Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2)));
		const contentWidth = Math.max(1, width - paddingX * 2);
		const leftMargin = " ".repeat(paddingX);
		const rightMargin = " ".repeat(paddingX);
		const emptyLine = " ".repeat(width);
		const padEmpty = (): string => (this.customBgFn ? applyBackgroundToLine(emptyLine, width, this.customBgFn) : emptyLine);

		const contentLines: string[] = [];
		if (this.overflow === "clip") {
			let singleLineText = normalizedText;
			const newlineIndex = normalizedText.indexOf("\n");
			if (newlineIndex !== -1) {
				singleLineText = normalizedText.substring(0, newlineIndex);
			}
			const displayText = truncateToWidth(singleLineText, contentWidth);
			contentLines.push(this.finishLine(leftMargin + displayText + rightMargin, width));
		} else {
			for (const line of wrapTextWithAnsi(normalizedText, contentWidth)) {
				contentLines.push(this.finishLine(leftMargin + line + rightMargin, width));
			}
		}

		const emptyLines: string[] = [];
		for (let i = 0; i < this.paddingY; i++) {
			emptyLines.push(padEmpty());
		}

		const result = [...emptyLines, ...contentLines, ...emptyLines];
		flattenLines(result);
		return result.length > 0 ? result : [""];
	}

	private finishLine(lineWithMargins: string, width: number): string {
		if (this.customBgFn) {
			return applyBackgroundToLine(lineWithMargins, width, this.customBgFn);
		}
		const visibleLen = visibleWidth(lineWithMargins);
		return lineWithMargins + " ".repeat(Math.max(0, width - visibleLen));
	}
}
