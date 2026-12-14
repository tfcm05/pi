/**
 * Session-facing compaction helpers (weakly coupled to AgentSession).
 * AgentSession remains the sole authority for when to compact and for emitting events.
 */

import type { Api, Model } from "pi-ai";
import type { SessionEntry } from "../../shared/schema/session-entry.ts";
import type { SessionProjection } from "../../persistence/session-projection.ts";
import {
	type ResolvedCompactionSettings,
	estimateProjectedContextTokens,
	shouldCompact,
} from "./compaction.ts";

/** Whether projected context tokens exceed the compaction threshold for `model`. */
export function exceedsCompactionThreshold(
	model: Model<Api>,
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
