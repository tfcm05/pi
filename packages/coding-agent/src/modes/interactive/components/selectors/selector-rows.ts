import { centeredVisibleRange, type Component, markComponentDirty, Text } from "pi-tui";
import { theme } from "../../../../ui-kit/theme/theme.ts";

/** One leaf for the visible rows. Keyboard input invalidates the entire focused selector. */
export class SelectorRows implements Component {
	private readonly maxVisible: number;
	private readonly text: Text;
	private rows: (string | null)[] = [];
	private width = 0;
	private wrapped = new Map<string, string[]>();

	constructor(maxVisible: number, overflow: "wrap" | "clip" = "wrap") {
		this.maxVisible = maxVisible;
		this.text = new Text("", overflow === "clip" ? 1 : 0, 0, { overflow });
	}

	update<T>(
		items: readonly T[],
		selected: number,
		footer: readonly (string | null)[],
		format: (item: T, selected: boolean) => string,
	): void {
		const { startIndex, endIndex } = centeredVisibleRange(selected, items.length, this.maxVisible);
		const rows: (string | null)[] = [];
		for (let i = startIndex; i < endIndex; i++) {
			const item = items[i];
			if (item) rows.push(format(item, i === selected));
		}
		if (startIndex > 0 || endIndex < items.length) {
			rows.push(theme.fg("muted", `  (${selected + 1}/${items.length})`));
		}
		this.rows = rows.concat(footer);
		this.invalidate();
	}

	invalidate(): void {
		markComponentDirty(this);
	}

	render(width: number): string[] {
		// Text layout depends only on width and the complete styled string. Keep
		// just the last window, so scrolling reuses lines without retaining old results.
		const next = new Map<string, string[]>();
		const lines: string[] = [];
		for (const row of this.rows) {
			if (row === null) {
				lines.push("");
				continue;
			}
			let wrapped = this.width === width ? this.wrapped.get(row) : undefined;
			if (!wrapped) {
				this.text.setText(row);
				wrapped = this.text.render(width);
			}
			next.set(row, wrapped);
			for (const line of wrapped) lines.push(line);
		}
		this.width = width;
		this.wrapped = next;
		return lines;
	}
}
