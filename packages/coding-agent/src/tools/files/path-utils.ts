import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { resolvePath } from "../../utils/storage/paths.ts";

export async function pathExists(filePath: string): Promise<boolean> {
	try {
		await access(filePath, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Resolve a path relative to the given cwd.
 * Handles ~ expansion and absolute paths.
 */
export function resolveToCwd(filePath: string, cwd: string): string {
	return resolvePath(filePath, cwd, { normalizeUnicodeSpaces: true, stripAtPrefix: true });
}

export function resolveReadPath(filePath: string, cwd: string): string {
	return resolveToCwd(filePath, cwd);
}

export async function resolveReadPathAsync(filePath: string, cwd: string): Promise<string> {
	return resolveToCwd(filePath, cwd);
}
