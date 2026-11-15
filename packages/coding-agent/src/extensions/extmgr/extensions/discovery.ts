/**
 * Local extension discovery and file-level enable/disable.
 *
 * Scans `<agentDir>/extensions` and, for trusted projects, `<cwd>/.pi/extensions`.
 * Enabled state comes from the file name (`.disabled` suffix); pi's `extensions`
 * setting can additionally block an otherwise enabled file, which is reported
 * as `settingsDisabled` and left to `pi config` to undo.
 */
import { type Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath, rename, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { DISABLED_SUFFIX } from "../constants.ts";
import { type ExtensionEntry, type Scope, type State } from "../types/index.ts";
import { fileExists, readSummary } from "../utils/fs.ts";
import { logWarning } from "../utils/log.ts";
import {
  getExtmgrTrashDir,
  getGlobalExtensionsDir,
  getProjectExtensionsDir,
} from "../utils/pi-paths.ts";
import { openSettingsVerdict } from "./settings-overrides.ts";
import { moveToExtensionTrash, type TrashRecord } from "./trash.ts";

const ACTIVE_ENTRYPOINT = /\.(ts|js)$/i;
const DISABLED_ENTRYPOINT = /\.(ts|js)\.disabled$/i;
const INDEX_ENTRYPOINT = /^index\.(ts|js)$/i;

interface PackageManifest {
  pi?: { extensions?: unknown };
}

/** pi's relative-path form: forward slashes, no leading `./`. */
function toPosixPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isSafeRelativePath(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return (
    normalized !== "" &&
    normalized !== ".." &&
    !normalized.startsWith("/") &&
    !value.startsWith("\\") &&
    !/^[A-Za-z]:/.test(normalized) &&
    !normalized.startsWith("../") &&
    !normalized.includes("/../") &&
    !normalized.endsWith("/..")
  );
}

function stripDisabledSuffix(value: string): string {
  return value.replace(/\.(ts|js)\.disabled$/i, ".$1");
}

async function readManifestEntrypoints(dir: string): Promise<string[] | undefined> {
  let manifest: PackageManifest;
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    if (!parsed || typeof parsed !== "object") return undefined;
    manifest = parsed as PackageManifest;
  } catch {
    return undefined;
  }

  const declared = manifest.pi?.extensions;
  if (!Array.isArray(declared)) return undefined;

  const entrypoints: string[] = [];
  for (const value of declared) {
    if (typeof value !== "string") continue;
    const normalized = toPosixPath(value.trim());
    if (!normalized) continue;
    if (ACTIVE_ENTRYPOINT.test(normalized)) {
      entrypoints.push(normalized);
      continue;
    }
    // A directory entry resolves to its index file, as pi does.
    for (const index of ["index.ts", "index.js"]) {
      if (await fileExists(join(dir, normalized, index))) {
        entrypoints.push(`${normalized}/${index}`);
        break;
      }
    }
  }
  return entrypoints;
}

export async function discoverExtensions(
  cwd: string,
  options: { projectTrusted: boolean }
): Promise<ExtensionEntry[]> {
  const roots: { root: string; scope: Scope }[] = [
    { root: getGlobalExtensionsDir(), scope: "global" },
  ];
  if (options.projectTrusted) {
    roots.push({
      root: getProjectExtensionsDir(cwd),
      scope: "project",
    });
  }

  const entries: ExtensionEntry[] = [];
  for (const { root, scope } of roots) {
    entries.push(...(await discoverInRoot(root, scope)));
  }

  // pi may refuse a file that carries no `.disabled` suffix.
  const verdict = openSettingsVerdict(cwd, options.projectTrusted);
  for (const entry of entries) {
    if (entry.state === "enabled" && !verdict.isEnabled(entry.activePath, entry.scope)) {
      entry.state = "disabled";
      entry.settingsDisabled = true;
    }
  }

  entries.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return dedupeById(entries);
}

async function discoverInRoot(root: string, scope: Scope): Promise<ExtensionEntry[]> {
  let dirEntries: Dirent[];
  try {
    dirEntries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    // A missing directory is expected: project scope often has none yet.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    logWarning(`Error reading ${root}:`, error);
    return [];
  }

  const found: ExtensionEntry[] = [];
  for (const item of dirEntries) {
    // Skip hidden entries and node_modules, as pi does.
    if (item.name.startsWith(".") || item.name === "node_modules") continue;

    const kind = await resolveEntryKind(root, item);
    if (kind === "file") {
      const entry = await parseTopLevelFile(root, scope, item.name);
      if (entry) found.push(entry);
      continue;
    }
    if (kind === "directory") {
      const linkTarget = item.isSymbolicLink()
        ? await realpath(join(root, item.name)).catch(() => undefined)
        : undefined;
      found.push(...(await parseDirectoryExtensions(root, scope, item.name, linkTarget)));
    }
  }
  return found;
}

/** pi follows symlinks in extension directories, so classify the link target. */
async function resolveEntryKind(
  root: string,
  item: Dirent
): Promise<"file" | "directory" | undefined> {
  if (item.isFile()) return "file";
  if (item.isDirectory()) return "directory";
  if (!item.isSymbolicLink()) return undefined;
  try {
    const target = await stat(join(root, item.name));
    return target.isFile() ? "file" : target.isDirectory() ? "directory" : undefined;
  } catch {
    return undefined;
  }
}

async function parseTopLevelFile(
  root: string,
  scope: Scope,
  fileName: string
): Promise<ExtensionEntry | undefined> {
  const enabled = ACTIVE_ENTRYPOINT.test(fileName) && !fileName.endsWith(DISABLED_SUFFIX);
  const disabled = DISABLED_ENTRYPOINT.test(fileName);
  if (!enabled && !disabled) return undefined;

  const currentPath = join(root, fileName);
  const activePath = disabled ? currentPath.slice(0, -DISABLED_SUFFIX.length) : currentPath;
  const state: State = disabled ? "disabled" : "enabled";
  const summary = await readSummary(disabled ? `${activePath}${DISABLED_SUFFIX}` : activePath);

  return {
    id: `${scope}:${activePath}`,
    scope,
    state,
    activePath,
    disabledPath: `${activePath}${DISABLED_SUFFIX}`,
    displayName: stripDisabledSuffix(relative(root, activePath)),
    summary,
  };
}

async function toDirectoryExtensionEntry(
  root: string,
  scope: Scope,
  dir: string,
  extensionPath: string,
  linkTarget?: string
): Promise<ExtensionEntry | undefined> {
  const activePath = join(dir, toPosixPath(extensionPath));
  const disabledPath = `${activePath}${DISABLED_SUFFIX}`;

  let state: State;
  let summaryPath: string;
  if (await fileExists(activePath)) {
    state = "enabled";
    summaryPath = activePath;
  } else if (await fileExists(disabledPath)) {
    state = "disabled";
    summaryPath = disabledPath;
  } else {
    return undefined;
  }

  return {
    id: `${scope}:${activePath}`,
    scope,
    state,
    activePath,
    disabledPath,
    displayName: toPosixPath(relative(root, activePath)),
    summary: await readSummary(summaryPath),
    ...(linkTarget ? { linkTarget } : {}),
  };
}

/** A directory is one or more extensions: manifest entrypoints, else its index file. */
async function parseDirectoryExtensions(
  root: string,
  scope: Scope,
  dirName: string,
  linkTarget?: string
): Promise<ExtensionEntry[]> {
  const dir = join(root, dirName);
  const manifest = await readManifestEntrypoints(dir);
  const entrypoints = manifest ?? ["index.ts", "index.js"];

  const entries = await Promise.all(
    entrypoints.map((entrypoint) =>
      toDirectoryExtensionEntry(root, scope, dir, entrypoint, linkTarget)
    )
  );
  const found = entries.filter((entry): entry is ExtensionEntry => Boolean(entry));
  return manifest === undefined ? found.slice(0, 1) : found;
}

function dedupeById(entries: ExtensionEntry[]): ExtensionEntry[] {
  const byId = new Map<string, ExtensionEntry>();
  for (const entry of entries) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }
  return Array.from(byId.values());
}

/**
 * Enable or disable a local extension by renaming its file.
 *
 * An entry that only pi's `extensions` setting disabled is not renamed: that
 * override belongs to `pi config`, so enabling one reports how to undo it.
 */
export async function setExtensionState(
  entry: Pick<ExtensionEntry, "activePath" | "disabledPath" | "linkTarget" | "settingsDisabled">,
  target: State
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    if (!entry.activePath || !entry.disabledPath) return { ok: false, error: "Missing paths" };

    const verb = target === "enabled" ? "enable" : "disable";
    if (target === "enabled" && entry.settingsDisabled) {
      return {
        ok: false,
        error: `Cannot enable ${entry.activePath}: a pattern in the "extensions" setting disables it. Edit the setting or use pi config.`,
      };
    }
    if (entry.linkTarget) {
      // pi loads every entry of a linked directory whatever the link is called,
      // and renaming a file inside it would edit the link target.
      return {
        ok: false,
        error: `Cannot ${verb} ${entry.activePath}: it is in a symlinked extension directory (-> ${entry.linkTarget}). Remove the link to stop loading it.`,
      };
    }

    const source = target === "enabled" ? entry.disabledPath : entry.activePath;
    const destination = target === "enabled" ? entry.activePath : entry.disabledPath;
    if (source === destination) return { ok: true };

    // Preflight so an active/disabled pair is never silently overwritten.
    if (await fileExists(destination)) {
      return {
        ok: false,
        error: `Cannot ${verb} extension: destination already exists (${destination})`,
      };
    }

    await rename(source, destination);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Move a local extension (or the directory holding its index file) to the trash. */
export async function removeLocalExtension(
  entry: Pick<ExtensionEntry, "activePath" | "disabledPath">,
  cwd: string
): Promise<
  | { ok: true; removedPath: string; removedDirectory: boolean; trashRecord: TrashRecord }
  | { ok: false; error: string }
> {
  try {
    const globalRoot = getGlobalExtensionsDir();
    const projectRoot = getProjectExtensionsDir(cwd);

    if (!(await fileExists(entry.activePath)) && !(await fileExists(entry.disabledPath))) {
      return { ok: false, error: "Extension file no longer exists" };
    }

    const existingPath = (await fileExists(entry.activePath)) ? entry.activePath : entry.disabledPath;
    const parentDir = dirname(existingPath);
    const root = [globalRoot, projectRoot].find((candidate) =>
      isSafeRelativePath(relative(candidate, existingPath))
    );
    if (!root) {
      return {
        ok: false,
        error: "Cannot remove a file outside the configured extension directories.",
      };
    }
    if (
      (await lstat(root)).isSymbolicLink() ||
      (await realpath(parentDir)) !== resolve(await realpath(root), relative(root, parentDir))
    ) {
      return {
        ok: false,
        error:
          "Cannot remove an entry in a symlinked extension directory. Remove the directory link instead.",
      };
    }

    const isIndexFile = INDEX_ENTRYPOINT.test(basename(existingPath).replace(/\.disabled$/i, ""));
    const insideExtensionDir = parentDir !== globalRoot && parentDir !== projectRoot;
    const trashRoot = getExtmgrTrashDir();

    if (isIndexFile && insideExtensionDir) {
      const trashRecord = await moveToExtensionTrash(parentDir, trashRoot);
      return { ok: true, removedPath: parentDir, removedDirectory: true, trashRecord };
    }

    const trashRecord = await moveToExtensionTrash(existingPath, trashRoot);
    return { ok: true, removedPath: existingPath, removedDirectory: false, trashRecord };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
