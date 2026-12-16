/**
 * Shared utility for truncating text to visual lines (accounting for line wrapping).
 * Used by tool renderers and bash-execution.ts for consistent behavior.
 */

import { type Component, Text, truncateToWidth } from "pi-tui/dist/runtime.js";

export interface VisualTruncateResult {
	/** The visual lines to display */
	visualLines: string[];
	/** Number of visual lines that were skipped (hidden) */
	skippedCount: number;
}

/**
 * Truncate text to a maximum number of visual lines.
 * This accounts for line wrapping based on terminal width.
 *
 * @param text - The text content (may contain newlines)
 * @param maxVisualLines - Maximum number of visual lines to show
 * @param width - Terminal/render width
 * @param paddingX - Horizontal padding for Text component (default 0).
 *                   Use 0 when result will be placed in a Box (Box adds its own padding).
 *                   Use 1 when result will be placed in a plain Container.
 * @param keep - Which visual lines to keep: the last ones (default) or the first ones.
 * @returns The truncated visual lines and count of skipped lines
 */
export function truncateToVisualLines(
	text: string,
	maxVisualLines: number,
	width: number,
	paddingX: number = 0,
	keep: "start" | "end" = "end",
): VisualTruncateResult {
	if (!text) return { visualLines: [], skippedCount: 0 };
	const lines = new Text(text, paddingX, 0).render(width);
	if (lines.length <= maxVisualLines) return { visualLines: lines, skippedCount: 0 };
	return {
		visualLines: keep === "start" ? lines.slice(0, maxVisualLines) : lines.slice(-maxVisualLines),
		skippedCount: lines.length - maxVisualLines,
	};
}

/** Shared only by successive snapshots of one running command. */
export interface PreviewMeasurements {
	width?: number;
	rows?: Map<string, number>;
}

export interface VisualLinePreviewOptions {
	/** Pre-styled text, or plain output with a separate line-local color function. */
	text: string;
	styleLine?: (line: string) => string;
	measurements?: PreviewMeasurements;
	/** A separator that scrolls off with the output rather than taking an extra row. */
	leadingBlank?: boolean;
	paddingX?: number;
	maxVisualLines: number;
	/** Which visual lines to keep. The hint goes before kept end lines and after kept start lines. */
	keep: "start" | "end";
	/** Styled hint line for the given number of hidden visual lines. */
	formatHint?: (hidden: number) => string;
}

/**
 * Collapsed tool output limited to a number of visual lines, like bash output. Limiting logical
 * lines instead lets a single long line (such as minified JSON) wrap across the whole screen.
 * Caches its lines per width, since it renders on every frame for every result in the transcript.
 */
export class VisualLinePreview implements Component {
	private options: VisualLinePreviewOptions;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;

	constructor(options: VisualLinePreviewOptions) {
		this.options = options;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const { maxVisualLines, keep, formatHint, styleLine, measurements, paddingX = 0 } = this.options;
		let { text } = this.options;
		let hidden = 0;
		if (styleLine) {
			// Each independently colored line takes at least one row. Only the first
			// or last maxVisualLines logical lines can contribute to the preview.
			const source = text.replace(/\t/g, "   ").split("\n");
			const start = keep === "start" ? 0 : Math.max(0, source.length - maxVisualLines);
			const end = start + maxVisualLines;
			const cells = width - 2 * paddingX;
			// Rolling snapshots drop old lines as well as appending new ones. Re-key
			// from the current text so sliced keys never pin older snapshots.
			const previous = measurements?.width === cells ? measurements.rows : undefined;
			let measured: Map<string, number> | undefined;
			for (let i = 0; i < source.length; i++) {
				const line = source[i];
				const visible = i >= start && i < end;
				if (cells > 0 && line.length > cells && !/[^\x21-\x7e]/.test(line)) {
					// A single ASCII word wraps at exact cell boundaries. Leave one
					// extra row so Text still emits the original ANSI continuations.
					const rows = Math.ceil(line.length / cells);
					if (!visible) hidden += rows;
					else if (rows > maxVisualLines + 1) {
						const skip = rows - maxVisualLines - 1;
						hidden += skip;
						source[i] = keep === "start" ? line.slice(0, -skip * cells) : line.slice(skip * cells);
					}
				} else if (!visible) {
					// Count short lines without styling. Let Text handle uncertain widths and word breaks.
					const fits = line.length * 2 <= cells || (line.length <= cells && !/[^\x20-\x7e]/.test(line));
					if (fits) {
						hidden++;
						continue;
					}
					const count =
						previous?.get(line) ?? measured?.get(line) ?? new Text(styleLine(line), paddingX, 0).render(width).length;
					if (measurements) (measured ??= new Map()).set(line, count);
					hidden += count;
				}
			}
			if (measurements) {
				measurements.width = cells;
				measurements.rows = measured;
			}
			text = source.slice(start, end).map(styleLine).join("\n");
		}
		if (this.options.leadingBlank) text = `\n${text}`;
		const { visualLines, skippedCount } = truncateToVisualLines(text, maxVisualLines, width, paddingX, keep);
		hidden += skippedCount;
		if (hidden > 0 && formatHint) {
			const hint = truncateToWidth(formatHint(hidden), width, "...");
			if (keep === "start") visualLines.push(hint);
			else visualLines.unshift(hint);
		}
		this.cachedWidth = width;
		this.cachedLines = visualLines;
		return visualLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}
