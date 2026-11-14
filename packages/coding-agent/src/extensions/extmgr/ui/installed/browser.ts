/** The interactive list: filter, search, select, and stage local toggles. */
import { Input, Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "pi-tui";
import { type KeybindingsManager } from "../../../../settings/keybindings.ts";
import { type Theme } from "../../../../ui-kit/theme/theme.ts";
import { type UnifiedAction, type UnifiedItem } from "../../types/index.ts";
import { composeColumns, TWO_PANE_MIN_WIDTH, moveSelection, visibleRange } from "../kit.ts";
import {
  FILTERS,
  type UnifiedFilter,
  currentPath,
  isDisabled,
  matchesFilter,
  searchItems,
  toggleLocal,
} from "./model.ts";
import { filterLine, itemDescription, itemLabel, inspectorLines } from "./text.ts";

export class UnifiedManagerBrowser {
  private readonly searchInput = new Input();
  private readonly filteredItems: UnifiedItem[] = [];
  private selectedIndex = 0;
  private filter: UnifiedFilter = "all";
  private searchActive = false;
  private focused = false;

  private readonly items: UnifiedItem[];
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly cwd: string;
  private readonly maxVisibleItems: number;
  private readonly onAction: (action: UnifiedAction) => void;
  private readonly onNotice?: (message: string) => void;

  constructor(
    items: UnifiedItem[],
    theme: Theme,
    keybindings: KeybindingsManager,
    cwd: string,
    maxVisibleItems: number,
    onAction: (action: UnifiedAction) => void,
    onNotice?: (message: string) => void,
  ) {
    this.items = items;
    this.theme = theme;
    this.keybindings = keybindings;
    this.cwd = cwd;
    this.maxVisibleItems = maxVisibleItems;
    this.onAction = onAction;
    this.onNotice = onNotice;
    this.refreshVisibleItems();
  }

  get isFocused(): boolean {
    return this.focused;
  }

  setFocused(value: boolean): void {
    this.focused = value;
    this.searchInput.focused = value && this.searchActive;
  }

  getSelectedItem(): UnifiedItem | undefined {
    return this.filteredItems[this.selectedIndex];
  }

  getVisibleItems(): readonly UnifiedItem[] {
    return this.filteredItems;
  }

  getFilter(): UnifiedFilter {
    return this.filter;
  }

  getQuery(): string {
    return this.searchInput.getValue().trim();
  }

  invalidate(): void {
    this.searchInput.invalidate();
  }

  handleInput(data: string): void {
    this.handleKey(data);
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    const lines: string[] = [];
    const query = this.getQuery();

    if (this.searchActive) {
      lines.push(...this.searchInput.render(safeWidth), "");
    } else if (query) {
      lines.push(truncateToWidth(this.theme.fg("accent", `  Search: ${query}`), safeWidth, ""), "");
    }

    lines.push(truncateToWidth(filterLine(this.filter, this.searchActive, this.theme), safeWidth, ""), "");

    if (this.filteredItems.length === 0) {
      lines.push(
        truncateToWidth(this.theme.fg("warning", this.emptyMessage(query)), safeWidth, ""),
      );
      return lines;
    }

    const listLines = this.renderList(safeWidth);
    const selected = this.getSelectedItem();
    if (selected && safeWidth >= TWO_PANE_MIN_WIDTH) {
      const detailWidth = Math.max(1, Math.floor((safeWidth - 3) * 0.38));
      lines.push(
        ...composeColumns(
          listLines,
          inspectorLines(selected, this.theme, detailWidth, this.cwd),
          safeWidth,
          this.theme.fg("borderMuted", " │ "),
        ),
      );
      return lines;
    }

    lines.push(...listLines.map((line) => truncateToWidth(line, safeWidth, "")));
    if (selected) {
      lines.push("");
      for (const line of wrapTextWithAnsi(itemDescription(selected, this.cwd), Math.max(1, safeWidth - 4))) {
        lines.push(truncateToWidth(this.theme.fg("dim", `  ${line}`), safeWidth, ""));
      }
    }
    return lines;
  }

  private emptyMessage(query: string): string {
    if (query) return `  No items match “${query}”. Press Esc to clear search.`;
    if (this.filter === "disabled") return "  Nothing is disabled.";
    return "  No local extensions or installed packages. Press i to install one.";
  }

  private renderList(width: number): string[] {
    const { startIndex, endIndex } = visibleRange(
      this.selectedIndex,
      this.filteredItems.length,
      this.maxVisibleItems,
    );
    const visible = this.filteredItems.slice(startIndex, endIndex);
    const localCount = this.filteredItems.filter((item) => item.type === "local").length;
    const packageCount = this.filteredItems.length - localCount;
    const localRows = visible.filter((item) => item.type === "local");
    const packageRows = visible.filter((item) => item.type === "package");
    const lines: string[] = [];

    if (localRows.length > 0) {
      lines.push(this.theme.fg("accent", `  Local extensions · ${localCount}`));
      for (const item of localRows) lines.push(this.renderRow(item, width));
      if (packageRows.length > 0) lines.push("");
    }
    if (packageRows.length > 0) {
      lines.push(this.theme.fg("accent", `  Packages · ${packageCount}`));
      for (const item of packageRows) lines.push(this.renderRow(item, width));
    }
    if (startIndex > 0 || endIndex < this.filteredItems.length) {
      lines.push(
        "",
        this.theme.fg("dim", `  Showing ${startIndex + 1}-${endIndex} of ${this.filteredItems.length}`),
      );
    }
    return lines;
  }

  private renderRow(item: UnifiedItem, width: number): string {
    const prefix = this.getSelectedItem()?.id === item.id ? this.theme.fg("accent", "› ") : "  ";
    return truncateToWidth(prefix + itemLabel(item, this.theme), width);
  }

  private handleKey(data: string): boolean {
    if (this.searchActive) {
      if (this.keybindings.matches(data, "tui.select.confirm")) {
        this.setSearchActive(false);
        return true;
      }
      if (this.keybindings.matches(data, "tui.select.cancel")) {
        this.searchInput.setValue("");
        this.setSearchActive(false);
        this.refreshVisibleItems();
        return true;
      }
      this.searchInput.handleInput(data);
      this.refreshVisibleItems();
      return true;
    }

    if (data === "/" || matchesKey(data, Key.ctrl("f"))) {
      this.setSearchActive(true);
      return true;
    }

    if (this.keybindings.matches(data, "tui.select.cancel") && this.getQuery()) {
      this.searchInput.setValue("");
      this.refreshVisibleItems();
      return true;
    }

    const filter = FILTERS.find((option) => option.key === data);
    if (filter) {
      this.filter = filter.id;
      this.refreshVisibleItems();
      return true;
    }

    if (this.keybindings.matches(data, "tui.select.up")) return this.move(-1, true);
    if (this.keybindings.matches(data, "tui.select.down")) return this.move(1, true);
    if (this.keybindings.matches(data, "tui.select.pageUp")) {
      return this.move(-Math.max(1, this.maxVisibleItems - 1));
    }
    if (this.keybindings.matches(data, "tui.select.pageDown")) {
      return this.move(Math.max(1, this.maxVisibleItems - 1));
    }
    if (matchesKey(data, Key.home)) {
      this.selectedIndex = 0;
      return true;
    }
    if (matchesKey(data, Key.end)) {
      this.selectedIndex = Math.max(0, this.filteredItems.length - 1);
      return true;
    }

    const selected = this.getSelectedItem();
    if (data === "s" || data === "S" || matchesKey(data, Key.ctrl("s"))) {
      return this.emit({ type: "apply" });
    }
    if ((matchesKey(data, Key.space) || data === " ") && selected?.type === "local") {
      const blocked = toggleLocal(selected);
      if (blocked) this.onNotice?.(blocked);
      else this.refreshVisibleItems(selected.id);
      return true;
    }

    const activate = (): boolean =>
      selected ? this.emit({ type: "action", itemId: selected.id, action: "menu" }) : false;
    const act = (action: "details" | "remove" | "update" | "toggle"): boolean =>
      selected ? this.emit({ type: "action", itemId: selected.id, action }) : false;

    if (this.keybindings.matches(data, "tui.select.confirm") || data === "a" || data === "A") {
      return activate();
    }
    if (data === "i") return this.emit({ type: "quick", action: "install" });
    if (data === "U") return this.emit({ type: "quick", action: "update-all" });
    if (data === "v" || data === "V") return act("details");
    if (data === "u" && selected?.type === "package") return act("update");
    if (data === "x" || data === "X") return act("remove");
    if (data === "?" || data === "h" || data === "H") return this.emit({ type: "help" });
    if (data === "m" || data === "M" || data === "p" || data === "P") return this.emit({ type: "menu" });
    if (this.keybindings.matches(data, "tui.select.cancel")) return this.emit({ type: "cancel" });
    return false;
  }

  private emit(action: UnifiedAction): true {
    this.onAction(action);
    return true;
  }

  private setSearchActive(active: boolean): void {
    this.searchActive = active;
    this.searchInput.focused = this.focused && active;
  }

  private move(delta: number, wrap = false): true {
    this.selectedIndex = moveSelection(this.selectedIndex, delta, this.filteredItems.length, wrap);
    return true;
  }

  private refreshVisibleItems(preferredItemId?: string): void {
    const previousId = preferredItemId ?? this.getSelectedItem()?.id;
    const query = this.getQuery();
    const filtered = this.items.filter((item) => matchesFilter(item, this.filter));
    this.filteredItems.length = 0;
    this.filteredItems.push(...(query ? searchItems(filtered, query, this.cwd) : filtered));

    if (this.filteredItems.length === 0) {
      this.selectedIndex = 0;
      return;
    }
    const nextIndex = previousId ? this.filteredItems.findIndex((item) => item.id === previousId) : -1;
    this.selectedIndex =
      nextIndex >= 0 ? nextIndex : Math.min(this.selectedIndex, this.filteredItems.length - 1);
  }
}
