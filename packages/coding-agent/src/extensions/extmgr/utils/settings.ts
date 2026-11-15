/**
 * Manager preferences, persisted so they survive across pi sessions.
 */
import { join } from "node:path";
import { getExtmgrCacheDir } from "./pi-paths.ts";
import { readJson, writeJson } from "./state-file.ts";

interface Preferences {
  showFooterStatus?: boolean;
}

function preferencesFile(): string {
  return join(getExtmgrCacheDir(), "preferences.json");
}

async function readPreferences(): Promise<Preferences> {
  const value = await readJson(preferencesFile());
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Preferences) : {};
}

export async function getShowFooterStatus(): Promise<boolean> {
  return (await readPreferences()).showFooterStatus !== false;
}

export async function setShowFooterStatus(visible: boolean): Promise<void> {
  await writeJson(preferencesFile(), { ...(await readPreferences()), showFooterStatus: visible });
}
