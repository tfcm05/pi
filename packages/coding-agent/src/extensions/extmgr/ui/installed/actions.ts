/** Turns browser actions into mutations, and guards leaving with unsaved toggles. */
import { type ExtensionCommandContext } from "../../../../core/extensions/index.ts";
import { installPackage } from "../../packages/install.ts";
import { updatePackages } from "../../packages/management.ts";
import { type LocalUnifiedItem, type UnifiedAction, type UnifiedItem } from "../../types/index.ts";
import { notify } from "../../utils/notify.ts";
import { getShowFooterStatus, setShowFooterStatus } from "../../utils/settings.ts";
import { updateExtmgrStatus } from "../../utils/status.ts";
import { confirmReload } from "../../utils/ui-helpers.ts";
import { showHelp, showReport } from "../report.ts";
import { handleItemAction, promptItemAction, setLocalState, type ItemActionResult } from "./item-actions.ts";
import { isPending, pendingCount, revertPending } from "./model.ts";

const PALETTE = [
  "Install a package…",
  "Update all packages",
  "Toggle footer status",
  "Help",
  "Back",
] as const;

/** Write every staged toggle to disk and report how many landed. */
export async function applyPendingChanges(
  items: UnifiedItem[],
  ctx: ExtensionCommandContext,
): Promise<{ applied: number; reloaded: boolean }> {
  const pending = items.filter((item): item is LocalUnifiedItem => item.type === "local" && isPending(item));
  let applied = 0;
  for (const item of pending) {
    const target = item.state;
    if (!(await setLocalState(item, target, ctx))) continue;
    item.originalState = target;
    applied += 1;
  }
  if (applied === 0) {
    if (pending.length > 0) {
      notify(ctx, `Could not save ${pending.length} change${pending.length === 1 ? "" : "s"}.`, "error");
    }
    return { applied: 0, reloaded: false };
  }

  notify(ctx, `Saved ${applied} change${applied === 1 ? "" : "s"}.`);
  const reloaded = await confirmReload(ctx, "Extension state changed.");
  if (!reloaded) await updateExtmgrStatus(ctx);
  return { applied, reloaded };
}

async function showPalette(ctx: ExtensionCommandContext): Promise<ItemActionResult> {
  const choice = await ctx.ui.select("Manager", [...PALETTE]);
  if (choice === "Install a package…") {
    const source = await ctx.ui.input("Install from", "npm:@scope/name or a git/URL source");
    if (source) {
      await installPackage(source, ctx);
      return "refresh";
    }
    return "stay";
  }
  if (choice === "Update all packages") {
    await updatePackages(ctx);
    return "refresh";
  }
  if (choice === "Toggle footer status") {
    const visible = await getShowFooterStatus();
    await setShowFooterStatus(!visible);
    if (visible) ctx.ui.setStatus("extmgr", undefined);
    else void updateExtmgrStatus(ctx);
    return "stay";
  }
  if (choice === "Help") {
    await showHelp(ctx);
    return "stay";
  }
  return "stay";
}

/** How the manager screen should continue after a browser action. */
export type ManagerStep = ItemActionResult;

/** Returns whether to leave the manager or refresh the list. */
export async function handleUnifiedAction(
  result: UnifiedAction,
  items: UnifiedItem[],
  ctx: ExtensionCommandContext,
): Promise<ManagerStep> {
  switch (result.type) {
    case "cancel": {
      const pending = pendingCount(items);
      if (pending === 0) return "leave";
      const choice = await ctx.ui.select(`Unsaved changes (${pending})`, [
        "Save and exit",
        "Exit without saving",
        "Stay",
      ]);
      if (choice === "Exit without saving") {
        revertPending(items);
        return "leave";
      }
      if (choice !== "Save and exit") return "stay";
      const saved = await applyPendingChanges(items, ctx);
      if (saved.reloaded || pendingCount(items) === 0) return "leave";
      return "stay";
    }
    case "apply": {
      const saved = await applyPendingChanges(items, ctx);
      if (saved.reloaded) return "leave";
      return saved.applied > 0 ? "refresh" : "stay";
    }
    case "help":
      await showHelp(ctx);
      return "stay";
    case "menu":
      return showPalette(ctx);
    case "quick":
      if (result.action === "update-all") {
        await updatePackages(ctx);
        return "refresh";
      }
      return showPalette(ctx);
    case "action": {
      const item = items.find((candidate) => candidate.id === result.itemId);
      if (!item) return "stay";
      const requested = result.action && result.action !== "menu"
        ? result.action
        : await promptItemAction(item, ctx);
      return handleItemAction(item, requested, ctx);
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
