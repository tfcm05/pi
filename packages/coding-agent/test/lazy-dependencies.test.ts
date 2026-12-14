import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { DefaultPackageManager } from "../src/packages/package-manager.ts";
import { SettingsManager } from "../src/settings/settings-manager.ts";
import { generateDiffString, generateEditDiff, generateUnifiedPatch } from "../src/tools/files/edit-diff.ts";
import { renderDiff } from "../src/ui-kit/diff.ts";
import { CodeHighlighter, highlightCode } from "../src/ui-kit/theme/theme-highlight.ts";
import { getMarkdownTheme, initTheme, setTheme, theme } from "../src/ui-kit/theme/theme.ts";
import { parseGitUrl } from "../src/utils/git.ts";
import { loadSyntaxHighlight } from "../src/utils/lazy.ts";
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
