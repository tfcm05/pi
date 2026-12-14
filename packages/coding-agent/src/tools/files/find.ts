import path from "node:path";
import type { AgentTool } from "pi-agent-core";
import * as Type from "typebox";
import { compileGlob } from "../../utils/lazy.ts";
import { ensureTool, runSearch } from "../../utils/tools-manager.ts";
import { FileListOutput } from "../output-accumulator.ts";
import { findRenderers } from "../renderers/find.ts";
import type { FindToolDetails } from "../renderers/tool-details.ts";
import { wrapToolDefinition } from "../tool-definition-wrapper.ts";
import type { ToolDefinition } from "../tool-protocol.ts";
import { DEFAULT_MAX_BYTES } from "../truncate.ts";
import { pathExists, resolveToCwd, runFileOperation } from "./path-utils.ts";
export type { FindToolDetails };

/** Relativize a find result against the search root and normalize it to posix separators. */
export function relativizeFindResultPath(
	resultPath: string,
	searchPath: string,
	pathModule: path.PlatformPath = path,
): string {
	const hadTrailingSeparator =
		resultPath.endsWith(pathModule.sep) || (pathModule.sep === "\\" && resultPath.endsWith("/"));
	const relativePath = pathModule.isAbsolute(resultPath) ? pathModule.relative(searchPath, resultPath) : resultPath;
	const posixPath = pathModule.sep === "/" ? relativePath : relativePath.replaceAll(pathModule.sep, "/");
	return hadTrailingSeparator && !posixPath.endsWith("/") ? `${posixPath}/` : posixPath;
}

const findSchema = Type.Object({
	pattern: Type.String({
		description:
			"Glob pattern relative to the search directory, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
	}),
	path: Type.Optional(Type.String({ description: "Directory to search in (default: current directory)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of results (default: 1000)" })),
});

export const findToolSystemPromptContribution = {
	snippet: "Find files by glob pattern (respects .gitignore)",
	guidelines: [],
} as const;

export type FindToolInput = Type.Static<typeof findSchema>;

const DEFAULT_LIMIT = 1000;

/**
 * Pluggable operations for the find tool.
 * Override these to delegate file search to remote systems (for example SSH).
 */
export interface FindOperations {
	/** Check if path exists */
	exists: (absolutePath: string) => Promise<boolean> | boolean;
	/** Find files matching glob pattern. Returns relative or absolute paths. */
	glob: (pattern: string, cwd: string, options: { ignore: string[]; limit: number }) => Promise<string[]> | string[];
}

export interface FindToolOptions {
	/** Custom operations for find. Default: local filesystem plus fd */
	operations?: FindOperations;
}

async function searchWithFd(
	pattern: string,
	searchPath: string,
	limit: number,
	output: FileListOutput,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	const fdPath = await ensureTool("fd");
	signal?.throwIfAborted();
	if (!fdPath) throw new Error("fd is not available and could not be downloaded");
	const args = ["--color=never", "--hidden"];
	// Outside git repositories, fd ignores .gitignore unless explicitly asked. Inside, keep nested repo boundaries.
	for (let current = searchPath; !(await pathExists(path.join(current, ".git"))); ) {
		signal?.throwIfAborted();
		const parent = path.dirname(current);
		if (parent === current) {
			args.push("--no-require-git");
			break;
		}
		current = parent;
	}

	// Only Windows treats backslashes as separators. fd's full paths never contain "/./".
	let effectivePattern = process.platform === "win32" ? pattern.replaceAll("\\", "/") : pattern;
	effectivePattern = effectivePattern.replace(/^(?:\.\/)+/, "");
	const isPathPattern = effectivePattern.includes("/");
	const isRelativePathPattern = isPathPattern && !path.isAbsolute(effectivePattern);
	const ignoreCase = effectivePattern === effectivePattern.toLowerCase();
	// fd before 10.5.1 cannot match --full-path globs on Windows (sharkdp/fd#2067).
	// Match locally there; src/** must match descendants, not src itself.
	const windowsPathMatcher =
		process.platform === "win32" && isPathPattern
			? compileGlob(effectivePattern.replace(/\/\*\*$/, "/**/*"), { dot: true, noext: true, nocase: ignoreCase })
			: undefined;
	if (windowsPathMatcher) {
		args.push("--", "", searchPath);
	} else {
		args.push("--glob", "--max-results", String(limit + 1));
		if (isPathPattern) args.push("--full-path");
		if (isRelativePathPattern) {
			// Anchor src/*.ts at the search root without letting the root's letters affect smart case.
			const escapedRoot = searchPath.replace(/\/+$/, "").replace(/[\\*?[\]{}]/g, "\\$&");
			effectivePattern = `${escapedRoot}/${effectivePattern}`;
			if (ignoreCase) args.push("--ignore-case");
		}
		args.push("--", effectivePattern, searchPath);
	}

	let exceeded = false;
	const prefix = searchPath.endsWith(path.sep) ? searchPath : searchPath + path.sep;
	const { code, stderr } = await runSearch("fd", fdPath, args, undefined, signal, (raw) => {
		const line = raw.trim();
		if (!line) return;
		const result =
			path.sep === "/" && line.startsWith(prefix) ? line.slice(prefix.length) : relativizeFindResultPath(line, searchPath);
		if (windowsPathMatcher && !windowsPathMatcher.match(isRelativePathPattern ? result : line)) return;
		if (output.count === limit) {
			exceeded = true;
			if (windowsPathMatcher) return "stop";
			return;
		}
		output.push(result);
	});
	if (code !== 0 && !output.count) throw new Error(stderr.trim() || `fd exited with code ${code}`);
	return exceeded;
}

export function createFindToolDefinition(
	cwd: string,
	options?: FindToolOptions,
): ToolDefinition<typeof findSchema, FindToolDetails | undefined> {
	const customOps = options?.operations;
	return {
		name: "find",
		label: "find",
		description: `Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} results or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
		promptSnippet: findToolSystemPromptContribution.snippet,
		parameters: findSchema,
		async execute(_toolCallId, { pattern, path: searchDir, limit }, signal, _onUpdate, ctx) {
			return runFileOperation(signal, async () => {
				const searchPath = resolveToCwd(searchDir || ".", ctx?.cwd || cwd);
				// Ask for one extra result to distinguish exactly N matches from more than N.
				const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT));
				const output = new FileListOutput();
				let exceeded: boolean;
				if (customOps?.glob) {
					if (!(await customOps.exists(searchPath))) throw new Error(`Path not found: ${searchPath}`);
					signal?.throwIfAborted();
					const results = await customOps.glob(pattern, searchPath, {
						ignore: ["**/node_modules/**", "**/.git/**"],
						limit: effectiveLimit + 1,
					});
					signal?.throwIfAborted();
					exceeded = results.length > effectiveLimit;
					for (let i = 0; i < results.length && i < effectiveLimit; i++) {
						output.pushPath(relativizeFindResultPath(results[i], searchPath));
					}
				} else {
					exceeded = await searchWithFd(pattern, searchPath, effectiveLimit, output, signal);
				}
				const details: FindToolDetails = {};
				let notice: string | undefined;
				if (exceeded) {
					details.resultLimitReached = effectiveLimit;
					notice = `${effectiveLimit} results limit reached`;
					if (!customOps?.glob) notice += `. Use limit=${effectiveLimit * 2} for more, or refine pattern`;
				}
				return output.result("No files found matching pattern", details, notice);
			});
		},
		...findRenderers,
	};
}

export function createFindTool(cwd: string, options?: FindToolOptions): AgentTool<typeof findSchema> {
	return wrapToolDefinition(createFindToolDefinition(cwd, options));
}
