import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as runtimeTui from "pi-tui/dist/runtime.js";
import type { ExtensionCommandContext } from "../src/core/extensions/contract/types.ts";
import { createExtensionRuntime, loadExtensionFromFactory, loadExtensionsCached } from "../src/core/extensions/host/loader.ts";
import { setExtensionHostProvider } from "../src/core/extensions/host/registrations.ts";
import extensionsManager from "../src/extensions/extmgr/index.ts";
import { ModelConfig } from "../src/models/catalog/model-config.ts";
import { DefaultPackageManager } from "../src/packages/package-manager.ts";
import { applyPatterns } from "../src/packages/resource-discovery.ts";
import { DefaultResourceLoader } from "../src/resources/resource-loader.ts";
import { SettingsManager } from "../src/settings/settings-manager.ts";
import { generateDiffString, generateEditDiff, generateUnifiedPatch } from "../src/tools/files/edit-diff.ts";
import { renderDiff } from "../src/ui-kit/diff.ts";
import { CodeHighlighter, highlightCode } from "../src/ui-kit/theme/theme-highlight.ts";
import { configureCliTheme, themeRuntime } from "../src/ui-kit/theme/theme-runtime.ts";
import { getMarkdownTheme, initTheme, setTheme, Theme, theme } from "../src/ui-kit/theme/theme.ts";
import { createEventBus } from "../src/utils/event-bus.ts";
import { parseGitUrl } from "../src/utils/git.ts";
import { loadSyntaxHighlight } from "../src/utils/lazy.ts";
import { ENV_AGENT_DIR, getExtensionHostPath, getThemesDir, LEGACY_PACKAGE_SCOPES } from "../src/utils/storage/config.ts";
import { parseFrontmatter } from "../src/utils/storage/frontmatter.ts";

const require = createRequire(import.meta.url);

test("plain resources and unversioned packages leave optional work off the startup path", () => {
	const cwd = process.cwd();
	const packages = new DefaultPackageManager({ cwd, agentDir: cwd, settingsManager: SettingsManager.inMemory() });
	packages.getInstalledPath("npm:@example/plugin", "project");
	assert.equal(parseGitUrl("./local"), null);
	assert.deepEqual(parseFrontmatter("\uFEFFplain\r\ntext"), { frontmatter: {}, body: "plain\ntext" });
	initTheme("dark");
	assert.deepEqual(new CodeHighlighter().highlight("plain", undefined), [theme.fg("mdCodeBlock", "plain")]);
	assert.deepEqual(getMarkdownTheme().highlightCode?.("plain"), [theme.fg("mdCodeBlock", "plain")]);
	const path = join(cwd, "example.ts");
	assert.equal(applyPatterns([path], ["-example.ts"], cwd).size, 0);
	for (const id of ["diff", "hosted-git-info", "ignore", "minimatch", "semver", "yaml", "highlight.js/lib/core.js"]) {
		assert.equal(require.cache[require.resolve(id)], undefined, id);
	}
	assert.ok(applyPatterns([path], ["*.ts"], cwd).has(path));
	assert.ok(require.cache[require.resolve("minimatch")]);
	packages.getInstalledPath("npm:@example/plugin@^1.2", "project");
	assert.ok(require.cache[require.resolve("semver")]);
	assert.equal(parseGitUrl("git:github.com/owner/plugin@v1.2.3")?.ref, "v1.2.3");
	assert.deepEqual(parseFrontmatter("---\ntags: [one, two]\n---\nbody"), {
		frontmatter: { tags: ["one", "two"] },
		body: "body",
	});
	assert.throws(() => parseFrontmatter("---\nbroken: [\n---\nbody"));
});

test("built-in themes leave validation cold; resource files use the CLI validator and Theme class", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-theme-start-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const schema = require.resolve("../src/ui-kit/theme/theme-schema.ts");
	await configureCliTheme();
	initTheme("dark");
	assert.equal(themeRuntime().Theme, Theme);
	assert.equal(require.cache[schema], undefined);

	const invalid = join(root, "invalid.json");
	writeFileSync(invalid, JSON.stringify({ name: "invalid", colors: {} }));
	const loader = new DefaultResourceLoader({
		cwd: root,
		agentDir: root,
		settingsManager: SettingsManager.inMemory(),
		additionalThemePaths: [join(getThemesDir(), "dark.json"), invalid],
	});
	await loader.reload();
	const { themes, diagnostics } = loader.getThemes();
	assert.ok(require.cache[schema]);
	assert.equal(themes.length, 1);
	assert.ok(themes[0] instanceof Theme);
	assert.equal(diagnostics.length, 1);
	assert.match(diagnostics[0].message, /Missing required color tokens/);
});

test("models.json reuses validation, not file contents, and only allows partial costs in overrides", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-model-start-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "models.json");
	assert.deepEqual((await ModelConfig.load(path)).getProviderIds(), []);
	const provider = {
		models: [{ id: "demo", input: ["image"] }],
		modelOverrides: { demo: { cost: { input: 1 } } },
		extra: true,
	};
	writeFileSync(path, JSON.stringify({ providers: { test: provider } }));
	const valid = await ModelConfig.load(path);
	assert.equal(valid.getError(), undefined);
	const input: ("text" | "image")[] | undefined = valid.getProvider("test")?.models?.[0].input;
	assert.deepEqual(input, ["image"]);
	assert.ok(Object.isFrozen(valid.getProvider("test")));
	assert.ok(Object.isFrozen(input));

	const models = [{ id: "demo", cost: { input: 1 } }];
	writeFileSync(path, JSON.stringify({ providers: { test: { models } } }));
	const invalid = await ModelConfig.load(path);
	assert.match(invalid.getError() ?? "", /providers\.test\.models\.0\.cost\.output/);
	assert.deepEqual(valid.getProvider("test"), provider);
});

test("first edit produces the same display and patch as a whole-file diff", () => {
	initTheme("dark");
	const before = "head\nold value\n";
	const after = "head\nnew value\n";
	const edit = generateEditDiff("file", before, after, [{ matchIndex: 5, matchLength: 3, newText: "new" }]);
	assert.equal(edit.firstChangedLine, 2);
	assert.equal(edit.diff, generateDiffString(before, after).diff);
	assert.equal(edit.patch, generateUnifiedPatch("file", before, after));
	assert.match(edit.patch, /-old value\n\+new value/);
	assert.match(renderDiff(edit.diff), /new/);
});

test("Markdown and tools share complete grammars on first use without a deferred repaint", () => {
	initTheme("dark");
	const markdown = getMarkdownTheme();
	const code = "const answer = 42;";
	assert.deepEqual(markdown.highlightCode?.(code, "js"), highlightCode(code, "javascript"));
	assert.ok(highlightCode(code, "js")[0].includes(theme.fg("syntaxKeyword", "const")));
	const renderer = new CodeHighlighter();
	const sql = "SELECT 1";
	const plain = [theme.fg("mdCodeBlock", sql)];
	assert.deepEqual(highlightCode(sql, "unknown-language"), plain);
	const highlighted = renderer.highlight(sql, "sql");
	assert.notDeepEqual(highlighted, plain);
	assert.deepEqual(markdown.highlightCode?.(sql, "sql"), highlighted);
	assert.deepEqual(highlightCode(code, "JS"), highlightCode(code, "javascript"));
	assert.equal(renderer.highlight(sql, "sql"), highlighted);
	assert.equal(setTheme("light").success, true);
	assert.notEqual(renderer.highlight(sql, "sql"), highlighted);
	assert.deepEqual(markdown.highlightCode?.(sql, "sql"), renderer.highlight(sql, "sql"));
});

test("bundled grammars match the complete registry for embedded languages and conflicting aliases", () => {
	const reference = loadSyntaxHighlight();
	const bundled = require("../dist/bundle/syntax-highlight.js") as typeof reference;
	const styles = {
		keyword: (text: string) => `[${text}]`,
		name: (text: string) => `{${text}}`,
		string: (text: string) => `(${text})`,
	};
	const extra = require.resolve("../dist/bundle/highlight-extra.cjs");
	assert.equal(bundled.highlight("", "../highlight-extra", styles), undefined);
	for (const name of ["TS", "html", "yaml", "sql", "python"]) {
		const code = 'const msg = "text";';
		assert.equal(bundled.highlight(code, name, styles), reference.highlight(code, name, styles));
	}
	assert.equal(require.cache[extra], undefined);
	for (const [name, code] of [
		["TS", "const node = html`<p>text</p>`;"],
		["html", '<script>const msg = "text";</script>'],
		["hbs", "<p>{{title}}</p>"],
		["c-like", "int a;"],
		["h", "int a;"],
		["C++", "class A {};"],
		["ml", "val x = 1;"],
		["ocaml", "let x = 2"],
		["ml", "val x = 1;"],
		["https", "HTTP/1.1 200 OK\n\n<script>const n = 1;</script>"],
		["../index", "not a language"],
	]) {
		assert.equal(bundled.highlight(code, name, styles), reference.highlight(code, name, styles), name);
	}
	assert.ok(require.cache[extra]);
});

test("syntax colors preserve nested scopes, literal entities and line boundaries", () => {
	const { highlight } = loadSyntaxHighlight();
	const styles = {
		keyword: (text: string) => `[${text}]`,
		string: (text: string) => `{${text}}`,
		comment: (text: string) => `!${text}!`,
		default: (text: string) => `(${text})`,
	};
	assert.equal(
		highlight('/*start\n\n<&>*/\nconst s = "&lt;";', "js", styles),
		'!/*start!\n\n!<&>*/!\n[const]( s = ){"&lt;"}(;)',
	);
	assert.equal(highlight("const s = `x${a} y`;", "ts", styles), "[const]( s = ){`x}{${a}}{ y`}(;)");
	const literal = "<span>&amp;lt; &#62; &bogus; &quot; '\n\n</span>";
	assert.equal(highlight(literal, "xml", {}), literal);
});

test("extension manager completes without the UI and refreshes sources on session replacement", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-extmgr-start-"));
	const saved = process.env[ENV_AGENT_DIR];
	t.after(() => {
		if (saved === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = saved;
		rmSync(root, { recursive: true, force: true });
	});
	process.env[ENV_AGENT_DIR] = join(root, "agent");
	mkdirSync(join(root, ".pi"));
	const extension = await loadExtensionFromFactory(extensionsManager, root, createEventBus(), createExtensionRuntime());
	const command = extension.commands.get("extensions");
	const start = extension.handlers.get("session_start")?.[0];
	const stop = extension.handlers.get("session_shutdown")?.[0];
	assert.ok(command?.getArgumentCompletions && start && stop);
	const ctx = { cwd: root, hasUI: false, mode: "print", isProjectTrusted: () => true } as ExtensionCommandContext;
	await start({ type: "session_start", reason: "startup" }, ctx);
	const complete = command.getArgumentCompletions;
	assert.equal((await complete("unin"))?.[0].value, "uninstall");
	assert.equal((await complete("trash purge "))?.[0].value, "all");
	writeFileSync(join(root, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:demo"] }));
	assert.deepEqual(await complete("uninstall "), [{ value: "npm:demo", label: "npm:demo" }]);
	await stop({ type: "session_shutdown", reason: "new" }, ctx);
	assert.equal(await complete("remove "), null);
	await start({ type: "session_start", reason: "new" }, { ...ctx, isProjectTrusted: () => false });
	assert.equal(await complete("remove "), null);
	const registry = require.resolve("../src/extensions/extmgr/commands/registry.ts");
	assert.equal(require.cache[registry], undefined);
	const output = t.mock.method(console, "log", () => {});
	await command.handler("install", ctx);
	assert.match(String(output.mock.calls[0]?.arguments[0]), /Usage: \/extensions install/);
	assert.ok(require.cache[registry]);
	await command.handler("trash list", ctx);
	assert.equal(output.mock.calls.at(-1)?.arguments[0], "No trash found.");
	const shortcut = [...extension.shortcuts.values()][0];
	assert.ok(shortcut);
	await shortcut.handler(ctx);
	assert.match(String(output.mock.calls.at(-1)?.arguments[0]), /local extensions/i);
	assert.equal(require.cache[require.resolve("../src/shared/settings/settings-schema.ts")], undefined);
});

test("extension imports evaluate the TUI, host and validators independently and share their bindings", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-lazy-host-"));
	const saved = process.env[ENV_AGENT_DIR];
	const loaded = new Set<string>();
	const hooks = registerHooks({
		load(url, context, next) {
			if (url.startsWith("file:")) loaded.add(url);
			return next(url, context);
		},
	});
	t.after(() => {
		hooks.deregister();
		if (saved === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = saved;
		rmSync(root, { recursive: true, force: true });
	});
	process.env[ENV_AGENT_DIR] = join(root, "agent");
	const hostFile = getExtensionHostPath();
	assert.ok(hostFile);
	setExtensionHostProvider(hostFile);
	const entry = join(root, "extension.ts");
	writeFileSync(entry, `import type { ExtensionAPI } from "pi-coding-agent";
		import type { Text } from "pi-tui";
		import type { Type } from "typebox";
		export default (pi: ExtensionAPI) => {
			pi.on("session_start", name => import(name));
		};`);
	const result = await loadExtensionsCached([entry], root);
	assert.deepEqual(result.errors, []);
	const load = result.extensions[0].handlers.get("session_start")?.[0] as
		| ((name: string) => Promise<Record<string, unknown>>)
		| undefined;
	assert.ok(load);
	const hostUrl = new URL("../src/api/extension-entry.ts", import.meta.url).href;
	const compileUrl = import.meta.resolve("typebox/compile");
	const valueUrl = import.meta.resolve("typebox/value");
	assert.ok(!loaded.has(hostUrl) && !loaded.has(compileUrl) && !loaded.has(valueUrl));
	const tuiUrl = import.meta.resolve("pi-tui");
	assert.ok(!loaded.has(tuiUrl));
	const typeboxUrl = new URL("../src/core/extensions/host/typebox-api.ts", import.meta.url).href;
	assert.ok(!loaded.has(typeboxUrl));
	const typebox = await load("typebox");
	assert.ok(loaded.has(typeboxUrl));
	assert.equal(typeof typebox.Type, "object");
	assert.equal(typebox.Type, typebox.default);
	assert.equal(typebox.Type, (await load("@sinclair/typebox")).Type);
	assert.equal(typebox.Type, (await load("pi-ai")).Type);
	assert.equal(typebox.Type, (await load("pi-ai/compat")).Type);
	const tui = await load("pi-tui");
	assert.ok(loaded.has(tuiUrl));
	assert.equal(typeof tui.Editor, "function");
	assert.equal(typeof tui.Markdown, "function");
	for (const [name, binding] of Object.entries(runtimeTui)) assert.equal(tui[name], binding, name);
	assert.equal((await load(`${LEGACY_PACKAGE_SCOPES[0]}pi-tui`)).Text, runtimeTui.Text);
	assert.ok(!loaded.has(hostUrl) && !loaded.has(compileUrl) && !loaded.has(valueUrl));

	const api = await load(`${LEGACY_PACKAGE_SCOPES[0]}pi-coding-agent/compat`);
	assert.ok(loaded.has(hostUrl));
	assert.ok(!loaded.has(compileUrl) && !loaded.has(valueUrl));
	const host = require(hostFile) as Record<string, unknown>;
	const rootApi = await load("pi-coding-agent");
	// jiti wraps each import in a fresh interop proxy. The exported bindings must still be identical.
	if (process.env.PI_EXTENSION_CACHE !== "0") assert.equal(rootApi, api);
	for (const namespace of [rootApi, api]) {
		assert.deepEqual(Object.keys(namespace).sort(), Object.keys(host).sort());
		for (const [name, value] of Object.entries(host)) assert.equal(namespace[name], value, name);
	}
	assert.equal(api.createExtensionRuntime, createExtensionRuntime);
	assert.equal(api.SettingsManager, SettingsManager);

	const compile = await load("typebox/compile");
	const value = await load("@sinclair/typebox/value");
	assert.ok(loaded.has(compileUrl) && loaded.has(valueUrl));
	assert.equal(compile.default, compile.Compile);
	assert.equal(compile.Compile, (await load("@sinclair/typebox/compile")).Compile);
	assert.equal(value.default, value.Value);
	assert.equal(value.Check, (await load("typebox/value")).Check);
});
