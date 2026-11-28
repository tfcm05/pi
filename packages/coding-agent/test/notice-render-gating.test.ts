/**
 * Each `notices.*` toggle gates exactly one transcript notice. Before the split they all shared
 * `showCacheMissNotices`, so enabling one turned on the rest.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { Container } from "pi-tui";
import type { NoticeSettings } from "../src/settings/settings-manager.ts";
import type { InteractiveRenderHost } from "../src/modes/interactive/mode/interactive-host.ts";
import {
	addCacheWarmingUsage,
	addCompactionCostNotice,
	maybeShowThinkingDropNotice,
} from "../src/modes/interactive/mode/interactive-render.ts";
import type { AssistantMessage } from "pi-ai";
import { initTheme } from "../src/ui-kit/theme/theme.ts";

initTheme();

/** A host whose chat container collects rendered text, with the given notices enabled. */
function makeHost(notices: Partial<NoticeSettings>): { host: InteractiveRenderHost; text: () => string } {
	const chatContainer = new Container();
	const settings: NoticeSettings = {
		cacheMisses: false,
		cacheWarming: false,
		compactionCosts: false,
		reasoningDrops: false,
		...notices,
	};
	const host = {
		chatContainer,
		settingsManager: { getNotices: () => settings },
		// Nothing in the branch yet, so every dropped block counts as new.
		sessionManager: { getBranch: () => [] },
	} as unknown as InteractiveRenderHost;
	return { host, text: () => chatContainer.children.map((child) => String(child.render(120))).join("\n") };
}

const USAGE = {
	usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
	note: "cache warming",
} as never;

const COMPACTION = {
	kind: "compaction",
	usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
} as never;

/** An assistant message carrying one dropped thinking block diagnostic. */
function messageWithDroppedThinking(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		diagnostics: [
			{
				type: "anthropic_input_transformations",
				details: { transformations: [{ type: "thinking_dropped" }] },
			},
		],
	} as never;
}

test("cacheWarming gates the cache warming notice", () => {
	const off = makeHost({});
	addCacheWarmingUsage(off.host, USAGE);
	assert.equal(off.text(), "", "off by default");

	const on = makeHost({ cacheWarming: true });
	addCacheWarmingUsage(on.host, USAGE);
	assert.match(on.text(), /cache warming/i);
});

test("compactionCosts gates the compaction notice", () => {
	const off = makeHost({});
	addCompactionCostNotice(off.host, COMPACTION);
	assert.equal(off.text(), "", "off by default");

	const on = makeHost({ compactionCosts: true });
	addCompactionCostNotice(on.host, COMPACTION);
	assert.match(on.text(), /Compaction/);
});

test("reasoningDrops gates the dropped-thinking notice", () => {
	const off = makeHost({});
	maybeShowThinkingDropNotice(off.host, messageWithDroppedThinking());
	assert.equal(off.text(), "", "off by default");

	const on = makeHost({ reasoningDrops: true });
	maybeShowThinkingDropNotice(on.host, messageWithDroppedThinking());
	assert.match(on.text(), /dropped 1 thinking block/);
});

test("enabling one notice does not enable the others", () => {
	// The whole point of the split: `cacheWarming` alone must not surface compaction or thinking notices.
	const { host, text } = makeHost({ cacheWarming: true });
	addCompactionCostNotice(host, COMPACTION);
	maybeShowThinkingDropNotice(host, messageWithDroppedThinking());
	assert.equal(text(), "", "neither the compaction nor the thinking notice rendered");
});
