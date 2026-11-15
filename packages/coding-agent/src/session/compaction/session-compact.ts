/**
 * Session-facing compaction helpers (weakly coupled to AgentSession).
 * AgentSession remains the sole authority for when to compact and for emitting events.
 */

import type { Model } from "pi-ai";
import type { SessionEntry } from "../../shared/schema/session-entry.ts";
import type { SessionProjection } from "../../persistence/session-projection.ts";
import {
	type CompactionResult,
	type ResolvedCompactionSettings,
	estimateProjectedContextTokens,
	shouldCompact,
} from "./compaction.ts";

/** Whether projected context tokens exceed the compaction threshold for `model`. */
export function exceedsCompactionThreshold(
	model: Model<any>,
	projection: SessionProjection,
	branch: SessionEntry[],
	settings: ResolvedCompactionSettings,
): boolean {
	if (model.contextWindow <= 0) return false;
	return shouldCompact(
		estimateProjectedContextTokens(projection, branch).tokens,
		model.contextWindow,
		settings,
	);
}

/** Pick fields from an extension- or default-produced compaction result. */
export function pickCompactionFields(result: CompactionResult): {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	usage: CompactionResult["usage"];
	details: unknown;
} {
	return {
		summary: result.summary,
		firstKeptEntryId: result.firstKeptEntryId,
		tokensBefore: result.tokensBefore,
		usage: result.usage,
		details: result.details,
	};
}
