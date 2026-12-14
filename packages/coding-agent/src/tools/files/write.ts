import type { AgentTool } from "pi-agent-core";
import { mkdir as fsMkdir, writeFile as fsWriteFile } from "node:fs/promises";
import { dirname } from "node:path";
import * as Type from "typebox";
import type { ToolDefinition, ToolExecutionContext } from "../tool-protocol.ts";
import { checkMutationAbort, withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd } from "./path-utils.ts";
import { writeRenderers } from "../renderers/write.ts";
import { wrapToolDefinition } from "../tool-definition-wrapper.ts";

const writeSchema = Type.Object({
	path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
	content: Type.String({ description: "Content to write to the file" }),
});

export const writeToolSystemPromptContribution = {
	snippet: "Create or overwrite files",
	guidelines: ["Use write only for new files or complete rewrites."],
} as const;

export type WriteToolInput = Type.Static<typeof writeSchema>;

/**
 * Pluggable operations for the write tool.
 * Override these to delegate file writing to remote systems (for example SSH).
 */
export interface WriteOperations {
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Create directory recursively */
	mkdir: (dir: string) => Promise<void>;
}

export interface WriteToolOptions {
	/** Custom operations for file writing. Default: local filesystem */
	operations?: WriteOperations;
}

export function createWriteToolDefinition(
	cwd: string,
	options?: WriteToolOptions,
): ToolDefinition<typeof writeSchema, undefined> {
	const ops = options?.operations;
	return {
		name: "write",
		label: "write",
		description:
			"Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
		promptSnippet: writeToolSystemPromptContribution.snippet,
		promptGuidelines: [...writeToolSystemPromptContribution.guidelines],
		parameters: writeSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(_toolCallId, input: WriteToolInput, signal?: AbortSignal, _onUpdate?, ctx?: ToolExecutionContext) {
			const { path, content } = input;
			const absolutePath = resolveToCwd(path, ctx?.cwd || cwd);
			return withFileMutationQueue(absolutePath, async () => {
				checkMutationAbort(signal);
				if (ops) {
					await ops.mkdir(dirname(absolutePath));
					checkMutationAbort(signal);
					await ops.writeFile(absolutePath, content);
				} else {
					// The parent normally exists. Only retry a failed open, never a partial write.
					try {
						await fsWriteFile(absolutePath, content);
					} catch (error) {
						const { code, syscall } = error as NodeJS.ErrnoException;
						if (syscall !== "open" || (code !== "ENOENT" && code !== "ENOTDIR")) throw error;
						checkMutationAbort(signal);
						await fsMkdir(dirname(absolutePath), { recursive: true });
						checkMutationAbort(signal);
						await fsWriteFile(absolutePath, content);
					}
				}
				checkMutationAbort(signal);
				return {
					content: [{ type: "text", text: `Successfully wrote to ${path}` }],
					details: undefined,
				};
			});
		},
		...writeRenderers,
	};
}

export function createWriteTool(cwd: string, options?: WriteToolOptions): AgentTool<typeof writeSchema> {
	return wrapToolDefinition(createWriteToolDefinition(cwd, options));
}
