#!/usr/bin/env node
/**
 * Regenerate src/api/{public,compat}-surface.ts and keep.json/compat.json.
 * keep = CONTRACT (curated below). compat = every other package export.
 * Run from repo root: node packages/coding-agent/scripts/build-public-surfaces.mjs
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(here, "..");
const INDEX = path.join(PKG, "src/index.ts");
const OUT_DIR = path.join(PKG, "src/api");

const PKG_NAMES = ["pi-coding-agent", "@earendil-works/pi-coding-agent"];

/**
 * Package-root contract. Curation is manual: a name belongs here only if
 * embedding pi programmatically requires it. Extensions do not need it — they
 * resolve to src/api/extension-entry.ts (root ∪ compat).
 */
const CONTRACT = [
	// session factory
	"createAgentSession",
	"CreateAgentSessionOptions",
	"CreateAgentSessionResult",
	"AgentSession",
	"AgentSessionEvent",
	// tool stack
	"createCodingTools",
	// models
	"ModelRegistry",
	// extension API
	"ExtensionAPI",
	// host identity
	"VERSION",
	"getAgentDir",
	"getPackageDir",
	"CONFIG_DIR_NAME",
];

function stripComments(s) {
	return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function parseExports(src) {
	const blocks = [];
	const re = /export\s+(type\s+)?\{([\s\S]*?)\}\s+from\s+["']([^"']+)["'];?/g;
	let m;
	while ((m = re.exec(src))) {
		const allType = !!m[1];
		const items = [];
		for (const raw of stripComments(m[2]).split(",")) {
			const p = raw.trim();
			if (!p) continue;
			const mm = p.match(/^(type\s+)?(\w+)(?:\s+as\s+(type\s+)?(\w+))?$/);
			if (!mm) {
				console.warn("unparsed:", JSON.stringify(p));
				continue;
			}
			items.push({ name: mm[4] || mm[2], localName: mm[2], isType: allType || !!mm[1] || !!mm[3] });
		}
		blocks.push({ from: m[3], items, allType });
	}
	return blocks;
}

/** Union of the existing halves — the full export list before re-splitting. */
function loadBlocks() {
	const halves = ["public-surface.ts", "compat-surface.ts"].map((f) => path.join(OUT_DIR, f));
	if (halves.every((f) => fs.existsSync(f))) {
		return halves.flatMap((f) => parseExports(fs.readFileSync(f, "utf8")));
	}
	// Pre-cutover: full index with ./ paths — rewrite to ../
	return parseExports(fs.readFileSync(INDEX, "utf8")).map((b) =>
		b.from.startsWith("./") ? { ...b, from: `../${b.from.slice(2)}` } : b,
	);
}

function formatItems(items) {
	const allType = items.every((i) => i.isType);
	const lines = items.map((i) => {
		const rename = i.localName !== i.name ? ` as ${i.name}` : "";
		if (allType) return `\t${i.localName}${rename},`;
		if (i.isType) return `\ttype ${i.localName}${rename},`;
		return `\t${i.localName}${rename},`;
	});
	return `${allType ? "export type" : "export"} {\n${lines.join("\n")}\n}`;
}

function generateSurface(nameSet, header) {
	const parts = [header, ""];
	for (const b of blocks) {
		const items = b.items.filter((i) => nameSet.has(i.name));
		if (!items.length) continue;
		let from = b.from;
		if (from.startsWith("./") && !from.startsWith("./api/")) from = `../${from.slice(2)}`;
		parts.push(`${formatItems(items)} from "${from}";`, "");
	}
	return parts.join("\n").replace(/\n{3,}/g, "\n\n");
}

const blocks = loadBlocks();
const allExports = new Map();
for (const b of blocks) {
	for (const it of b.items) {
		const prev = allExports.get(it.name);
		if (!prev) allExports.set(it.name, { isType: it.isType, from: b.from, localName: it.localName });
		else prev.isType = prev.isType && it.isType;
	}
}

const stale = CONTRACT.filter((n) => !allExports.has(n));
if (stale.length) {
	console.error(`CONTRACT names the package does not export: ${stale.join(", ")}`);
	process.exit(1);
}

const keep = new Set(CONTRACT);
const compat = new Set([...allExports.keys()].filter((n) => !keep.has(n)));

const pubHeader = `/**
 * Package-root contract (src/index.ts re-exports exactly this).
 * Curated in scripts/build-public-surfaces.mjs; regenerate, do not add by taste.
 */`;
const compatHeader = `/**
 * Long tail: every package export outside the root contract.
 *
 * Extensions resolve \`pi-coding-agent\` to src/api/extension-entry.ts
 * (root ∪ this file), so dropping a name from the root never strands one.
 * \`pi-coding-agent/compat\` resolves here, for callers that want only the tail.
 */`;

fs.writeFileSync(path.join(OUT_DIR, "public-surface.ts"), generateSurface(keep, pubHeader));
fs.writeFileSync(path.join(OUT_DIR, "compat-surface.ts"), generateSurface(compat, compatHeader));
fs.writeFileSync(path.join(OUT_DIR, "keep.json"), `${JSON.stringify([...keep].sort(), null, 2)}\n`);
fs.writeFileSync(path.join(OUT_DIR, "compat.json"), `${JSON.stringify([...compat].sort(), null, 2)}\n`);
console.log(`keep ${keep.size} compat ${compat.size} all ${allExports.size}`);
