/** The manager screen: one list for local extensions and installed packages. */
import { Container, Spacer, Text } from "pi-tui";
import { type ExtensionCommandContext } from "../../../core/extensions/index.ts";
import { DynamicBorder } from "../../../modes/interactive/components/chrome/dynamic-border.ts";
import { discoverExtensions } from "../extensions/discovery.ts";
import { getInstalledPackages } from "../packages/discovery.ts";
import { showInstalledPackagesList } from "../packages/management.ts";
import { type UnifiedAction, type UnifiedItem } from "../types/index.ts";
import { isProjectTrusted } from "../utils/mode.ts";
import { notify } from "../utils/notify.ts";
import { runTaskWithLoader } from "./async-task.ts";
import { handleUnifiedAction } from "./installed/actions.ts";
import { UnifiedManagerBrowser } from "./installed/browser.ts";
import { buildUnifiedItems } from "./installed/model.ts";
import { footerHints, summaryLine } from "./installed/text.ts";

const MAX_VISIBLE_ITEMS = 16;

async function loadItems(ctx: ExtensionCommandContext): Promise<UnifiedItem[]> {
  const projectTrusted = isProjectTrusted(ctx);
  const [localEntries, installedPackages] = await Promise.all([
    discoverExtensions(ctx.cwd, { projectTrusted }),
    getInstalledPackages(ctx),
  ]);
  return buildUnifiedItems(localEntries, installedPackages);
}

export async function showInteractive(ctx: ExtensionCommandContext): Promise<void> {
  const items = await runTaskWithLoader(
    ctx,
    { title: "Loading extensions", message: "Scanning local extensions and installed packages…" },
    () => loadItems(ctx),
  );
  if (!items) return;
  if (items.length === 0) {
    notify(ctx, "No local extensions or installed packages. Use /extensions install <source>.");
    return;
  }

  while (true) {
    const result = await ctx.ui.custom<UnifiedAction | undefined>((tui, theme, keybindings, done) => {
      const browser = new UnifiedManagerBrowser(
        items,
        theme,
        keybindings,
        ctx.cwd,
        MAX_VISIBLE_ITEMS,
        done,
      );
      const container = new Container();
      const border = new DynamicBorder((text: string) => theme.fg("accent", text));

      container.addChild(border);
      container.addChild(new Text(theme.bold("Extensions"), 1, 0));
      container.addChild(
        new Text(
          summaryLine(items, browser.getVisibleItems(), browser.getFilter(), browser.getQuery(), theme),
          1,
          0,
        ),
      );
      container.addChild(new Spacer(1));
      container.addChild(browser);
      container.addChild(new Spacer(1));
      container.addChild(
        new Text(
          footerHints(items, browser.getSelectedItem()?.type, keybindings),
          1,
          0,
        ),
      );
      container.addChild(border);

      return {
        render: (width: number) => container.render(width),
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
    if (await handleUnifiedAction(result, items, ctx)) return;
  }
}

export async function showListOnly(ctx: ExtensionCommandContext): Promise<void> {
  await showInstalledPackagesList(ctx);
}
