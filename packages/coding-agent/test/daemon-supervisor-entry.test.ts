import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
	assert.doesNotMatch(readFileSync(launcher, "utf8"), /cli-supervisor/);
	assert.match(readFileSync(launcher, "utf8"), /cli-runtime\.js/);

	const entry = readFileSync(join(srcRoot, "cli.ts"), "utf8");
	assert.doesNotMatch(entry, /cli-supervisor/);
	assert.match(entry, /PI_DAEMON_WORKER/);
});
