/**
 * Reading a file back from an entry: `#42:auth.ts` shows what a tool call at
 * position 42 carried for that file — the content it wrote, or the text it
 * changed — so a file can be read without touching the disk, even after it has
 * changed or been deleted.
 *
 * Suffixes page through it the way the read tool does: `#42:path` previews the
 * first lines, `#42:path:30` continues after line 30, `#42:path:30:20` shows 20
 * lines from there, `#42:path:full` shows everything.
 */

import type { SessionEntry } from "../persistence/session-manager.ts";
import { isContentBearing } from "../shared/text-content.ts";
import { extractPath } from "../shared/tool-args.ts";

/** Lines shown when no range is asked for. */
const PREVIEW_LINES = 30;
/** Bytes shown for `:full`; one entry must not flood the context. */
const FULL_BYTES = 50 * 1024;

interface ContentBearingCall {
	name: string;
	path: string;
	content?: string;
	oldText?: string;
	newText?: string;
	edits?: { oldText?: string; newText?: string }[];
}

export interface DrillTarget {
	/** Position of the entry. */
	index: number;
	/** Text a path must contain to be picked; `file` accepts the only call. */
	pathPattern: string;
	full: boolean;
	offset?: number;
	limit?: number;
}

/**
 * The whole query must be the drill form, so "check #42:auth.ts" stays a search
 * for those words. Path is taken lazily up to the suffix, which keeps spaces,
 * dots and a Windows drive letter intact.
 */
const DRILL = /^#(\d+):(.+?)(?::(full|\d+(?::\d+)?))?$/;

export const parseDrillDown = (query: string): DrillTarget | null => {
	const match = query.match(DRILL);
	if (!match) return null;
	const index = Number.parseInt(match[1], 10);
	const pathPattern = match[2];
	const suffix = match[3];

	if (suffix === "full") return { index, pathPattern, full: true };

	if (suffix !== undefined) {
		const [offsetText, limitText] = suffix.split(":");
		const offset = Number.parseInt(offsetText, 10);
		if (!Number.isNaN(offset)) {
			return {
				index,
				pathPattern,
				full: false,
				offset,
				limit: limitText === undefined ? undefined : Number.parseInt(limitText, 10),
			};
		}
	}

	return { index, pathPattern, full: false };
};

const contentCalls = (entry: SessionEntry): ContentBearingCall[] => {
	if (entry.type !== "message" || entry.message.role !== "assistant" || typeof entry.message.content === "string") return [];
	const calls: ContentBearingCall[] = [];
	for (const block of entry.message.content) {
		if (block.type !== "toolCall") continue;
		const args = block.arguments ?? {};
		if (!isContentBearing(args)) continue;
		const path = extractPath(args);
		if (!path) continue;
		const call: ContentBearingCall = { name: block.name ?? "", path };
		if (typeof args.content === "string") call.content = args.content;
		if (Array.isArray(args.edits)) {
			call.edits = (args.edits as unknown[]).filter(
				(edit): edit is { oldText?: string; newText?: string } => typeof edit === "object" && edit !== null,
			);
		}
		if (typeof args.oldText === "string" && !Array.isArray(args.edits)) call.oldText = args.oldText;
		if (typeof args.newText === "string" && !Array.isArray(args.edits)) call.newText = args.newText;
		calls.push(call);
	}
	return calls;
};

const callText = (call: ContentBearingCall): string => {
	if (call.content) return call.content;
	if (call.edits) {
		return call.edits
			.map((edit, i) => `--- edit ${i + 1} ---\n${edit.oldText ?? ""}\n--- becomes ---\n${edit.newText ?? ""}`)
			.join("\n\n");
	}
	if (call.oldText && call.newText) return `--- old ---\n${call.oldText}\n--- new ---\n${call.newText}`;
	return "(no file content in this tool call)";
};

const header = (call: ContentBearingCall, index: number): string => `File: ${call.path}\nTool: ${call.name}\nAt: #${index}`;

/** The path as the follow-up hint writes it: a file name is enough to find it again. */
const hintPath = (path: string): string => path.replace(/\\/g, "/").split("/").pop() ?? path;

const renderContent = (call: ContentBearingCall, index: number, target: DrillTarget): string => {
	const body = callText(call);
	const head = header(call, index);
	const allLines = body.split("\n");
	const totalLines = allLines.length;

	if (target.full) {
		if (Buffer.byteLength(body, "utf8") > FULL_BYTES) {
			return `${head}\n\n${body.slice(0, FULL_BYTES)}\n\n... (${Buffer.byteLength(body, "utf8") - FULL_BYTES} more bytes; one read is capped at 50 KB. Continue with #${index}:${hintPath(call.path)}:${PREVIEW_LINES})`;
		}
		return `${head}\n\n${body}`;
	}

	if (target.offset !== undefined) {
		const startLine = Math.max(0, target.offset);
		const maxLines = target.limit ?? PREVIEW_LINES;
		const endLine = Math.min(startLine + maxLines, totalLines);
		const visible = allLines.slice(startLine, endLine);

		if (visible.length === 0) {
			return `Line ${startLine} is past the end of ${totalLines} lines. Use #${index}:${hintPath(call.path)} for the first ${PREVIEW_LINES}.`;
		}

		const lines = `Lines ${startLine + 1}-${endLine} (of ${totalLines}):`;
		const more =
			endLine < totalLines
				? `\n\n--- Next ${maxLines}: #${index}:${hintPath(call.path)}:${endLine}${maxLines === PREVIEW_LINES ? "" : `:${maxLines}`}; everything: #${index}:${hintPath(call.path)}:full ---`
				: target.offset > 0
					? "\n\n(end of file)"
					: "";
		return `${head}\n${lines}\n\n${visible.join("\n")}${more}`;
	}

	if (totalLines > PREVIEW_LINES) {
		return `${head}\n\n${allLines.slice(0, PREVIEW_LINES).join("\n")}\n\n...(${totalLines - PREVIEW_LINES} more lines; everything: #${index}:${hintPath(call.path)}:full, next ${PREVIEW_LINES}: #${index}:${hintPath(call.path)}:${PREVIEW_LINES})`;
	}

	return `${head}\n\n${body}`;
};

/** Read a file's recorded content back from one entry. */
export const expandEntryFile = (entries: readonly SessionEntry[], target: DrillTarget): string => {
	const entry = entries[target.index];
	if (!entry) return `No entry at #${target.index} (the session runs to #${entries.length - 1}).`;

	const calls = contentCalls(entry);
	if (calls.length === 0) return `Entry #${target.index} carries no file content.`;

	if (target.pathPattern === "file") {
		if (calls.length === 1) return renderContent(calls[0], target.index, target);
		const items = calls.map((call) => `  #${target.index}:${call.path} — ${call.name}`);
		return `Entry #${target.index} has ${calls.length} file operations:\n${items.join("\n")}\n\nAdd the path: #${target.index}:<path>`;
	}

	const matched = calls.filter((call) => call.path.includes(target.pathPattern));
	if (matched.length === 0) {
		const available = calls.map((call) => call.path).join(", ");
		return `No file matching "${target.pathPattern}" at entry #${target.index}. It carries: ${available}`;
	}
	if (matched.length > 1) {
		const items = matched.map((call) => `  #${target.index}:${call.path} — ${call.name}`);
		return `Entry #${target.index} matches ${matched.length} files:\n${items.join("\n")}\n\nUse a more specific path.`;
	}

	return renderContent(matched[0], target.index, target);
};
