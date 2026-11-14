/** Per-item actions: details, enable/disable, update, remove. */
import { type ExtensionCommandContext } from "../../../../core/extensions/index.ts";
import { removeLocalExtension, setExtensionState } from "../../extensions/discovery.ts";
import { undoExtensionTrash } from "../../extensions/trash.ts";
import { applyPackageStateChange } from "../../packages/activation.ts";
import { removePackage, updatePackage } from "../../packages/management.ts";
import {
  type LocalUnifiedItem,
  type PackageUnifiedItem,
  type State,
  type UnifiedItem,
} from "../../types/index.ts";
import { compactPath, formatBytes } from "../../utils/format.ts";
import { isProjectTrusted } from "../../utils/mode.ts";
import { notify } from "../../utils/notify.ts";
import { getPackageSourceKind } from "../../utils/source.ts";
import { confirmAction, confirmReload } from "../../utils/ui-helpers.ts";
import { showReport } from "../report.ts";
import { currentPath, toggleLocal as stageLocalToggle } from "./model.ts";

export type ItemAction = "toggle" | "details" | "update" | "remove" | "back";

const LOCAL_ACTIONS: ReadonlyArray<{ label: string; action: ItemAction }> = [
  { label: "Enable/disable", action: "toggle" },
  { label: "Details", action: "details" },
  { label: "Remove", action: "remove" },
  { label: "Back", action: "back" },
];

const PACKAGE_ACTIONS: ReadonlyArray<{ label: string; action: ItemAction }> = [
  { label: "Enable/disable", action: "toggle" },
  { label: "Details", action: "details" },
  { label: "Update", action: "update" },
  { label: "Remove", action: "remove" },
  { label: "Back", action: "back" },
];

function localDetailLines(item: LocalUnifiedItem, cwd: string): string[] {
  return [
    `Name: ${item.displayName}`,
    `Scope: ${item.scope}`,
    `State: ${item.state}`,
    `Path: ${compactPath(currentPath(item), cwd)}`,
    item.linkTarget ? `Symlinked from: ${compactPath(item.linkTarget, cwd)}` : "",
    item.settingsDisabled ? "Disabled by a pattern in the extensions setting" : "",
    item.summary,
  ].filter(Boolean);
}

function packageDetailLines(item: PackageUnifiedItem, cwd: string): string[] {
  return [
    `Name: ${item.displayName}`,
    `Source: ${item.source} (${getPackageSourceKind(item.source)})`,
    `Scope: ${item.scope}`,
    item.version ? `Version: ${item.version}` : "",
    item.resolvedPath ? `Path: ${compactPath(item.resolvedPath, cwd)}` : "",
    item.description ?? "",
    item.size === undefined ? "" : `Size: ${formatBytes(item.size)}`,
    `State: ${item.disabled ? "disabled" : "enabled"}`,
  ].filter(Boolean);
}

/** Enable or disable a local extension. Returns the state now on disk, or undefined on failure. */
export async function setLocalState(
  item: LocalUnifiedItem,
  target: State,
  ctx: ExtensionCommandContext,
): Promise<State | undefined> {
  const result = await setExtensionState(item, target);
  if (!result.ok) {
    notify(ctx, result.error, "error");
    return undefined;
  }
  return target;
}

/** How the manager should continue after an item action. */
export type ItemActionResult = "stay" | "refresh" | "leave";

async function afterDiskChange(ctx: ExtensionCommandContext, reason: string): Promise<ItemActionResult> {
  return (await confirmReload(ctx, reason)) ? "leave" : "refresh";
}

async function togglePackage(item: PackageUnifiedItem, ctx: ExtensionCommandContext): Promise<ItemActionResult> {
  const target: State = item.disabled ? "enabled" : "disabled";
  const result = await applyPackageStateChange(
    item.source,
    item.scope,
    target,
    ctx.cwd,
    isProjectTrusted(ctx),
  );
  if (!result.ok) {
    notify(ctx, result.error, "error");
    return "stay";
  }
  item.disabled = target === "disabled";
  notify(ctx, `${item.displayName} ${target}${result.changed ? "" : " (no change)"}.`);
  return afterDiskChange(ctx, "Package resources changed.");
}

async function removeLocal(item: LocalUnifiedItem, ctx: ExtensionCommandContext): Promise<ItemActionResult> {
  if (!(await confirmAction(ctx, "Remove extension", `Move ${item.displayName} to the trash?`))) {
    return "stay";
  }

  const result = await removeLocalExtension(item, ctx.cwd);
  if (!result.ok) {
    notify(ctx, result.error, "error");
    return "stay";
  }
  notify(ctx, `${item.displayName} moved to the trash.`);

  if (result.removedDirectory) {
    notify(ctx, `Removed the directory that held ${item.displayName}.`, "info");
    return afterDiskChange(ctx, "Extension removed.");
  }

  if (ctx.hasUI) {
    const undo = await ctx.ui.select("Removed", ["Undo", "Keep it in the trash"]);
    if (undo === "Undo") {
      await undoExtensionTrash(result.trashRecord);
      notify(ctx, `${item.displayName} restored.`);
      return "refresh";
    }
  }

  return afterDiskChange(ctx, "Extension removed.");
}

export async function handleItemAction(
  item: UnifiedItem,
  requested: ItemAction,
  ctx: ExtensionCommandContext,
): Promise<ItemActionResult> {
  if (requested === "back") return "stay";

  if (item.type === "local") {
    if (requested === "details") {
      await showReport(ctx, { title: item.displayName, lines: localDetailLines(item, ctx.cwd) });
      return "stay";
    }
    if (requested === "toggle") {
      const blocked = stageLocalToggle(item);
      if (blocked) notify(ctx, blocked, "error");
      return "stay";
    }
    if (requested === "remove") return removeLocal(item, ctx);
    return "stay";
  }

  if (requested === "details") {
    await showReport(ctx, { title: item.displayName, lines: packageDetailLines(item, ctx.cwd) });
    return "stay";
  }
  if (requested === "toggle") return togglePackage(item, ctx);
  if (requested === "update") {
    await updatePackage(item.source, ctx, item.scope);
    return "refresh";
  }
  if (requested === "remove") {
    await removePackage(item.source, ctx);
    return "refresh";
  }
  return "stay";
}

export async function promptItemAction(
  item: UnifiedItem,
  ctx: ExtensionCommandContext,
): Promise<ItemAction> {
  const options = item.type === "local" ? LOCAL_ACTIONS : PACKAGE_ACTIONS;
  const choice = await ctx.ui.select(item.displayName, options.map((option) => option.label));
  return options.find((option) => option.label === choice)?.action ?? "back";
}
