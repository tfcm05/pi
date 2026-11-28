/**
 * Result detail shapes shared by a tool's implementation and its renderers.
 */

import type { TruncationResult } from "../truncate.ts";

/** Details of a completed bash call. */
export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file, when it could not. */
	fullOutputError?: string;
}

/** Details of a completed edit call. */
export interface EditToolDetails {
	/** Display-oriented diff of the changes made */
	diff: string;
	/** Standard unified patch of the changes made */
	patch: string;
	/** Line number of the first change in the new file (for editor navigation) */
	firstChangedLine?: number;
}

/** Details of a completed find call. */
export interface FindToolDetails {
	truncation?: TruncationResult;
	resultLimitReached?: number;
}

/** Details of a completed grep call. */
export interface GrepToolDetails {
	truncation?: TruncationResult;
	matchLimitReached?: number;
	linesTruncated?: boolean;
}

/** Details of a completed ls call. */
export interface LsToolDetails {
	truncation?: TruncationResult;
	entryLimitReached?: number;
}

/** Details of a completed read call. */
export interface ReadToolDetails {
	truncation?: TruncationResult;
}
