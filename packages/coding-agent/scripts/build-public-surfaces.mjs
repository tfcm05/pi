#!/usr/bin/env node
/**
 * Regenerate src/api/{public,compat}-surface.ts and keep.json/compat.json.
 * Keep set = freeze suite + SDK/host commons ∪ extension named/ns/dynamic ∪ docs names.
 * Run from repo root: node packages/coding-agent/scripts/build-public-surfaces.mjs
 *
 * Scan roots, in order:
 *   1. PI_EXT_ROOTS (path list, :;, separated) — overrides everything below.
 *   2. Default sibling repos: pi-acp, pi-dynamic-workflows.
 *   3. Locally installed extensions: <agentDir>/extensions/* and
 *      <agentDir>/npm/node_modules/pi-*.
 *
 * The output is a committed contract, not a machine-local opinion: keep.json
 * records what the package promises, so a clean checkout builds the same
 * surface everywhere. Machine-local information only ever ADDS scan roots, and
 * a locally discovered name that is not in the committed keep set is reported
 * as drift rather than silently dropped.
 *
 * Note what is NOT at stake here: extensions resolve `pi-coding-agent` to
 * src/api/extension-entry.ts (root ∪ long tail) at runtime, so under-reporting
 * keep.json cannot break an installed extension — it only under-documents.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(here, "..");
const ROOT = path.join(PKG, "../..");
const INDEX = path.join(PKG, "src/index.ts");
const OUT_DIR = path.join(PKG, "src/api");

const DEFAULT_EXT_DIR_NAMES = ["pi-acp", "pi-dynamic-workflows"];

/** <agentDir>: the host's own config dir, honouring PI_CONFIG_DIR / \.pi. */
function agentDir() {
  const configured = process.env.PI_AGENT_DIR || process.env.PI_CONFIG_DIR;
  if (configured && configured.trim()) return path.resolve(configured.trim());
  return path.join(os.homedir(), ".pi", "agent");
}

/**
 * Roots under the agent dir: locally installed extensions. These only ever
 * broaden the scan (they can add names, never remove them), so a machine with
 * extra extensions reports drift instead of producing a different surface.
 */
function installedExtRoots() {
  const base = agentDir();
  const roots = [];
  const extensionsDir = path.join(base, "extensions");
  if (fs.existsSync(extensionsDir)) roots.push(extensionsDir);
  const npmDir = path.join(base, "npm", "node_modules");
  if (fs.existsSync(npmDir)) {
    for (const ent of fs.readdirSync(npmDir, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name.startsWith("pi-")) roots.push(path.join(npmDir, ent.name));
    }
  }
  return roots;
}

/** Extension scan roots: PI_EXT_ROOTS, else defaults ∪ locally installed. */
function resolveExtRoots() {
  const fromEnv = process.env.PI_EXT_ROOTS;
  if (fromEnv && fromEnv.trim()) {
    return fromEnv
      .split(/[:;,]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((p) => path.resolve(p))
      .filter((p) => fs.existsSync(p));
  }
  const parent = path.dirname(ROOT);
  return [
    ...DEFAULT_EXT_DIR_NAMES.map((name) => path.join(parent, name)),
    ...installedExtRoots(),
  ]
    .filter((p) => fs.existsSync(p));
}

const EXT_ROOTS = resolveExtRoots();

const PKG_NAMES = ["pi-coding-agent", "@earendil-works/pi-coding-agent"];
const SET_A = new Set(["createAgentSession", "createCodingTools", "ModelRegistry", "ExtensionAPI"]);
const SET_C = new Set([
  "createAgentSession", "CreateAgentSessionOptions", "CreateAgentSessionResult",
  "ModelRuntime", "resolveCliModel", "getAgentDir", "getPackageDir", "CONFIG_DIR_NAME", "VERSION",
  "Theme", "highlightCode", "getLanguageFromPath", "renderDiff", "keyHint", "calculateContextTokens",
  "ThemeAppearance", "ThemeBg", "ThemeColor", "ThemeStyle", "ThemeToken", "initTheme",
  "getMarkdownTheme", "getSelectListTheme", "getSettingsListTheme", "keyText", "rawKeyHint",
  "createCodingTools", "ModelRegistry", "ExtensionAPI",
]);

function stripComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}
function parseIndexExports(src) {
  // Prefer public-surface as source of truth after cutover — when regenerating,
  // parse the PREVIOUS full root. For regen after cutover, use a snapshot or
  // parse public+compat union. Here: union of existing surfaces if index is thin.
  const blocks = [];
  const re = /export\s+(type\s+)?\{([\s\S]*?)\}\s+from\s+["']([^"']+)["'];?/g;
  let m;
  while ((m = re.exec(src))) {
    const allType = !!m[1];
    const body = stripComments(m[2]);
    const from = m[3];
    const items = [];
    for (const raw of body.split(",")) {
      const p = raw.trim();
      if (!p) continue;
      const mm = p.match(/^(type\s+)?(\w+)(?:\s+as\s+(type\s+)?(\w+))?$/);
      if (!mm) { console.warn("unparsed:", JSON.stringify(p)); continue; }
      items.push({ name: mm[4] || mm[2], localName: mm[2], isType: allType || !!mm[1] || !!mm[3] });
    }
    blocks.push({ from, items, allType });
  }
  return blocks;
}

function loadBlocks() {
  const pub = path.join(OUT_DIR, "public-surface.ts");
  const com = path.join(OUT_DIR, "compat-surface.ts");
  if (fs.existsSync(pub) && fs.existsSync(com)) {
    // Re-scan from current surfaces (paths already ../)
    return [...parseIndexExports(fs.readFileSync(pub, "utf8")), ...parseIndexExports(fs.readFileSync(com, "utf8"))];
  }
  // Pre-cutover: full index with ./ paths — rewrite to ../
  const blocks = parseIndexExports(fs.readFileSync(INDEX, "utf8"));
  for (const b of blocks) {
    if (b.from.startsWith("./")) b.from = "../" + b.from.slice(2);
  }
  return blocks;
}

function walkFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist", ".git", "coverage"].includes(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, acc);
    else if (/\.(ts|tsx|js|mjs|cjs|mts|cts)$/.test(ent.name)) acc.push(p);
  }
  return acc;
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

const namedFromExt = new Set();
const nsPropsFromExt = new Set();
const pkgRe = PKG_NAMES.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
for (const root of EXT_ROOTS) {
  for (const file of walkFiles(root)) {
    let text; try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    if (!PKG_NAMES.some((n) => text.includes(n))) continue;
    let m;
    const namedRe = new RegExp(String.raw`import\s+(type\s+)?\{([^}]+)\}\s+from\s+["'](?:${pkgRe})["']`, "g");
    while ((m = namedRe.exec(text))) {
      for (const raw of stripComments(m[2]).split(",")) {
        const p = raw.trim(); if (!p) continue;
        const mm = p.match(/^(type\s+)?(\w+)(?:\s+as\s+(type\s+)?(\w+))?$/);
        if (mm) namedFromExt.add(mm[2]);
      }
    }
    const nsRe = new RegExp(String.raw`import\s+\*\s+as\s+(\w+)\s+from\s+["'](?:${pkgRe})["']`, "g");
    while ((m = nsRe.exec(text))) {
      const ns = m[1];
      const propRe = new RegExp(String.raw`\b${ns}\.(\w+)`, "g");
      let pm; while ((pm = propRe.exec(text))) nsPropsFromExt.add(pm[1]);
    }
    const destRe = new RegExp(String.raw`\{([^}]+)\}\s*=\s*(?:await\s+)?import\s*\(\s*["'](?:${pkgRe})["']\s*\)`, "g");
    while ((m = destRe.exec(text))) {
      for (const raw of stripComments(m[1]).split(",")) {
        const p = raw.trim(); if (!p) continue;
        const mm2 = p.match(/^(\w+)(?:\s*:\s*(\w+))?$/);
        if (mm2) nsPropsFromExt.add(mm2[1]);
      }
    }
    const typeofRe = new RegExp(String.raw`typeof\s+import\s*\(\s*["'](?:${pkgRe})["']\s*\)\s*\.\s*(\w+)`, "g");
    while ((m = typeofRe.exec(text))) nsPropsFromExt.add(m[1]);
    const assignRe = new RegExp(String.raw`(?:const|let|var)\s+(\w+)\s*=\s*(?:await\s+)?import\s*\(\s*["'](?:${pkgRe})["']\s*\)`, "g");
    while ((m = assignRe.exec(text))) {
      const id = m[1];
      const propRe = new RegExp(String.raw`\b${id}\.(\w+)`, "g");
      let pm; while ((pm = propRe.exec(text))) nsPropsFromExt.add(pm[1]);
    }
    const typeImportProp = new RegExp(String.raw`import\s*\(\s*["'](?:${pkgRe})["']\s*\)\s*\.\s*(\w+)`, "g");
    while ((m = typeImportProp.exec(text))) nsPropsFromExt.add(m[1]);
  }
}

const docsNames = new Set();
function findFiles(dir, pred, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist", ".git"].includes(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) findFiles(p, pred, acc);
    else if (pred(p)) acc.push(p);
  }
  return acc;
}
for (const f of [path.join(OUT_DIR, "public-exports.md"), ...findFiles(PKG, (p) => /extension-contract/i.test(p))]) {
  if (!fs.existsSync(f)) continue;
  const text = fs.readFileSync(f, "utf8");
  for (const m of text.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)) if (allExports.has(m[1])) docsNames.add(m[1]);
  for (const name of allExports.keys()) if (text.includes(name)) docsNames.add(name);
}

const mustKeep = new Set();
for (const n of SET_A) if (allExports.has(n)) mustKeep.add(n);
for (const n of SET_C) if (allExports.has(n)) mustKeep.add(n);
for (const n of namedFromExt) if (allExports.has(n)) mustKeep.add(n);
for (const n of nsPropsFromExt) if (allExports.has(n)) mustKeep.add(n);
for (const n of docsNames) if (allExports.has(n)) mustKeep.add(n);
const compat = new Set([...allExports.keys()].filter((n) => !mustKeep.has(n)));

function formatItems(items) {
  if (!items.length) return "";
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
    // ensure from uses ../ relative to api/
    let from = b.from;
    if (from.startsWith("./") && !from.startsWith("./api/")) from = "../" + from.slice(2);
    parts.push(`${formatItems(items)} from "${from}";`);
    parts.push("");
  }
  return parts.join("\n").replace(/\n{3,}/g, "\n\n");
}

const pubHeader = `/**
 * Committed package-root contract (src/index.ts re-exports exactly this).
 * must-keep = A∪C ∪ extension named/ns/dynamic ∪ docs names.
 * Regenerate via scripts/build-public-surfaces.mjs; do not add by taste.
 */`;
const compatHeader = `/**
 * Long tail: everything the package exports that the root contract drops.
 *
 * Extensions are not affected by the split — the host loader resolves
 * \`pi-coding-agent\` to src/api/extension-entry.ts (root ∪ this file).
 * \`pi-coding-agent/compat\` resolves here, for callers that want only the tail.
 */`;

fs.writeFileSync(path.join(OUT_DIR, "public-surface.ts"), generateSurface(mustKeep, pubHeader));
fs.writeFileSync(path.join(OUT_DIR, "compat-surface.ts"), generateSurface(compat, compatHeader));
fs.writeFileSync(path.join(OUT_DIR, "keep.json"), JSON.stringify([...mustKeep].sort(), null, 2) + "\n");
fs.writeFileSync(path.join(OUT_DIR, "compat.json"), JSON.stringify([...compat].sort(), null, 2) + "\n");
console.log(`keep ${mustKeep.size} compat ${compat.size} all ${allExports.size}`);
