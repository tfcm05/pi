#!/usr/bin/env node
/**
 * print / rpc / rpc-entry must not reach modes/interactive/**, nor the theme implementation.
 * Only static value imports count: `import type` is erased and a dynamic `import()` is a
 * deferrable boundary.
 *
 * Run: node packages/coding-agent/scripts/check-cold-path-imports.mjs
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildGraphs, collectSources } from "./lib/import-graph.mjs";

const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const ENTRIES = ["modes/print-mode.ts", "modes/rpc/rpc-mode.ts", "rpc-entry.ts"];

/** Modules that must never appear on a cold path, with why. */
const FORBIDDEN = [
	{ what: "modes/interactive", test: (f) => f === "modes/interactive" || f.startsWith("modes/interactive/") },
	{ what: "the theme implementation", test: (f) => f === "ui-kit/theme/theme.ts" || f === "ui-kit/theme/system-theme.ts" },
];

const files = collectSources(srcRoot);
const { staticRuntime } = buildGraphs(srcRoot, files);
const rel = (f) => path.relative(srcRoot, f).split(path.sep).join("/");

/** Every module statically reachable from `entryFile` over runtime edges. */
function reachable(entryFile) {
	const seen = new Set();
	const queue = [entryFile];
	while (queue.length) {
		const f = queue.pop();
		if (seen.has(f)) continue;
		seen.add(f);
		for (const t of staticRuntime.get(f) ?? []) if (!seen.has(t)) queue.push(t);
	}
	return [...seen].map(rel);
}

let failed = false;
for (const entry of ENTRIES) {
	const reached = reachable(path.join(srcRoot, entry));
	const found = FORBIDDEN.map((rule) => ({ what: rule.what, files: reached.filter(rule.test) })).filter(
		(r) => r.files.length,
	);
	if (found.length) {
		failed = true;
		for (const r of found) console.error(`FAIL ${entry}: loads ${r.what}:\n  ${r.files.join("\n  ")}`);
	} else {
		console.log(`OK ${entry}: ${reached.length} modules, cold`);
	}
}

process.exit(failed ? 1 : 0);
