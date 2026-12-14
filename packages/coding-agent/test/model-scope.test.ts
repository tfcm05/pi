import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxProvider } from "pi-ai";
import { getKeybindings, setKeybindings, stripTerminalSequences } from "pi-tui";
import {
	findExactModelReferenceMatch,
	resolveModelReference,
	resolveModelScopeFromModels,
} from "../src/models/catalog/model-resolver.ts";
import { ScopedModelsSelectorComponent } from "../src/modes/interactive/components/selectors/scoped-models-selector.ts";
import { KeybindingsManager } from "../src/settings/keybindings.ts";
import { initTheme } from "../src/ui-kit/theme/theme.ts";

const base = fauxProvider().getModel();
const model = (provider: string, id: string) => ({ ...base, provider, id, name: id });

test("scope preserves first-match order, literal brackets and diagnostics in both short and indexed lists", () => {
	const a = model("a", "same");
	const b = model("b", "same");
	const literal = model("a", "box[1m]");
	const other = model("a", "box1");
	const models = [a, b, literal, other, { ...a }];
	const patterns = ["B/Same:high", "same:low", "box[1m]:off", "A/BOX*:high", "same:bad", "missing"];
	const result = resolveModelScopeFromModels(patterns, models);
	assert.deepEqual(result.scopedModels, [
		{ model: b, thinkingLevel: "high" },
		{ model: a, thinkingLevel: "low" },
		{ model: literal, thinkingLevel: "off" },
		{ model: other, thinkingLevel: "high" },
	]);
	assert.deepEqual(result.diagnostics.map(({ code, pattern }) => [code, pattern]), [
		["ambiguous", "same:low"],
		["invalid-thinking-level", "same:bad"],
		["ambiguous", "same:bad"],
		["no-match", "missing"],
	]);
	const batch = [...patterns, "a/same", "**:max"];
	assert.deepEqual(resolveModelScopeFromModels(batch, models), result);
	models[1] = { ...b, name: "refreshed" };
	assert.equal(resolveModelScopeFromModels(batch, models).scopedModels[0].model, models[1]);
});

test("a provider prefix competes with a raw ID without conflating slash-separated model identities", () => {
	const direct = model("a", "b/c");
	const proxy = model("proxy", "a/b/c");
	const nested = model("a/b", "c");
	const models = [proxy, direct, nested];
	const request = { text: "a/b/c", thinkingSuffix: "strict", fuzzy: true } as const;
	assert.equal(findExactModelReferenceMatch(request.text, models), direct);
	assert.deepEqual(resolveModelReference(request, models, (id) => id === "proxy"), { status: "resolved", model: proxy });
	assert.deepEqual(resolveModelReference(request, models, () => false), { status: "resolved", model: direct });
	assert.deepEqual(resolveModelScopeFromModels(["**"], models).scopedModels.map((item) => item.model), models);
});

test("fuzzy references prefer aliases, retain ties and parse suffixes only after trying the full ID", () => {
	const alias = model("a", "demo-v2");
	const tie = model("b", alias.id);
	const literal = model("a", "id:high");
	const models = [model("a", "demo-v3-20260801"), alias, tie, literal];
	const result = resolveModelScopeFromModels(["demo:low", "id:high"], models);
	assert.deepEqual(result.scopedModels, [
		{ model: alias, thinkingLevel: "low" },
		{ model: tie, thinkingLevel: "low" },
		{ model: literal, thinkingLevel: undefined },
	]);
	assert.deepEqual(result.diagnostics.map((item) => item.code), ["ambiguous"]);
});

test("filtered reorder keeps a valid cursor; refresh and bulk edits preserve unavailable IDs and callback snapshots", (t) => {
	initTheme("dark");
	const previous = getKeybindings();
	t.after(() => setKeybindings(previous));
	setKeybindings(
		new KeybindingsManager({
			"app.models.reorderUp": "u",
			"app.models.toggleProvider": "p",
			"app.models.save": "s",
			"app.models.enableAll": "a",
			"app.models.clearAll": "x",
		}),
	);
	const allModels = [model("a", "red"), model("b", "zinc"), model("b", "blue")];
	const enabledModelIds = ["a/red", "b/zinc", "gone"];
	const changes: (string[] | null)[] = [];
	const saved: (string[] | null)[] = [];
	const selector = new ScopedModelsSelectorComponent(
		{ allModels, enabledModelIds },
		{
			onChange: (ids) => {
				changes.push(ids);
			},
			onPersist: (ids) => {
				saved.push(ids);
			},
			onCancel: () => assert.fail("unexpected cancellation"),
		},
	);
	selector.handleInput("z");
	selector.handleInput("u");
	selector.updateModels([...allModels].reverse());
	assert.match(stripTerminalSequences(selector.render(180).join("\n")), /Model Name: zinc/);
	selector.handleInput("p");
	selector.handleInput("s");
	selector.handleInput("x");
	selector.handleInput("a");
	assert.deepEqual(enabledModelIds, ["a/red", "b/zinc", "gone"]);
	assert.deepEqual(changes, [
		["b/zinc", "a/red", "gone"],
		["b/zinc", "a/red", "gone", "b/blue"],
		["a/red", "gone", "b/blue"],
		["a/red", "gone", "b/blue", "b/zinc"],
	]);
	assert.deepEqual(saved, [changes[1]]);
	selector.updateModels(allModels, null);
	selector.handleInput("x");
	selector.handleInput("a");
	assert.deepEqual(changes.slice(-2), [["a/red", "b/blue"], null]);
});
