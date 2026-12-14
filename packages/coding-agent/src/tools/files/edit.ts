import type { AgentTool } from "pi-agent-core";
import { constants } from "node:fs";
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import * as Type from "typebox";
import { isRecord, splitBom } from "../../utils/render/text.ts";
import type { ToolDefinition, ToolExecutionContext } from "../tool-protocol.ts";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	editAccessError,
	generateEditDiff,
	normalizeToLF,
} from "./edit-diff.ts";
import { checkMutationAbort, withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd } from "./path-utils.ts";
import { type EditRenderState, editRenderers } from "../renderers/edit.ts";
import { wrapToolDefinition } from "../tool-definition-wrapper.ts";
import type { EditToolDetails } from "../renderers/tool-details.ts";
export type { EditToolDetails };

const replaceEditSchema = Type.Object(
	{
		oldText: Type.String({
			description:
				"Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
		}),
		newText: Type.String({ description: "Replacement text for this targeted edit." }),
	},
	{},
);

const editSchema = Type.Object(
	{
		path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
		edits: Type.Array(replaceEditSchema, {
			description:
				"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
		}),
	},
	{},
);

export const editToolSystemPromptContribution = {
	snippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
	guidelines: [
		"Use edit for precise changes (edits[].oldText must match exactly)",
		"When changing multiple separate locations in one file, use one edit call with multiple entries in edits[] instead of multiple edit calls",
		"Each edits[].oldText is matched against the original file, not after earlier edits are applied. Do not emit overlapping or nested edits. Merge nearby changes into one edit.",
		"Keep edits[].oldText as small as possible while still being unique in the file. Do not pad with large unchanged regions.",
	],
} as const;

export type EditToolInput = Type.Static<typeof editSchema>;

/**
 * Pluggable operations for the edit tool.
 * Override these to delegate file editing to remote systems (for example SSH).
 */
export interface EditOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Check if file is readable and writable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
}

const defaultEditOperations: EditOperations = {
	readFile: (path) => fsReadFile(path),
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};

export interface EditToolOptions {
	/** Custom operations for file editing. Default: local filesystem */
	operations?: EditOperations;
}

function prepareEditArguments(input: unknown): EditToolInput {
	if (!isRecord(input)) return input as EditToolInput;

	// Some models send JSON-encoded edits or a single replacement. Leave invalid inputs for validation.
	let edits = input.edits;
	if (typeof edits === "string") {
		try {
			edits = JSON.parse(edits);
			if (Array.isArray(edits)) input.edits = edits;
		} catch {}
	}
	if (isRecord(edits) && typeof edits.oldText === "string" && typeof edits.newText === "string") {
		input.edits = [edits];
	}
	if (typeof input.oldText !== "string" || typeof input.newText !== "string") return input as EditToolInput;
	const { oldText, newText, ...rest } = input;
	const replacements = Array.isArray(input.edits) ? [...input.edits] : [];
	replacements.push({ oldText, newText });
	return { ...rest, edits: replacements } as EditToolInput;
}

export function createEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined, EditRenderState> {
	const ops = options?.operations ?? defaultEditOperations;
	return {
		name: "edit",
		label: "edit",
		description:
			"Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
		promptSnippet: editToolSystemPromptContribution.snippet,
		promptGuidelines: [...editToolSystemPromptContribution.guidelines],
		parameters: editSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		renderShell: "self",
		prepareArguments: prepareEditArguments,
		async execute(_toolCallId, input: EditToolInput, signal?: AbortSignal, _onUpdate?, ctx?: ToolExecutionContext) {
			const { path, edits } = input;
			if (!Array.isArray(edits) || !edits.length) {
				throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
			}
			const absolutePath = resolveToCwd(path, ctx?.cwd || cwd);

			return withFileMutationQueue(absolutePath, async () => {
				checkMutationAbort(signal);
				try {
					await ops.access(absolutePath);
				} catch (error: unknown) {
					checkMutationAbort(signal);
					throw new Error(editAccessError(path, error));
				}
				checkMutationAbort(signal);
				const buffer = await ops.readFile(absolutePath);
				checkMutationAbort(signal);

				const { bom, text } = splitBom(buffer.toString("utf8"));
				const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(
					normalizeToLF(text),
					edits,
					path,
				);
				// Diff before writing, so diff computation cannot fail after the write.
				const editDiff = generateEditDiff(path, baseContent, newContent, replacements);
				checkMutationAbort(signal);

				// Splice back into the original only if normalization changed its line endings.
				const content = text === baseContent ? newContent : applyReplacementsToOriginal(text, replacements);
				await ops.writeFile(absolutePath, bom + content);
				checkMutationAbort(signal);
				return {
					content: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${path}.` }],
					details: editDiff,
				};
			});
		},
		...editRenderers,
	};
}

export function createEditTool(cwd: string, options?: EditToolOptions): AgentTool<typeof editSchema> {
	return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
