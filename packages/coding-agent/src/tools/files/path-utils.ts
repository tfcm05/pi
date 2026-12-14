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

/** Reject immediately even if a remote operation cannot be cancelled. Check the signal between awaits, too. */
export async function runFileOperation<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
	if (!signal) return run();
	if (signal.aborted) throw new Error("Operation aborted");
	const aborted = Promise.withResolvers<never>();
	const onAbort = () => aborted.reject(new Error("Operation aborted"));
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([aborted.promise, run()]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}
