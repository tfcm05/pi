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

/**
 * Module-count ratchet per entry (PLAN §3.5: cold path 只许降不许升). Shrinking
 * is always free; growing a path requires a deliberate budget edit in the same
 * commit that adds the module, so growth is reviewed instead of silent.
 */
const BUDGETS = new Map([
	["modes/print-mode.ts", 8],
	["modes/rpc/rpc-mode.ts", 9],
	["rpc-entry.ts", 144],
]);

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
	}
	const budget = BUDGETS.get(entry);
	if (budget !== undefined && reached.length > budget) {
		failed = true;
		console.error(
			`FAIL ${entry}: ${reached.length} modules exceeds budget ${budget} — shrinking is free; growing needs a deliberate BUDGETS ratchet edit`,
		);
	} else if (!found.length) {
		console.log(`OK ${entry}: ${reached.length} modules (budget ${budget ?? "—"}), cold`);
	}
}

process.exit(failed ? 1 : 0);
