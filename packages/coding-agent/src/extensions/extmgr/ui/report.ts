/**
 * Scrollable report overlay for details, help, and listings.
 * Outside the full TUI (dialog-only or non-interactive) the same content goes
 * through a plain notification.
 */
import { type ExtensionCommandContext, type ExtensionContext } from "../../../core/extensions/index.ts";
import { type Theme } from "../../../ui-kit/theme/theme.ts";
import {
  isKeyRelease,
  Key,
  type KeybindingsManager,
  matchesKey,
  type OverlayOptions,
  type TUI,
  truncateToWidth,
  wrapTextWithAnsi,
} from "pi-tui";
import { activeKeyHint } from "../utils/key-hints.ts";
import { hasCustomUI } from "../utils/mode.ts";
import { notify } from "../utils/notify.ts";

type AnyContext = ExtensionCommandContext | ExtensionContext;

interface ReportOptions {
  title: string;
  lines: string[];
}

const OVERLAY_OPTIONS = {
  overlay: true,
  overlayOptions: {
    anchor: "center",
    width: "55%",
    minWidth: 42,
    margin: 2,
  } satisfies OverlayOptions,
};

/** Title + two rules + footer hint (4), plus overlay margins. */
const PANEL_CHROME_ROWS = 8;
const MIN_VIEWPORT_ROWS = 4;

/** Never gate panes behind `visible`: an invisible overlay cannot take focus, so the
 * close key would never arrive. No maxHeight either — the panel sizes its own viewport
 * from terminal rows and an external clamp would slice off the footer hint. */
class ReportPanel {
  focused = false;
  private scrollOffset = 0;
  private lastViewportRows = MIN_VIEWPORT_ROWS;
  private readonly tui: Pick<TUI, "requestRender"> & { terminal: { rows: number } };
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly options: ReportOptions;
  private readonly done: () => void;

  constructor(args: {
    tui: Pick<TUI, "requestRender"> & { terminal: { rows: number } };
    theme: Theme;
    keybindings: KeybindingsManager;
    options: ReportOptions;
    done: () => void;
  }) {
    this.tui = args.tui;
    this.theme = args.theme;
    this.keybindings = args.keybindings;
    this.options = args.options;
    this.done = args.done;
  }

  invalidate(): void {
    // Stateless rendering; nothing cached between renders.
  }

  handleInput(data: string): void {
    // Kitty-protocol key releases would otherwise double-fire actions.
    if (isKeyRelease(data)) return;

    const keys = this.keybindings;
    if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm") || data === "q") {
      this.done();
      return;
    }

    const page = Math.max(1, this.lastViewportRows - 1);
    let next = this.scrollOffset;
    if (keys.matches(data, "tui.select.up")) next -= 1;
    else if (keys.matches(data, "tui.select.down")) next += 1;
    else if (keys.matches(data, "tui.select.pageUp")) next -= page;
    else if (keys.matches(data, "tui.select.pageDown")) next += page;
    else if (matchesKey(data, Key.home)) next = 0;
    else if (matchesKey(data, Key.end)) next = Number.MAX_SAFE_INTEGER;
    else return;

    // Render clamps against the wrapped line count for the current width.
    this.scrollOffset = Math.max(0, next);
    this.tui.requestRender();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(20, width);
    const contentWidth = Math.max(1, safeWidth - 4);
    const wrapped = this.options.lines.flatMap((line) =>
      line === "" ? [""] : wrapTextWithAnsi(line, contentWidth)
    );

    const viewportRows = Math.max(
      MIN_VIEWPORT_ROWS,
      Math.min(wrapped.length, this.tui.terminal.rows - PANEL_CHROME_ROWS)
    );
    this.lastViewportRows = viewportRows;
    const maxOffset = Math.max(0, wrapped.length - viewportRows);
    this.scrollOffset = Math.min(this.scrollOffset, maxOffset);

    const rule = this.theme.fg("borderMuted", "─".repeat(safeWidth));
    const visible = wrapped.slice(this.scrollOffset, this.scrollOffset + viewportRows);
    const scrollHint =
      maxOffset > 0
        ? `${this.scrollOffset + 1}-${this.scrollOffset + visible.length} of ${wrapped.length} · ↑↓ scroll · `
        : "";
    const closeHint = activeKeyHint(this.keybindings, "tui.select.cancel", "close");

    const out: string[] = [
      truncateToWidth(` ${this.theme.fg("accent", this.theme.bold(this.options.title))}`, safeWidth, ""),
      rule,
      ...visible.map((line) => truncateToWidth(`  ${line}`, safeWidth, "")),
    ];
    for (let index = visible.length; index < viewportRows; index++) out.push("");
    out.push(rule, truncateToWidth(this.theme.fg("dim", ` ${scrollHint}${closeHint}`), safeWidth, ""));
    return out;
  }
}

/** Present a multi-line report as a scrollable overlay, or as one notification. */
export async function showReport(ctx: AnyContext, options: ReportOptions): Promise<void> {
  const fallback = (): void => notify(ctx, `${options.title}:\n${options.lines.join("\n")}`, "info");
  if (!hasCustomUI(ctx)) {
    fallback();
    return;
  }

  const outcome = await ctx.ui.custom<"closed" | undefined>(
    (tui, theme, keybindings, done) =>
      new ReportPanel({ tui, theme, keybindings, options, done: () => done("closed") }),
    OVERLAY_OPTIONS
  );
  // A degraded custom UI resolves undefined without showing the panel.
  if (outcome === undefined) fallback();
}

/** Present a titled list; an empty list becomes a short notification. */
export async function showListReport(
  ctx: AnyContext,
  title: string,
  items: string[]
): Promise<void> {
  if (items.length === 0) {
    notify(ctx, `No ${title.toLowerCase()} found.`, "info");
    return;
  }
  await showReport(ctx, { title, lines: items });
}

/** Key reference for the manager screen. Kept beside the panel that renders it. */
export async function showHelp(ctx: AnyContext): Promise<void> {
  await showReport(ctx, {
    title: "Extensions",
    lines: [
      "Navigation",
      "  ↑↓ / PgUp / PgDn   move",
      "  /                 search",
      "  Esc               clear search, then leave",
      "",
      "Filters",
      "  1 all   2 local   3 packages   4 disabled",
      "",
      "Items",
      "  Space   stage a local toggle",
      "  S       save staged toggles",
      "  Enter   actions for the selected item",
      "  V       full details",
      "  X       remove the selected item",
      "  U       update all packages",
      "  i       install from a source",
      "  ?       this help",
      "",
      "How it works",
      "  foo.ts loads, foo.ts.disabled does not.",
      "  Local toggles are staged until S.",
      "  Disabling a package snapshots and clears",
      "  its resources, and enabling restores them.",
      "",
      "Commands",
      "  /extensions              open this screen",
      "  /extensions install <s>  install a source",
      "  /extensions remove [s]   remove a package",
      "  /extensions update [s]   update packages",
      "  /extensions trash        undo <n> restores",
    ],
  });
}
