/** Everything the manager screen renders as text: rows, details pane, header, footer. */
import { truncateToWidth, wrapTextWithAnsi } from "pi-tui";
import { type KeybindingsManager } from "../../../../settings/keybindings.ts";
import { type Theme } from "../../../../ui-kit/theme/theme.ts";
import { type UnifiedItem } from "../../types/index.ts";
import { compactPath, formatBytes } from "../../utils/format.ts";
import { activeKeyHint } from "../../utils/key-hints.ts";
import { getPackageSourceKind } from "../../utils/source.ts";
import { statusIcon } from "../kit.ts";
import { currentPath, FILTERS, isPending, isDisabled, pendingCount, type UnifiedFilter } from "./model.ts";

function packageMeta(item: Extract<UnifiedItem, { type: "package" }>): string[] {
  return [
    getPackageSourceKind(item.source),
    item.scope,
    item.disabled ? "package disabled" : undefined,
    item.size === undefined ? undefined : formatBytes(item.size),
  ].filter((part): part is string => Boolean(part));
}

export function itemLabel(item: UnifiedItem, theme: Theme): string {
  if (item.type === "local") {
    const meta = `local · ${item.scope} · ${item.state}${isPending(item) ? " · unsaved" : ""}`;
    return `${statusIcon(theme, item.state)} ${theme.bold(item.displayName)}  ${theme.fg(
      isPending(item) ? "warning" : "muted",
      meta,
    )}`;
  }

  const status = isDisabled(item) ? statusIcon(theme, "disabled") : theme.fg("muted", "•");
  const version = item.version ? theme.fg("dim", `@${item.version}`) : "";
  return `${status} ${theme.bold(item.displayName)}${version}  ${theme.fg("muted", packageMeta(item).join(" · "))}`;
}

/** One-line description under the list when the terminal is too narrow for a second pane. */
export function itemDescription(item: UnifiedItem, cwd: string): string {
  if (item.type === "local") {
    return [
      item.summary || "No description",
      `local · ${item.scope} · ${item.state}${isPending(item) ? " · unsaved" : ""}`,
      compactPath(currentPath(item), cwd),
    ].join(" • ");
  }

  const source = getPackageSourceKind(item.source) === "local" ? compactPath(item.source, cwd) : item.source;
  return [item.description || "No description", packageMeta(item).join(" · "), source].join(" • ");
}

export function inspectorLines(item: UnifiedItem, theme: Theme, width: number, cwd: string): string[] {
  const contentWidth = Math.max(1, width - 2);
  const lines: string[] = [theme.fg("accent", theme.bold("Details")), ""];
  const paragraph = (text: string): void => {
    for (const line of wrapTextWithAnsi(text, contentWidth)) lines.push(line);
  };

  if (item.type === "local") {
    lines.push(
      theme.bold(item.displayName),
      theme.fg("muted", `Local extension · ${item.scope}`),
      `${statusIcon(theme, item.state)} ${item.state}${
        isPending(item) ? theme.fg("warning", " · unsaved") : ""
      }`,
      "",
    );
    paragraph(item.summary || "No description provided.");
    lines.push("", theme.fg("dim", "Path"), compactPath(currentPath(item), cwd));
    if (item.linkTarget) lines.push("", theme.fg("dim", "Link"), compactPath(item.linkTarget, cwd));
    if (item.settingsDisabled) {
      lines.push("", theme.fg("warning", "Disabled by a pattern in the extensions setting"));
    }
    lines.push("", theme.fg("dim", "Space toggle · Enter actions"));
  } else {
    lines.push(
      theme.bold(item.displayName),
      theme.fg("muted", `${getPackageSourceKind(item.source)} package · ${item.scope}`),
      item.version ? theme.fg("muted", `Version ${item.version}`) : "",
      "",
    );
    paragraph(item.description || "No description provided.");
    if (item.disabled) {
      lines.push("", theme.fg("warning", "Disabled · extensions, skills, prompts, themes off"));
    }
    if (item.size !== undefined) {
      lines.push("", `${theme.fg("dim", "Size")}  ${formatBytes(item.size)}`);
    }
    lines.push("", theme.fg("dim", "Source"), item.source, "", theme.fg("dim", "Enter actions"));
  }

  return lines
    .filter((line, index, all) => line !== "" || all[index - 1] !== "")
    .map((line) => truncateToWidth(` ${line}`, width, ""));
}

export function summaryLine(
  items: readonly UnifiedItem[],
  visible: readonly UnifiedItem[],
  filter: UnifiedFilter,
  query: string,
  theme: Theme,
): string {
  const narrowed = Boolean(query) || filter !== "all";
  const localCount = visible.filter((item) => item.type === "local").length;
  const packageCount = visible.length - localCount;
  const disabledCount = visible.filter(isDisabled).length;
  const pending = pendingCount(items);

  const parts = [
    narrowed
      ? theme.fg("accent", `showing ${visible.length} of ${items.length}`)
      : theme.fg("muted", `${items.length} item${items.length === 1 ? "" : "s"}`),
    theme.fg("muted", `${localCount} local`),
  ];
  if (packageCount > 0) {
    parts.push(theme.fg("muted", `${packageCount} package${packageCount === 1 ? "" : "s"}`));
  }
  if (disabledCount > 0) parts.push(theme.fg("warning", `${disabledCount} disabled`));
  if (pending > 0) parts.push(theme.fg("warning", `${pending} unsaved`));
  return parts.join(" • ");
}

export function filterLine(filter: UnifiedFilter, searchActive: boolean, theme: Theme): string {
  const filters = FILTERS.map(({ id, key, label }) =>
    id === filter
      ? theme.fg("accent", `[${key} ${label}]`)
      : theme.fg("muted", `${key} ${label}`),
  ).join("  ");
  return `  ${filters}    ${theme.fg(searchActive ? "accent" : "dim", "/ Search")}`;
}

export function footerHints(
  items: readonly UnifiedItem[],
  selectedType: UnifiedItem["type"] | undefined,
  keybindings?: KeybindingsManager,
): string {
  const parts = [
    "↑↓ move",
    keybindings ? activeKeyHint(keybindings, "tui.select.confirm", "actions") : "Enter actions",
  ];
  if (selectedType === "local") parts.push("Space toggle");
  const pending = pendingCount(items);
  if (pending > 0) parts.push(`S save ${pending}`);
  parts.push("/ search", "1-4 filter", "i install", "? help");
  parts.push(keybindings ? activeKeyHint(keybindings, "tui.select.cancel", "back") : "Esc back");
  return parts.join(" · ");
}
