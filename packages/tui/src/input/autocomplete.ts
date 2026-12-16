import { spawn } from "node:child_process";
import { type Dirent, readdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fuzzyFilter } from "./fuzzy.ts";
import { autocompleteBoundaryRegex, autocompleteSeparatorRegex } from "../text/width.ts";

const PATH_DELIMITERS = new Set([" ", "\t", '"', "'", "="]);
const FD_RESULT_LIMIT = 100;
const tokenStartRegex = new RegExp(`${autocompleteBoundaryRegex.source}$`, "u");
// Opening wrappers that may precede a path in prose, mapped to their closing counterpart.
const PATH_WRAPPERS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">", "`": "`" };

function toDisplayPath(value: string): string {
	return value.includes("\\") ? value.replaceAll("\\", "/") : value;
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildFdPathQuery(query: string): string {
	if (!query.includes("/")) return escapeRegex(query);
	const segments = query.split("/").filter(Boolean);
	if (!segments.length) return query;
	const separator = "[\\\\/]";
	return segments.map(escapeRegex).join(separator) + (query.endsWith("/") ? separator : "");
}

function findLastDelimiter(text: string): number {
	// Work back from the cursor, not through the entire message. Keep astral punctuation intact.
	for (let i = text.length - 1; i >= 0; i--) {
		const character = i > 0 && text.codePointAt(i - 1)! > 0xffff ? text.slice(i - 1, i + 1) : text[i]!;
		if (PATH_DELIMITERS.has(character) || autocompleteSeparatorRegex.test(character)) return i;
		if (character.length === 2) i--;
	}
	return -1;
}

// Strip opening wrappers before a path, e.g. "(~/Dev" -> "~/Dev" or "`src/ma" -> "src/ma".
// Keep a wrapper if the token also contains its closer, e.g. "app/[slug]/pa" or "(group)/pa".
function stripLeadingWrappers(token: string): string {
	let result = token;
	while (result.length > 0) {
		const closer = PATH_WRAPPERS[result[0]!];
		if (!closer || result.includes(closer, 1)) {
			break;
		}
		result = result.slice(1);
	}
	return result;
}

function extractQuotedPrefix(text: string): string | null {
	let quote = text.indexOf('"');
	while (quote !== -1) {
		const close = text.indexOf('"', quote + 1);
		if (close === -1) break;
		quote = text.indexOf('"', close + 1);
	}
	if (quote === -1) return null;
	const start = text[quote - 1] === "@" ? quote - 1 : quote;
	let boundary = start;
	while (boundary > 0 && PATH_WRAPPERS[text[boundary - 1]!]) boundary--;
	return PATH_DELIMITERS.has(text[boundary - 1] ?? "") || tokenStartRegex.test(text.slice(0, boundary))
		? text.slice(start)
		: null;
}

function buildCompletionValue(path: string, quoted: boolean): string {
	return quoted || autocompleteSeparatorRegex.test(path) ? `"${path}"` : path;
}

// fd respects ignore rules. A failed walk is distinct from a successful search with no matches.
function walkDirectoryWithFd(
	baseDir: string,
	fdPath: string,
	query: string,
	signal: AbortSignal,
	shallow = false,
): Promise<string[] | null> {
	const args = [
		"--base-directory", baseDir, "--max-results", String(FD_RESULT_LIMIT),
		"--type", "f", "--type", "d", "--follow", "--hidden",
		"--exclude", ".git", "--exclude", ".git/*", "--exclude", ".git/**",
	];
	if (shallow) args.push("--max-depth", "1");
	const normalized = toDisplayPath(query);
	if (normalized.includes("/")) args.push("--full-path");
	if (normalized) args.push("--", buildFdPathQuery(normalized));

	return new Promise<string[] | null>((resolve) => {
		const child = spawn(fdPath, args, { stdio: ["ignore", "pipe", "ignore"], signal, killSignal: "SIGKILL" });
		let stdout = "";
		child.stdout.setEncoding("utf-8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.on("error", () => resolve([])); // Missing executable or cancelled search.
		child.on("close", (code) => {
			resolve(signal.aborted || code !== 0 ? null : stdout.split(/\r?\n/).filter(Boolean));
		});
	}).catch(() => []); // Invalid spawn arguments, e.g. a NUL in a pasted path.
}

export interface AutocompleteItem {
	value: string;
	label: string;
	description?: string;
}

type Awaitable<T> = T | Promise<T>;

export interface SlashCommand {
	name: string;
	description?: string;
	argumentHint?: string;
	// Function to get argument completions for this command
	// Returns null if no argument completion is available
	getArgumentCompletions?(argumentPrefix: string): Awaitable<AutocompleteItem[] | null>;
}

export interface AutocompleteSuggestions {
	items: AutocompleteItem[];
	prefix: string; // What we're matching against (e.g., "/" or "src/")
}

export interface AutocompleteProvider {
	/** Characters that should naturally trigger this provider at token boundaries. */
	triggerCharacters?: string[];

	// Get autocomplete suggestions for current text/cursor position
	// Returns null if no suggestions available
	getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		options: { signal: AbortSignal; force?: boolean },
	): Promise<AutocompleteSuggestions | null>;

	// Apply the selected item
	// Returns the new text and cursor position
	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): {
		lines: string[];
		cursorLine: number;
		cursorCol: number;
	};

	// Check if file completion should trigger for explicit Tab completion
	shouldTriggerFileCompletion?(lines: string[], cursorLine: number, cursorCol: number): boolean;
}

function commandName(command: SlashCommand | AutocompleteItem): string {
	return "name" in command ? command.name : command.value;
}

function commandSuggestions(commands: (SlashCommand | AutocompleteItem)[], prefix: string): AutocompleteItem[] {
	// Rank bare skill names with ordinary commands, then append full-name-only matches.
	// Only format the matches: commands are mutable, and callers can edit the returned items.
	const skills: (SlashCommand | AutocompleteItem)[] = [];
	let matches = fuzzyFilter(commands, prefix, (command) => {
		const name = commandName(command);
		if (!name.startsWith("skill:")) return name;
		skills.push(command);
		return name.slice("skill:".length);
	});
	if (skills.length && matches.length < commands.length) {
		const seen = new Set(matches);
		const remaining = skills.filter((command) => !seen.has(command));
		if (remaining.length) matches = matches.concat(fuzzyFilter(remaining, prefix, commandName));
	}
	return matches.map((command) => {
		const name = commandName(command);
		const hint = "argumentHint" in command && command.argumentHint;
		const item: AutocompleteItem = { value: name, label: name };
		if (hint) item.description = command.description ? `${hint} — ${command.description}` : hint;
		else if (command.description) item.description = command.description;
		return item;
	});
}

// Combined provider that handles both slash commands and file paths
export class CombinedAutocompleteProvider implements AutocompleteProvider {
	private commands: (SlashCommand | AutocompleteItem)[];
	private basePath: string;
	private fdPath: string | null;

	constructor(commands: (SlashCommand | AutocompleteItem)[] = [], basePath: string, fdPath: string | null = null) {
		this.commands = commands;
		this.basePath = basePath;
		this.fdPath = fdPath;
	}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		options: { signal: AbortSignal; force?: boolean },
	): Promise<AutocompleteSuggestions | null> {
		const { signal, force } = options;
		if (signal.aborted) return null;
		const text = (lines[cursorLine] ?? "").slice(0, cursorCol);
		const command = text.trimStart();
		const isCommand = !force && command.startsWith("/");

		// Attachments also take precedence inside command arguments. Most commands need no path parsing.
		if (!isCommand || text.includes("@")) {
			const quoted = extractQuotedPrefix(text);
			const token = quoted?.startsWith("@") ? quoted : stripLeadingWrappers(text.slice(findLastDelimiter(text) + 1));
			if (token.startsWith("@")) {
				const isQuoted = token.startsWith('@"');
				const items = await this.getFuzzyFileSuggestions(token.slice(isQuoted ? 2 : 1), isQuoted, signal);
				return !signal.aborted && items.length ? { items, prefix: token } : null;
			}
			if (!isCommand) {
				if (!force && !quoted) {
					// A natural empty prefix is valid only after whitespace or CJK punctuation.
					const pathLike = token ? token.includes("/") || token.startsWith(".") : text && tokenStartRegex.test(text);
					if (!pathLike) return null;
				}
				const prefix = quoted ?? token;
				const items = this.getFileSuggestions(prefix);
				return items.length ? { items, prefix } : null;
			}
		}

		const space = command.indexOf(" ");
		if (space === -1) {
			const items = commandSuggestions(this.commands, command.slice(1));
			return items.length ? { items, prefix: command } : null;
		}
		const name = command.slice(1, space);
		const match = this.commands.find((candidate) => commandName(candidate) === name);
		if (!match || !("getArgumentCompletions" in match) || !match.getArgumentCompletions) return null;
		const prefix = command.slice(space + 1);
		const items = await match.getArgumentCompletions(prefix);
		return !signal.aborted && Array.isArray(items) && items.length ? { items, prefix } : null;
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number } {
		const currentLine = lines[cursorLine] || "";
		const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
		const afterCursor = currentLine.slice(cursorCol);
		const isQuotedPrefix = prefix.startsWith('"') || prefix.startsWith('@"');
		const quoted = item.value.endsWith('"');
		const after = isQuotedPrefix && quoted && afterCursor.startsWith('"') ? afterCursor.slice(1) : afterCursor;
		const isCommand = prefix.startsWith("/") && !beforePrefix.trim() && !prefix.slice(1).includes("/");
		const isDirectory = !isCommand && item.label.endsWith("/");
		const suffix = prefix.startsWith("@") && !isDirectory ? " " : "";
		const replacement = isCommand ? `/${item.value} ` : item.value + suffix;
		const newLines = lines.slice();
		newLines[cursorLine] = beforePrefix + replacement + after;
		// Leave the cursor inside a quoted directory so the user can continue typing.
		return {
			lines: newLines,
			cursorLine,
			cursorCol: beforePrefix.length + replacement.length - (isDirectory && quoted ? 1 : 0),
		};
	}

	// Expand home directory (~/) to actual home path
	private expandHomePath(path: string): string {
		if (path.startsWith("~/")) {
			const expandedPath = join(homedir(), path.slice(2));
			// Preserve trailing slash if original path had one
			return path.endsWith("/") && !expandedPath.endsWith("/") ? `${expandedPath}/` : expandedPath;
		} else if (path === "~") {
			return homedir();
		}
		return path;
	}

	private async resolveScopedFuzzyQuery(
		rawQuery: string,
	): Promise<{ baseDir: string; query: string; displayBase: string } | null> {
		const normalizedQuery = toDisplayPath(rawQuery);
		const slashIndex = normalizedQuery.lastIndexOf("/");
		if (slashIndex === -1) {
			return null;
		}

		const displayBase = normalizedQuery.slice(0, slashIndex + 1);
		const query = normalizedQuery.slice(slashIndex + 1);

		let baseDir: string;
		if (displayBase.startsWith("~/")) {
			baseDir = this.expandHomePath(displayBase);
		} else if (displayBase.startsWith("/")) {
			baseDir = displayBase;
		} else {
			baseDir = join(this.basePath, displayBase);
		}

		try {
			if (!(await stat(baseDir)).isDirectory()) {
				return null;
			}
		} catch {
			return null;
		}

		return { baseDir, query, displayBase };
	}

	private getFileSuggestions(prefix: string): AutocompleteItem[] {
		const quoted = prefix.startsWith('"');
		const raw = quoted ? prefix.slice(1) : prefix;
		const expanded = this.expandHomePath(raw);
		const listDirectory = !raw || raw === "~" || raw.endsWith("/");
		const dir = listDirectory ? expanded : dirname(expanded);
		const searchDir = raw.startsWith("~") || expanded.startsWith("/") ? dir : join(this.basePath, dir);
		const searchPrefix = listDirectory ? "" : basename(expanded).toLowerCase();

		// Compute the display directory once. A trailing slash preserves the path as typed.
		let displayDir = "";
		if (raw.endsWith("/")) displayDir = raw;
		else if (raw.startsWith("/")) displayDir = dir === "/" ? dir : `${dir}/`;
		else if (raw.includes("/") || raw.includes("\\")) {
			const home = raw.startsWith("~/");
			const relative = toDisplayPath(join(dirname(home ? raw.slice(2) : raw), "/"));
			displayDir = (home ? "~/" : raw.startsWith("./") ? "./" : "") + (relative === "./" ? "" : relative);
		} else if (raw.startsWith("~")) displayDir = "~/";
		displayDir = toDisplayPath(displayDir);

		// Read fresh entries for Tab. Even a directory with unchanged timestamps can contain
		// symlinks whose targets have changed elsewhere.
		let entries: Dirent[];
		try {
			entries = readdirSync(searchDir, { withFileTypes: true });
		} catch {
			return [];
		}
		const directories: AutocompleteItem[] = [];
		const files: AutocompleteItem[] = [];
		for (const entry of entries) {
			const name = entry.name;
			if (searchPrefix && !name.toLowerCase().startsWith(searchPrefix)) continue;
			let directory = entry.isDirectory();
			if (!directory && entry.isSymbolicLink()) {
				try {
					directory = statSync(join(searchDir, name), { throwIfNoEntry: false })?.isDirectory() ?? false;
				} catch {
					// Inaccessible links remain selectable as files.
				}
			}
			const label = directory ? `${name}/` : name;
			const value = buildCompletionValue(displayDir + toDisplayPath(label), quoted);
			(directory ? directories : files).push({ value, label });
		}
		const byLabel = (a: AutocompleteItem, b: AutocompleteItem) => a.label.localeCompare(b.label);
		if (!directories.length) return files.sort(byLabel);
		if (!files.length) return directories.sort(byLabel);
		return directories.sort(byLabel).concat(files.sort(byLabel));
	}

	private async getFuzzyFileSuggestions(query: string, quoted: boolean, signal: AbortSignal): Promise<AutocompleteItem[]> {
		if (!this.fdPath) return [];
		const scope = await this.resolveScopedFuzzyQuery(query);
		if (signal.aborted) return [];
		const baseDir = scope?.baseDir ?? this.basePath;
		const pattern = scope?.query ?? query;
		const recursive = await walkDirectoryWithFd(baseDir, this.fdPath, pattern, signal);
		if (signal.aborted) return [];
		// A complete walk already contains the direct children. Only a capped or failed walk
		// needs the separate shallow pass to protect matches in the current directory.
		const shallow = !recursive || recursive.length >= FD_RESULT_LIMIT
			? await walkDirectoryWithFd(baseDir, this.fdPath, pattern, signal, true)
			: null;
		if (signal.aborted) return [];

		const lower = pattern.toLowerCase();
		const paths = new Set<string>();
		const ranked: { path: string; score: number; depth: number }[] = [];
		for (const batch of [shallow, recursive]) {
			if (!batch) continue;
			for (const line of batch) {
				const path = toDisplayPath(line);
				if (paths.has(path) || path === ".git" || path.startsWith(".git/") || path.includes("/.git/")) continue;
				paths.add(path);
				let score = 1;
				if (lower) {
					const name = basename(path).toLowerCase();
					if (name === lower) score = 100;
					else if (name.startsWith(lower)) score = 80;
					else if (name.includes(lower)) score = 50;
					else if (path.toLowerCase().includes(lower)) score = 30;
					else continue;
					if (path.endsWith("/")) score += 10;
				}
				ranked.push({ path, score, depth: path.split("/").filter(Boolean).length });
			}
		}
		ranked.sort((a, b) =>
			b.score - a.score || a.depth - b.depth || a.path.length - b.path.length || a.path.localeCompare(b.path),
		);
		return ranked.slice(0, 20).map(({ path }) => {
			const directory = path.endsWith("/");
			const display = (scope?.displayBase ?? "") + path;
			return {
				value: `@${buildCompletionValue(display, quoted)}`,
				label: basename(path) + (directory ? "/" : ""),
				description: directory ? display.slice(0, -1) : display,
			};
		});
	}

	// Check if we should trigger file completion (called on Tab key)
	shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
		const before = (lines[cursorLine] ?? "").slice(0, cursorCol).trim();
		return !before.startsWith("/") || before.includes(" ");
	}
}
