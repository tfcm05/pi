/** Layout, navigation, and icon primitives shared by the extmgr screens. */
import { type Theme } from "../../../ui-kit/theme/theme.ts";
import { truncateToWidth, visibleWidth } from "pi-tui";

const DETAIL_PANE_MIN_WIDTH = 34;
export const TWO_PANE_MIN_WIDTH = 96;

/** Compose two independently rendered surfaces without exceeding terminal width. */
export function composeColumns(
  left: string[],
  right: string[],
  width: number,
  divider: string,
): string[] {
  const safeWidth = Math.max(1, width);
  const available = Math.max(2, safeWidth - visibleWidth(divider));
  const rightWidth = Math.max(DETAIL_PANE_MIN_WIDTH, Math.floor(available * 0.38));
  const leftWidth = Math.max(1, available - rightWidth);
  const lines: string[] = [];

  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const leftLine = truncateToWidth(left[index] ?? "", leftWidth, "", true);
    const rightLine = truncateToWidth(right[index] ?? "", rightWidth, "");
    lines.push(truncateToWidth(`${leftLine}${divider}${rightLine}`, safeWidth, ""));
  }

  return lines;
}

export function moveSelection(
  currentIndex: number,
  delta: number,
  itemCount: number,
  wrap = false,
): number {
  if (itemCount <= 0) return 0;
  if (wrap && Math.abs(delta) === 1) return (currentIndex + delta + itemCount) % itemCount;
  return Math.max(0, Math.min(itemCount - 1, currentIndex + delta));
}

/** Keep the selection centred, clamped to the ends. */
export function visibleRange(
  selectedIndex: number,
  itemCount: number,
  maxVisibleItems: number,
): { startIndex: number; endIndex: number } {
  const maxVisible = Math.max(1, maxVisibleItems);
  const startIndex = Math.max(
    0,
    Math.min(selectedIndex - Math.floor(maxVisible / 2), Math.max(0, itemCount - maxVisible)),
  );
  return { startIndex, endIndex: Math.min(startIndex + maxVisible, itemCount) };
}

export function statusIcon(theme: Theme, status: "enabled" | "disabled"): string {
  return status === "enabled" ? theme.fg("success", "●") : theme.fg("muted", "○");
}
