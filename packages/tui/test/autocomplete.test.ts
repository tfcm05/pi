import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CombinedAutocompleteProvider, SelectList } from "../src/index.ts";

function suggest(provider: CombinedAutocompleteProvider, text: string, force = false, signal = new AbortController().signal) {
	return provider.getSuggestions([text], 0, text.length, { signal, force });
}

test("slash commands rank bare names before skill-only matches and return fresh items", async () => {
	const skill = { name: "skill:alpha", argumentHint: "[topic]", description: "Explain" };
	const commands = [skill, { name: "skill:scan" }, { value: "scan", label: "other" }];
	const provider = new CombinedAutocompleteProvider(commands, ".");
	const result = await suggest(provider, "  /s");
	assert.equal(result?.prefix, "/s");
	assert.deepEqual(result.items, [
		{ value: "skill:scan", label: "skill:scan" },
		{ value: "scan", label: "scan" },
		{ value: "skill:alpha", label: "skill:alpha", description: "[topic] — Explain" },
	]);
	result.items[2].label = "edited";
	skill.name = "skill:beta";
	commands.push({ name: "beta" });
	assert.deepEqual((await suggest(provider, "/beta"))?.items.map((item) => item.label), ["skill:beta", "beta"]);
});

test("command arguments use the first matching handler once and honour cancellation", async () => {
	const controller = new AbortController();
	const calls: string[] = [];
	const provider = new CombinedAutocompleteProvider([
		{
			name: "run",
			getArgumentCompletions(prefix) {
				calls.push(prefix);
				return [{ value: "ok", label: "ok" }];
			},
		},
		{ name: "run", getArgumentCompletions: () => assert.fail("duplicate command") },
	], ".");
	const pending = suggest(provider, " /run x y", false, controller.signal);
	controller.abort();
	assert.equal(await pending, null);
	assert.equal(await suggest(provider, "/run z", false, controller.signal), null);
	assert.equal(await suggest(provider, "/run @foo"), null);
	assert.equal((await suggest(provider, "/run a@b"))?.prefix, "a@b");
	assert.deepEqual(calls, ["x y", "a@b"]);
});

test("path completion keeps display prefixes, quotes and cursor positions and sees new files", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tab-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "My Docs"));
	writeFileSync(join(dir, "my.txt"), "");
	const provider = new CombinedAutocompleteProvider([], dir);
	const result = await suggest(provider, "查看，(./my");
	assert.equal(result?.prefix, "./my");
	assert.deepEqual(result.items, [
		{ value: '"./My Docs/"', label: "My Docs/" },
		{ value: "./my.txt", label: "my.txt" },
	]);
	const { lines, cursorCol } = provider.applyCompletion(['"./my" end'], 0, 5, result.items[0], '"./my');
	assert.deepEqual(lines, ['"./My Docs/" end']);
	assert.equal(cursorCol, '"./My Docs/'.length);
	assert.equal(await suggest(provider, '"./My Docs/'), null);
	writeFileSync(join(dir, "My Docs", "说明.md"), "");
	assert.equal((await suggest(provider, '"./My Docs/说'))?.items[0].value, '"./My Docs/说明.md"');
	if (process.platform !== "win32") {
		symlinkSync("target", join(dir, "link"));
		assert.equal((await suggest(provider, "link", true))?.items[0].value, "link");
		mkdirSync(join(dir, "target"));
		assert.equal((await suggest(provider, "link", true))?.items[0].value, "link/");
	}
});

test("fd only repeats a capped or failed search and keeps direct matches", { skip: process.platform === "win32" }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-fd-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fd = join(dir, "fd");
	writeFileSync(fd, `#!/bin/sh
printf '%s\\n' "$*" >> "$2/log"
case " $* " in
  *' --max-depth 1 '*) printf 'entry/\\nentry.txt\\nfailed.txt\\n' ;;
  *' -- entry '*) i=0; while [ "$i" -lt 100 ]; do printf 'deep/entry-%s\\n' "$i"; i=$((i+1)); done ;;
  *' -- failed '*) exit 1 ;;
  *) printf '.git/short\\nsub/short.txt\\nshort.txt\\nshort.txt\\n' ;;
esac
`, { mode: 0o755 });
	const provider = new CombinedAutocompleteProvider([], dir, fd);
	const calls = () => readFileSync(join(dir, "log"), "utf8").trim().split("\n").length;
	const complete = await suggest(provider, "@short");
	assert.deepEqual(complete?.items.map((item) => item.value), ["@short.txt", "@sub/short.txt"]);
	assert.equal(calls(), 1);
	const capped = await suggest(provider, "@entry");
	assert.equal(capped?.items.length, 20);
	assert.deepEqual(capped.items.slice(0, 2).map((item) => item.value), ["@entry/", "@entry.txt"]);
	assert.equal(calls(), 3);
	assert.equal((await suggest(provider, "@failed"))?.items[0].value, "@failed.txt");
	assert.equal(calls(), 5);
});

test("select list sizing stops at the cap but still adapts to mutable labels", () => {
	const plain = (text: string) => text;
	const first = { value: "a", label: "abcdef", description: "note" };
	const second = { value: "b", label: "abc" };
	const list = new SelectList([first, second], 1, {
		selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain,
	}, { minPrimaryColumnWidth: 2, maxPrimaryColumnWidth: 8 });
	assert.equal(list.render(60)[0], "→ abcdef  note");
	first.label = "a";
	assert.equal(list.render(60)[0], "→ a    note");
	second.label = "中文";
	assert.equal(list.render(60)[0], "→ a     note");
});
