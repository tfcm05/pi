import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { collectAutoSkillEntries } from "../packages/resource-discovery.ts";
import { createSyntheticSourceInfo, type SourceInfo } from "../shared/view/source-info.ts";
import { CONFIG_DIR_NAME, getAgentDir } from "../utils/storage/config.ts";
import { parseFrontmatter } from "../utils/storage/frontmatter.ts";
import { canonicalizePath, isUnderPath, resolvePath } from "../utils/storage/paths.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";

/** Max name length per spec */
const MAX_NAME_LENGTH = 64;

/** Max description length per spec */
const MAX_DESCRIPTION_LENGTH = 1024;
const HEADER_BYTES = 8192;

export interface SkillFrontmatter {
	name?: string;
	description?: string;
	"disable-model-invocation"?: boolean;
	[key: string]: unknown;
}

export interface Skill {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
	sourceInfo: SourceInfo;
	disableModelInvocation: boolean;
}

export interface LoadSkillsResult {
	skills: Skill[];
	diagnostics: ResourceDiagnostic[];
}

export interface LoadSkillsFromDirOptions {
	/** Directory to scan for skills */
	dir: string;
	/** Source identifier for these skills */
	source: string;
}

/**
 * Load skills from a directory.
 *
 * Discovery rules:
 * - if a directory contains SKILL.md, treat it as a skill root and do not recurse further
 * - otherwise, load direct .md children in the root
 * - recurse into subdirectories to find SKILL.md
 */
export function loadSkillsFromDir(options: LoadSkillsFromDirOptions): LoadSkillsResult {
	const skills: Skill[] = [];
	const diagnostics: ResourceDiagnostic[] = [];
	let buffer: Buffer | undefined;
	for (const path of collectAutoSkillEntries(options.dir, "pi")) {
		buffer ??= Buffer.allocUnsafe(HEADER_BYTES);
		const skill = loadSkillFromFile(path, options.source, diagnostics, buffer);
		if (skill) skills.push(skill);
	}
	return { skills, diagnostics };
}

// Skills only expose their YAML header. A long or unterminated header still goes through
// the normal parser in full; positional reads leave the descriptor at byte zero for it.
function readSkillHeader(path: string, buffer: Buffer): string {
	const fd = openSync(path, "r");
	try {
		const count = readSync(fd, buffer, 0, buffer.length, 0);
		const prefix = buffer.toString("utf8", 0, count);
		const end = prefix.search(/[\r\n]---/);
		if (end !== -1) return prefix.slice(0, end + 4);
		// Six bytes suffice to rule out the opening delimiter even with a UTF-8 BOM.
		if (count >= 6 && !/^\uFEFF?---/.test(prefix)) return "";
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

function loadSkillFromFile(
	filePath: string,
	source: string,
	diagnostics: ResourceDiagnostic[],
	headerBuffer?: Buffer,
): Skill | undefined {
	const declared = basename(filePath) === "SKILL.md";
	const warn = (message: string) => diagnostics.push({ type: "warning", message, path: filePath });
	let raw: string;
	try {
		raw = headerBuffer ? readSkillHeader(filePath, headerBuffer) : readFileSync(filePath, "utf8");
	} catch (error) {
		warn(error instanceof Error ? error.message : "failed to read skill file");
		return;
	}

	let frontmatter: SkillFrontmatter;
	try {
		({ frontmatter } = parseFrontmatter<SkillFrontmatter>(raw));
	} catch (error) {
		if (declared) warn(error instanceof Error ? error.message : "failed to parse skill file");
		return;
	}

	const { description } = frontmatter;
	const hasDescription = typeof description === "string" && description.trim() !== "";
	if (!declared && !hasDescription) return;
	if (!hasDescription) warn("description is required");
	else if (description.length > MAX_DESCRIPTION_LENGTH) {
		warn(`description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`);
	}

	const baseDir = dirname(filePath);
	const name = typeof frontmatter.name === "string" && frontmatter.name ? frontmatter.name : basename(baseDir);
	if (name.length > MAX_NAME_LENGTH) warn(`name exceeds ${MAX_NAME_LENGTH} characters (${name.length})`);
	if (!/^[a-z0-9-]+$/.test(name)) warn("name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)");
	if (name.startsWith("-") || name.endsWith("-")) warn("name must not start or end with a hyphen");
	if (name.includes("--")) warn("name must not contain consecutive hyphens");
	if (!hasDescription) return;

	const scope = source === "user" || source === "project" ? source : undefined;
	return {
		name,
		description,
		filePath,
		baseDir,
		sourceInfo: createSyntheticSourceInfo(filePath, {
			source: scope !== undefined || source === "path" ? "local" : source,
			scope,
			baseDir,
		}),
		disableModelInvocation: frontmatter["disable-model-invocation"] === true,
	};
}

/**
 * Format skills for inclusion in a system prompt.
 * Uses XML format per Agent Skills standard.
 * See: https://agentskills.io/integrate-skills
 *
 * Skills with disableModelInvocation=true are excluded from the prompt
 * (they can only be invoked explicitly via /skill:name commands).
 *
 * `fileReadTool` names the tool that loads skill files; `indirect` names none, for a reader that
 * is reachable only through another tool.
 */
export function formatSkillsForPrompt(skills: Skill[], fileReadTool: "read" | "bash" | "indirect" = "read"): string {
	const lines = [
		"\n\nThe following skills provide specialized instructions for specific tasks.",
		fileReadTool === "read"
			? "Use the read tool to load a skill's file when the task matches its description."
			: fileReadTool === "bash"
				? "Use bash to load a skill's file when the task matches its description."
				: "Load a skill's file when the task matches its description.",
		"When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
		"",
		"<available_skills>",
	];

	const headerLength = lines.length;
	for (const skill of skills) {
		if (!skill || skill.disableModelInvocation) continue;
		lines.push(
			"  <skill>",
			`    <name>${escapeXml(skill.name)}</name>`,
			`    <description>${escapeXml(skill.description)}</description>`,
			`    <location>${escapeXml(skill.filePath)}</location>`,
			"  </skill>",
		);
	}
	if (lines.length === headerLength) return "";
	lines.push("</available_skills>");
	return lines.join("\n");
}

const XML_ENTITIES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&apos;",
};

function escapeXml(str: string): string {
	return /[&<>"']/.test(str) ? str.replace(/[&<>"']/g, (char) => XML_ENTITIES[char]) : str;
}

export interface LoadSkillsOptions {
	/** Working directory for project-local skills. */
	cwd: string;
	/** Agent config directory for global skills. */
	agentDir: string;
	/** Explicit skill paths (files or directories) */
	skillPaths: string[];
	/** Include default skills directories. */
	includeDefaults: boolean;
}

/**
 * Load skills from all configured locations.
 * Returns skills and any validation diagnostics.
 */
export function loadSkills(options: LoadSkillsOptions): LoadSkillsResult {
	return loadSkillPaths(options);
}

/** Only the resource loader already knows the real paths of the inputs it just merged. */
export function loadSkillPaths(
	options: LoadSkillsOptions,
	realPaths?: ReadonlyMap<string, string>,
): LoadSkillsResult {
	const { includeDefaults, skillPaths } = options;
	const cwd = resolvePath(options.cwd);
	const userDir = join(resolvePath(options.agentDir ?? getAgentDir()), "skills");
	const projectDir = resolve(cwd, CONFIG_DIR_NAME, "skills");
	const skills = new Map<string, Skill>();
	const seen = new Set<string>();
	const diagnostics: ResourceDiagnostic[] = [];
	const collisions: ResourceDiagnostic[] = [];
	let headerBuffer: Buffer | undefined;

	function addFile(path: string, source: string, size?: number) {
		// Directory entries have no size. Avoid a stat there, but keep the fast native read for known small files.
		const buffer = size !== undefined && size <= HEADER_BYTES
			? undefined
			: (headerBuffer ??= Buffer.allocUnsafe(HEADER_BYTES));
		const skill = loadSkillFromFile(path, source, diagnostics, buffer);
		if (!skill) return;
		const realPath = realPaths?.get(path) ?? canonicalizePath(path);
		if (seen.has(realPath)) return;
		const { name } = skill;
		const existing = skills.get(name);
		if (existing) {
			collisions.push({
				type: "collision",
				message: `name "${name}" collision`,
				path,
				collision: { resourceType: "skill", name, winnerPath: existing.filePath, loserPath: path },
			});
		} else {
			skills.set(name, skill);
			seen.add(realPath);
		}
	}

	function addDirectory(dir: string, source: string) {
		for (const path of collectAutoSkillEntries(dir, "pi")) addFile(path, source);
	}
	if (includeDefaults) {
		addDirectory(userDir, "user");
		addDirectory(projectDir, "project");
	}

	for (const rawPath of skillPaths) {
		const path = resolvePath(rawPath, cwd, { trim: true });
		try {
			const stats = statSync(path, { throwIfNoEntry: false });
			if (!stats) {
				diagnostics.push({ type: "warning", message: "skill path does not exist", path });
				continue;
			}
			let source = "path";
			if (!includeDefaults) {
				if (isUnderPath(path, userDir)) source = "user";
				else if (isUnderPath(path, projectDir)) source = "project";
			}
			if (stats.isDirectory()) addDirectory(path, source);
			else if (stats.isFile() && path.endsWith(".md")) addFile(path, source, stats.size);
			else diagnostics.push({ type: "warning", message: "skill path is not a markdown file", path });
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to read skill path";
			diagnostics.push({ type: "warning", message: existsSync(path) ? message : "skill path does not exist", path });
		}
	}
	return { skills: [...skills.values()], diagnostics: diagnostics.concat(collisions) };
}
