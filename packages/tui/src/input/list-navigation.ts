/** Shared list cursor math. SelectList / SettingsList keep their own row paint. */

export function centeredVisibleRange(
	selectedIndex: number,
	length: number,
	maxVisible: number,
): { startIndex: number; endIndex: number } {
	if (length <= 0 || maxVisible <= 0) return { startIndex: 0, endIndex: 0 };
	const startIndex = Math.max(
		0,
		Math.min(selectedIndex - Math.floor(maxVisible / 2), length - maxVisible),
	);
	return {
		startIndex,
		endIndex: Math.min(startIndex + maxVisible, length),
	};
}

export function clampIndex(index: number, length: number): number {
	if (length <= 0) return 0;
	return Math.max(0, Math.min(index, length - 1));
}

/** One step with wrap; empty list stays at 0. */
export function wrapStep(selectedIndex: number, length: number, direction: -1 | 1): number {
	if (length <= 0) return 0;
	if (direction < 0) return selectedIndex === 0 ? length - 1 : selectedIndex - 1;
	return selectedIndex === length - 1 ? 0 : selectedIndex + 1;
}

/** How a list behaves when the cursor is pushed past either end. */
export type ListEdge = "wrap" | "clamp";

export interface MoveOptions {
	edge?: ListEdge;
	/** Rows the cursor may not land on (section headers, group titles). */
	isSelectable?: (index: number) => boolean;
}

/**
 * Cursor one step away. Clamping stops at the edge and skips unselectable rows in the same
 * direction, staying put when the rest of the list is not selectable; wrapping jumps to the
 * other end.
 */
export function stepIndex(
	selectedIndex: number,
	length: number,
	direction: -1 | 1,
	options: MoveOptions = {},
): number {
	const edge = options.edge ?? "wrap";
	if (edge === "wrap" && !options.isSelectable) {
		return wrapStep(selectedIndex, length, direction);
	}
	const isSelectable = options.isSelectable;
	for (let index = selectedIndex + direction; index >= 0 && index < length; index += direction) {
		if (!isSelectable || isSelectable(index)) return index;
	}
	return edge === "wrap" && length > 0 ? wrapStep(selectedIndex, length, direction) : clampIndex(selectedIndex, length);
}

/**
 * Cursor one page away, then the nearest selectable row on the way back to where it started.
 * Lists where every row is selectable get a plain clamped jump.
 */
export function pageIndex(
	selectedIndex: number,
	length: number,
	direction: -1 | 1,
	pageSize: number,
	isSelectable?: (index: number) => boolean,
): number {
	if (length <= 0) return 0;
	const target = clampIndex(selectedIndex + direction * Math.abs(pageSize), length);
	if (!isSelectable) return target;
	for (let index = target; index >= 0 && index < length; index -= direction) {
		if (isSelectable(index)) return index;
	}
	return clampIndex(selectedIndex, length);
}
