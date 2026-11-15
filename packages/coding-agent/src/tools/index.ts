/**
 * Built-in file and shell tools.
 *
 * The host session constructs ToolDefinitions (`createAllToolDefinitions`, plus
 * session-scoped recall) and wraps them to AgentTool only when handing them to
 * pi-agent-core. `createCodingTools` is the frozen four-tool AgentTool wrapper
 * and is not the host default set.
 */
export {
	type BashOperations,
	type BashSpawnContext,
	type BashSpawnHook,
	type BashToolDetails,
	type BashToolInput,
	type BashToolOptions,
	createBashTool,
	createBashToolDefinition,
	createLocalBashOperations,
} from "./bash/bash.ts";
export {
	createEditTool,
	createEditToolDefinition,
	type EditOperations,
	type EditToolDetails,
	type EditToolInput,
	type EditToolOptions,
} from "./files/edit.ts";
export { withFileMutationQueue } from "./files/file-mutation-queue.ts";
export {
	createFindTool,
	createFindToolDefinition,
	type FindOperations,
	type FindToolDetails,
	type FindToolInput,
	type FindToolOptions,
} from "./files/find.ts";
export {
	createGrepTool,
	createGrepToolDefinition,
	type GrepOperations,
	type GrepToolDetails,
	type GrepToolInput,
	type GrepToolOptions,
} from "./files/grep.ts";
export {
	createLsTool,
	createLsToolDefinition,
	type LsOperations,
	type LsToolDetails,
	type LsToolInput,
	type LsToolOptions,
} from "./files/ls.ts";
export {
	createReadTool,
	createReadToolDefinition,
	type ReadOperations,
	type ReadToolDetails,
	type ReadToolInput,
	type ReadToolOptions,
} from "./files/read.ts";
export {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	type TruncationOptions,
	type TruncationResult,
	truncateHead,
	truncateLine,
	truncateTail,
} from "./truncate.ts";
export {
	createWriteTool,
	createWriteToolDefinition,
	type WriteOperations,
	type WriteToolInput,
	type WriteToolOptions,
} from "./files/write.ts";

import type { AgentTool } from "pi-agent-core";
import type { ToolDefinition } from "./tool-protocol.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { type BashToolOptions, createBashToolDefinition } from "./bash/bash.ts";
import { createEditToolDefinition, type EditToolOptions } from "./files/edit.ts";
import { createFindToolDefinition, type FindToolOptions } from "./files/find.ts";
import { createGrepToolDefinition, type GrepToolOptions } from "./files/grep.ts";
import { createLsToolDefinition, type LsToolOptions } from "./files/ls.ts";
import { createReadToolDefinition, type ReadToolOptions } from "./files/read.ts";
import { createWriteToolDefinition, type WriteToolOptions } from "./files/write.ts";

export type Tool = AgentTool<any>;
export type ToolDef = ToolDefinition<any, any>;
export type ToolName = "read" | "bash" | "edit" | "write" | "grep" | "find" | "ls";
export const allToolNames: Set<ToolName> = new Set(["read", "bash", "edit", "write", "grep", "find", "ls"]);

export interface ToolsOptions {
	read?: ReadToolOptions;
	bash?: BashToolOptions;
	write?: WriteToolOptions;
	edit?: EditToolOptions;
	grep?: GrepToolOptions;
	find?: FindToolOptions;
	ls?: LsToolOptions;
}

export function createToolDefinition(toolName: ToolName, cwd: string, options?: ToolsOptions): ToolDef {
	switch (toolName) {
		case "read":
			return createReadToolDefinition(cwd, options?.read);
		case "bash":
			return createBashToolDefinition(cwd, options?.bash);
		case "edit":
			return createEditToolDefinition(cwd, options?.edit);
		case "write":
			return createWriteToolDefinition(cwd, options?.write);
		case "grep":
			return createGrepToolDefinition(cwd, options?.grep);
		case "find":
			return createFindToolDefinition(cwd, options?.find);
		case "ls":
			return createLsToolDefinition(cwd, options?.ls);
		default:
			throw new Error(`Unknown tool name: ${toolName}`);
	}
}

export function createAllToolDefinitions(cwd: string, options?: ToolsOptions): Record<ToolName, ToolDef> {
	return {
		read: createReadToolDefinition(cwd, options?.read),
		bash: createBashToolDefinition(cwd, options?.bash),
		edit: createEditToolDefinition(cwd, options?.edit),
		write: createWriteToolDefinition(cwd, options?.write),
		grep: createGrepToolDefinition(cwd, options?.grep),
		find: createFindToolDefinition(cwd, options?.find),
		ls: createLsToolDefinition(cwd, options?.ls),
	};
}

/** Frozen export: read/bash/edit/write as AgentTools. Not the host default set. */
export function createCodingTools(cwd: string, options?: ToolsOptions): Tool[] {
	return [
		wrapToolDefinition(createReadToolDefinition(cwd, options?.read)),
		wrapToolDefinition(createBashToolDefinition(cwd, options?.bash)),
		wrapToolDefinition(createEditToolDefinition(cwd, options?.edit)),
		wrapToolDefinition(createWriteToolDefinition(cwd, options?.write)),
	];
}

export function createReadOnlyTools(cwd: string, options?: ToolsOptions): Tool[] {
	return [
		wrapToolDefinition(createReadToolDefinition(cwd, options?.read)),
		wrapToolDefinition(createGrepToolDefinition(cwd, options?.grep)),
		wrapToolDefinition(createFindToolDefinition(cwd, options?.find)),
		wrapToolDefinition(createLsToolDefinition(cwd, options?.ls)),
	];
}

