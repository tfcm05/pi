/** Turns browser actions into mutations, and guards leaving with unsaved toggles. */
import { type ExtensionCommandContext } from "../../../../core/extensions/index.ts";
import { installPackage } from "../../packages/install.ts";
import { updatePackages } from "../../packages/management.ts";
import { type UnifiedAction, type UnifiedItem } from "../../types/index.ts";
import { notify } from "../../utils/notify.ts";
import { getShowFooterStatus, setShowFooterStatus } from "../../utils/settings.ts";
import { updateExtmgrStatus } from "../../utils/status.ts";
import { confirmReload } from "../../utils/ui-helpers.ts";
import { showHelp, showReport } from "../report.ts";
import { handleItemAction, promptItemAction, setLocalState } from "./item-actions.ts";
import { isPending, pendingCount, revertPending } from "./model.ts";

const PALETTE = [
  "Install a package…",
  "Update all packages",
  "Toggle footer status",
  "Help",
  "Back",
] as const;

/** Write every staged toggle to disk. Returns how many landed. */
async function applyPendingChanges(
  items: UnifiedItem[],
  ctx: ExtensionCommandContext,
): Promise<number> {
  let applied = 0;
  for (const item of items) {
    if (item.type !== "local" || !isPending(item)) continue;
    const target = item.state;
    if (!(await setLocalState(item, target, ctx))) continue;
    item.originalState = target;
    applied += 1;
  }
  if (applied === 0) return 0;

  notify(ctx, `Saved ${applied} change${applied === 1 ? "" : "s"}.`);
  await confirmReload(ctx, "Extension state changed.");
  await updateExtmgrStatus(ctx);
  return applied;
}

async function showPalette(ctx: ExtensionCommandContext): Promise<void> {
  const choice = await ctx.ui.select("Manager", [...PALETTE]);
  if (choice === "Install a package…") {
    const source = await ctx.ui.input("Install from", "npm:@scope/name or a git/URL source");
    if (source) await installPackage(source, ctx);
    return;
  }
  if (choice === "Update all packages") {
    await updatePackages(ctx);
    return;
  }
  if (choice === "Toggle footer status") {
    const visible = await getShowFooterStatus();
    await setShowFooterStatus(!visible);
    if (visible) ctx.ui.setStatus("extmgr", undefined);
    else void updateExtmgrStatus(ctx);
  }
}

/** Returns `true` to leave the manager, `false` to keep it open. */
export async function handleUnifiedAction(
  result: UnifiedAction,
  items: UnifiedItem[],
  ctx: ExtensionCommandContext,
): Promise<boolean> {
  switch (result.type) {
    case "cancel": {
      const pending = pendingCount(items);
      if (pending === 0) return true;
      const choice = await ctx.ui.select(`Unsaved changes (${pending})`, [
        "Save and exit",
        "Exit without saving",
        "Stay",
      ]);
      if (choice === "Exit without saving") {
        revertPending(items);
        return true;
      }
      if (choice !== "Save and exit") return false;
      await applyPendingChanges(items, ctx);
      return pendingCount(items) === 0;
    }
    case "apply":
      await applyPendingChanges(items, ctx);
      return false;
    case "help":
      await showHelp(ctx);
      return false;
    case "menu":
      await showPalette(ctx);
      return false;
    case "quick":
      if (result.action === "update-all") await updatePackages(ctx);
      else await showPalette(ctx);
      return false;
    case "action": {
      const item = items.find((candidate) => candidate.id === result.itemId);
      if (!item) return false;
      const requested = result.action && result.action !== "menu"
        ? result.action
        : await promptItemAction(item, ctx);
      await handleItemAction(item, requested, ctx);
      return false;
    }
  }
}

/** Details-only entry point, used where the manager is not interactive. */
export async function showItemDetails(
  items: UnifiedItem[],
  itemId: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const item = items.find((candidate) => candidate.id === itemId);
  if (!item) {
    await showReport(ctx, { title: "Extension", lines: ["Not found."] });
    return;
  }
  await handleItemAction(item, "details", ctx);
}
