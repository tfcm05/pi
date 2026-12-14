import { readFileSync } from "fs";
import type ignore from "ignore";
import { join } from "path";
import { lazyModule } from "../lazy.ts";
import type { DirEntry } from "./dir.ts";

const loadIgnore = lazyModule<typeof ignore>("ignore", () => require("ignore"));
const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];

export type IgnoreMatcher = ReturnType<typeof ignore>;

/**
 * Prefix one ignore-file line with the directory it was found in, so a nested `.gitignore` keeps
 * applying to its own subtree. Blank lines and comments are dropped.
 */
export function prefixIgnorePattern(line: string, prefix: string): string | null {
	const trimmed = line.trim();
	if (!trimmed || trimmed.startsWith("#")) return null;
	const negated = line.startsWith("!");
	let pattern = negated || line.startsWith("\\!") ? line.slice(1) : line;
	if (pattern.startsWith("/")) pattern = pattern.slice(1);
	return (negated ? "!" : "") + prefix + pattern;
}

/** Reuse the directory listing, preserving ignore-file precedence even when readdir order differs. */
export function addIgnoreRules(
	matcher: IgnoreMatcher | undefined,
	dir: string,
	prefix: string,
	entries: DirEntry[],
): IgnoreMatcher | undefined {
	if (!entries.some((entry) => entry.name.startsWith("."))) return matcher;
	for (const filename of IGNORE_FILE_NAMES) {
		// Probe the usual spelling on case-insensitive filesystems too.
		if (!entries.some(({ name }) => name.length === filename.length && name.toLowerCase() === filename)) continue;
		const createIgnore = loadIgnore();
		try {
			const patterns = readFileSync(join(dir, filename), "utf-8")
				.split(/\r?\n/)
				.map((line) => prefixIgnorePattern(line, prefix))
				.filter((line): line is string => Boolean(line));
			if (patterns.length) (matcher ??= createIgnore()).add(patterns);
		} catch {
			// Unreadable ignore files do not hide the directory's resources.
		}
	}
	return matcher;
}
