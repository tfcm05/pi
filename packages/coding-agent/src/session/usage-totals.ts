import type { Usage } from "pi-ai";
import type { SessionEntry } from "../shared/schema/session-entry.ts";
import {
	advanceCacheScanPrev,
	detectCacheMissFromPrev,
	type CacheScanPrev,
	type CacheWasteTotals,
	type ModelPriceSource,
} from "../models/observability/cache-stats.ts";

// Aggregation primitives live in shared/ so persistence can maintain footer stats
// without a persistence→session layer edge. Re-exported here for existing callers.
export { addUsageToTotals, createUsageTotals, type UsageTotals } from "../shared/view/usage-totals.ts";

/** Sum of two usages, keeping the optional token splits when either side reports them. */
export function combineUsage(first: Usage, second: Usage): Usage {
	return {
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		...(first.cacheWrite1h !== undefined || second.cacheWrite1h !== undefined
			? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (second.cacheWrite1h ?? 0) }
			: {}),
		...(first.reasoning !== undefined || second.reasoning !== undefined
			? { reasoning: (first.reasoning ?? 0) + (second.reasoning ?? 0) }
			: {}),
		totalTokens: first.totalTokens + second.totalTokens,
		cost: {
			input: first.cost.input + second.cost.input,
			output: first.cost.output + second.cost.output,
			cacheRead: first.cost.cacheRead + second.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
			total: first.cost.total + second.cost.total,
		},
	};
}

export interface UsageCostBreakdownEntry {
	key: string;
	cost: number;
	tokens: number;
}

/** One /session snapshot. Price misses against the live catalog without building a transcript notice map. */
export function getSessionCostReport(entries: readonly SessionEntry[], models: ModelPriceSource) {
	const costs = new Map<string, UsageCostBreakdownEntry>();
	const cacheWaste: CacheWasteTotals = { missedTokens: 0, missedCost: 0, missCount: 0 };
	let prev: CacheScanPrev;
	for (const entry of entries) {
		let key = "Tools/summaries";
		let usage: Usage | undefined;
		if (entry.type === "message" && entry.message.role === "assistant") {
			const { message } = entry;
			const miss = detectCacheMissFromPrev(prev, message, models);
			if (miss) {
				cacheWaste.missedTokens += miss.missedTokens;
				cacheWaste.missedCost += miss.missedCost;
				cacheWaste.missCount++;
			}
			key = `${message.provider}/${message.responseModel ?? message.model}`;
			usage = message.usage;
		} else if (entry.type === "usage") {
			key = `${entry.provider}/${entry.model}`;
			usage = entry.usage;
		} else if (entry.type === "message" && entry.message.role === "toolResult") {
			usage = entry.message.usage;
		} else if (entry.type === "branch_summary" || entry.type === "compaction") {
			usage = entry.usage;
		}
		// A cut resets the prompt even when it has no billable usage.
		prev = advanceCacheScanPrev(prev, entry);
		if (!usage) continue;
		let bucket = costs.get(key);
		if (!bucket) {
			bucket = { key, cost: 0, tokens: 0 };
			costs.set(key, bucket);
		}
		bucket.cost += usage.cost.total;
		bucket.tokens += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	}
	const usageBreakdown = [...costs.values()]
		.filter((entry) => entry.cost > 0 || entry.tokens > 0)
		.sort((a, b) => b.cost - a.cost);
	return { cacheWaste, usageBreakdown };
}
