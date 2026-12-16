import assert from "node:assert/strict";
import { test } from "node:test";
import { fuzzyFilter } from "pi-tui";
import {
	getDistinctModelName,
	getModelSearchText,
	getModelSelectorSearchText,
} from "../src/modes/interactive/view/model-search.ts";

// #5916
test("getDistinctModelName hides names that restate the ID", () => {
	assert.equal(getDistinctModelName({ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }), undefined);
	assert.equal(getDistinctModelName({ id: "openai/gpt-oss-120b", name: "OpenAI: gpt-oss-120b" }), undefined);
	assert.equal(
		getDistinctModelName({ id: "eu.anthropic.claude-sonnet-4-5-20250929-v1:0", name: "Claude Sonnet 4.5 (EU)" }),
		undefined,
	);
	assert.equal(getDistinctModelName({ id: "gpt-5", name: "" }), undefined);
	assert.equal(getDistinctModelName({ id: "gpt-5" }), undefined);
});

test("getDistinctModelName shows names with words the ID lacks", () => {
	const name = "MiniMax M3 [rasmus@openrouter, parasail]";
	assert.equal(getDistinctModelName({ id: "minimax/minimax-m3", name }), name);
	assert.equal(getDistinctModelName({ id: "gemini-3.1-flash-lite-image", name: "Nano Banana 2 Lite" }), "Nano Banana 2 Lite");
});

test("getDistinctModelName requires single-character words to match a whole ID token", () => {
	assert.equal(getDistinctModelName({ id: "mistral-small-2603", name: "Mistral Small 4" }), "Mistral Small 4");
});

test("a refreshed model may reuse the object while changing its name or id", () => {
	const item = { id: "demo-1", name: "Demo 1" };
	assert.equal(getDistinctModelName(item), undefined);
	item.name = "Demo 2";
	assert.equal(getDistinctModelName(item), "Demo 2");
	item.id = "demo-2";
	assert.equal(getDistinctModelName(item), undefined);
});

test("model command search follows changes to a reused model object", () => {
	const item = { provider: "local", id: "demo", name: "Alpha" };
	assert.equal(getModelSearchText(item), "demo local local/demo local demo Alpha");
	item.name = "Beta";
	assert.ok(getModelSearchText(item).endsWith(" Beta"));
	item.id = "other";
	assert.ok(getModelSearchText(item).includes("local/other"));
	item.provider = "remote";
	assert.equal(getModelSearchText(item), "other remote remote/other remote other Beta");
});

// #11220
test("model selector ranks models containing the query above scattered matches", () => {
	const models = [
		{ provider: "openrouter", id: "openai/gpt-oss-120b", name: "OpenAI: gpt-oss-120b" },
		{ provider: "openrouter", id: "anthropic/claude-sonnet-4.5", name: "Anthropic: Claude Sonnet 4.5" },
		{ provider: "openrouter", id: "anthropic/claude-opus-4.1", name: "Anthropic: Claude Opus 4.1" },
		{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
		{ provider: "anthropic", id: "claude-opus-4-1", name: "Claude Opus 4.1" },
	];

	const result = fuzzyFilter(models, "opus", getModelSelectorSearchText).map((m) => m.id);

	assert.deepEqual(result.slice(0, 2).sort(), ["anthropic/claude-opus-4.1", "claude-opus-4-1"]);
});

// #10065
test("model selector ranks the typed model above models sharing a long provider prefix", () => {
	const models = [
		{ provider: "fireworks", id: "accounts/fireworks/models/deepseek-v4-flash-0731" },
		{ provider: "fireworks", id: "accounts/fireworks/models/kimi-k3" },
		{ provider: "fireworks", id: "accounts/fireworks/routers/firerouter", name: "FireRouter" },
	];

	const result = fuzzyFilter(models, "firerouter", getModelSelectorSearchText);

	assert.equal(result[0]?.id, "accounts/fireworks/routers/firerouter");
});
