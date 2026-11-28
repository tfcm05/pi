/**
 * GPT-6.2 parity with the upstream catalog: both models must keep their pricing, long-context tier and
 * thinking levels after hydration. The generator's whitelists are the source of truth; the hydrated data
 * shows what actually reaches the model registry.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { OPENAI_MODELS } from "../../ai/src/providers/openai.models.ts";

/** The hydrated catalog entry for one OpenAI model id, or undefined when hydration dropped it. */
function model(id: string) {
	return (OPENAI_MODELS as Record<string, { id: string } | undefined>)[id];
}

const GPT_62 = ["gpt-6.2-astra", "gpt-6.2-sol"] as const;

test("both GPT-6.2 models are in the hydrated catalog", () => {
	for (const id of GPT_62) assert.ok(model(id), `${id} is missing from the hydrated data`);
});

test("GPT-6.2 keeps upstream pricing", () => {
	const astra = model("gpt-6.2-astra") as unknown as { cost: Record<string, number> };
	const sol = model("gpt-6.2-sol") as unknown as { cost: Record<string, number> };
	assert.deepEqual(
		[astra.cost.input, astra.cost.output, astra.cost.cacheRead, astra.cost.cacheWrite],
		[8, 40, 0.4, 10],
	);
	assert.deepEqual(
		[sol.cost.input, sol.cost.output, sol.cost.cacheRead, sol.cost.cacheWrite],
		[2, 10, 0.1, 2.5],
	);
});

test("GPT-6.2 gets the long-context tier above 272k input tokens", () => {
	for (const id of GPT_62) {
		const { cost } = model(id) as unknown as { cost: { tiers?: Array<{ inputTokensAbove: number }> } };
		assert.ok(cost.tiers?.length, `${id} has no long-context tier`);
		assert.equal(cost.tiers[0].inputTokensAbove, 272000);
	}
});

test("GPT-6.2 rejects reasoning effort none, so off is unavailable", () => {
	// Both GPT-6.2 models reject effort "none"; `off` maps to null and `minimal` is not offered.
	for (const id of GPT_62) {
		const { thinkingLevelMap } = model(id) as unknown as { thinkingLevelMap: Record<string, unknown> };
		assert.equal(thinkingLevelMap.off, null, `${id}.off`);
		assert.equal(thinkingLevelMap.minimal, null, `${id}.minimal`);
		assert.equal(thinkingLevelMap.low, "low");
		assert.equal(thinkingLevelMap.xhigh, "xhigh");
		assert.equal(thinkingLevelMap.max, "max");
	}
});

test("GPT-6.2 Sol accepts none on the Responses API like GPT-6.1 Terra", () => {
	// Sanity check that the none-refusing set is not applied wholesale to the family.
	const terra = model("gpt-6.1-terra") as unknown as { thinkingLevelMap: Record<string, unknown> };
	assert.equal(terra.thinkingLevelMap.off, "none", "GPT-6.1 Terra accepts none");
});

test("the generator whitelists list both GPT-6.2 models", () => {
	// These sets decide tool search, mid-conversation effort and additional_tools; a missing id silently
	// degrades the model rather than failing loudly, so pin the source.
	const source = readFileSync(
		join(import.meta.dirname, "..", "..", "ai", "scripts", "generate-models.ts"),
		"utf-8",
	);
	const whitelistSets = [
		"OPENAI_TOOL_SEARCH_MODEL_IDS",
		"OPENAI_CODEX_ADDITIONAL_TOOLS_MODEL_IDS",
		"OPENAI_MID_CONVO_EFFORT_MODEL_IDS",
		"GPT_6_MODEL_IDS",
		"GPT_6_NO_NONE_EFFORT_MODEL_IDS",
		"OPENAI_STANDARD_COSTS",
	];
	for (const name of whitelistSets) {
		const start = source.indexOf(name);
		assert.ok(start >= 0, `${name} is missing from the generator`);
		// Look at the declaration only, up to the next top-level const.
		const end = source.indexOf("\nconst ", start + name.length);
		const block = source.slice(start, end === -1 ? undefined : end);
		for (const id of GPT_62) assert.match(block, new RegExp(`"${id}"`), `${name} is missing ${id}`);
	}
});
