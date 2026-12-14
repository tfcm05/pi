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
const ENTRIES = ["modes/print-mode.ts", "modes/rpc/rpc-mode.ts", "rpc-entry.ts", "cli.ts"];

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
	// 150 → 151: utils/storage/ignore-rules.ts holds the .gitignore parsing that the package scanner
	// and the skill scanner each carried a byte-identical copy of. It is a new module rather than a
	// member of paths.ts because it imports the `ignore` package; the two walkers are already here.
	// 151 → 152: tui/components/input/text-layout.ts holds the editor's grapheme segmentation and word
	// wrapping, split out of the 2500-line editor.ts. The editor is already on this path, so the split
	// costs one more module here.
	// 152 → 153: utils/storage/dir.ts holds `readDirEntries` — one level of readdir plus symlink
	// resolution, which the skill, template, theme, extension and package scanners each carried their
	// own copy of (a broken symlink became "continue" in five slightly different spellings). It is not
	// in ignore-rules.ts because that module's job is gitignore parsing, not directory IO.
	// 153 → 168: session/compaction/brief/ holds the deterministic summary compiler. It replaces
	// the model-call path (which pulled pi-ai's completion stack) with pure functions that have no
	// side effects and no external dependencies; compaction is reachable from AgentSession, so the
	// compiler is on this path by construction.
	// 168 → 170: tools/recall.ts + tools/recall-entries.ts read back the entries that compiler's
	// summary refers to, so they register with every session; without them a summary points at
	// entries nothing can read.
	// 170 → 175: recall grew to the shape of pi-vcc's tool, one concern per module: recall-request.ts
	// decides what a call means, recall-search.ts ranks and aggregates, recall-drill.ts reads a file
	// back from an entry, recall-format.ts words the output, recall-run.ts pages and applies scope.
	// 175 → 176: extract/commands.ts reads the bash invocations behind the brief's [Tracked Commands]
	// section, the one vcc setting that had no implementation behind it.
	// 176 → 177: session/agent/turn-governor.ts holds the continue/end and threshold-compact
	// decisions AgentSession already made in finishTurn, prepareNextTurn, and prepareRequest.
	// Overflow and tool-execution decisions were later folded into this same module;
	// the extract stayed one module.
	// AgentSession is already on this path, so the extract costs one module.
	// 177 → 176: models.json uses pi-ai's schemas directly; the shared TypeBox adapter is gone.
	["rpc-entry.ts", 176],
	["cli.ts", 2],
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
	const rules = [...FORBIDDEN];
	if (entry === "cli.ts") {
		rules.push(
			{ what: "CLI main", test: (f) => f === "main.ts" },
			{ what: "CLI setup", test: (f) => f === "cli/commands/setup.ts" || f.startsWith("cli/commands/") },
			{ what: "extension host", test: (f) => f.startsWith("core/") || f.startsWith("api/") },
			{ what: "modes", test: (f) => f === "modes" || f.startsWith("modes/") },
		);
	}
	const found = rules.map((rule) => ({ what: rule.what, files: reached.filter(rule.test) })).filter(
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
