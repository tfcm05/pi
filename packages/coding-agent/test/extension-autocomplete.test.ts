import assert from "node:assert/strict";
import { test } from "node:test";
import { type AutocompleteProvider, CombinedAutocompleteProvider } from "pi-tui";
import {
	createExtensionUIContext,
	setupAutocompleteProvider,
} from "../src/modes/interactive/mode/interactive-extension-ui.ts";
import type { InteractiveExtensionUiHost } from "../src/modes/interactive/mode/interactive-host.ts";

function fixture() {
	const edits: AutocompleteProvider[] = [];
	const customEdits: AutocompleteProvider[] = [];
	let builds = 0;
	const host = {
		autocompleteProviderWrappers: [],
		createBaseAutocompleteProvider: () => new CombinedAutocompleteProvider([{ name: `command${++builds}` }], "."),
		defaultEditor: { setAutocompleteProvider: (value: AutocompleteProvider) => edits.push(value) },
		editor: { setAutocompleteProvider: (value: AutocompleteProvider) => customEdits.push(value) },
	} as unknown as InteractiveExtensionUiHost;
	return { host, ui: createExtensionUIContext(host), edits, customEdits };
}

test("adding providers preserves earlier instances; explicit refresh replays them over new commands", async () => {
	const { host, ui, edits, customEdits } = fixture();
	const calls: string[] = [];
	const options = { signal: new AbortController().signal };
	ui.addAutocompleteProvider((base) => {
		calls.push("first");
		let requests = 0;
		return {
			triggerCharacters: ["$", "$"],
			async getSuggestions(...args) {
				calls.push(`request${++requests}`);
				return base.getSuggestions(...args);
			},
			applyCompletion: base.applyCompletion.bind(base),
		};
	});
	await edits[0].getSuggestions(["/"], 0, 1, options);
	ui.addAutocompleteProvider((previous) => {
		calls.push("second");
		assert.deepEqual(previous.triggerCharacters, ["$", "$"]);
		return Object.freeze({
			triggerCharacters: ["%", "$"],
			getSuggestions: previous.getSuggestions.bind(previous),
			applyCompletion: previous.applyCompletion.bind(previous),
			shouldTriggerFileCompletion() {
				return this.triggerCharacters[0] === "%";
			},
		});
	});
	const result = await edits[1].getSuggestions(["/"], 0, 1, options);
	assert.ok(result);
	assert.equal(result.items[0].value, "command1");
	assert.deepEqual(calls, ["first", "request1", "second", "request2"]);
	assert.deepEqual(edits[1].triggerCharacters, ["$", "%"]);
	assert.equal(edits[1].shouldTriggerFileCompletion?.([""], 0, 0), true);
	const applied = edits[1].applyCompletion(["/"], 0, 1, result.items[0], "/");
	assert.deepEqual(applied.lines, ["/command1 "]);

	setupAutocompleteProvider(host);
	const refreshed = await edits[2].getSuggestions(["/"], 0, 1, options);
	assert.equal(refreshed?.items[0].value, "command2");
	assert.deepEqual(calls.slice(4), ["first", "second", "request1"]);
	assert.deepEqual(edits[2].triggerCharacters, ["$", "%"]);
	assert.equal(customEdits.length, 3);
	for (const [index, provider] of edits.entries()) assert.equal(customEdits[index], provider);
});

test("failed registrations do not poison later additions, refresh or reset", () => {
	const { host, ui, edits, customEdits } = fixture();
	host.editor = host.defaultEditor;
	ui.addAutocompleteProvider((current) => current);
	assert.throws(() => {
		ui.addAutocompleteProvider(() => {
			throw new Error("broken");
		});
	}, /broken/);
	assert.equal(edits.length, 1);
	assert.equal(host.autocompleteProvider, edits[0]);
	ui.addAutocompleteProvider((current) => {
		current.triggerCharacters = ["!"];
		return current;
	});
	assert.equal(edits[1], edits[0]);
	setupAutocompleteProvider(host);
	assert.deepEqual(edits[2].triggerCharacters, ["!"]);
	host.autocompleteProviderWrappers = [];
	setupAutocompleteProvider(host);
	assert.equal(edits[3].triggerCharacters, undefined);
	assert.equal(customEdits.length, 0);
});
