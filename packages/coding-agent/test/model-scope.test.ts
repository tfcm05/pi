import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fauxProvider } from "pi-ai";
import { getKeybindings, setKeybindings, stripTerminalSequences, Text, type TUI } from "pi-tui";
import {
	findExactModelReferenceMatch,
	resolveModelReference,
	resolveModelScopeFromModels,
} from "../src/models/catalog/model-resolver.ts";
import type { ModelRuntime } from "../src/models/routing/model-runtime.ts";
import { ModelSelectorComponent } from "../src/modes/interactive/components/selectors/model-selector.ts";
import { ScopedModelsSelectorComponent } from "../src/modes/interactive/components/selectors/scoped-models-selector.ts";
import { SelectorRows } from "../src/modes/interactive/components/selectors/selector-rows.ts";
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

test("model search keeps the row on cursor motion but reapplies external queries and scope changes", (t) => {
	initTheme("dark");
	const previous = getKeybindings();
	t.after(() => setKeybindings(previous));
	setKeybindings(
		new KeybindingsManager({ "tui.select.down": "j", "tui.editor.cursorLeft": "h", "app.models.save": "s" }),
	);
	const first = model("a", "red-1");
	const second = model("a", "red-2");
	const preferred = model("b", "blue");
	const catalog = Object.freeze([first, second, preferred]);
	const runtime: Pick<ModelRuntime, "getAvailableSnapshot" | "getModel" | "refresh" | "getError"> = {
		getAvailableSnapshot: () => catalog,
		getModel: (provider, id) => catalog.find((m) => m.provider === provider && m.id === id),
		refresh: async () => ({ errors: new Map(), aborted: false }),
		getError: () => undefined,
	};
	const saved: string[] = [];
	const selector = new ModelSelectorComponent(
		{ requestRender() {} } as TUI,
		undefined,
		runtime as ModelRuntime,
		[{ model: first }, { model: second }],
		() => assert.fail("unexpected selection"),
		() => assert.fail("unexpected cancellation"),
		undefined,
		(selected) => saved.push(selected.id),
		preferred,
	);
	t.after(() => selector.dispose());
	const screen = () => stripTerminalSequences(selector.render(120).join("\n"));
	selector.focused = true;
	assert.equal(selector.getSearchInput().focused, true);
	for (const key of ["r", "e", "d", "j", "h"]) selector.handleInput(key);
	assert.match(screen(), /Model Name: red-2/);
	selector.handleInput("x");
	assert.equal(selector.getSearchInput().getValue(), "rexd");
	assert.match(screen(), /No matching models/);
	selector.getSearchInput().setValue("red");
	selector.handleInput("h");
	assert.match(screen(), /Model Name: red-1/);
	selector.getSearchInput().setValue("def");
	selector.handleInput("h");
	assert.match(screen(), /No matching models/);
	selector.handleInput("\t");
	assert.match(screen(), /Model Name: blue/);
	selector.handleInput("s");
	assert.deepEqual(saved, ["blue"]);
});

test("catalog refresh reapplies the search and keeps stable order for collating-equivalent providers", async (t) => {
	initTheme("dark");
	const first = model("é", "row-1");
	const second = model("e\u0301", "row-2");
	const third = model("é", "row-3");
	let catalog = [first];
	const runtime: Pick<ModelRuntime, "getAvailableSnapshot" | "refresh" | "getError"> = {
		getAvailableSnapshot: () => catalog,
		refresh: async () => ({ errors: new Map(), aborted: false }),
		getError: () => undefined,
	};
	const selector = new ModelSelectorComponent(
		{ requestRender() {} } as TUI,
		undefined,
		runtime as ModelRuntime,
		[],
		() => assert.fail("unexpected selection"),
		() => assert.fail("unexpected cancellation"),
		"new",
	);
	t.after(() => selector.dispose());
	const screen = () => stripTerminalSequences(selector.render(120).join("\n"));
	assert.match(screen(), /No matching models/);
	first.name = "New title";
	catalog = [first, second, third];
	await setImmediate();
	assert.match(screen(), /Model Name: New title/);
	assert.doesNotMatch(screen(), /row-2/);
	selector.getSearchInput().setValue("");
	selector.handleInput("\x1b[D");
	assert.match(screen(), /row-1.*row-2.*row-3/s);
});

test("selector rows reuse only unchanged styled lines and reflow on resize", (t) => {
	initTheme("dark");
	const render = t.mock.method(Text.prototype, "render");
	for (const overflow of ["wrap", "clip"] as const) {
		const rows = new SelectorRows(4, overflow);
		const items = ["first", "second", "third", "fourth", "fifth", "sixth"];
		const format = (item: string, selected: boolean) => `${selected ? ">" : " "}${item} 很长的名称`;
		rows.update(items, 2, [null, "status"], format);
		rows.render(48);
		render.mock.resetCalls();
		rows.update(items, 3, [null, "status"], format);
		rows.invalidate();
		const wide = rows.render(48);
		// Old and new selection, entering row, scroll indicator. The second row and status didn't change.
		assert.equal(render.mock.callCount(), 4);
		assert.match(stripTerminalSequences(wide.join("\n")), /second.*third.*>fourth.*fifth.*\(4\/6\).*status/s);
		const narrow = rows.render(9);
		assert.equal(narrow.length > wide.length, overflow === "wrap");
		assert.deepEqual(rows.render(48), wide);
		rows.update([], 0, ["empty"], format);
		assert.deepEqual(rows.render(48).map((line) => line.trim()), ["empty"]);
	}
});
