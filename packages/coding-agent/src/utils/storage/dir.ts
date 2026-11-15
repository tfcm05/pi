/**
 * One directory level, with symlinks followed to their target.
 *
 * Five scanners (resource discovery, skills, prompt templates, themes, packages) each wrote the same
 * `readdirSync` + `statSync` fallback; a symlink whose target is gone is dropped here so no caller
 * has to remember it.
 */
import { readdirSync, statSync } from "fs";
import { join } from "path";

export interface DirEntry {
	name: string;
	path: string;
	isDirectory: boolean;
	isFile: boolean;
}

export function readDirEntries(dir: string): DirEntry[] {
	const entries: DirEntry[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		let isDirectory = entry.isDirectory();
		let isFile = entry.isFile();
		if (entry.isSymbolicLink()) {
			try {
				const stats = statSync(path);
				isDirectory = stats.isDirectory();
				isFile = stats.isFile();
			} catch {
				continue;
			}
		}
		entries.push({ name: entry.name, path, isDirectory, isFile });
	}
	return entries;
}
