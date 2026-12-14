import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SettingsManager, type SettingsScope } from "../src/settings/settings-manager.ts";
import { CONFIG_DIR_NAME } from "../src/utils/storage/config.ts";

function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-settings-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, CONFIG_DIR_NAME));
	return { dir, global: join(dir, "settings.json"), project: join(dir, CONFIG_DIR_NAME, "settings.json") };
}

test("first reload restores file values, not overrides or caller-mutated objects", async (t) => {
	const { dir, global, project } = fixture(t);
	writeFileSync(global, '\uFEFF{"theme":"dark","enabledModels":["original"],"queueMode":"all"}');
	writeFileSync(project, '{"terminal":{"trueColor":true}}');
	const settings = SettingsManager.create(dir, dir);
	settings.applyOverrides({ theme: "light" });
	settings.getEnabledModels()!.push("in-memory");
	writeFileSync(`${project}.new`, '{"terminal":{"trueColor":false}}');
	renameSync(`${project}.new`, project);
	await settings.reload();
	assert.equal(settings.getTheme(), "dark");
	assert.deepEqual(settings.getEnabledModels(), ["original"]);
	assert.equal(settings.getSteeringMode(), "all");
	assert.equal(settings.getTerminalCapabilityOverrides().trueColor, false);
	rmSync(global);
	await settings.reload();
	assert.deepEqual(settings.getGlobalSettings(), {});
});

test("the first reload still respects a lock held by a writer", async (t) => {
	const { dir, global } = fixture(t);
	writeFileSync(global, '{"theme":"dark"}');
	const settings = SettingsManager.create(dir, dir);
	mkdirSync(`${global}.lock`);
	await settings.reload();
	const [error] = settings.drainErrors();
	assert.equal(error?.path, global);
	assert.equal((error.error as NodeJS.ErrnoException).code, "ELOCKED");
	assert.equal(settings.getTheme(), "dark");
	writeFileSync(global, '{"theme":"light"}');
	rmSync(`${global}.lock`, { recursive: true });
	await settings.reload();
	assert.equal(settings.getTheme(), "light");
});

test("a project edit detaches objects exposed by the previous settings", async (t) => {
	const { dir, project } = fixture(t);
	writeFileSync(project, '{"enabledModels":["p/m"],"packages":[{"source":"a"}]}');
	const settings = SettingsManager.create(dir, dir);
	const models = settings.getEnabledModels()!;
	const [pkg] = settings.getPackages();
	settings.setProjectSkillPaths(models);
	models.push("q/m");
	if (typeof pkg !== "string") pkg.source = "b";
	await settings.flush();
	assert.deepEqual(settings.getProjectSettings(), JSON.parse(readFileSync(project, "utf8")));
	settings.getEnabledModels()!.push("another");
	assert.deepEqual(settings.getSkillPaths(), ["p/m"]);
});

test("broken settings retain the last valid scope and block writes until a successful reload", async (t) => {
	const { dir, global } = fixture(t);
	writeFileSync(global, '{"theme":"dark"}');
	const settings = SettingsManager.create(dir, dir);
	writeFileSync(global, "{");
	await settings.reload();
	assert.equal(settings.getTheme(), "dark");
	assert.deepEqual(settings.drainErrors().map(({ scope, path }) => [scope, path]), [["global", global]]);
	settings.setTheme("light");
	settings.setProjectSkillPaths(["local"]);
	await settings.flush();
	assert.equal(readFileSync(global, "utf8"), "{");
	writeFileSync(global, "{}");
	await settings.reload();
	settings.setShowImages(false);
	await settings.flush();
	assert.deepEqual(JSON.parse(readFileSync(global, "utf8")), { terminal: { showImages: false } });
	assert.deepEqual(settings.getProjectSettings(), { skills: ["local"] });
});

test("queued edits snapshot mutable fields and merge just the edited keys under the storage lock", async () => {
	const data: Record<SettingsScope, string> = { global: "{}", project: "{}" };
	const writes: SettingsScope[] = [];
	const settings = SettingsManager.fromStorage({
		withLock(scope, fn) {
			const next = fn(data[scope]);
			if (next === undefined) return;
			writes.push(scope);
			data[scope] = next;
		},
	});
	settings.setShowImages(false);
	settings.setImageWidthCells(20);
	const packages = [{ source: "local", extensions: ["a.ts"] }];
	settings.setPackages(packages);
	settings.setProjectPackages(packages);
	packages[0].extensions.push("b.ts");
	data.global = '{"external":1,"terminal":{"trueColor":true}}';
	await settings.flush();
	assert.deepEqual(writes, ["global", "global", "global", "project"]);
	assert.deepEqual(JSON.parse(data.global), {
		external: 1,
		terminal: { trueColor: true, showImages: false, imageWidthCells: 20 },
		packages: [{ source: "local", extensions: ["a.ts"] }],
	});
	assert.deepEqual(JSON.parse(data.project), { packages: [{ source: "local", extensions: ["a.ts"] }] });
});

test("a failed write is retried with the next edit, and deleted keys stay deleted", async () => {
	let content = '{"shellPath":"old","modelThinkingLevels":{"p/m":"high"}}';
	let fail = true;
	const settings = SettingsManager.fromStorage({
		withLock(scope, fn) {
			if (scope !== "global") return;
			const next = fn(content);
			if (next === undefined) return;
			if (fail) throw new Error("storage unavailable");
			content = next;
		},
	});
	settings.setShellPath(undefined);
	await settings.flush();
	assert.equal(settings.drainErrors()[0]?.error.message, "storage unavailable");
	fail = false;
	settings.removeModelThinkingLevel("p", "m");
	await settings.flush();
	assert.deepEqual(JSON.parse(content), {});
});

test("revoking project trust before flush blocks pending writes and discards previous project values", async (t) => {
	const { dir, project } = fixture(t);
	writeFileSync(project, '{"theme":"local"}');
	const settings = SettingsManager.create(dir, dir);
	settings.setProjectExtensionPaths(["a.ts"]);
	settings.setProjectTrusted(false);
	await settings.flush();
	assert.equal(settings.drainErrors()[0]?.path, project);
	assert.throws(() => settings.setProjectPackages([]), /not trusted/);
	assert.deepEqual(JSON.parse(readFileSync(project, "utf8")), { theme: "local" });
	writeFileSync(project, "{");
	await settings.reload();
	assert.deepEqual(settings.drainErrors(), []);
	assert.deepEqual(settings.getProjectSettings(), {});
	settings.setProjectTrusted(true);
	assert.equal(settings.drainErrors()[0]?.scope, "project");
	assert.deepEqual(settings.getProjectSettings(), {});
});
