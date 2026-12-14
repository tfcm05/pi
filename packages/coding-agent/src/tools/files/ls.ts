import { constants, type Dirent } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AgentTool } from "pi-agent-core";
import * as Type from "typebox";
import { FileListOutput } from "../output-accumulator.ts";
import { lsRenderers } from "../renderers/ls.ts";
import type { LsToolDetails } from "../renderers/tool-details.ts";
import { wrapToolDefinition } from "../tool-definition-wrapper.ts";
import type { ToolDefinition } from "../tool-protocol.ts";
import { DEFAULT_MAX_BYTES } from "../truncate.ts";
import { pathExists, resolveToCwd, runFileOperation } from "./path-utils.ts";
export type { LsToolDetails };

const lsSchema = Type.Object({
	path: Type.Optional(Type.String({ description: "Directory to list (default: current directory)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of entries to return (default: 500)" })),
});

export const lsToolSystemPromptContribution = {
	snippet: "List directory contents",
	guidelines: [],
} as const;

export type LsToolInput = Type.Static<typeof lsSchema>;

const DEFAULT_LIMIT = 500;

/**
 * Pluggable operations for the ls tool.
 * Override these to delegate directory listing to remote systems (for example SSH).
 */
export interface LsOperations {
	/** Check if path exists */
	exists: (absolutePath: string) => Promise<boolean> | boolean;
	/** Get file or directory stats. Throws if not found. */
	stat: (absolutePath: string) => Promise<{ isDirectory: () => boolean }> | { isDirectory: () => boolean };
	/** Read directory entries */
	readdir: (absolutePath: string) => Promise<string[]> | string[];
}

export interface LsToolOptions {
	/** Custom operations for directory listing. Default: local filesystem */
	operations?: LsOperations;
}

const localLsOperations = {
	exists: pathExists,
	stat,
	async readdir(dir: string) {
		const entries = await readdir(dir, { withFileTypes: true });
		// A readable but unsearchable directory used to fail every entry's stat.
		try {
			await access(dir, constants.X_OK);
			return entries;
		} catch {
			return [];
		}
	},
};

export function createLsToolDefinition(
	cwd: string,
	options?: LsToolOptions,
): ToolDefinition<typeof lsSchema, LsToolDetails | undefined> {
	const ops = options?.operations ?? localLsOperations;
	return {
		name: "ls",
		label: "ls",
		description: `List directory contents. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is truncated to ${DEFAULT_LIMIT} entries or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
		promptSnippet: lsToolSystemPromptContribution.snippet,
		parameters: lsSchema,
		async execute(_toolCallId, { path, limit }, signal, _onUpdate, ctx) {
			return runFileOperation(signal, async () => {
				const dirPath = resolveToCwd(path || ".", ctx?.cwd || cwd);
				const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT));
				if (!(await ops.exists(dirPath))) throw new Error(`Path not found: ${dirPath}`);
				signal?.throwIfAborted();
				const dir = await ops.stat(dirPath);
				if (!dir.isDirectory()) throw new Error(`Not a directory: ${dirPath}`);
				signal?.throwIfAborted();
				let entries: string[] | Dirent[];
				try {
					entries = await ops.readdir(dirPath);
				} catch (error) {
					throw new Error(`Cannot read directory: ${error instanceof Error ? error.message : String(error)}`);
				}
				signal?.throwIfAborted();
				const sorted = entries.map((entry) => {
					const name = typeof entry === "string" ? entry : entry.name;
					return { entry, name, key: name.toLowerCase() };
				});
				sorted.sort((a, b) => a.key.localeCompare(b.key));
				const output = new FileListOutput();
				const details: LsToolDetails = {};
				for (const { entry, name } of sorted) {
					signal?.throwIfAborted();
					if (output.count >= effectiveLimit) {
						details.entryLimitReached = effectiveLimit;
						break;
					}
					// Follow symlinks and verify names that may not have round-tripped through UTF-8.
					let directory: boolean;
					if (typeof entry !== "string" && !entry.isSymbolicLink() && !name.includes("\ufffd")) {
						directory = entry.isDirectory();
					} else {
						const fullPath = join(dirPath, name);
						try {
							directory = (await ops.stat(fullPath)).isDirectory();
						} catch {
							continue;
						}
					}
					output.pushPath(directory ? `${name}/` : name);
				}
				const notice = details.entryLimitReached
					? `${effectiveLimit} entries limit reached. Use limit=${effectiveLimit * 2} for more`
					: undefined;
				return output.result("(empty directory)", details, notice);
			});
		},
		...lsRenderers,
	};
}

export function createLsTool(cwd: string, options?: LsToolOptions): AgentTool<typeof lsSchema> {
	return wrapToolDefinition(createLsToolDefinition(cwd, options));
}
