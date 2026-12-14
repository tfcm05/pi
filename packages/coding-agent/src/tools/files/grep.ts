import { stat as fsStat } from "node:fs/promises";
import path from "node:path";
import type { AgentTool } from "pi-agent-core";
import * as Type from "typebox";
import { ensureTool, runSearch } from "../../utils/tools-manager.ts";
import { FileListOutput } from "../output-accumulator.ts";
import { grepRenderers } from "../renderers/grep.ts";
import type { GrepToolDetails } from "../renderers/tool-details.ts";
import { wrapToolDefinition } from "../tool-definition-wrapper.ts";
import type { ToolDefinition } from "../tool-protocol.ts";
import { DEFAULT_MAX_BYTES, GREP_MAX_LINE_LENGTH, truncateLine } from "../truncate.ts";
import { resolveToCwd, runFileOperation } from "./path-utils.ts";
export type { GrepToolDetails };

const grepSchema = Type.Object({
	pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
	path: Type.Optional(Type.String({ description: "Directory or file to search (default: current directory)" })),
	glob: Type.Optional(
		Type.String({
			description:
				"Filter files by glob pattern, relative to path, e.g. '*.ts', 'src/**/*.ts' or '**/*.spec.ts'. A pattern without '/' matches file names at any depth",
		}),
	),
	ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)" })),
	literal: Type.Optional(
		Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" }),
	),
	context: Type.Optional(
		Type.Number({ description: "Number of lines to show before and after each match (default: 0)" }),
	),
	limit: Type.Optional(Type.Number({ description: "Maximum number of matches to return (default: 100)" })),
});

export const grepToolSystemPromptContribution = {
	snippet: "Search file contents for patterns (respects .gitignore)",
	guidelines: [],
} as const;

export type GrepToolInput = Type.Static<typeof grepSchema>;
const DEFAULT_LIMIT = 100;

/**
 * Pluggable operations for the grep tool.
 * The search itself always runs the local ripgrep; to search a remote system, override the tool's execute().
 */
export interface GrepOperations {
	/** Check if path is a directory. Throws if path does not exist. */
	isDirectory: (absolutePath: string) => Promise<boolean> | boolean;
	/**
	 * @deprecated Ignored. Context lines come directly from ripgrep. Override the tool's execute() for remote search.
	 */
	readFile?: (absolutePath: string) => Promise<string> | string;
}

interface RgText {
	text?: string;
	bytes?: string;
}

interface RgEvent {
	type: string;
	data?: { path?: RgText; lines?: RgText; line_number?: number };
}

/** Non-UTF-8 data arrives base64-encoded in `bytes`. */
function decodeRgText(data: RgText | undefined): string {
	if (typeof data?.text === "string") return data.text;
	if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
	return "";
}

export interface GrepToolOptions {
	/** Custom operations for grep. Default: local filesystem plus ripgrep */
	operations?: GrepOperations;
}

export function createGrepToolDefinition(
	cwd: string,
	options?: GrepToolOptions,
): ToolDefinition<typeof grepSchema, GrepToolDetails | undefined> {
	const customOps = options?.operations;
	return {
		name: "grep",
		label: "grep",
		description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
		promptSnippet: grepToolSystemPromptContribution.snippet,
		parameters: grepSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			return runFileOperation(signal, async () => {
				const { pattern, path: searchDir, glob, ignoreCase, literal, context, limit } = params;
				const rgPath = await ensureTool("rg");
				signal?.throwIfAborted();
				if (!rgPath) throw new Error("ripgrep (rg) is not available and could not be downloaded");
				const searchPath = resolveToCwd(searchDir || ".", ctx?.cwd || cwd);
				let isDirectory: boolean;
				try {
					isDirectory = customOps ? await customOps.isDirectory(searchPath) : (await fsStat(searchPath)).isDirectory();
				} catch {
					throw new Error(`Path not found: ${searchPath}`);
				}

				// Clamp so String() never yields exponent notation, which rg rejects.
				const contextValue = context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
				const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT));
				// Keep ambient RIPGREP_CONFIG_PATH out of the tool contract.
				const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
				if (ignoreCase) args.push("--ignore-case");
				if (literal) args.push("--fixed-strings");
				if (glob) args.push("--glob", glob.replace(/^(!?)(?:\.\/)+/, "$1"));
				if (contextValue > 0) args.push("--context", String(contextValue));
				// rg roots globs at its canonical cwd. Search "." even if searchPath is a symlink.
				args.push("--", pattern, isDirectory ? "." : searchPath);

				const output = new FileListOutput();
				const cwdForRg = isDirectory ? searchPath : undefined;
				let lastFile: string | undefined;
				let relativePath = "";
				let matchCount = 0;
				let trailingContextEnd = 0;
				let exceeded = false;
				let linesTruncated = false;
				const { code, stderr } = await runSearch("ripgrep", rgPath, args, cwdForRg, signal, (line) => {
					let event: RgEvent;
					try {
						event = JSON.parse(line);
					} catch {
						return;
					}
					const isMatch = event?.type === "match";
					if (!isMatch && event?.type !== "context") return;
					const filePath = decodeRgText(event.data?.path);
					const lineNumber = event.data?.line_number;
					if (!filePath || typeof lineNumber !== "number") return;

					// After the last allowed match, show overlapping matches as context. Only a further
					// match proves that results were cut off, even if it is in another file.
					const atLimit = matchCount >= effectiveLimit;
					if (atLimit) {
						if (isMatch) exceeded = true;
						if (filePath !== lastFile || lineNumber > trailingContextEnd) return exceeded ? "stop" : undefined;
					} else if (isMatch) {
						matchCount++;
						if (matchCount === effectiveLimit) trailingContextEnd = lineNumber + contextValue;
					}
					if (filePath !== lastFile) {
						lastFile = filePath;
						const relative = isDirectory ? path.relative(searchPath, path.resolve(searchPath, filePath)) : "";
						relativePath =
							relative && !relative.startsWith("..") ? relative.replace(/\\/g, "/") : path.basename(filePath);
					}
					const { text, wasTruncated } = truncateLine(decodeRgText(event.data?.lines).replace(/\r?\n?$/, ""));
					if (wasTruncated) linesTruncated = true;
					const sep = isMatch && !atLimit ? ":" : "-";
					output.push(`${relativePath}${sep}${lineNumber}${sep} ${text}`);
					if (exceeded && lineNumber >= trailingContextEnd) return "stop";
				});
				if (code !== 0 && code !== 1) throw new Error(stderr.trim() || `ripgrep exited with code ${code}`);
				const details: GrepToolDetails = {};
				if (exceeded) details.matchLimitReached = effectiveLimit;
				if (linesTruncated) details.linesTruncated = true;
				return output.result(
					"No matches found",
					details,
					exceeded
						? `${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`
						: undefined,
					linesTruncated
						? `Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`
						: undefined,
				);
			});
		},
		...grepRenderers,
	};
}

export function createGrepTool(cwd: string, options?: GrepToolOptions): AgentTool<typeof grepSchema> {
	return wrapToolDefinition(createGrepToolDefinition(cwd, options));
}
