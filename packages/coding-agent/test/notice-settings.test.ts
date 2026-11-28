/**
 * `notices.*` replaced the single `showCacheMissNotices` flag: each notice has its own toggle,
 * the legacy key migrates into all four, and `setNotice` writes only the key it is given.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SettingsManager } from "../src/settings/settings-manager.ts";
import { SETTINGS_DEFAULTS } from "../src/shared/settings/settings-defaults.ts";

/** A manager backed by a throwaway agent dir whose settings.json holds `settings`. */
function withSettings(settings: unknown): {
	dir: string;
	manager: SettingsManager;
	reload: () => SettingsManager;
	cleanup: () => void;
} {
	const dir = mkdtempSync(join(tmpdir(), "pi-notices-"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify(settings), "utf-8");
	return {
		dir,
		manager: SettingsManager.create(dir, dir),
		reload: () => SettingsManager.create(dir, dir),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test("notices default to off", () => {
	const { manager, cleanup } = withSettings({});
	try {
		assert.deepEqual(manager.getNotices(), SETTINGS_DEFAULTS.notices);
	} finally {
		cleanup();
	}
});

test("the legacy showCacheMissNotices flag migrates into all four notices", () => {
	const { manager, cleanup } = withSettings({ showCacheMissNotices: true });
	try {
		assert.deepEqual(manager.getNotices(), {
			cacheMisses: true,
			cacheWarming: true,
			compactionCosts: true,
			reasoningDrops: true,
		});
	} finally {
		cleanup();
	}
});

test("keys already present in notices win over the legacy flag", () => {
	const { manager, cleanup } = withSettings({
		showCacheMissNotices: true,
		notices: { reasoningDrops: false },
	});
	try {
		const notices = manager.getNotices();
		assert.equal(notices.cacheMisses, true, "legacy flag still fills the unset keys");
		assert.equal(notices.reasoningDrops, false, "an explicit key is not overwritten");
	} finally {
		cleanup();
	}
});

test("the legacy key is dropped once read", () => {
	const { manager, cleanup } = withSettings({ showCacheMissNotices: true });
	try {
		assert.equal("showCacheMissNotices" in manager.getSettings(), false);
	} finally {
		cleanup();
	}
});

test("setNotice writes only that key", () => {
	const { manager, cleanup } = withSettings({});
	try {
		manager.setNotice("cacheWarming", true);
		assert.deepEqual(manager.getNotices(), {
			cacheMisses: false,
			cacheWarming: true,
			compactionCosts: false,
			reasoningDrops: false,
		});

		manager.setNotice("reasoningDrops", true);
		assert.equal(manager.getNotices().cacheWarming, true, "an earlier key keeps its value");
		assert.equal(manager.getNotices().cacheMisses, false, "untouched keys keep their default");
	} finally {
		cleanup();
	}
});

test("setNotice persists across a reload", async () => {
	const { manager, reload, cleanup } = withSettings({});
	try {
		manager.setNotice("compactionCosts", true);
		await manager.flush();

		const notices = reload().getNotices();
		assert.equal(notices.compactionCosts, true);
		assert.equal(notices.cacheMisses, false);
	} finally {
		cleanup();
	}
});
