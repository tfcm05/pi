/**
 * Filesystem discovery of package resources: which directories are scanned, which files count, and how
 * user patterns and ignore files narrow the result. No network and no install logic here.
 */
import { existsSync, globSync } from "fs";
import type { Minimatch } from "minimatch";
import { basename, dirname, join, relative, resolve, sep } from "path";
import { compileGlob } from "../utils/lazy.ts";
import { readDirEntries } from "../utils/storage/dir.ts";
import { addIgnoreRules, type IgnoreMatcher } from "../utils/storage/ignore-rules.ts";
import { normalizePath, toPosixPath } from "../utils/storage/paths.ts";
import { resolveExtensionEntries } from "./pi-manifest.ts";

export type ResourceType = "extensions" | "skills" | "prompts" | "themes";

export const RESOURCE_TYPES: ResourceType[] = ["extensions", "skills", "prompts", "themes"];

const FILE_PATTERNS: Record<ResourceType, RegExp> = {
	extensions: /\.(ts|js)$/,
	skills: /\.md$/,
	prompts: /\.md$/,
	themes: /\.json$/,
};

export function isOverridePattern(s: string): boolean {
	return s.startsWith("!") || s.startsWith("+") || s.startsWith("-");
}

export function hasGlobPattern(s: string): boolean {
	return s.includes("*") || s.includes("?");
}

/** Glob entries discover visible paths; exact entries can target dot paths or symlinked trees. */
export function expandPackageGlob(pattern: string, root: string): string[] {
	return globSync(pattern, { cwd: root })
		.map((match) => resolve(root, match))
		.filter((path) =>
			relative(root, path)
				.split(sep)
				.every((segment) => segment === ".." || !segment.startsWith(".")),
		)
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function splitPatterns(entries: string[]): { plain: string[]; patterns: string[] } {
	const plain: string[] = [];
	const patterns: string[] = [];
	for (const entry of entries) {
		if (isOverridePattern(entry) || hasGlobPattern(entry)) {
			patterns.push(entry);
		} else {
			plain.push(entry);
		}
	}
	return { plain, patterns };
}

type SkillDiscoveryMode = "pi" | "agents";

/** One depth-first walk for package resources, auto-discovery and explicit skill directories. */
function collectFiles(root: string, type: ResourceType, mode: "flat" | "recursive" | "agents"): string[] {
	if (!existsSync(root)) return [];
	if (type === "extensions") {
		const entries = resolveExtensionEntries(root);
		if (entries) return entries;
	}

	const files: string[] = [];
	const pattern = FILE_PATTERNS[type];
	let matcher: IgnoreMatcher | undefined;
	function visit(dir: string, prefix: string) {
		try {
			const entries = readDirEntries(dir);
			matcher = addIgnoreRules(matcher, dir, prefix, entries);
			if (type === "skills") {
				// A declared skill owns its subtree, even if its frontmatter later proves invalid.
				const declared = entries.find((entry) => entry.name === "SKILL.md");
				if (declared?.isFile && !matcher?.ignores(prefix + declared.name)) {
					files.push(declared.path);
					return;
				}
			}

			// Loose markdown is accepted only at the pi root, or below an .agents root.
			const includeFiles = type !== "skills" || (mode === "agents" ? dir !== root : dir === root);
			for (const { name, path, isFile, isDirectory } of entries) {
				if (name.startsWith(".") || name === "node_modules") continue;
				if (isDirectory) {
					const child = `${prefix}${name}/`;
					if (matcher?.ignores(child)) continue;
					if (type === "extensions") {
						const resolved = resolveExtensionEntries(path);
						if (resolved) files.push(...resolved);
					} else if (mode !== "flat") {
						visit(path, child);
					}
				} else if (includeFiles && isFile && pattern.test(name) && !matcher?.ignores(prefix + name)) {
					files.push(path);
				}
			}
		} catch {
			// Keep the other entries if a directory disappears or cannot be read.
		}
	}
	visit(root, "");
	return files;
}

export function collectAutoSkillEntries(dir: string, mode: SkillDiscoveryMode): string[] {
	return collectFiles(dir, "skills", mode === "pi" ? "recursive" : "agents");
}

export function collectAncestorAgentsSkillDirs(startDir: string): string[] {
	const skillDirs: string[] = [];
	let dir = resolve(startDir);
	while (true) {
		skillDirs.push(join(dir, ".agents", "skills"));
		const parent = dirname(dir);
		if (parent === dir || existsSync(join(dir, ".git"))) break;
		dir = parent;
	}
	return skillDirs;
}

export function collectAutoPromptEntries(dir: string): string[] {
	return collectFiles(dir, "prompts", "flat");
}

export function collectAutoThemeEntries(dir: string): string[] {
	return collectFiles(dir, "themes", "flat");
}

export function collectAutoExtensionEntries(dir: string): string[] {
	return collectFiles(dir, "extensions", "flat");
}

export function collectResourceFiles(dir: string, resourceType: ResourceType): string[] {
	return collectFiles(dir, resourceType, "recursive");
}

/** Exact overrides match paths, never just a basename. A skill can also be addressed by its directory. */
function matchTargets(filePath: string, baseDir: string) {
	const paths = [toPosixPath(relative(baseDir, filePath)), toPosixPath(filePath)];
	const name = basename(filePath);
	const names = [name];
	if (name === "SKILL.md") {
		const parent = dirname(filePath);
		paths.push(toPosixPath(relative(baseDir, parent)), toPosixPath(parent));
		names.push(basename(parent));
	}
	return { filePath, paths, names };
}

function matchesGlob(target: ReturnType<typeof matchTargets>, pattern: Minimatch): boolean {
	return target.paths.some((path) => pattern.match(path)) || target.names.some((name) => pattern.match(name));
}

function normalizeExactPattern(pattern: string): string {
	const normalized = pattern.startsWith("./") || pattern.startsWith(".\\") ? pattern.slice(2) : pattern;
	return toPosixPath(normalizePath(normalized));
}

export function getOverridePatterns(entries: string[]): string[] {
	return entries.filter(isOverridePattern);
}

export function isEnabledByOverrides(filePath: string, patterns: string[], baseDir: string): boolean {
	return applyPatterns([filePath], getOverridePatterns(patterns), baseDir).has(filePath);
}

/** Include globs, exclude globs, then exact + and - overrides. Re-inclusions go at the end. */
export function applyPatterns(allPaths: string[], patterns: string[], baseDir: string): Set<string> {
	if (!allPaths.length || !patterns.length) return new Set(allPaths);
	const includes: Minimatch[] = [];
	const excludes: Minimatch[] = [];
	const forceIncludes = new Set<string>();
	const forceExcludes = new Set<string>();
	for (const pattern of patterns) {
		if (pattern.startsWith("+")) forceIncludes.add(normalizeExactPattern(pattern.slice(1)));
		else if (pattern.startsWith("-")) forceExcludes.add(normalizeExactPattern(pattern.slice(1)));
		else if (pattern.startsWith("!")) excludes.push(compileGlob(toPosixPath(normalizePath(pattern.slice(1)))));
		else includes.push(compileGlob(toPosixPath(normalizePath(pattern))));
	}

	const enabled = new Set<string>();
	const restored: string[] = [];
	for (const path of allPaths) {
		const target = matchTargets(path, baseDir);
		if (forceExcludes.size && target.paths.some((p) => forceExcludes.has(p))) continue;
		if (
			(!includes.length || includes.some((pattern) => matchesGlob(target, pattern))) &&
			!excludes.some((pattern) => matchesGlob(target, pattern))
		) {
			enabled.add(path);
		} else if (forceIncludes.size && target.paths.some((p) => forceIncludes.has(p))) {
			restored.push(path);
		}
	}
	for (const path of restored) enabled.add(path);
	return enabled;
}

/** A delta records only matched paths. First match fixes order, last match fixes the value. */
export function applyAutoloadDisabledPatterns(allPaths: string[], patterns: string[], baseDir: string): Map<string, boolean> {
	const result = new Map<string, boolean>();
	if (!allPaths.length || !patterns.length) return result;
	const targets = allPaths.map((path) => matchTargets(path, baseDir));
	for (const pattern of patterns) {
		const raw = isOverridePattern(pattern) ? pattern.slice(1) : pattern;
		const enabled = !pattern.startsWith("-") && !pattern.startsWith("!");
		if (pattern.startsWith("+") || pattern.startsWith("-")) {
			const exact = normalizeExactPattern(raw);
			for (const { filePath, paths } of targets) {
				if (paths.includes(exact)) result.set(filePath, enabled);
			}
		} else {
			const glob = compileGlob(toPosixPath(normalizePath(raw)));
			for (const target of targets) {
				if (matchesGlob(target, glob)) result.set(target.filePath, enabled);
			}
		}
	}
	return result;
}
