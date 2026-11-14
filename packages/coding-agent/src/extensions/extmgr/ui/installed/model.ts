/**
 * The unified item list: build it once, then filter, search, and toggle it.
 * Everything the UI needs to decide a row lives here; presentation lives in text.ts.
 */
import { fuzzyMatch } from "pi-tui";
import { type discoverExtensions } from "../../extensions/discovery.ts";
import {
  type InstalledPackage,
  type LocalUnifiedItem,
  type UnifiedItem,
} from "../../types/index.ts";
import { compactPath } from "../../utils/format.ts";
import { normalizePathIdentity } from "../../utils/path-identity.ts";
import { getPackageSourceKind } from "../../utils/source.ts";

export type UnifiedFilter = "all" | "local" | "packages" | "disabled";

export const FILTERS: ReadonlyArray<{ id: UnifiedFilter; key: string; label: string }> = [
  { id: "all", key: "1", label: "All" },
  { id: "local", key: "2", label: "Local" },
  { id: "packages", key: "3", label: "Packages" },
  { id: "disabled", key: "4", label: "Disabled" },
];

/** The file that is live right now: a settings override disables without renaming. */
export function currentPath(item: LocalUnifiedItem): string {
  return item.state === "enabled" || item.settingsDisabled ? item.activePath : item.disabledPath;
}

export function isDisabled(item: UnifiedItem): boolean {
  return item.type === "local" ? item.state === "disabled" : Boolean(item.disabled);
}

/** Only local extensions stage: a package toggle writes its settings immediately. */
export function isPending(item: UnifiedItem): boolean {
  return item.type === "local" && item.state !== item.originalState;
}

export function pendingCount(items: readonly UnifiedItem[]): number {
  return items.filter(isPending).length;
}

/** Reason a local toggle cannot be staged, if any. */
export function stagingBlockedReason(item: LocalUnifiedItem): string | undefined {
  if (item.settingsDisabled) {
    return `Cannot enable ${item.activePath}: a pattern in the "extensions" setting disables it. Edit the setting or use pi config.`;
  }
  if (item.linkTarget) {
    const verb = item.state === "enabled" ? "disable" : "enable";
    return `Cannot ${verb} ${item.activePath}: it is in a symlinked extension directory (-> ${item.linkTarget}). Remove the link to stop loading it.`;
  }
  return undefined;
}

/** Stage a local enable/disable, or return the reason it cannot be staged. */
export function toggleLocal(item: LocalUnifiedItem): string | undefined {
  const blocked = stagingBlockedReason(item);
  if (blocked) return blocked;
  item.state = item.state === "enabled" ? "disabled" : "enabled";
  return undefined;
}

/** Re-apply unsaved local toggles onto a freshly loaded list. */
export function preservePendingState(previous: readonly UnifiedItem[], next: UnifiedItem[]): UnifiedItem[] {
  const pending = new Map<string, LocalUnifiedItem["state"]>();
  for (const item of previous) {
    if (item.type === "local" && isPending(item)) pending.set(item.id, item.state);
  }
  for (const item of next) {
    if (item.type !== "local") continue;
    const staged = pending.get(item.id);
    if (staged !== undefined) item.state = staged;
  }
  return next;
}

/** Discard staged toggles: the item returns to the state on disk. */
export function revertPending(items: UnifiedItem[]): void {
  for (const item of items) {
    if (item.type === "local") item.state = item.originalState;
  }
}

export function matchesFilter(item: UnifiedItem, filter: UnifiedFilter): boolean {
  if (filter === "all") return true;
  if (filter === "local") return item.type === "local";
  if (filter === "packages") return item.type === "package";
  return isDisabled(item);
}

function searchBlob(item: UnifiedItem, cwd: string): string {
  if (item.type === "local") {
    return [
      item.displayName,
      "local",
      item.scope,
      item.state,
      item.summary,
      compactPath(currentPath(item), cwd),
    ]
      .join(" ")
      .toLowerCase();
  }

  const sourceKind = getPackageSourceKind(item.source);
  return [
    item.displayName,
    "package",
    item.scope,
    item.version ?? "",
    item.description ?? "",
    item.disabled ? "disabled" : "enabled",
    sourceKind === "local" ? compactPath(item.source, cwd) : item.source,
  ]
    .join(" ")
    .toLowerCase();
}

export function searchItems(items: UnifiedItem[], query: string, cwd: string): UnifiedItem[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return items;

  const scored: Array<{ item: UnifiedItem; index: number; score: number }> = [];
  items.forEach((item, index) => {
    const blob = searchBlob(item, cwd);
    let score = 0;
    for (const token of tokens) {
      const at = blob.indexOf(token);
      if (at >= 0) {
        score += at;
        continue;
      }
      const fuzzy = fuzzyMatch(token, blob);
      if (!fuzzy.matches) return;
      score += 200 + fuzzy.score;
    }
    scored.push({ item, index, score });
  });

  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}

export function buildUnifiedItems(
  localEntries: Awaited<ReturnType<typeof discoverExtensions>>,
  installedPackages: InstalledPackage[],
): UnifiedItem[] {
  const items: UnifiedItem[] = [];
  const localPaths = new Set<string>();
  const sourceCounts = new Map<string, number>();
  for (const pkg of installedPackages) {
    sourceCounts.set(pkg.source, (sourceCounts.get(pkg.source) ?? 0) + 1);
  }

  for (const entry of localEntries) {
    const item: LocalUnifiedItem = {
      type: "local",
      id: entry.id,
      displayName: entry.displayName,
      summary: entry.summary,
      scope: entry.scope,
      state: entry.state,
      activePath: entry.activePath,
      disabledPath: entry.disabledPath,
      originalState: entry.state,
      ...(entry.linkTarget ? { linkTarget: entry.linkTarget } : {}),
      ...(entry.settingsDisabled ? { settingsDisabled: true } : {}),
    };
    localPaths.add(normalizePathIdentity(currentPath(item)));
    items.push(item);
  }

  for (const pkg of installedPackages) {
    const source = normalizePathIdentity(pkg.source);
    const resolved = pkg.resolvedPath ? normalizePathIdentity(pkg.resolvedPath) : "";
    // A local extension listed in settings also shows up as a package: keep one row.
    const duplicatesLocal = [...localPaths].some(
      (localPath) =>
        source === localPath ||
        (resolved !== "" && (resolved === localPath || localPath.startsWith(`${resolved}/`))),
    );
    if (duplicatesLocal) continue;

    items.push({
      type: "package",
      id: sourceCounts.get(pkg.source) === 1 ? `pkg:${pkg.source}` : `pkg:${pkg.source}:${pkg.scope}`,
      displayName: pkg.name,
      scope: pkg.scope,
      source: pkg.source,
      resolvedPath: pkg.resolvedPath,
      version: pkg.version,
      description: pkg.description,
      size: pkg.size,
      ...(pkg.disabled ? { disabled: true } : {}),
    });
  }

  // Local extensions first, then by name: the same order the header counts read in.
  items.sort((a, b) => {
    if (a.type !== b.type) return a.type === "local" ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });

  return items;
}
