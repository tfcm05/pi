#!/usr/bin/env node
/**
 * print/rpc cold path must not statically import modes/interactive/**.
 * Tracks runtime value imports only (not `import type`, not dynamic `import()`).
 * Run: node packages/coding-agent/scripts/check-cold-path-imports.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const entries = ["modes/print-mode.ts", "modes/rpc/rpc-mode.ts", "rpc-entry.ts"];

function resolveImport(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = base.endsWith(".ts")
    ? [base]
    : [base + ".ts", path.join(base, "index.ts")];
  for (const c of candidates) {
    if (c.startsWith(srcRoot) && fs.existsSync(c)) return c;
  }
  return null;
}

/** Collect static runtime module specs from a TypeScript source file. */
function staticValueSpecs(text) {
  const specs = [];
  // Strip block comments and line comments (naive but good enough for our sources)
  const stripped = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  // Side-effect: import "./x"
  for (const m of stripped.matchAll(/^\s*import\s+["']([^"']+)["']\s*;/gm)) {
    specs.push(m[1]);
  }
  // Value import: import … from "…"  (exclude import type …)
  for (const m of stripped.matchAll(/^\s*import\s+(?!type\b)[^;]*?\sfrom\s+["']([^"']+)["']/gm)) {
    specs.push(m[1]);
  }
  // Re-export value: export { … } from "…" / export * from "…" (exclude export type)
  for (const m of stripped.matchAll(/^\s*export\s+(?!type\b)[^;]*?\sfrom\s+["']([^"']+)["']/gm)) {
    specs.push(m[1]);
  }
  return specs;
}

function trace(entryRel) {
  const entry = path.join(srcRoot, entryRel);
  const seen = new Set();
  const queue = [entry];
  const files = [];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    files.push(path.relative(srcRoot, f));
    const text = fs.readFileSync(f, "utf8");
    for (const spec of staticValueSpecs(text)) {
      const tgt = resolveImport(f, spec);
      if (tgt && !seen.has(tgt)) queue.push(tgt);
    }
  }
  return files;
}

let failed = false;
for (const e of entries) {
  const files = trace(e);
  const bad = files.filter(
    (f) => f === "modes/interactive" || f.startsWith("modes/interactive/") || f.startsWith("modes/interactive" + path.sep),
  );
  const themeImpl = files.filter(
    (f) => f === "ui-kit/theme/theme.ts" || f === "ui-kit/theme/system-theme.ts",
  );
  if (bad.length || themeImpl.length) {
    if (bad.length) console.error(`FAIL ${e}: loads modes/interactive:\n  ${bad.join("\n  ")}`);
    if (themeImpl.length) console.error(`FAIL ${e}: loads theme implementation:\n  ${themeImpl.join("\n  ")}`);
    failed = true;
  } else {
    console.log(`OK ${e}: ${files.length} modules, no modes/interactive, no theme impl`);
  }
}
process.exit(failed ? 1 : 0);
