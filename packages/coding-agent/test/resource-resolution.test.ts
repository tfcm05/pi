import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import "../src/api/extension-entry.ts";
import { DefaultPackageManager } from "../src/packages/package-manager.ts";
import {
	applyAutoloadDisabledPatterns,
	applyPatterns,
	collectAutoPromptEntries,
	collectAutoSkillEntries,
	collectAutoThemeEntries,
	collectResourceFiles,
} from "../src/packages/resource-discovery.ts";
import { loadPromptTemplates } from "../src/resources/prompt-templates.ts";
import { DefaultResourceLoader } from "../src/resources/resource-loader.ts";
import { loadSkills, loadSkillsFromDir } from "../src/resources/skills.ts";
import { SettingsManager } from "../src/settings/settings-manager.ts";
import { CONFIG_DIR_NAME } from "../src/utils/storage/config.ts";

function put(path: string, content = ""): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "pi-resources-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".git"), { recursive: true });
	return { cwd, agentDir, project: join(cwd, CONFIG_DIR_NAME), pkg: join(root, "pkg") };
}

test("exact skill overrides match the directory but not its basename; deltas use last match in first-match order", () => {
	const root = tmpdir();
	const a = join(root, "skills/a/SKILL.md");
	const b = join(root, "skills/b/SKILL.md");
	const other = join(root, "other/a/SKILL.md");
	const paths = [a, b, other];
	assert.deepEqual([...applyPatterns(paths, ["!a", "+a", "+./skills/a"], root)], [b, a]);
	assert.deepEqual([...applyPatterns(paths, ["-skills/a", "+skills/a"], root)], [b, other]);
	assert.deepEqual([...applyAutoloadDisabledPatterns(paths, ["!b", "!a", "+skills/b", "+skills/a"], root)], [
		[b, true],
		[a, true],
		[other, false],
	]);
});

test("manifest, filtered source and explicitly disabled resources have distinct directory fallbacks", async (t) => {
	const { cwd, agentDir, pkg } = fixture(t);
	put(join(pkg, "package.json"), '{"pi":{"extensions":[]}}');
	put(join(pkg, "extensions/example.js"));
	put(join(pkg, "prompts/example.md"));
	const settingsManager = SettingsManager.inMemory({ packages: [pkg] });
	const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
	const plain = await manager.resolve();
	assert.deepEqual(plain.extensions, []);
	assert.deepEqual(plain.prompts, []);
	settingsManager.setPackages([{ source: pkg }]);
	const filtered = await manager.resolve();
	assert.deepEqual(filtered.extensions, []);
	assert.equal(filtered.prompts[0]?.enabled, true);
	settingsManager.setPackages([{ source: pkg, extensions: [], prompts: [] }]);
	const disabled = await manager.resolve();
	assert.equal(disabled.extensions[0]?.enabled, false);
	assert.equal(disabled.prompts[0]?.enabled, false);
});

test("project deltas reuse the user installation, keeping unmatched entries and builtin precedence", async (t) => {
	const { cwd, agentDir, project, pkg } = fixture(t);
	put(join(pkg, "package.json"), '{"pi":{"extensions":["a.js","b.js","c.js"]}}');
	for (const file of ["a.js", "b.js", "c.js"]) put(join(pkg, file));
	put(join(agentDir, "settings.json"), JSON.stringify({ packages: ["../pkg"], extensions: ["!builtin:*"] }));
	put(
		join(project, "settings.json"),
		JSON.stringify({
			packages: [{ source: "../../pkg", autoload: false, extensions: ["-b.js", "+a.js"] }],
			extensions: ["-builtin:foo", "+builtin:foo"],
		}),
	);
	const manager = new DefaultPackageManager({
		cwd,
		agentDir,
		settingsManager: SettingsManager.create(cwd, agentDir),
		builtinExtensions: ["foo", "bar"],
	});
	const { extensions } = await manager.resolve();
	assert.deepEqual(extensions.map((entry) => [basename(entry.path), entry.enabled, entry.metadata.scope]), [
		["b.js", false, "project"],
		["a.js", true, "project"],
		["c.js", true, "user"],
		["builtin:foo", true, "project"],
		["builtin:bar", false, "user"],
	]);
});

test("trust bootstrap excludes project resources and prompt-only packages; final pass sees callback edits", async (t) => {
	const { cwd, agentDir, project, pkg } = fixture(t);
	const original = join(agentDir, "extensions/original.js");
	const added = join(agentDir, "extensions/added.js");
	const local = join(project, "extensions/local.js");
	const source = "export default function() {}";
	for (const path of [original, local]) put(path, source);
	put(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkg] }));
	put(join(pkg, "prompts/first.md"), "before");
	put(join(project, "settings.json"), '{"extensions":["-builtin:example"]}');
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const builtin = t.mock.fn(() => {});
	const inline = t.mock.fn(() => {});
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noContextFiles: true,
		noThemes: true,
		extensionFactories: [{ name: "example", builtin: true, factory: builtin }, inline],
	});
	await loader.reload({
		async resolveProjectTrust({ extensionsResult }) {
			assert.equal(settingsManager.isProjectTrusted(), false);
			assert.deepEqual(extensionsResult.errors, []);
			assert.deepEqual(extensionsResult.extensions.map((e) => e.path), [original, "<inline:1>"]);
			rmSync(original);
			put(added, source);
			put(join(pkg, "prompts/second.md"), "after");
			return true;
		},
	});
	assert.deepEqual(loader.getExtensions().errors, []);
	assert.deepEqual(loader.getExtensions().extensions.map((e) => e.path), [local, added, "<inline:1>"]);
	assert.equal(inline.mock.callCount(), 1);
	assert.equal(builtin.mock.callCount(), 0);
	assert.deepEqual(loader.getPrompts().prompts.map((p) => p.name).sort(), ["first", "second"]);
	await loader.reload({ resolveProjectTrust: async () => false });
	assert.deepEqual(loader.getExtensions().extensions.map((e) => e.path), [added, "builtin:example", "<inline:1>"]);
	assert.equal(builtin.mock.callCount(), 1);
});

test("pi and .agents share ignore precedence and declared skill boundaries but not loose markdown", (t) => {
	const { pkg } = fixture(t);
	const loose = join(pkg, "loose.md");
	const nested = join(pkg, "a/notes.md");
	const deep = join(pkg, "a/deep/SKILL.md");
	const broken = join(pkg, "broken/SKILL.md");
	put(join(pkg, ".gitignore"), "loose.md\nsecond.md\n");
	put(join(pkg, ".ignore"), "!loose.md\n!second.md\n");
	put(join(pkg, ".fdignore"), "second.md\n");
	put(join(pkg, "a/.gitignore"), "/SKILL.md\n");
	for (const path of [loose, nested, deep, join(pkg, "second.md"), join(pkg, "a/SKILL.md")]) {
		put(path, "---\ndescription: valid\n---");
	}
	put(broken, "---\ndescription: [\n---");
	for (const dir of ["a/deep/sub", "broken/sub", "node_modules", ".hidden"]) put(join(pkg, dir, "SKILL.md"));
	assert.deepEqual(collectAutoSkillEntries(pkg, "pi").sort(), [loose, deep, broken].sort());
	assert.deepEqual(collectAutoSkillEntries(pkg, "agents").sort(), [nested, deep, broken].sort());
	const result = loadSkillsFromDir({ dir: pkg, source: "npm:example" });
	assert.deepEqual(result.skills.map((s) => s.filePath).sort(), [loose, deep].sort());
	assert.ok(result.skills.every((s) => s.sourceInfo.source === "npm:example"));
	assert.deepEqual(result.diagnostics.map((d) => d.path), [broken]);
});

test("auto prompts and themes stay flat, packages recurse, extension entries keep manifest precedence", (t) => {
	const { pkg } = fixture(t);
	put(join(pkg, ".ignore"), "skip/\n");
	for (const [type, suffix, collect] of [
		["prompts", "md", collectAutoPromptEntries],
		["themes", "json", collectAutoThemeEntries],
	] as const) {
		const top = join(pkg, `top.${suffix}`);
		const nested = join(pkg, `nested/test.${suffix}`);
		for (const path of [top, nested, join(pkg, `skip/test.${suffix}`)]) put(path);
		assert.deepEqual(collect(pkg), [top]);
		assert.deepEqual(collectResourceFiles(pkg, type).sort(), [top, nested].sort());
	}
	put(join(pkg, "skip/index.ts"));
	put(join(pkg, "nested/index.ts"));
	put(join(pkg, "nested/main.js"));
	put(join(pkg, "nested/package.json"), '{"pi":{"extensions":["main.js"]}}');
	assert.deepEqual(collectResourceFiles(pkg, "extensions"), [join(pkg, "nested/main.js")]);
	put(join(pkg, "index.ts"));
	assert.deepEqual(collectResourceFiles(pkg, "extensions"), [join(pkg, "index.ts")]);
});

test("skill headers preserve BOM, CRLF, split delimiters, long headers and unterminated input", (t) => {
	const { cwd, agentDir, pkg } = fixture(t);
	const path = join(pkg, "SKILL.md");
	const header = "\uFEFF---\r\nname: example\r\ndescription: 你好\r\n#";
	for (const length of [128, 8188, 8190, 8191, 8192, 16384]) {
		put(path, header + "x".repeat(length - Buffer.byteLength(header)) + "\r\n---\r\n" + "body".repeat(4096));
		const direct = loadSkills({ cwd, agentDir, skillPaths: [path], includeDefaults: false });
		assert.deepEqual(direct, loadSkillsFromDir({ dir: pkg, source: "path" }));
		assert.deepEqual(direct.diagnostics, []);
		assert.equal(direct.skills[0]?.description, "你好");
	}
	put(path, header + "x".repeat(16384));
	const result = loadSkillsFromDir({ dir: pkg, source: "path" });
	assert.deepEqual(result.skills, []);
	assert.deepEqual(result.diagnostics.map((d) => d.message), ["description is required"]);
});

test("skill aliases are silent only for winners and validation warnings precede name collisions", (t) => {
	const { cwd, agentDir, pkg } = fixture(t);
	const first = join(pkg, "first.md");
	const alias = join(pkg, "alias.md");
	const loser = join(pkg, "same/SKILL.md");
	const retry = join(pkg, "retry.md");
	put(first, "---\nname: same\ndescription: first\n---");
	put(loser, "---\ndescription: second\n---");
	symlinkSync(first, alias);
	symlinkSync(loser, retry);
	const skillPaths = [first, alias, loser, retry, "missing.md"];
	const result = loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false });
	assert.deepEqual(result.skills.map((s) => s.filePath), [first, retry]);
	assert.deepEqual(result.diagnostics.map((d) => d.type), ["warning", "collision"]);
	assert.deepEqual(result.diagnostics[1].collision, {
		resourceType: "skill",
		name: "same",
		winnerPath: first,
		loserPath: loser,
	});
});

test("prompt previews preserve indentation and the 60-character boundary without changing content", (t) => {
	const { cwd, agentDir, pkg } = fixture(t);
	const lines = ["  hello  ", "x".repeat(60), "\t" + "y".repeat(60), " ".repeat(70) + "z"];
	const paths = lines.map((_, i) => join(pkg, `${i}.md`));
	for (const [i, line] of lines.entries()) put(paths[i], `\uFEFF\t\r\n\r\n${line}\r\nrest`);
	put(join(pkg, "hint.md"), "---\ndescription: explicit\nargument-hint: arg\n---\n body ");
	const promptPaths = [...paths, join(pkg, "hint.md"), "missing.md"];
	const { templates, diagnostics } = loadPromptTemplates({ cwd, agentDir, promptPaths, includeDefaults: false });
	assert.deepEqual(diagnostics, []);
	assert.deepEqual(templates.map((p) => p.description), [
		lines[0],
		lines[1],
		`\t${"y".repeat(59)}...`,
		`${" ".repeat(60)}...`,
		"explicit",
	]);
	assert.equal(templates[0].content, "\t\n\n  hello  \nrest");
	assert.equal(templates[4].argumentHint, "arg");
	assert.equal(templates[4].sourceInfo.baseDir, pkg);
});

test("skill real paths are refreshed after extension callbacks and on reload", async (t) => {
	const { cwd, agentDir, pkg } = fixture(t);
	const original = join(agentDir, "skills/original.md");
	const alias = join(agentDir, "skills/alias.md");
	const other = join(pkg, "other.md");
	put(original, "---\nname: original\ndescription: first\n---");
	put(other, "---\nname: other\ndescription: second\n---");
	symlinkSync(other, alias);
	let redirect = true;
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		noContextFiles: true,
		noThemes: true,
		extensionsOverride(result) {
			if (redirect) {
				rmSync(alias);
				symlinkSync(original, alias);
			}
			return result;
		},
	});
	await loader.reload();
	assert.deepEqual(loader.getSkills().skills.map((s) => s.name), ["original"]);
	assert.deepEqual(loader.getSkills().diagnostics, []);
	redirect = false;
	rmSync(alias);
	symlinkSync(other, alias);
	await loader.reload();
	assert.deepEqual(loader.getSkills().skills.map((s) => s.name).sort(), ["original", "other"]);
});

test("extension sources respect registration order and path boundaries and reset on reload", async (t) => {
	const { cwd, agentDir } = fixture(t);
	const dir = join(agentDir, "prompts");
	const file = join(dir, "item.md");
	const sibling = join(`${dir}-more`, "extra.md");
	put(file, "item");
	put(sibling, "extra");
	const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.inMemory() });
	const entry = (path: string, source: string) => ({
		path,
		metadata: { source, scope: "user", origin: "package" } as const,
	});
	for (const order of [[dir, file], [file, dir]]) {
		await loader.reload();
		assert.equal(loader.getPrompts().prompts.find((p) => p.filePath === file)?.sourceInfo.source, "auto");
		loader.extendResources({
			promptPaths: [entry(order[0], "first"), entry(order[1], "second"), entry(sibling, "other")],
		});
		const prompts = loader.getPrompts().prompts;
		assert.equal(prompts.find((p) => p.filePath === file)?.sourceInfo.source, "first");
		assert.equal(prompts.find((p) => p.filePath === sibling)?.sourceInfo.source, "other");
	}
});
