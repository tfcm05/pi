import type { Component } from "../../tui.ts";
import { clipFirstLine } from "../../text/truncate.ts";

/**
 * Text component that truncates to fit viewport width
 */
export class TruncatedText implements Component {
	private text: string;
	private paddingX: number;
	private paddingY: number;

	constructor(text: string, paddingX: number = 0, paddingY: number = 0) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
	}

	invalidate(): void {
		// No cached state to invalidate currently
	}

	render(width: number): string[] {
		const emptyLine = " ".repeat(width);
		const line = clipFirstLine(this.text, width, this.paddingX);
		if (this.paddingY <= 0) return [line];
		const padding: string[] = [];
		for (let i = 0; i < this.paddingY; i++) padding.push(emptyLine);
		return padding.concat(line, padding);
	}
}
