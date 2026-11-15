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
