/**
 * Installed package listing.
 *
 * Metadata comes from the package's own `package.json` on disk. Nothing shells
 * out to npm: a `/extensions` open must not spawn processes or hit the network.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type ExtensionCommandContext, type ExtensionContext } from "../../../core/extensions/index.ts";
import { type InstalledPackage } from "../types/index.ts";
import { isProjectTrusted } from "../utils/mode.ts";
import { getPackageCatalog } from "./catalog.ts";

interface PackageManifest {
  name?: unknown;
  version?: unknown;
  description?: unknown;
}

/** Fill name/version/description from the installed package's manifest. */
async function hydrateFromManifest(pkg: InstalledPackage): Promise<void> {
  if (!pkg.resolvedPath) return;

  const manifestPath = /(?:^|[\\/])package\.json$/i.test(pkg.resolvedPath)
    ? pkg.resolvedPath
    : join(pkg.resolvedPath, "package.json");

  let manifest: PackageManifest;
  try {
    const parsed: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
    if (!parsed || typeof parsed !== "object") return;
    manifest = parsed as PackageManifest;
  } catch {
    return;
  }

  const text = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;

  pkg.version ??= text(manifest.version);
  pkg.description ??= text(manifest.description);
  if (!pkg.name || pkg.name === pkg.source) {
    pkg.name = text(manifest.name) ?? pkg.name;
  }
}

export async function getInstalledPackages(
  ctx: ExtensionCommandContext | ExtensionContext
): Promise<InstalledPackage[]> {
  const packages = await getPackageCatalog(ctx.cwd, isProjectTrusted(ctx)).listInstalledPackages();
  await Promise.all(packages.map(hydrateFromManifest));
  return packages;
}

export async function getInstalledPackagesAllScopes(
  ctx: ExtensionCommandContext | ExtensionContext
): Promise<InstalledPackage[]> {
  return getPackageCatalog(ctx.cwd, isProjectTrusted(ctx)).listInstalledPackages({ dedupe: false });
}
