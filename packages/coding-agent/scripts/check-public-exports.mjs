#!/usr/bin/env node
/**
 * Assert the committed surface split is consistent.
 *
 * The split:
 *   src/index.ts                  -> src/api/public-surface.ts   (root contract, keep.json)
 *   src/api/extension-entry.ts    -> public-surface ∪ compat-surface
 *
 * Why src/index.ts stays thin: a relative import of that file stays off
 * modes/interactive and the theme stack. print / rpc do not import it.
 * The package name exports src/api/extension-entry.ts (public ∪ compat),
 * the same file the host alias serves, so native import() matches upstream.
 *
 * What fails here:
 *   - the root leaks the long tail, or the extension entry misses either half
 *   - keep.json / compat.json overlap (one symbol cannot live in both halves)
 *   - a listed name is not actually exported by its half
 *   - a half exports a name that neither list records (silent surface growth)
 *
 * What does NOT fail here: a machine-local extension naming a symbol that
 * keep.json omits. That is drift, reported by build-public-surfaces.mjs, and it
 * cannot break the extension because of the superset entry.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const keep = new Set(JSON.parse(read("src/api/keep.json")));
const compat = new Set(JSON.parse(read("src/api/compat.json")));

const exportAllOf = (src) => {
	const names = new Set();
	for (const m of src.matchAll(/export\s+\*\s+from\s+["']([^"']+)["']/g)) names.add(`* from ${m[1]}`);
	return names;
};

// 1. The root is the committed contract only — no long tail, no extension entry.
const indexSrc = read("src/index.ts");
const indexExports = [...exportAllOf(indexSrc)];
if (!indexExports.includes("* from ./api/public-surface.ts")) {
	console.error(`src/index.ts must \`export * from "./api/public-surface.ts"\`; found: ${indexExports.join(", ") || "nothing"}`);
	process.exit(1);
}
if (indexExports.some((e) => !e.includes("public-surface.ts"))) {
	console.error(
		`src/index.ts must export ONLY the root contract (public-surface.ts). Also found: ${indexExports.filter((e) => !e.includes("public-surface.ts")).join(", ")}`,
	);
	console.error("extensions get the long tail through src/api/extension-entry.ts, not here");
	process.exit(1);
}

// 2. The extension entry is the superset — both halves, nothing else.
const extSrc = read("src/api/extension-entry.ts");
const extExports = [...exportAllOf(extSrc)];
for (const half of ["./public-surface.ts", "./compat-surface.ts"]) {
	if (!extExports.includes(`* from ${half}`)) {
		console.error(`src/api/extension-entry.ts must \`export * from "${half}"\` (extensions resolve here)`);
		process.exit(1);
	}
}

// 3. keep and compat are disjoint halves.
const both = [...keep].filter((n) => compat.has(n)).sort();
if (both.length) {
	console.error("keep.json ∩ compat.json is not empty:", both.join(", "));
	process.exit(1);
}

// 4. Every listed name is exported by its own half.
const namesIn = (rel) => {
	const src = read(rel);
	const names = new Set();
	const re = /export\s+(type\s+)?\{([\s\S]*?)\}\s+from/g;
	let m;
	while ((m = re.exec(src))) {
		const body = m[2].replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
		for (const raw of body.split(",")) {
			const p = raw.trim();
			if (!p) continue;
			const mm = p.match(/^(type\s+)?(\w+)(?:\s+as\s+(type\s+)?(\w+))?$/);
			if (mm) names.add(mm[4] || mm[2]);
		}
	}
	return names;
};

const publicNames = namesIn("src/api/public-surface.ts");
const compatNames = namesIn("src/api/compat-surface.ts");

const missing = [
	...[...keep].filter((n) => !publicNames.has(n)).map((n) => `keep:${n}`),
	...[...compat].filter((n) => !compatNames.has(n)).map((n) => `compat:${n}`),
].sort();
if (missing.length) {
	console.error("listed in a json but not exported by its surface:", missing.join(", "));
	process.exit(1);
}

// 5. No silent growth: every exported name is recorded in a list.
const unlisted = [...new Set([...publicNames, ...compatNames])].filter((n) => !keep.has(n) && !compat.has(n)).sort();
if (unlisted.length) {
	console.error("exported but recorded in neither keep.json nor compat.json:", unlisted.join(", "));
	console.error("regenerate: node packages/coding-agent/scripts/build-public-surfaces.mjs");
	process.exit(1);
}

// 6. Node exports["."] must be the superset. jiti aliases do not apply to a
// native import() from a compiled extension chunk. Upstream has no extra
// subpath; the bare package name is the specifier extensions share.
const pkg = JSON.parse(read("package.json"));
const exportTargets = {
	["."] : { import: "./dist/api/extension-entry.js", types: "./dist/api/extension-entry.d.ts" },
	"./compat": { import: "./dist/api/compat-surface.js", types: "./dist/api/compat-surface.d.ts" },
};
for (const [subpath, expected] of Object.entries(exportTargets)) {
	const actual = pkg.exports?.[subpath];
	if (!actual || actual.import !== expected.import || actual.types !== expected.types) {
		console.error(
			`package.json exports["${subpath}"] must be ${JSON.stringify(expected)}; found ${JSON.stringify(actual)}`,
		);
		process.exit(1);
	}
}

console.log(
	`OK root = keep(${keep.size}) | extensions = keep ∪ compat(${compat.size}) = ${keep.size + compat.size} symbols`,
);
