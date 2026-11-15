/**
 * Package installation logic
 */
import { mkdir, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { type ExtensionCommandContext } from "../../../core/extensions/index.ts";
import { TIMEOUTS } from "../constants.ts";
import { moveToExtensionTrash, type TrashRecord, undoExtensionTrash } from "../extensions/trash.ts";
import { runTaskWithLoader } from "../ui/async-task.ts";
import { parseChoiceByLabel } from "../utils/command.ts";
import { normalizePackageSource } from "../utils/source.ts";
import { fileExists } from "../utils/fs.ts";
import { isProjectTrusted, tryOperation } from "../utils/mode.ts";
import {
  downloadToFile,
  MAX_DIRECT_EXTENSION_BYTES,
} from "../utils/network.ts";
import { notify } from "../utils/notify.ts";
import {
  getExtmgrTrashDir,
  getGlobalExtensionsDir,
  getGlobalSettingsLabel,
  getProjectExtensionsDir,
  getProjectSettingsLabel,
} from "../utils/pi-paths.ts";
import { getProgressMessage } from "../utils/progress.ts";
import { updateExtmgrStatus } from "../utils/status.ts";
import { confirmAction, confirmReload } from "../utils/ui-helpers.ts";
import { getPackageCatalog } from "./catalog.ts";

export type InstallScope = "global" | "project";

export interface InstallOptions {
  scope?: InstallScope;
  skipConfirmation?: boolean;
}

export interface InstallOutcome {
  installed: boolean;
  reloaded: boolean;
}

function installScopeChoices() {
  return {
    global: `Global (${getGlobalSettingsLabel()})`,
    project: getProjectSettingsLabel(),
    cancel: "Cancel",
  };
}

/**
 * Resolve the install scope, prompting when needed. Returns undefined, after
 * telling the user why, when the install should not go ahead.
 */
async function resolveInstallScope(
  ctx: ExtensionCommandContext,
  explicitScope?: InstallScope
): Promise<InstallScope | undefined> {
  let scope: InstallScope | undefined = explicitScope;
  if (!scope && !ctx.hasUI) scope = "global";
  if (!scope) {
    const choices = installScopeChoices();
    const choice = parseChoiceByLabel(
      choices,
      await ctx.ui.select("Install scope", Object.values(choices))
    );
    scope = choice === "cancel" ? undefined : choice;
  }

  if (!scope) {
    notify(ctx, "Installation cancelled.", "info");
    return undefined;
  }

  // pi ignores project-local resources until the project is trusted.
  if (scope === "project" && !isProjectTrusted(ctx)) {
    notify(ctx, "This project is not trusted, so pi would not load project-scoped extensions. Trust the project in pi first, or install globally."
    , "error");
    return undefined;
  }

  return scope;
}

function getExtensionInstallDir(ctx: ExtensionCommandContext, scope: InstallScope): string {
  return scope === "project" ? getProjectExtensionsDir(ctx.cwd) : getGlobalExtensionsDir();
}

async function installPackageInternal(
  source: string,
  ctx: ExtensionCommandContext,
  options?: InstallOptions
): Promise<InstallOutcome> {
  const scope = await resolveInstallScope(ctx, options?.scope);
  if (!scope) return { installed: false, reloaded: false };

  // Check if it's a GitHub URL to a .ts file - handle as direct download
  const githubTsMatch = source.match(
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+\.ts)$/
  );
  if (githubTsMatch) {
    const [, owner, repo, branch, filePath] = githubTsMatch;
    if (owner && repo && branch && filePath) {
      const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`;
      const fileName = filePath.split("/").pop() || `${owner}-${repo}.ts`;
      return await installFromUrl(rawUrl, fileName, ctx, { scope });
    }
  }

  // Check if it's already a raw URL to a .ts file
  if (source.match(/^https:\/\/raw\.githubusercontent\.com\/.*\.ts$/)) {
    const fileName = source.split("/").pop() || "extension.ts";
    return await installFromUrl(source, fileName, ctx, { scope });
  }

  const normalized = normalizePackageSource(source);

  // Confirm installation
  const confirmed = options?.skipConfirmation
    ? true
    : await confirmAction(ctx, "Install Package", `Install ${normalized} (${scope})?`);
  if (!confirmed) {
    notify(ctx, "Installation cancelled.", "info");
    return { installed: false, reloaded: false };
  }

  notify(ctx, `Installing ${normalized}...`, "info");

  try {
    await runTaskWithLoader(
      ctx,
      {
        title: "Install Package",
        message: `Installing ${normalized}...`,
        cancellable: false,
      },
      async ({ setMessage }) => {
        await getPackageCatalog(ctx.cwd, isProjectTrusted(ctx)).install(normalized, scope, (event) => {
          setMessage(getProgressMessage(event, `Installing ${normalized}...`));
        });
        return undefined;
      }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorMsg = `Install failed:\n${message}`;
    notify(ctx, errorMsg, "error");
    void updateExtmgrStatus(ctx);
    return { installed: false, reloaded: false };
  }

  notify(ctx, `Installed ${normalized} (${scope})`);

  const reloaded = await confirmReload(ctx, "Package installed.");
  if (!reloaded) {
    void updateExtmgrStatus(ctx);
  }

  return { installed: true, reloaded };
}

export async function installPackage(
  source: string,
  ctx: ExtensionCommandContext,
  options?: InstallOptions
): Promise<void> {
  await installPackageInternal(source, ctx, options);
}

export async function installFromUrl(
  url: string,
  fileName: string,
  ctx: ExtensionCommandContext,
  options?: InstallOptions
): Promise<InstallOutcome> {
  const scope = await resolveInstallScope(ctx, options?.scope);
  if (!scope) return { installed: false, reloaded: false };

  const extensionDir = getExtensionInstallDir(ctx, scope);
  const safeFileName = basename(fileName);
  if (!safeFileName.endsWith(".ts") || safeFileName !== fileName) {
    notify(ctx, "Installation failed: direct extension destination must be a plain .ts filename."
    , "error");
    return { installed: false, reloaded: false };
  }

  const confirmed = await confirmAction(
    ctx,
    "Install from URL",
    `Download ${safeFileName} to ${scope} extensions?`
  );
  if (!confirmed) {
    notify(ctx, "Installation cancelled.", "info");
    return { installed: false, reloaded: false };
  }

  const result = await tryOperation(
    ctx,
    async () => {
      await mkdir(extensionDir, { recursive: true });
      const destPath = join(extensionDir, safeFileName);
      const exists = await fileExists(destPath);
      if (exists) {
        if (!ctx.hasUI)
          throw new Error(
            `Destination already exists: ${destPath}. Interactive replacement confirmation is required.`
          );
        const replace = await confirmAction(
          ctx,
          "Replace extension",
          `${destPath} already exists. Move it to extmgr trash and replace it?`
        );
        if (!replace) throw new Error("Replacement cancelled; existing extension was preserved.");
      }

      const temporary = join(
        extensionDir,
        `.${safeFileName}.${process.pid}.${Date.now()}.download.tmp`
      );
      let trashed: TrashRecord | undefined;
      try {
        notify(ctx, `Downloading ${safeFileName}...`, "info");
        await downloadToFile(
          url,
          temporary,
          TIMEOUTS.packageInstall,
          MAX_DIRECT_EXTENSION_BYTES,
          ctx.signal
        );
        if (exists) trashed = await moveToExtensionTrash(destPath, getExtmgrTrashDir());
        try {
          await rename(temporary, destPath);
        } catch (error) {
          if (trashed) await undoExtensionTrash(trashed);
          throw error;
        }
        return { fileName: safeFileName, destPath };
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    },
    "Installation failed"
  );

  if (!result) {
    void updateExtmgrStatus(ctx);
    return { installed: false, reloaded: false };
  }

  const { fileName: name, destPath } = result;
  notify(ctx, `Installed ${name} to:\n${destPath}`);

  const reloaded = await confirmReload(ctx, "Extension installed.");
  if (!reloaded) {
    void updateExtmgrStatus(ctx);
  }

  return { installed: true, reloaded };
}

/**
 * Safely parses package tarball information from npm view output
 */

