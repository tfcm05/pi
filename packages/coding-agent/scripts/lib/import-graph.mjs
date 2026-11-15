/**
 * Static import-graph reader shared by the architecture guards. It scans import/export specifiers
 * line-wise after stripping comments. Unresolvable specifiers are counted, not skipped silently.
 */
import fs from "node:fs";
import path from "node:path";

/** Strip comments; edge scanners fold line breaks before matching (see edgesOf). */
export const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/**
 * Import/export edges of one file, each tagged `runtime` or `type`.
 *
 * `import type` and `export type … from` are `type` edges. A dynamic `import("./x.ts")` is a
 * runtime edge; `typeof import("./x.ts")` is a type edge.
 */
export function edgesOf(text) {
	const out = [];
	// Fold line breaks BEFORE matching: `import {\n A,\n B,\n} from "./x.ts"` spans lines and
	// line-wise scanning used to miss it entirely (~200 such edges in src/). Specifiers come
	// from string literals, so folding newlines into spaces cannot corrupt a match.
	const flat = stripComments(text).replace(/\\\r?\n/g, " ").replace(/[\t ]*\r?\n[\t ]*/g, " ");
	const sideEffect = /(?<![\w$."'])(?<!\btype\s)\bimport\s*["'](\.[^"']+)['"]/g;
	for (const m of flat.matchAll(sideEffect)) out.push({ spec: m[1], kind: "runtime" });
	const fromRe = /(?<![\w$."'])(?:import|export)\s+(type\s+)?[\w$*{},\s]+?\s*from\s*["'](\.[^"']+)['"]/g;
	for (const m of flat.matchAll(fromRe)) {
		out.push({ spec: m[2], kind: m[1] ? "type" : "runtime" });
	}
	const dynamic = /(?<!\btypeof\s*)\bimport\s*\(\s*["'](\.[^"']+)['"]\s*\)/g;
	for (const m of flat.matchAll(dynamic)) out.push({ spec: m[1], kind: "runtime", dynamic: true });
	return out;
}

/** Count of dynamic specifiers this reader cannot resolve. */
export function unresolvableDynamicImports(text) {
	let n = 0;
	for (const m of stripComments(text).matchAll(/(?<!\btypeof\s*)\bimport\s*\(\s*([^)]*?)\s*\)/g)) {
		if (!/^["'][^"']+["']$/.test(m[1].trim())) n++;
	}
	return n;
}

/** Resolve a relative specifier against a known source root; null when it leaves the root. */
export function resolveImport(fromFile, spec, srcRoot) {
	if (!spec.startsWith(".")) return null;
	const base = path.resolve(path.dirname(fromFile), spec);
	const candidates = base.endsWith(".ts") ? [base] : [`${base}.ts`, path.join(base, "index.ts")];
	for (const c of candidates) {
		if (c.startsWith(srcRoot) && fs.existsSync(c)) return c;
	}
	return null;
}

/** Every `.ts` source under `srcRoot`, sorted, skipping build output and vendored assets. */
export function collectSources(srcRoot) {
	const files = [];
	(function walk(dir) {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) {
				if (e.name === "node_modules" || e.name === "dist" || e.name === "assets") continue;
				walk(p);
			} else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) {
				files.push(p);
			}
		}
	})(srcRoot);
	return files.sort();
}

/**
 * Build the graphs in one pass over the sources.
 *
 * `full`          every edge, including `import type`
 * `runtime`       static value edges plus dynamic `import()`
 * `staticRuntime` static value edges only
 */
export function buildGraphs(srcRoot, files = collectSources(srcRoot)) {
	const full = new Map(files.map((f) => [f, []]));
	const runtime = new Map(files.map((f) => [f, []]));
	const staticRuntime = new Map(files.map((f) => [f, []]));
	let unresolvable = 0;
	for (const f of files) {
		const text = fs.readFileSync(f, "utf8");
		unresolvable += unresolvableDynamicImports(text);
		for (const { spec, kind, dynamic } of edgesOf(text)) {
			const tgt = resolveImport(f, spec, srcRoot);
			if (!tgt) continue;
			full.get(f).push(tgt);
			if (kind !== "runtime") continue;
			runtime.get(f).push(tgt);
			if (!dynamic) staticRuntime.get(f).push(tgt);
		}
	}
	return { full, runtime, staticRuntime, unresolvable };
}

/** Strongly connected components larger than one file (Tarjan). */
export function findCycles(graph, nodes) {
	let index = 0;
	const indices = new Map();
	const low = new Map();
	const onStack = new Set();
	const stack = [];
	const cycles = [];
	const strong = (v) => {
		indices.set(v, index);
		low.set(v, index);
		index++;
		stack.push(v);
		onStack.add(v);
		for (const w of graph.get(v) ?? []) {
			if (!indices.has(w)) {
				strong(w);
				low.set(v, Math.min(low.get(v), low.get(w)));
			} else if (onStack.has(w)) {
				low.set(v, Math.min(low.get(v), indices.get(w)));
			}
		}
		if (low.get(v) === indices.get(v)) {
			const comp = [];
			let w;
			do {
				w = stack.pop();
				onStack.delete(w);
				comp.push(w);
			} while (w !== v);
			if (comp.length > 1) cycles.push(comp);
		}
	};
	for (const f of nodes) if (!indices.has(f)) strong(f);
	return cycles;
}

/** directory -> set of directories it imports (self-edges dropped). */
export function dirEdges(graph, topDir) {
	const map = new Map();
	for (const [from, targets] of graph) {
		const a = topDir(from);
		for (const t of targets) {
			const b = topDir(t);
			if (a === b) continue;
			if (!map.has(a)) map.set(a, new Set());
			map.get(a).add(b);
		}
	}
	return map;
}
