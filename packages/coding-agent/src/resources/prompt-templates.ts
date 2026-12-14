import { existsSync, readFileSync, statSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { readDirEntries } from "../utils/storage/dir.ts";
import { CONFIG_DIR_NAME } from "../utils/storage/config.ts";
import { parseFrontmatter } from "../utils/storage/frontmatter.ts";
import { isUnderPath, resolvePath } from "../utils/storage/paths.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { createSyntheticSourceInfo, type SourceInfo } from "../shared/view/source-info.ts";

/**
 * Represents a prompt template loaded from a markdown file
 */
export interface PromptTemplate {
	name: string;
	description: string;
	argumentHint?: string;
	content: string;
	sourceInfo: SourceInfo;
	filePath: string; // Absolute path to the template file
}

/**
 * Parse command arguments respecting quoted strings (bash-style)
 * Returns array of arguments
 */
export function parseCommandArgs(argsString: string): string[] {
	const args: string[] = [];
	let current = "";
	// Tracks whether a token has started, so quoted empty strings ("" or '') are kept as arguments
	let hasToken = false;
	let inQuote: string | null = null;
	// Where the open quote started, so an unclosed quote can be re-read as literal text
	let quoteStart = 0;

	for (let i = 0; i < argsString.length; i++) {
		const char = argsString[i];

		if (inQuote) {
			if (char === "\\" && argsString[i + 1] === inQuote) {
				// A backslash before the open quote's character keeps it as text: "say \"hi\"" gives say "hi"
				current += inQuote;
				i++;
			} else if (char === inQuote) {
				inQuote = null;
			} else {
				current += char;
			}
		} else if ((char === '"' || char === "'") && !hasToken) {
			// Quotes only open at the start of an argument, so apostrophes inside words stay literal
			inQuote = char;
			quoteStart = i;
			hasToken = true;
		} else if (/\s/.test(char)) {
			if (hasToken) {
				args.push(current);
				current = "";
				hasToken = false;
			}
		} else {
			current += char;
			hasToken = true;
		}

		if (inQuote && i === argsString.length - 1) {
			// Unclosed quote: keep the quote character as text and parse the rest normally
			// (current was empty when the quote opened, because quotes only open a new argument)
			inQuote = null;
			current = argsString[quoteStart];
			i = quoteStart;
		}
	}

	if (hasToken) {
		args.push(current);
	}

	return args;
}

/**
 * Substitute argument placeholders in template content
 * Supports:
 * - $1, $2, ... for positional args
 * - $@ and $ARGUMENTS for all args
 * - ${N:-default} for positional arg N with default when missing/empty
 * - ${@:-default} and ${ARGUMENTS:-default} for all args with a default when empty
 * - ${@:N} for args from Nth onwards (bash-style slicing)
 * - ${@:N:L} for L args starting from Nth
 *
 * Note: Replacement happens on the template string only. Argument and default values
 * containing patterns like $1, $@, or $ARGUMENTS are NOT recursively substituted.
 */
export function substituteArgs(content: string, args: string[]): string {
	const allArgs = args.join(" ");

	return content.replace(
		/\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
		(_match, defaultTarget, defaultValue, sliceStart, sliceLength, simple) => {
			if (defaultTarget) {
				const value =
					defaultTarget === "@" || defaultTarget === "ARGUMENTS" ? allArgs : args[parseInt(defaultTarget, 10) - 1];
				return value ? value : defaultValue;
			}

			if (sliceStart) {
				let start = parseInt(sliceStart, 10) - 1; // Convert to 0-indexed (user provides 1-indexed)
				// Treat 0 as 1 (bash convention: args start at 1)
				if (start < 0) start = 0;

				if (sliceLength) {
					const length = parseInt(sliceLength, 10);
					return args.slice(start, start + length).join(" ");
				}
				return args.slice(start).join(" ");
			}

			if (simple === "ARGUMENTS" || simple === "@") {
				return allArgs;
			}

			const index = parseInt(simple, 10) - 1;
			return args[index] ?? "";
		},
	);
}

export interface LoadPromptTemplatesOptions {
	/** Working directory for project-local templates. */
	cwd: string;
	/** Agent config directory for global templates. */
	agentDir: string;
	/** Explicit prompt template paths (files or directories). */
	promptPaths: string[];
	/** Include default prompt directories. */
	includeDefaults: boolean;
}

export interface LoadPromptTemplatesResult {
	templates: PromptTemplate[];
	diagnostics: ResourceDiagnostic[];
}

/**
 * Load all prompt templates from:
 * 1. Global: agentDir/prompts/
 * 2. Project: cwd/{CONFIG_DIR_NAME}/prompts/
 * 3. Explicit prompt paths
 */
export function loadPromptTemplates(options: LoadPromptTemplatesOptions): LoadPromptTemplatesResult {
	const cwd = resolvePath(options.cwd);
	const userDir = join(resolvePath(options.agentDir), "prompts");
	const projectDir = resolve(cwd, CONFIG_DIR_NAME, "prompts");
	const templates: PromptTemplate[] = [];
	const diagnostics: ResourceDiagnostic[] = [];

	function addFile(filePath: string) {
		let raw: string;
		try {
			raw = readFileSync(filePath, "utf8");
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to read prompt template file";
			diagnostics.push({ type: "warning", message, path: filePath });
			return;
		}

		let frontmatter: Record<string, unknown>;
		let body: string;
		try {
			({ frontmatter, body } = parseFrontmatter(raw));
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to parse prompt template file";
			diagnostics.push({ type: "warning", message, path: filePath });
			return;
		}

		let description = typeof frontmatter.description === "string" ? frontmatter.description : "";
		if (!description) {
			// Preserve indentation on the first nonblank line without splitting the entire template.
			const first = body.search(/\S/);
			if (first !== -1) {
				const start = body.lastIndexOf("\n", first) + 1;
				const line = body.slice(start, start + 61).split("\n", 1)[0];
				description = line.length > 60 ? `${line.slice(0, 60)}...` : line;
			}
		}
		const hint = frontmatter["argument-hint"];
		const scope = isUnderPath(filePath, userDir) ? "user" : isUnderPath(filePath, projectDir) ? "project" : undefined;
		const baseDir = scope === "user" ? userDir : scope === "project" ? projectDir : dirname(filePath);
		templates.push({
			name: basename(filePath).replace(/\.md$/, ""),
			description,
			...(typeof hint === "string" && hint && { argumentHint: hint }),
			content: body,
			sourceInfo: createSyntheticSourceInfo(filePath, { source: "local", scope, baseDir }),
			filePath,
		});
	}

	function addDirectory(dir: string) {
		try {
			for (const entry of readDirEntries(dir)) {
				if (entry.isFile && entry.name.endsWith(".md")) addFile(entry.path);
			}
		} catch {
			// Missing or unreadable directories are optional.
		}
	}
	if (options.includeDefaults) {
		if (existsSync(userDir)) addDirectory(userDir);
		if (existsSync(projectDir)) addDirectory(projectDir);
	}
	for (const rawPath of options.promptPaths) {
		const path = resolvePath(rawPath, cwd, { trim: true });
		try {
			const stats = statSync(path, { throwIfNoEntry: false });
			if (stats?.isDirectory()) addDirectory(path);
			else if (stats?.isFile() && path.endsWith(".md")) addFile(path);
		} catch (error) {
			if (!existsSync(path)) continue;
			const message = error instanceof Error ? error.message : "failed to read prompt template path";
			diagnostics.push({ type: "warning", message, path });
		}
	}
	return { templates, diagnostics };
}

/**
 * Expand a prompt template if it matches a template name.
 * Returns the expanded content or the original text if not a template.
 */
export function expandPromptTemplate(text: string, templates: readonly PromptTemplate[]): string {
	if (!text.startsWith("/")) return text;

	const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
	if (!match) return text;

	const templateName = match[1];
	const argsString = match[2] ?? "";

	const template = templates.find((t) => t.name === templateName);
	if (template) {
		const args = parseCommandArgs(argsString);
		return substituteArgs(template.content, args);
	}

	return text;
}
