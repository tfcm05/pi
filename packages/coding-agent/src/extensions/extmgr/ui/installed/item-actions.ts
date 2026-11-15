/** Per-item actions: details, enable/disable, update, remove. */
import { type ExtensionCommandContext } from "../../../../core/extensions/index.ts";
import { removeLocalExtension, setExtensionState } from "../../extensions/discovery.ts";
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
import { confirmReload } from "../../utils/ui-helpers.ts";
import { showReport } from "../report.ts";
import { currentPath } from "./model.ts";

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

async function toggleLocal(item: LocalUnifiedItem, ctx: ExtensionCommandContext): Promise<void> {
  const target: State = item.state === "enabled" ? "disabled" : "enabled";
  if (!(await setLocalState(item, target, ctx))) return;
  notify(ctx, `${item.displayName} ${target}.`);
}

async function togglePackage(item: PackageUnifiedItem, ctx: ExtensionCommandContext): Promise<void> {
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
    return;
  }
  item.disabled = target === "disabled";
  notify(ctx, `${item.displayName} ${target}${result.changed ? "" : " (no change)"}.`);
  await confirmReload(ctx, "Package resources changed.");
}

async function removeLocal(item: LocalUnifiedItem, ctx: ExtensionCommandContext): Promise<void> {
  const result = await removeLocalExtension(item, ctx.cwd);
  if (!result.ok) {
    notify(ctx, result.error, "error");
    return;
  }
  notify(ctx, `${item.displayName} moved to trash. Use /extensions trash to undo.`);
}

export async function handleItemAction(
  item: UnifiedItem,
  requested: ItemAction,
  ctx: ExtensionCommandContext,
): Promise<void> {
  if (requested === "back") return;

  if (item.type === "local") {
    if (requested === "details") {
      await showReport(ctx, { title: item.displayName, lines: localDetailLines(item, ctx.cwd) });
    } else if (requested === "toggle") {
      await toggleLocal(item, ctx);
    } else if (requested === "remove") {
      await removeLocal(item, ctx);
    }
    return;
  }

  if (requested === "details") {
    await showReport(ctx, { title: item.displayName, lines: packageDetailLines(item, ctx.cwd) });
  } else if (requested === "toggle") {
    await togglePackage(item, ctx);
  } else if (requested === "update") {
    await updatePackage(item.source, ctx, item.scope);
  } else if (requested === "remove") {
    await removePackage(item.source, ctx);
  }
}

export async function promptItemAction(
  item: UnifiedItem,
  ctx: ExtensionCommandContext,
): Promise<ItemAction> {
  const options = item.type === "local" ? LOCAL_ACTIONS : PACKAGE_ACTIONS;
  const choice = await ctx.ui.select(item.displayName, options.map((option) => option.label));
  return options.find((option) => option.label === choice)?.action ?? "back";
}
