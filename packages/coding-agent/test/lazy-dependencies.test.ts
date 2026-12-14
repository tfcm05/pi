import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionCommandContext } from "../src/core/extensions/contract/types.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/host/loader.ts";
import extensionsManager from "../src/extensions/extmgr/index.ts";
import { DefaultPackageManager } from "../src/packages/package-manager.ts";
import { SettingsManager } from "../src/settings/settings-manager.ts";
import { generateDiffString, generateEditDiff, generateUnifiedPatch } from "../src/tools/files/edit-diff.ts";
import { renderDiff } from "../src/ui-kit/diff.ts";
import { CodeHighlighter, highlightCode } from "../src/ui-kit/theme/theme-highlight.ts";
import { getMarkdownTheme, initTheme, setTheme, theme } from "../src/ui-kit/theme/theme.ts";
import { createEventBus } from "../src/utils/event-bus.ts";
import { parseGitUrl } from "../src/utils/git.ts";
import { loadSyntaxHighlight } from "../src/utils/lazy.ts";
import { ENV_AGENT_DIR } from "../src/utils/storage/config.ts";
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
	for (const id of ["diff", "hosted-git-info", "semver", "yaml", "highlight.js/lib/core.js"]) {
		assert.equal(require.cache[require.resolve(id)], undefined, id);
	}
	packages.getInstalledPath("npm:@example/plugin@^1.2", "project");
	assert.ok(require.cache[require.resolve("semver")]);
	assert.equal(parseGitUrl("git:github.com/owner/plugin@v1.2.3")?.ref, "v1.2.3");
	assert.deepEqual(parseFrontmatter("---\ntags: [one, two]\n---\nbody"), {
		frontmatter: { tags: ["one", "two"] },
		body: "body",
	});
	assert.throws(() => parseFrontmatter("---\nbroken: [\n---\nbody"));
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

test("Markdown and tools share the same initial and deferred grammars", async () => {
	initTheme("dark");
	const markdown = getMarkdownTheme();
	const code = "const answer = 42;";
	assert.deepEqual(markdown.highlightCode?.(code, "js"), highlightCode(code, "javascript"));
	assert.ok(highlightCode(code, "js")[0].includes(theme.fg("syntaxKeyword", "const")));
	const renderer = new CodeHighlighter();
	const sql = "SELECT 1";
	const plain = renderer.highlight(sql, "sql");
	assert.deepEqual(plain, [theme.fg("mdCodeBlock", sql)]);
	assert.equal(renderer.highlight(sql, "sql"), plain);
	const syntax = loadSyntaxHighlight();
	const initial = syntax.getHighlightLanguageCount();
	await syntax.loadAllHighlightLanguages();
	assert.ok(syntax.getHighlightLanguageCount() > initial);
	const highlighted = renderer.highlight(sql, "sql");
	assert.notDeepEqual(highlighted, plain);
	assert.deepEqual(markdown.highlightCode?.(sql, "sql"), highlighted);
	assert.equal(setTheme("light").success, true);
	assert.notEqual(renderer.highlight(sql, "sql"), highlighted);
	assert.deepEqual(markdown.highlightCode?.(sql, "sql"), renderer.highlight(sql, "sql"));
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
});
