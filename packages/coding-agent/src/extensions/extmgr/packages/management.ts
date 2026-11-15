/**
 * Package management (update, remove)
 */
import { type ExtensionCommandContext } from "../../../core/extensions/index.ts";
import { getAgentDir } from "../../../utils/storage/config.ts";
import { UI } from "../constants.ts";
import { type InstalledPackage, type Scope } from "../types/index.ts";
import { runTaskWithLoader } from "../ui/async-task.ts";
import { showListReport } from "../ui/report.ts";
import { parseChoiceByLabel } from "../utils/command.ts";
import { formatInstalledPackageLabel } from "../utils/format.ts";
import { isProjectTrusted, requireUI } from "../utils/mode.ts";
import { notify } from "../utils/notify.ts";
import { normalizePackageIdentity, normalizePackageSource } from "../utils/source.ts";
import { getProjectConfigDir } from "../utils/pi-paths.ts";
import { getProgressMessage } from "../utils/progress.ts";
import { updateExtmgrStatus } from "../utils/status.ts";
import { confirmAction, confirmReload } from "../utils/ui-helpers.ts";
import { getPackageCatalog } from "./catalog.ts";
import {
  getInstalledPackages,
  getInstalledPackagesAllScopes,
} from "./discovery.ts";

export interface PackageMutationOutcome {
  reloaded: boolean;
}

const REMOVAL_SCOPE_CHOICES = {
  both: "Both global + project",
  global: "Global only",
  project: "Project only",
  cancel: "Cancel",
} as const;

interface UpdateOptions {
  selectedScope?: Scope;
  /**
   * Ask to reload after a successful update (default). Batches turn this off
   * for all but the final step: pi invalidates the command context on reload,
   * so nothing may run on it afterwards.
   */
  promptReload?: boolean;
}

interface UpdateOutcome extends PackageMutationOutcome {
  updated: boolean;
}

/**
 * `/extensions install foo` installs npm:foo, so `update foo` and
 * `remove foo` must mean npm:foo too. A source that is configured exactly
 * as typed (for example a bare local path) keeps its literal meaning.
 */
async function resolveRequestedSource(
  source: string,
  ctx: ExtensionCommandContext
): Promise<string> {
  const normalized = normalizePackageSource(source);
  if (!normalized || normalized === source) return source;
  const installed = await getInstalledPackagesAllScopes(ctx);
  const identities = packageSourceIdentities(source, ctx);
  return installed.some((pkg) => installedPackageMatchesSource(pkg, identities, ctx))
    ? source
    : normalized;
}

async function updatePackageInternal(
  requestedSource: string,
  ctx: ExtensionCommandContext,
  options: UpdateOptions = {}
): Promise<UpdateOutcome> {
  const { selectedScope } = options;
  const source = await resolveRequestedSource(requestedSource, ctx);
  notify(ctx, `Updating ${source}...`, "info");

  const updateIdentity = normalizePackageIdentity(source, { cwd: ctx.cwd });
  let updatesEveryMatchingScope = false;

  try {
    const matchingScopes = new Set(
      (await getInstalledPackagesAllScopes(ctx))
        .filter((pkg) => normalizePackageIdentity(pkg.source, { cwd: ctx.cwd }) === updateIdentity)
        .map((pkg) => pkg.scope)
    );
    updatesEveryMatchingScope = matchingScopes.size > 1;

    if (ctx.hasUI && updatesEveryMatchingScope) {
      const confirmed = await ctx.ui.confirm(
        "Update package in all scopes",
        `Update ${source} in every configured scope matching this source${
          selectedScope ? ` (selected ${selectedScope} row)` : ""
        }?`
      );
      if (!confirmed) {
        notify(ctx, "Package update cancelled.", "info");
        return { reloaded: false, updated: false };
      }
    }

    // Like `pi update <source>`: no availability pre-check, which would skip
    // pinned git refs that changed and packages whose install is missing.
    const changed = await runTaskWithLoader(
      ctx,
      {
        title: "Update Package",
        message: `Updating ${source}...`,
        cancellable: false,
      },
      ({ setMessage }) =>
        getPackageCatalog(ctx.cwd, isProjectTrusted(ctx)).update(source, (event) => {
          setMessage(getProgressMessage(event, `Updating ${source}...`));
        })
    );

    if (changed === false) {
      notify(ctx, `${source} is already up to date (or pinned).`, "info");
      void updateExtmgrStatus(ctx);
      return { reloaded: false, updated: false };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorMsg = `Update failed: ${message}`;
    notify(ctx, errorMsg, "error");
    void updateExtmgrStatus(ctx);
    return { reloaded: false, updated: false };
  }

  notify(
    ctx,
    updatesEveryMatchingScope
      ? `Updated ${source} in every configured scope matching this source.`
      : `Updated ${source}.`
  );

  if (options.promptReload === false) {
    void updateExtmgrStatus(ctx);
    return { reloaded: false, updated: true };
  }

  const reloaded = await confirmReload(ctx, "Package updated.");
  if (!reloaded) {
    void updateExtmgrStatus(ctx);
  }
  return { reloaded, updated: true };
}

async function updatePackagesInternal(
  ctx: ExtensionCommandContext
): Promise<PackageMutationOutcome> {
  notify(ctx, "Updating all packages...", "info");

  try {
    // Like `pi update`: no availability pre-check (see updatePackageInternal).
    const changed = await runTaskWithLoader(
      ctx,
      {
        title: "Update Packages",
        message: "Updating all packages...",
        cancellable: false,
      },
      ({ setMessage }) =>
        getPackageCatalog(ctx.cwd, isProjectTrusted(ctx)).update(undefined, (event) => {
          setMessage(getProgressMessage(event, "Updating all packages..."));
        })
    );

    if (changed === false) {
      notify(ctx, "All packages are already up to date.", "info");
      void updateExtmgrStatus(ctx);
      return { reloaded: false };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorMsg = `Update failed: ${message}`;
    notify(ctx, errorMsg, "error");
    void updateExtmgrStatus(ctx);
    return { reloaded: false };
  }

  notify(ctx, "Packages updated in every configured scope.");

  const reloaded = await confirmReload(ctx, "Packages updated.");
  if (!reloaded) {
    void updateExtmgrStatus(ctx);
  }
  return { reloaded };
}

export async function updatePackage(
  source: string,
  ctx: ExtensionCommandContext,
  selectedScope?: Scope
): Promise<PackageMutationOutcome> {
  const { reloaded } = await updatePackageInternal(source, ctx, selectedScope ? { selectedScope } : {});
  return { reloaded };
}

/**
 * Update several explicit sources, then offer a single reload at the end.
 * Reloading mid-batch would invalidate the command context for the rest.
 */
export async function updateSelectedPackagesWithOutcome(
  sources: readonly string[],
  ctx: ExtensionCommandContext
): Promise<PackageMutationOutcome> {
  let updated = 0;
  for (const source of sources) {
    const outcome = await updatePackageInternal(source, ctx, { promptReload: false });
    if (outcome.updated) updated += 1;
  }
  if (updated === 0) return { reloaded: false };

  const reloaded = await confirmReload(
    ctx,
    updated === 1 ? "Package updated." : "Packages updated."
  );
  if (!reloaded) {
    void updateExtmgrStatus(ctx);
  }
  return { reloaded };
}

export async function updatePackages(ctx: ExtensionCommandContext): Promise<PackageMutationOutcome> {
  return updatePackagesInternal(ctx);
}

function packageSourceIdentities(source: string, ctx: ExtensionCommandContext): Set<string> {
  return new Set([
    normalizePackageIdentity(source, { cwd: ctx.cwd }),
    normalizePackageIdentity(source, { cwd: getProjectConfigDir(ctx.cwd) }),
    normalizePackageIdentity(source, { cwd: getAgentDir() }),
  ]);
}

function installedPackageMatchesSource(
  pkg: InstalledPackage,
  identities: Set<string>,
  ctx: ExtensionCommandContext
): boolean {
  return identities.has(
    normalizePackageIdentity(pkg.source, {
      ...(pkg.resolvedPath ? { resolvedPath: pkg.resolvedPath } : {}),
      cwd: pkg.scope === "project" ? getProjectConfigDir(ctx.cwd) : getAgentDir(),
    })
  );
}

interface RemovalTarget {
  scope: Scope;
  source: string;
  name: string;
}

function toTargets(byScope: Map<Scope, InstalledPackage>, scopes: Scope[]): RemovalTarget[] {
  return scopes.flatMap((scope) => {
    const pkg = byScope.get(scope);
    return pkg ? [{ scope, source: pkg.source, name: pkg.name }] : [];
  });
}

/** Both scopes installed: ask which one, defaulting to global when there is no UI. */
async function chooseRemovalTargets(
  matching: InstalledPackage[],
  ctx: ExtensionCommandContext
): Promise<RemovalTarget[]> {
  const byScope = new Map(matching.map((pkg) => [pkg.scope, pkg] as const));
  const scopes = (["global", "project"] as const).filter((scope) => byScope.has(scope));
  if (scopes.length < 2) return toTargets(byScope, scopes);
  if (!ctx.hasUI) return toTargets(byScope, ["global"]);

  const choice = parseChoiceByLabel(
    REMOVAL_SCOPE_CHOICES,
    await ctx.ui.select("Remove scope", Object.values(REMOVAL_SCOPE_CHOICES))
  );
  if (!choice || choice === "cancel") return [];
  return toTargets(byScope, choice === "both" ? scopes : [choice]);
}

async function removeEach(targets: RemovalTarget[], ctx: ExtensionCommandContext): Promise<string[]> {
  const failures: string[] = [];

  for (const target of targets) {
    try {
      await runTaskWithLoader(
        ctx,
        { title: "Remove Package", message: `Removing ${target.source}...`, cancellable: false },
        async ({ setMessage }) => {
          await getPackageCatalog(ctx.cwd, isProjectTrusted(ctx)).remove(
            target.source,
            target.scope,
            (event) => setMessage(getProgressMessage(event, `Removing ${target.source}...`))
          );
          return undefined;
        }
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`Remove failed (${target.scope}): ${message}`);
    }
  }

  return failures;
}

export async function removePackage(
  requestedSource: string,
  ctx: ExtensionCommandContext
): Promise<PackageMutationOutcome> {
  const source = await resolveRequestedSource(requestedSource, ctx);
  const identities = packageSourceIdentities(source, ctx);
  const stillInstalled = async () =>
    (await getInstalledPackagesAllScopes(ctx)).filter((pkg) =>
      installedPackageMatchesSource(pkg, identities, ctx)
    );

  if ((await stillInstalled()).length === 0) {
    notify(ctx, `${source} is not installed.`, "info");
    return { reloaded: false };
  }

  const targets = await chooseRemovalTargets(await stillInstalled(), ctx);
  if (targets.length === 0) {
    notify(ctx, "Removal cancelled.", "info");
    return { reloaded: false };
  }

  const list = targets.map((target) => `${target.scope}: ${target.source}`).join("\n");
  if (!(await confirmAction(ctx, "Remove Package", `Remove:\n${list}?`, UI.longConfirmTimeout))) {
    notify(ctx, "Removal cancelled.", "info");
    return { reloaded: false };
  }

  const failures = await removeEach(targets, ctx);
  const removed = targets.length - failures.length;
  const remaining = await stillInstalled();

  if (failures.length > 0) notify(ctx, failures.join("\n"), "error");
  if (remaining.length > 0) {
    const scopes = Array.from(new Set(remaining.map((pkg) => pkg.scope))).join(", ");
    notify(ctx, `Removed from selected scope(s). Still installed in: ${scopes}.`, "warning");
  } else if (removed > 0) {
    notify(ctx, `Removed ${source}.`);
  }

  if (removed === 0) {
    void updateExtmgrStatus(ctx);
    return { reloaded: false };
  }

  const reloaded = await confirmReload(ctx, "Removal complete.");
  if (!reloaded) void updateExtmgrStatus(ctx);
  return { reloaded };
}

export async function promptRemove(ctx: ExtensionCommandContext): Promise<void> {
  if (!requireUI(ctx, "Interactive package removal")) return;

  const packages = await getInstalledPackages(ctx);
  if (packages.length === 0) {
    notify(ctx, "No packages installed.", "info");
    return;
  }

  const items = packages.map((p: InstalledPackage, index: number) =>
    formatInstalledPackageLabel(p, index)
  );

  const toRemove = await ctx.ui.select("Remove package", items);
  if (!toRemove) return;

  const indexMatch = toRemove.match(/^\[(\d+)\]\s+/);
  const selectedIndex = indexMatch ? Number(indexMatch[1]) - 1 : -1;
  const pkg = selectedIndex >= 0 ? packages[selectedIndex] : undefined;
  if (pkg) {
    await removePackage(pkg.source, ctx);
  }
}

export async function showInstalledPackagesList(ctx: ExtensionCommandContext): Promise<void> {
  const packages = await getInstalledPackagesAllScopes(ctx);

  if (packages.length === 0) {
    notify(ctx, "No packages installed.", "info");
    return;
  }

  const lines = packages.map((p: InstalledPackage, index: number) =>
    formatInstalledPackageLabel(p, index)
  );

  await showListReport(ctx, "Installed packages", lines);
}
