/**
 * Status bar helpers for extmgr
 */
import type { ExtensionCommandContext, ExtensionContext } from "../../../core/extensions/index.ts";
import { listConfiguredPackageSources } from "../packages/package-settings.ts";
import { isProjectTrusted } from "./mode.ts";
import { readReloadState } from "./reload-state.ts";
import { getShowFooterStatus } from "./settings.ts";

/**
 * One-line attention widget above the editor, present only while a reload is
 * pending. Package counts alone are not worth interrupting the user for.
 */
function updateAttentionWidget(
  ctx: ExtensionCommandContext | ExtensionContext,
  reloadPending: boolean
): void {
  ctx.ui.setWidget(
    "extmgr-attention",
    reloadPending
      ? [ctx.ui.theme.fg("warning", "extmgr: reload pending \u2014 /extensions")]
      : undefined
  );
}

export async function updateExtmgrStatus(
  ctx: ExtensionCommandContext | ExtensionContext,
  getPackages?: () => readonly string[]
): Promise<void> {
  if (!ctx.hasUI) return;

  try {
    const [showFooter, reloadState] = await Promise.all([getShowFooterStatus(), readReloadState()]);

    if (!showFooter) {
      // No scan at all: the footer is the only consumer of the package count.
      ctx.ui.setStatus("extmgr", undefined);
      updateAttentionWidget(ctx, reloadState.required);
      return;
    }

    const packages = getPackages?.() ?? listConfiguredPackageSources(ctx.cwd, isProjectTrusted(ctx));
    const label = packages.length === 1 ? "pkg" : "pkgs";
    ctx.ui.setStatus(
      "extmgr",
      packages.length > 0 ? ctx.ui.theme.fg("dim", `${packages.length} ${label}`) : undefined
    );
    updateAttentionWidget(ctx, reloadState.required);
  } catch {
    // Best-effort status updates only
  }
}
