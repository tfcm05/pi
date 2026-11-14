import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { type ExtensionCommandContext } from "../src/core/extensions/index.ts";
import { runExtensionsSubcommand } from "../src/extensions/extmgr/commands/registry.ts";
import { type LocalUnifiedItem, type UnifiedItem } from "../src/extensions/extmgr/types/index.ts";
import { applyPendingChanges, handleUnifiedAction } from "../src/extensions/extmgr/ui/installed/actions.ts";
import { handleItemAction } from "../src/extensions/extmgr/ui/installed/item-actions.ts";
import { isPending, toggleLocal } from "../src/extensions/extmgr/ui/installed/model.ts";
import { loadItems, refreshItems, showListOnly } from "../src/extensions/extmgr/ui/unified.ts";
import { ENV_AGENT_DIR } from "../src/utils/storage/config.ts";

interface MockUi {
	confirms: boolean[];
	selects: Array<string | undefined>;
	notifications: Array<{ message: string; level: string }>;
}

interface Harness {
	cwd: string;
	projectExtensions: string;
	previousAgentDir: string | undefined;
	notifications: MockUi["notifications"];
	ui: MockUi;
	ctx: ExtensionCommandContext;
	dispose(): void;
}

function writeExtension(dir: string, name: string, body = "export default () => {};\n"): string {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, name);
	fs.writeFileSync(file, body);
	return file;
}

function createHarness(): Harness {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-extmgr-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	const projectExtensions = path.join(cwd, ".pi", "extensions");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(projectExtensions, { recursive: true });

	const previousAgentDir = process.env[ENV_AGENT_DIR];
	process.env[ENV_AGENT_DIR] = agentDir;

	const ui: MockUi = { confirms: [], selects: [], notifications: [] };
	const ctx = {
		hasUI: true,
		mode: "dialog",
		cwd,
		isProjectTrusted: () => true,
		ui: {
			confirm: async () => ui.confirms.shift() ?? false,
			select: async () => ui.selects.shift(),
			notify: (message: string, level = "info") => {
				ui.notifications.push({ message, level });
			},
			input: async () => undefined,
			setStatus: () => {},
		},
		reload: async () => {},
	} as unknown as ExtensionCommandContext;

	return {
		cwd,
		projectExtensions,
		previousAgentDir,
		notifications: ui.notifications,
		ui,
		ctx,
		dispose() {
			if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
			else process.env[ENV_AGENT_DIR] = previousAgentDir;
			fs.rmSync(root, { recursive: true, force: true });
		},
	};
}

describe("extmgr manager review fixes", { concurrency: 1 }, () => {
	let harness: Harness;

	beforeEach(() => {
		harness = createHarness();
	});

	afterEach(() => {
		harness.dispose();
	});

	test("refresh after a disk change keeps unsaved local toggles", async () => {
		writeExtension(harness.projectExtensions, "alpha.ts");
		writeExtension(harness.projectExtensions, "beta.ts");
		const items = await loadItems(harness.ctx);
		assert.deepEqual(
			items.filter((item) => item.type === "local").map((item) => item.displayName).sort(),
			["alpha.ts", "beta.ts"],
		);

		const alpha = items.find((item) => item.type === "local" && item.displayName === "alpha.ts") as LocalUnifiedItem;
		assert.equal(toggleLocal(alpha), undefined);
		assert.equal(isPending(alpha), true);

		writeExtension(harness.projectExtensions, "gamma.ts");
		fs.rmSync(path.join(harness.projectExtensions, "beta.ts"));

		const refreshed = await refreshItems(harness.ctx, items);
		assert.deepEqual(
			refreshed.filter((item) => item.type === "local").map((item) => item.displayName).sort(),
			["alpha.ts", "gamma.ts"],
		);
		const refreshedAlpha = refreshed.find(
			(item) => item.type === "local" && item.displayName === "alpha.ts",
		) as LocalUnifiedItem;
		assert.equal(refreshedAlpha.state, "disabled");
		assert.equal(refreshedAlpha.originalState, "enabled");
		assert.equal(isPending(refreshedAlpha), true);
		assert.equal(fs.existsSync(path.join(harness.projectExtensions, "alpha.ts")), true);
	});

	test("local remove requires confirmation", async () => {
		const file = writeExtension(harness.projectExtensions, "victim.ts");
		const items = await loadItems(harness.ctx);
		const item = items.find((entry) => entry.type === "local" && entry.displayName === "victim.ts") as LocalUnifiedItem;

		harness.ui.confirms = [false];
		assert.equal(await handleItemAction(item, "remove", harness.ctx), "stay");
		assert.equal(fs.existsSync(file), true);

		harness.ui.confirms = [true];
		harness.ui.selects = ["Keep it in the trash"];
		assert.equal(await handleItemAction(item, "remove", harness.ctx), "refresh");
		assert.equal(fs.existsSync(file), false);
		assert.ok(harness.notifications.some((entry) => entry.message.includes("moved to the trash")));
	});

	test("local remove can be undone in-flow", async () => {
		const file = writeExtension(harness.projectExtensions, "restore-me.ts");
		const items = await loadItems(harness.ctx);
		const item = items.find((entry) => entry.type === "local" && entry.displayName === "restore-me.ts") as LocalUnifiedItem;

		harness.ui.confirms = [true];
		harness.ui.selects = ["Undo"];
		assert.equal(await handleItemAction(item, "remove", harness.ctx), "refresh");
		assert.equal(fs.existsSync(file), true);
		assert.ok(harness.notifications.some((entry) => entry.message.includes("restored")));
	});

	test("/extensions list and the no-UI default list local extensions", async () => {
		writeExtension(harness.projectExtensions, "visible-local.ts");
		harness.ctx.hasUI = false;
		const logs: string[] = [];
		const originalLog = console.log;
		console.log = (...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		};
		try {
			await showListOnly(harness.ctx);
			assert.equal(await runExtensionsSubcommand(["list"], harness.ctx), true);
			assert.equal(await runExtensionsSubcommand([], harness.ctx), true);
		} finally {
			console.log = originalLog;
		}
		const listed = logs.join("\n");
		assert.match(listed, /Local extensions/);
		assert.match(listed, /visible-local/);
		assert.doesNotMatch(listed, /Installed packages/);
	});

	test("menu toggle stages a local change instead of writing immediately", async () => {
		const file = writeExtension(harness.projectExtensions, "staged.ts");
		const items = await loadItems(harness.ctx);
		const item = items.find((entry) => entry.type === "local" && entry.displayName === "staged.ts") as LocalUnifiedItem;

		assert.equal(await handleItemAction(item, "toggle", harness.ctx), "stay");
		assert.equal(item.state, "disabled");
		assert.equal(item.originalState, "enabled");
		assert.equal(isPending(item), true);
		assert.equal(fs.existsSync(file), true);
		assert.equal(fs.existsSync(`${file}.disabled`), false);
	});

	test("symlink and settings-disabled items are not staged, and save failures are reported", async () => {
		const linked = {
			type: "local",
			id: "linked",
			displayName: "linked",
			summary: "",
			scope: "project",
			state: "enabled",
			activePath: path.join(harness.projectExtensions, "linked.ts"),
			disabledPath: path.join(harness.projectExtensions, "linked.ts.disabled"),
			originalState: "enabled",
			linkTarget: "/tmp/real-extension",
		} as LocalUnifiedItem;
		const blocked = {
			type: "local",
			id: "blocked",
			displayName: "blocked",
			summary: "",
			scope: "project",
			state: "disabled",
			activePath: path.join(harness.projectExtensions, "blocked.ts"),
			disabledPath: path.join(harness.projectExtensions, "blocked.ts.disabled"),
			originalState: "disabled",
			settingsDisabled: true,
		} as LocalUnifiedItem;

		assert.match(toggleLocal(linked) ?? "", /symlinked extension directory/);
		assert.equal(linked.state, "enabled");
		assert.match(toggleLocal(blocked) ?? "", /extensions" setting/);
		assert.equal(blocked.state, "disabled");

		linked.state = "disabled";
		blocked.state = "enabled";
		const items: UnifiedItem[] = [linked, blocked];
		const result = await applyPendingChanges(items, harness.ctx);
		assert.equal(result.applied, 0);
		assert.equal(isPending(linked), true);
		assert.equal(isPending(blocked), true);
		assert.ok(harness.notifications.some((entry) => entry.level === "error"));
		assert.ok(harness.notifications.some((entry) => entry.message.includes("Could not save")));
	});

	test("handleUnifiedAction leave vs stay does not use a boolean stay/leave mix", async () => {
		writeExtension(harness.projectExtensions, "solo.ts");
		const items = await loadItems(harness.ctx);
		assert.equal(await handleUnifiedAction({ type: "cancel" }, items, harness.ctx), "leave");
		assert.equal(await handleUnifiedAction({ type: "help" }, items, harness.ctx), "stay");
	});
});
