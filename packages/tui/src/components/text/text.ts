import { markComponentDirty } from "../../render/render-context.ts";
import type { Component } from "../../tui.ts";
import { applyBackgroundToLine, clipFirstLine } from "../../text/truncate.ts";
import { flattenLines, wrapTextWithAnsi } from "../../text/wrap.ts";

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
		const emptyLine = " ".repeat(width);
		let lines: string[];
		if (this.overflow === "clip") {
			lines = [clipFirstLine(normalizedText, width, paddingX, this.customBgFn)];
		} else {
			const margin = " ".repeat(paddingX);
			lines = wrapTextWithAnsi(normalizedText, Math.max(1, width - paddingX * 2));
			for (let i = 0; i < lines.length; i++) {
				lines[i] = applyBackgroundToLine(margin + lines[i] + margin, width, this.customBgFn);
			}
		}

		if (this.paddingY > 0) {
			const padding: string[] = [];
			for (let i = 0; i < this.paddingY; i++) {
				const bg = this.customBgFn;
				padding.push(bg ? bg(emptyLine) : emptyLine);
			}
			lines = padding.concat(lines, padding);
		}
		flattenLines(lines);
		return lines.length > 0 ? lines : [""];
	}
}
