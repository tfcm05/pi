/** The manager screen: one list for local extensions and installed packages. */
import { Container, Spacer, Text } from "pi-tui";
import { type ExtensionCommandContext } from "../../../core/extensions/index.ts";
import { DynamicBorder } from "../../../modes/interactive/components/chrome/dynamic-border.ts";
import { discoverExtensions } from "../extensions/discovery.ts";
import { getInstalledPackages } from "../packages/discovery.ts";
import { type UnifiedAction, type UnifiedItem } from "../types/index.ts";
import { compactPath } from "../utils/format.ts";
import { isProjectTrusted } from "../utils/mode.ts";
import { notify } from "../utils/notify.ts";
import { runTaskWithLoader } from "./async-task.ts";
import { handleUnifiedAction } from "./installed/actions.ts";
import { UnifiedManagerBrowser } from "./installed/browser.ts";
import { buildUnifiedItems, preservePendingState } from "./installed/model.ts";
import { footerHints, summaryLine } from "./installed/text.ts";
import { showListReport } from "./report.ts";

const MAX_VISIBLE_ITEMS = 16;

export async function loadItems(ctx: ExtensionCommandContext): Promise<UnifiedItem[]> {
  const projectTrusted = isProjectTrusted(ctx);
  const [localEntries, installedPackages] = await Promise.all([
    discoverExtensions(ctx.cwd, { projectTrusted }),
    getInstalledPackages(ctx),
  ]);
  return buildUnifiedItems(localEntries, installedPackages);
}

/** Reload the list from disk, keeping unsaved local toggles. */
export async function refreshItems(
  ctx: ExtensionCommandContext,
  current: UnifiedItem[],
): Promise<UnifiedItem[]> {
  const next = await runTaskWithLoader(
    ctx,
    { title: "Loading extensions", message: "Scanning local extensions and installed packages…" },
    () => loadItems(ctx),
  );
  if (!next) return current;
  return preservePendingState(current, next);
}

export async function showInteractive(ctx: ExtensionCommandContext): Promise<void> {
  const loaded = await runTaskWithLoader(
    ctx,
    { title: "Loading extensions", message: "Scanning local extensions and installed packages…" },
    () => loadItems(ctx),
  );
  if (!loaded) return;
  if (loaded.length === 0) {
    notify(ctx, "No local extensions or installed packages. Use /extensions install <source>.");
    return;
  }
  let items: UnifiedItem[] = loaded;

  while (true) {
    const result = await ctx.ui.custom<UnifiedAction | undefined>((tui, theme, keybindings, done) => {
      const browser = new UnifiedManagerBrowser(
        items,
        theme,
        keybindings,
        ctx.cwd,
        MAX_VISIBLE_ITEMS,
        done,
        (message) => notify(ctx, message, "error"),
      );
      const container = new Container();
      const border = new DynamicBorder((text: string) => theme.fg("accent", text));
      const summary = new Text("", 1, 0);
      const footer = new Text("", 1, 0);

      container.addChild(border);
      container.addChild(new Text(theme.bold("Extensions"), 1, 0));
      container.addChild(summary);
      container.addChild(new Spacer(1));
      container.addChild(browser);
      container.addChild(new Spacer(1));
      container.addChild(footer);
      container.addChild(border);

      const syncChrome = (): void => {
        summary.setText(
          summaryLine(items, browser.getVisibleItems(), browser.getFilter(), browser.getQuery(), theme),
        );
        footer.setText(footerHints(items, browser.getSelectedItem()?.type, keybindings));
      };

      return {
        render: (width: number) => {
          syncChrome();
          return container.render(width);
        },
        invalidate: () => {
          container.invalidate();
          browser.invalidate();
          tui.requestRender();
        },
        handleInput: (data: string) => {
          browser.handleInput(data);
          tui.requestRender();
        },
      };
    });

    if (!result) return;
    const step = await handleUnifiedAction(result, items, ctx);
    if (step === "leave") return;
    if (step === "refresh") items = await refreshItems(ctx, items);
  }
}

/** Non-interactive list of the local extension files. */
export async function showLocalExtensions(ctx: ExtensionCommandContext): Promise<void> {
  const entries = await discoverExtensions(ctx.cwd, { projectTrusted: isProjectTrusted(ctx) });
  await showListReport(
    ctx,
    "Local extensions",
    entries.map(
      (entry) =>
        `${entry.state === "enabled" ? "●" : "○"} ${entry.displayName} (${entry.scope}) — ${compactPath(entry.activePath, ctx.cwd)}`,
    ),
  );
}

export async function showListOnly(ctx: ExtensionCommandContext): Promise<void> {
  await showLocalExtensions(ctx);
}
