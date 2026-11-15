import { listConfiguredPackageSources } from "../packages/package-settings.ts";

export interface LocalCompletionIndex {
  installedPackages: string[];
}

let index: LocalCompletionIndex = { installedPackages: [] };

export async function refreshLocalCompletionIndex(
  cwd: string,
  projectTrusted = false
): Promise<LocalCompletionIndex> {
  index = { installedPackages: listConfiguredPackageSources(cwd, projectTrusted) };
  return getLocalCompletionIndex();
}

/**
 * Start the index refresh without awaiting it: completions are a nicety and
 * must not hold up session start.
 */
export function warmLocalCompletionIndex(cwd: string, projectTrusted = false): void {
  void refreshLocalCompletionIndex(cwd, projectTrusted).catch(() => undefined);
}

export function getLocalCompletionIndex(): LocalCompletionIndex {
  return { installedPackages: [...index.installedPackages] };
}

