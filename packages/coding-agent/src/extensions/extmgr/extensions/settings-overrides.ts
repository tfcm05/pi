/**
 * pi's `extensions` setting can block an otherwise enabled top-level file:
 * `-path` and `!pattern` stop it from loading, `+path` forces it back on.
 * `pi config` writes exactly these entries; extmgr only reads the verdict and
 * leaves undoing it to `pi config`.
 *
 * The rule is the one pi applies to auto-discovered files: project patterns are
 * matched against the project config dir, global patterns against the agent dir.
 */
import { resolve } from "node:path";
import { isEnabledByOverrides } from "../../../packages/resource-discovery.ts";
import { SettingsManager } from "../../../settings/settings-manager.ts";
import type { Scope } from "../types/index.ts";
import { logWarning } from "../utils/log.ts";
import { getAgentDir, getProjectConfigDir } from "../utils/pi-paths.ts";

export interface SettingsVerdict {
  /** Whether pi loads this discovered file, given the `extensions` setting. */
  isEnabled(filePath: string, scope: Scope): boolean;
}

function patterns(settings: unknown): string[] {
  const value = (settings as { extensions?: unknown }).extensions;
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

export function openSettingsVerdict(cwd: string, projectTrusted: boolean): SettingsVerdict {
  let global: { patterns: string[]; baseDir: string } | undefined;
  let project: { patterns: string[]; baseDir: string } | undefined;
  let loaded = false;

  const load = () => {
    loaded = true;
    try {
      const manager = SettingsManager.create(cwd, getAgentDir(), { projectTrusted });
      global = { patterns: patterns(manager.getGlobalSettings()), baseDir: getAgentDir() };
      if (projectTrusted) {
        project = { patterns: patterns(manager.getProjectSettings()), baseDir: getProjectConfigDir(cwd) };
      }
    } catch (error) {
      // Without readable settings, the file name alone decides.
      logWarning("Could not read the extensions setting:", error);
    }
  };

  return {
    isEnabled(filePath, scope) {
      if (!loaded) load();
      const effective = scope === "project" ? project : global;
      if (!effective) return true;
      return isEnabledByOverrides(resolve(filePath), effective.patterns, effective.baseDir);
    },
  };
}
