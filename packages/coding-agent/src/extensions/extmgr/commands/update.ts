import type { ExtensionCommandContext } from "../../../core/extensions/index.ts";
import { getPackageCatalog } from "../packages/catalog.ts";
import {
  updatePackage,
  updatePackages,
  updateSelectedPackagesWithOutcome,
} from "../packages/management.ts";
import { isProjectTrusted } from "../utils/mode.ts";
import { notify } from "../utils/notify.ts";

export async function handleUpdateSubcommand(
  tokens: string[],
  ctx: ExtensionCommandContext
): Promise<void> {
  if (tokens.includes("--preview")) {
    try {
      const preview = await getPackageCatalog(ctx.cwd, isProjectTrusted(ctx)).checkForAvailableUpdates();
      notify(
        ctx,
        preview.length > 0
          ? `Updates available:\n${preview.map((pkg) => `- ${pkg.displayName} (${pkg.scope})`).join("\n")}`
          : "All packages are up to date (or pinned).",
        "info"
      );
    } catch (error) {
      notify(
        ctx,
        `Update preview failed: ${error instanceof Error ? error.message : String(error)}`,
        "error"
      );
    }
    return;
  }

  const sources = tokens.filter((token) => token !== "--all");
  if (tokens.includes("--all") || sources.length === 0) {
    await updatePackages(ctx);
    return;
  }

  if (sources.length === 1 && sources[0]) {
    await updatePackage(sources[0], ctx);
    return;
  }

  await updateSelectedPackagesWithOutcome(sources, ctx);
}
