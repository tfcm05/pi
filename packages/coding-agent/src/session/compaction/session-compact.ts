/**
 * Session-facing compaction helpers (weakly coupled to AgentSession).
 * AgentSession remains the sole authority for when to compact and for emitting events.
 */

import type { StreamFn, ThinkingLevel } from "pi-agent-core";
import type { Model, RetryCallbacks, RetryPolicy } from "pi-ai";
import type { SessionEntry, SessionProjection } from "../../persistence/session-manager.ts";
import {
	type CompactionPreparation,
	type CompactionResult,
	type ResolvedCompactionSettings,
	compact,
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

export type DefaultCompactionRequest = {
	model: Model<any>;
	apiKey?: string;
	headers?: Record<string, string>;
	thinkingLevel?: ThinkingLevel;
	env?: Record<string, string>;
};

/** Run Pi's built-in summarization for a prepared compaction (manual or auto). */
export async function runDefaultSessionCompaction(options: {
	preparation: CompactionPreparation;
	request: DefaultCompactionRequest;
	customInstructions: string | undefined;
	signal: AbortSignal;
	streamFunction: StreamFn;
	retrySettings: RetryPolicy | undefined;
	retryCallbacks: RetryCallbacks | undefined;
}): Promise<CompactionResult> {
	const { preparation, request, customInstructions, signal, streamFunction, retrySettings, retryCallbacks } =
		options;
	return compact(
		preparation,
		request.model,
		request.apiKey,
		request.headers,
		customInstructions,
		signal,
		request.thinkingLevel,
		streamFunction,
		request.env,
		retrySettings,
		retryCallbacks,
		undefined,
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
