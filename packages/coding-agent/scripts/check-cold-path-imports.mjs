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
 * Module-count ratchet per entry. Shrinking
 * is always free; growing a path requires a deliberate budget edit in the same
 * commit that adds the module, so growth is reviewed instead of silent.
 */
const BUDGETS = new Map([
	["modes/print-mode.ts", 8],
	["modes/rpc/rpc-mode.ts", 9],
	// 144 → 148 in the persistence de-triangle commit: session-store.ts + session-discovery.ts
	// were split out of session-projection.ts, and session-paths.ts + session-context-entries.ts
	// were extracted as the acyclic leaves that break the store↔projection↔discovery cycle.
	// 148 → 149: utils/env.ts holds `isTruthyEnvFlag`, which four modules had reimplemented.
	// It cannot live in config.ts — perf-probe.ts is a zero-dependency leaf that tests import
	// directly — so one shared module replaces four copies and costs one path slot.
	// 149 → 150: shared/pi-ai-schemas.ts retypes pi-schema JSON as TypeBox schemas. settings-schema.ts
	// and model-config.ts were already on this path; Static needs the wrapper in this package.
	["rpc-entry.ts", 150],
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
