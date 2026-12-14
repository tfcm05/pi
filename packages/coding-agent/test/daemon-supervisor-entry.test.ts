import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

test("the bundled CLI loads extensions and optional packages without require(ESM)", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-bundle-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const extension = join(cwd, "example.ts");
	writeFileSync(extension, `import { generateUnifiedPatch, parseFrontmatter } from "pi-coding-agent";
		export default function example(pi) {
			const { frontmatter } = parseFrontmatter("---\\nflag: bundle-probe\\n---\\n");
			const patch = generateUnifiedPatch("file", "before\\n", "after\\n");
			if (patch.includes("+after")) pi.registerFlag(frontmatter.flag, { type: "boolean" });
		}`);
	const args = ["--no-experimental-require-module", join(bundleDir, "cli.js"), "--help", "-e", extension];
	const result = spawnSync(process.execPath, args, {
		cwd,
		env: { PATH: process.env.PATH, HOME: cwd, PI_OFFLINE: "1", NO_COLOR: "1" },
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /--bundle-probe/, result.stderr);
});
