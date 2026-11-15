#!/usr/bin/env node
/**
 * Structural architecture guard: no runtime module cycle, layer ordering, and type-only coupling.
 * Every pinned violation must carry a reason in the baseline's `reasons` map.
 * Specifiers that cannot be resolved statically are counted and printed.
 *
 * Run: node packages/coding-agent/scripts/check-architecture.mjs
 *      node packages/coding-agent/scripts/check-architecture.mjs --verbose
 *      node packages/coding-agent/scripts/check-architecture.mjs --update-baseline
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildGraphs, collectSources, dirEdges, findCycles } from "./lib/import-graph.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, "../src");
const baselinePath = path.join(here, "architecture-baseline.json");
const verbose = process.argv.includes("--verbose");
const updateBaseline = process.argv.includes("--update-baseline");

/** Layer key for files sitting loose in `src/` (process entry points). */
const ROOT = "(root)";

/**
 * Layering, lowest first: a directory may only import directories at or below its own index.
 * Every directory under `src/` must be listed; a missing one is unchecked, not compliant.
 */
const LAYERS = [
	"utils", // primitives: no domain knowledge
	"shared", // neutral view models for cold and hot paths
	"ui-kit", // presentation primitives
	"models", // model catalog / resolution / auth
	"packages", // installed package + resource metadata
	"resources", // resource discovery: skills, prompts, system prompt
	"settings", // persisted user settings
	"persistence", // session file persistence
	"tools", // tool implementations + renderers
	"core", // extension host (the extension system itself)
	"session", // conversation session lifecycle
	"modes", // run modes: interactive / print / rpc
	"extensions", // built-in bundled extensions
	"cli", // CLI command front-ends
	"api", // embedding surfaces (public / compat)
	"experimental",
	ROOT, // process entry points (main.ts, cli.ts, ...)
	"bun", // bun-compiled binary entry points (boot the root entry)
];
const LAYER_INDEX = new Map(LAYERS.map((d, i) => [d, i]));

/** Path of `f` relative to `src/`. */
const rel = (f) => path.relative(srcRoot, f);
/** Layer key for a file: its first path segment, or ROOT for loose `src/*.ts`. */
const topDir = (f) => {
	const r = rel(f);
	return r.includes(path.sep) ? r.split(path.sep)[0] : ROOT;
};

/** Asserts that every source directory is classified, in both directions. */
function assertLayerCoverage(allFiles) {
	const present = new Set(allFiles.map(topDir));
	const unclassified = [...present].filter((d) => !LAYER_INDEX.has(d)).sort();
	if (unclassified.length) {
		throw new Error(
			`src/ directories missing from LAYERS (would go unchecked): ${unclassified.join(", ")}\n` +
				"Add each to LAYERS in dependency order.",
		);
	}
	const stale = LAYERS.filter((d) => !present.has(d));
	if (stale.length) {
		throw new Error(`LAYERS lists directories that no longer exist: ${stale.join(", ")}`);
	}
}

function resolveImport(fromFile, spec) {
	if (!spec.startsWith(".")) return null;
	const base = path.resolve(path.dirname(fromFile), spec);
	const candidates = base.endsWith(".ts") ? [base] : [`${base}.ts`, path.join(base, "index.ts")];
	for (const c of candidates) {
		if (c.startsWith(srcRoot) && fs.existsSync(c)) return c;
	}
	return null;
}

// --- graph -----------------------------------------------------------------
const files = collectSources(srcRoot);
assertLayerCoverage(files);
const { full: fullGraph, runtime: runtimeGraph, staticRuntime: staticRuntimeGraph, unresolvable: unresolvedCount } = buildGraphs(srcRoot, files);

const hard = [];
const soft = [];

// --- cycles ----------------------------------------------------------------
// Runtime cycles are checked on STATIC (eager) edges: a dynamic `import()` is a deferred edge
// that does not participate in module-evaluation order — `tool.ts -> execute.lazy.ts ->
// execute.ts -> tool.ts` is a genuine import cycle on paper, but evaluating tool.ts never
// evaluates execute.ts (both lazy hops defer). Static edges are what can actually deadlock a
// module graph, so that is the invariant the hard check guards. Cold-path guard still counts
// dynamic edges (a dynamic import must not reach forbidden modules).
const runtimeCycles = findCycles(staticRuntimeGraph, files);
const runtimeCycleKeys = new Set(runtimeCycles.map((c) => c.map(rel).sort().join("|")));
for (const comp of runtimeCycles) {
	const members = comp.map(rel).sort();
	hard.push(`runtime module cycle (${members.length} files):\n    ${members.join("\n    ")}`);
}
for (const comp of findCycles(fullGraph, files)) {
	const members = comp.map(rel).sort();
	if (runtimeCycleKeys.has(members.join("|"))) continue; // already reported as hard
	soft.push(`type-only module cycle (${members.length} files): ${members.join(", ")}`);
}

// --- layering --------------------------------------------------------------
for (const [from, targets] of fullGraph) {
	const a = LAYER_INDEX.get(topDir(from));
	if (a === undefined) continue;
	for (const t of targets) {
		const b = LAYER_INDEX.get(topDir(t));
		if (b === undefined || a >= b) continue;
		const kind = runtimeGraph.get(from).includes(t) ? "runtime" : "type-only";
		soft.push(`layer violation [${kind}]: ${LAYERS[a]} <- ${LAYERS[b]} — ${rel(from)} -> ${rel(t)}`);
	}
}

// --- mutual directory imports (informational) ------------------------------
// Nothing here fails; module-level reachability is what the cycle check proves.
const runtimeDirs = dirEdges(runtimeGraph, topDir);
const fullDirs = dirEdges(fullGraph, topDir);
const dirCycles = [];
for (const [a, targets] of fullDirs) {
	for (const b of targets) {
		if (a >= b || !fullDirs.get(b)?.has(a)) continue;
		const runtime = runtimeDirs.get(a)?.has(b) && runtimeDirs.get(b)?.has(a);
		dirCycles.push(`${a} <-> ${b} ${runtime ? "(runtime)" : "(type-only)"}`);
	}
}

// --- baseline --------------------------------------------------------------
let baseline = new Set();
let reasons = {};
/** Budget: max type-only module cycles allowed; may only decrease. */
let typeOnlyCycleBudget = 0;
if (fs.existsSync(baselinePath)) {
	const parsed = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
	baseline = new Set(parsed.violations ?? []);
	reasons = parsed.reasons ?? {};
	/** Budget: max type-only module cycles allowed; may only decrease. */
	typeOnlyCycleBudget = parsed.typeOnlyCycleBudget ?? 0;
}

soft.sort();

if (verbose) {
	const edgeCount = [...fullGraph.values()].reduce((s, v) => s + v.length, 0);
	const runtimeEdgeCount = [...runtimeGraph.values()].reduce((s, v) => s + v.length, 0);
	console.log(`files=${files.length} static edges=${edgeCount} runtime edges=${runtimeEdgeCount}`);
	console.log(`layers=${LAYERS.join(" < ")}\n`);
	for (const [dir, targets] of [...fullDirs].sort(([a], [b]) => a.localeCompare(b))) {
		console.log(`${dir} -> ${[...targets].sort().join(", ")}`);
	}
	console.log(`\n  ${dirCycles.length} directory pair(s) with mutual imports: ${dirCycles.join(", ") || "none"}\n`);
}

if (updateBaseline) {
	// Reasons survive a re-pin for violations that still exist. The cycle budget is a
	// maximum: it ratchets down to the current count and never grows past a lower pin.
	const keptReasons = Object.fromEntries(Object.entries(reasons).filter(([v]) => soft.includes(v)));
	const typeOnlyCyclesNow = soft.filter((s) => s.startsWith("type-only module cycle"));
	const nextBudget = Math.min(typeOnlyCycleBudget, typeOnlyCyclesNow.length);
	fs.writeFileSync(
		baselinePath,
		`${JSON.stringify(
			{
				note:
					"Accepted architecture debt: layer violations (runtime and type-only) plus type-only module cycles. " +
					"This list may only shrink. Regenerate with --update-baseline; growing it is a deliberate, reviewable " +
					"decision. Every entry needs a reason in `reasons`; the check fails on an unexplained one. " +
					"typeOnlyCycleBudget is the max allowed type-only module cycles; it may only decrease.",
				violations: soft,
				reasons: keptReasons,
				typeOnlyCycleBudget: nextBudget,
			},
			null,
			2,
		)}\n`,
	);
	console.log(`baseline updated: ${soft.length} baselined violation(s), type-only cycle budget ${nextBudget} -> ${path.relative(process.cwd(), baselinePath)}`);
	process.exit(hard.length ? 1 : 0);
}

const newSoft = soft.filter((s) => !baseline.has(s));
const fixed = [...baseline].filter((b) => !soft.includes(b));
const problems = [...hard, ...newSoft];

// Cycle budget: the number of type-only module cycles may only decrease. A runtime cycle is
// always hard, so only the type-only ones count against the budget.
const typeOnlyCycles = soft.filter((s) => s.startsWith("type-only module cycle"));
if (typeOnlyCycles.length > typeOnlyCycleBudget) {
	problems.push(
		`type-only module cycle budget exceeded: ${typeOnlyCycles.length} > ${typeOnlyCycleBudget} (budget may only decrease; fix cycles or ratchet with --update-baseline)`,
	);
}

if (problems.length) {
	console.error(`FAIL architecture: ${problems.length} violation(s) not in baseline\n`);
	for (const p of problems) console.error(`  - ${p}\n`);
	if (fixed.length) {
		console.error(`  (${fixed.length} baseline violation(s) were fixed — run --update-baseline to ratchet down)`);
	}
	process.exit(1);
}

const unexplained = soft.filter((s) => !reasons[s]);
if (unexplained.length) {
	console.error(`FAIL architecture: ${unexplained.length} baselined violation(s) have no recorded reason\n`);
	for (const s of unexplained) console.error(`  - ${s}\n`);
	console.error('  Add each to "reasons" in scripts/architecture-baseline.json.');
	process.exit(1);
}

// Baseline reason expiry check: a baseline reason must not outlive the premise it explained.
// Each entry maps a baselined violation to "has its recorded expiry condition been met?".
// When met, warn loudly so the entry gets re-reviewed (fix it, or re-pin with a new reason)
// instead of sitting in the baseline silently forever.
const EXPIRED_REASONS = {};
for (const s of soft) {
	if (EXPIRED_REASONS[s] && reasons[s]) {
		console.warn(
			`WARN baselined reason expired for: ${s}\n` +
				"  Its expiry condition is met. Re-review: fix the violation or re-pin with an updated reason.",
		);
	}
}

console.log(
	`OK architecture: ${files.length} modules, no runtime cycles, ${soft.length} baselined violation(s), ` +
		`type-only cycles ${typeOnlyCycles.length}/${typeOnlyCycleBudget}, ` +
		`${unresolvedCount} unresolvable dynamic import(s)` +
		`${fixed.length ? `, ${fixed.length} ready to ratchet down` : ""}`,
);
