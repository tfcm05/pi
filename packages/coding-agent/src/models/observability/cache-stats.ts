import type { AssistantMessage } from "pi-ai";
import type { FileEntry } from "../../shared/schema/session-entry.ts";

/**
 * Prompt-cache TTL: idle gaps longer than this are worth mentioning as the
 * likely cause of a miss. Anthropic's default cache TTL is 5 minutes.
 */
export const CACHE_TTL_MS = 5 * 60 * 1000;

/** Per-turn misses at or below this are cache breakpoint granularity noise. */
const NOISE_FLOOR_TOKENS = 1024;

/** A counted cache miss on a single assistant message. */
export interface CacheMiss {
	/** Prompt tokens that were in the previous turn's prompt but not read from cache. */
	missedTokens: number;
	/** Extra dollars paid vs. a full cache hit; 0 when pricing is unknown. */
	missedCost: number;
	/** Milliseconds since the previous request (which last refreshed the cache). */
	idleMs: number;
	/** True when the model changed relative to the previous request. */
	modelChanged: boolean;
}

export interface CacheWasteTotals {
	missedTokens: number;
	missedCost: number;
	/** Number of counted misses (turns above the noise floor). */
	missCount: number;
}

/** Minimal pricing lookup, satisfied by ModelRuntime. Cost is $/million tokens. */
export interface ModelPriceSource {
	getModel(provider: string, modelId: string): { cost: { cacheRead: number } } | undefined;
}

/** The last request seen by the scan; everything in its prompt should be cached. */
interface PreviousRequest {
	promptTokens: number;
	modelKey: string;
	timestamp: number;
	/**
	 * Sticky: some earlier request in this scan segment reported cache activity.
	 * Distinguishes a total miss on a cache-read-only provider (OpenAI-style,
	 * writes unreported) from a provider that never reports caching at all.
	 */
	reportedCache: boolean;
}

/**
 * Compute the cache miss for one assistant message relative to the previous
 * request. Returns undefined when nothing is counted: first turn, after a
 * reset, no cache activity ever reported (provider without cache support), or
 * miss below the noise floor.
 */
function detectMiss(
	prev: PreviousRequest | undefined,
	message: AssistantMessage,
	models: ModelPriceSource,
): CacheMiss | undefined {
	const usage = message.usage;
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	// A zero-cache turn only counts when cache activity was reported before:
	// on cache-read-only providers that is a total miss, while on providers
	// that never report caching it means nothing.
	if (!prev || promptTokens <= 0 || (usage.cacheRead + usage.cacheWrite === 0 && !prev.reportedCache)) {
		return undefined;
	}

	const missedTokens = Math.min(prev.promptTokens, promptTokens) - usage.cacheRead;
	if (missedTokens <= NOISE_FLOOR_TOKENS) return undefined;

	// Extra cost = missed tokens billed at the actual paid rate (input/cacheWrite,
	// incl. write premium) instead of the cache-read rate. Missed tokens can only
	// land in the input or cacheWrite buckets, so the paid rate comes straight
	// from this message's own cost breakdown.
	const paidTokens = usage.input + usage.cacheWrite;
	const paidPerToken = paidTokens > 0 ? (usage.cost.input + usage.cost.cacheWrite) / paidTokens : 0;
	const readPerToken =
		usage.cacheRead > 0
			? usage.cost.cacheRead / usage.cacheRead
			: (models.getModel(message.provider, message.model)?.cost.cacheRead ?? 0) / 1_000_000;

	return {
		missedTokens,
		missedCost: missedTokens * Math.max(0, paidPerToken - readPerToken),
		idleMs: Math.max(0, message.timestamp - prev.timestamp),
		modelChanged: `${message.provider}/${message.model}` !== prev.modelKey,
	};
}

export type CacheScanPrev = PreviousRequest | undefined;

/** Advance prompt-cache scan state by one append-only session entry (no pricing). */
export function advanceCacheScanPrev(prev: CacheScanPrev, entry: FileEntry): CacheScanPrev {
	if (entry.type === "compaction" || entry.type === "branch_summary") return undefined;
	const request = entry.type === "message" && entry.message.role === "assistant"
		? entry.message
		: entry.type === "usage" && entry.kind === "cache_warm" ? entry : undefined;
	if (!request) return prev;
	const { input, cacheRead, cacheWrite } = request.usage;
	const promptTokens = input + cacheRead + cacheWrite;
	if (promptTokens <= 0) return prev;
	return {
		promptTokens,
		modelKey: `${request.provider}/${request.model}`,
		timestamp: typeof request.timestamp === "string" ? Date.parse(request.timestamp) : request.timestamp,
		reportedCache: entry.type === "usage" || !!prev?.reportedCache || cacheRead + cacheWrite > 0,
	};
}

interface CacheMissSnapshot {
	misses: Map<AssistantMessage, CacheMiss>;
	rates: { provider: string; model: string; cost: { cacheRead: number } }[];
}

/** Only misses without a reported read price depend on the mutable model catalog. */
export function collectCacheMisses(
	entries: readonly FileEntry[],
	models: ModelPriceSource,
	cached: CacheMissSnapshot | null,
): CacheMissSnapshot {
	if (cached?.rates.every(({ provider, model, cost }) => {
		return (models.getModel(provider, model)?.cost.cacheRead ?? 0) === cost.cacheRead;
	})) return cached;

	// Retain just the distinct rates used by this scan, never the runtime or a mutable cost object.
	const rates: CacheMissSnapshot["rates"] = [];
	const prices: ModelPriceSource = {
		getModel(provider, model) {
			const known = rates.find((rate) => rate.provider === provider && rate.model === model);
			if (known) return known;
			const rate = { provider, model, cost: { cacheRead: models.getModel(provider, model)?.cost.cacheRead ?? 0 } };
			rates.push(rate);
			return rate;
		},
	};
	let prev: CacheScanPrev;
	const misses = new Map<AssistantMessage, CacheMiss>();

	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			const miss = detectMiss(prev, entry.message, prices);
			if (miss) misses.set(entry.message, miss);
		}
		prev = advanceCacheScanPrev(prev, entry);
	}
	return { misses, rates };
}

export { detectMiss as detectCacheMissFromPrev };
