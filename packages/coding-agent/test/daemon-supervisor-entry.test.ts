import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
// @ts-expect-error untyped shared import-graph helper
import { buildGraphs, collectSources } from "../scripts/lib/import-graph.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = dirname(here);
const srcRoot = join(pkgDir, "src");
const bundleDir = join(pkgDir, "dist", "bundle");

function reachableStatic(entryRel: string): string[] {
	const files = collectSources(srcRoot);
	const { staticRuntime } = buildGraphs(srcRoot, files);
	const rel = (file: string) => file.slice(srcRoot.length + 1).split(String.fromCharCode(92)).join("/");
	const entryFile = join(srcRoot, entryRel);
	const seen = new Set<string>();
	const queue = [entryFile];
	while (queue.length) {
		const current = queue.pop()!;
		if (seen.has(current)) continue;
		seen.add(current);
		for (const target of staticRuntime.get(current) ?? []) {
			if (!seen.has(target)) queue.push(target);
		}
	}
	return [...seen].map(rel).sort();
}

function runBundle(cwd: string, args: string[]) {
	const result = spawnSync(process.execPath, args, {
		cwd,
		env: { PATH: process.env.PATH, HOME: cwd, PI_OFFLINE: "1", NO_COLOR: "1" },
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	return result;
}

test("the daemon has no JavaScript supervisor: thin entry, C supervisor, single bundle", () => {
	const reached = reachableStatic("cli.ts");
	assert.deepEqual(reached, ["cli.ts", "utils/process/env.ts"], "cli.ts must stay a thin entry");

	const launcher = join(bundleDir, "cli.js");
	assert.equal(existsSync(launcher), true, "dist/bundle/cli.js is required for this check");
	assert.equal(existsSync(join(bundleDir, "cli-supervisor.js")), false, "the JS supervisor entry must not be emitted");
	assert.equal(existsSync(join(pkgDir, "src", "cli-supervisor.ts")), false, "src/cli-supervisor.ts must be removed");
	const entry = readFileSync(launcher, "utf8");
	assert.doesNotMatch(entry, /cli-supervisor/);
	assert.match(entry, /PI_DAEMON_WORKER/);
	assert.match(entry, /enableCompileCache/);
});

test("the bundled extension entry can load a file extension without CLI setup", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-host-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const host = pathToFileURL(join(bundleDir, "extension-entry.js")).href;
	writeFileSync(join(cwd, "example.mjs"), `import { SessionManager } from "pi-coding-agent";
		export default pi => pi.on("session_start", () => SessionManager);`);
	const probe = join(cwd, "probe.mjs");
	writeFileSync(probe, `import assert from "node:assert/strict";
		import { discoverAndLoadExtensions, SessionManager } from ${JSON.stringify(host)};
		const result = await discoverAndLoadExtensions(["example.mjs"], process.cwd());
		assert.deepEqual(result.errors, []);
		assert.equal(result.extensions[0].handlers.get("session_start")[0](), SessionManager);`);
	runBundle(cwd, [probe]);
});

test("the bundled CLI loads extensions and optional packages without require(ESM)", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-bundle-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const extension = join(cwd, "example.ts");
	writeFileSync(extension, `import { mock } from "node:test";
		import {
			createReadTool, CustomEditor, generateUnifiedPatch, getMarkdownTheme, highlightCode, initTheme, parseFrontmatter,
			resolveModelScopeWithDiagnostics,
		} from "pi-coding-agent";
		import { Editor, Markdown, Marked, stripTerminalSequences } from "pi-tui";
		import { Type as AiType } from "pi-ai";
		import { Type as CompatType } from "pi-ai/compat";
		import Type, { Type as NamedType } from "typebox";
		import { Type as LegacyType } from "@sinclair/typebox";
		import { Compile } from "typebox/compile";
		export default async function example(pi) {
			if (!(CustomEditor.prototype instanceof Editor)) throw new Error("duplicate TUI");
			if ([AiType, CompatType, NamedType, LegacyType].some((binding) => binding !== Type)) {
				throw new Error("duplicate TypeBox");
			}
			const schema = createReadTool(process.cwd()).parameters;
			if (!Type.IsObject(schema) || !Type.IsOptional(schema.properties.limit)) throw new Error("lost schema metadata");
			const validator = Compile(schema);
			if (!validator.Check({ path: "file" }) || validator.Check({})) throw new Error("invalid tool schema");
			initTheme("dark");
			const query = "SELECT 42";
			if (highlightCode(query, "SQL")[0] === highlightCode(query)[0]) throw new Error("missing SQL grammar");
			const lexer = mock.method(Marked.prototype, "lexer");
			const doc = new Markdown("**重点。**接着", 0, 0, getMarkdownTheme(), undefined, { renderLatex: false });
			const [line] = doc.render(40);
			lexer.mock.restore();
			if (!(lexer.mock.calls[0]?.this instanceof Marked)) throw new Error("duplicate Marked");
			if (stripTerminalSequences(line).trim() !== "重点。接着") throw new Error("missing CJK rules");
			const model = { provider: "test", id: "demo" };
			const scope = await resolveModelScopeWithDiagnostics(["test/d*"], { getAvailable: async () => [model] });
			if (scope.scopedModels[0]?.model !== model) throw new Error("missing glob support");
			const { frontmatter } = parseFrontmatter("---\\nflag: bundle-probe\\n---\\n");
			const patch = generateUnifiedPatch("file", "before\\n", "after\\n");
			if (patch.includes("+after")) pi.registerFlag(frontmatter.flag, { type: "boolean" });
		}`);
	const args = ["--no-experimental-require-module", join(bundleDir, "cli.js"), "--help", "-e", extension];
	const result = runBundle(cwd, args);
	assert.match(result.stdout, /--bundle-probe/, result.stderr);
});
