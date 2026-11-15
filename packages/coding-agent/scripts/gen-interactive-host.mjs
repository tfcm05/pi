/**
 * Generates `src/modes/interactive/interactive-host.ts`, the surface the
 * `modes/interactive/` helper modules are written against.
 *
 * It emits declarations to a temp directory and reads `interactive-mode.d.ts`, so member types
 * come from the compiler. Forwarders that refer to a helper module are rewritten from that
 * helper's own `.d.ts`, dropping its `this` parameter.
 *
 * Run: node packages/coding-agent/scripts/gen-interactive-host.mjs
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const pkg = path.join(repo, "packages/coding-agent");
const modeDir = path.join(pkg, "src/modes/interactive");
const outFile = path.join(modeDir, "interactive-host.ts");

/** Helper module basename → the namespace identifier the class imports it as. */
const HELPERS = new Map([
	["interactive-controller", "controller"],
	["interactive-ui-helpers", "uiHelpers"],
]);

// --- 1. emit declarations --------------------------------------------------

const work = fs.mkdtempSync(path.join(os.tmpdir(), "interactive-host-"));
const dtsDir = path.join(work, "dts");
try {
	execFileSync(
		"npx",
		[
			"tsc",
			"-p",
			path.join(repo, "tsconfig.json"),
			"--noEmit",
			"false",
			"--emitDeclarationOnly",
			"--declaration",
			"--outDir",
			dtsDir,
			"--declarationMap",
			"false",
			"--sourceMap",
			"false",
			"--inlineSources",
			"false",
		],
		{ cwd: repo, stdio: ["ignore", "ignore", "pipe"] },
	);
} catch (error) {
	// TS5011 (rootDir) is advisory and does not prevent the emit; anything else is fatal.
	const stderr = String(error.stderr ?? "");
	const fatal = stderr
		.split("\n")
		.filter((line) => /error TS/.test(line) && !/error TS5011/.test(line));
	if (fatal.length) {
		console.error(fatal.join("\n"));
		process.exit(1);
	}
}

const emitted = path.join(dtsDir, "packages/coding-agent/src/modes/interactive");
if (!fs.existsSync(path.join(emitted, "interactive-mode.d.ts"))) {
	throw new Error(`declaration emit produced no interactive-mode.d.ts under ${emitted}`);
}

// --- 2. helpers: signature minus `this` ------------------------------------

/** name → { params, ret, multi } for every function exported by one helper module. */
function readHelpers(basename) {
	const src = fs.readFileSync(path.join(emitted, `${basename}.d.ts`), "utf8");
	const out = new Map();
	const re = /^export declare function ([A-Za-z_$][\w$]*)(<[^>]*>)?\(/gm;
	let m;
	while ((m = re.exec(src))) {
		const [, name, generic = ""] = m;
		// Walk to the closing paren of the parameter list, so nested arrows and object types survive.
		let depth = 0;
		let end = -1;
		for (let i = re.lastIndex - 1; i < src.length; i++) {
			const ch = src[i];
			if (ch === "(") depth++;
			else if (ch === ")" && --depth === 0) {
				end = i;
				break;
			}
		}
		if (end < 0) throw new Error(`unbalanced parameters in ${basename}.d.ts: ${name}`);
		const raw = src.slice(re.lastIndex, end);
		// The return type starts at the first `:` outside the parameter list; optional parameters
		// (`a?: T`) sit inside it, so scanning from `end` is enough.
		let colon = end + 1;
		while (colon < src.length && src[colon] !== ":") colon++;
		out.set(name, {
			generic: generic.trim(),
			params: stripThis(raw),
			thisParam: raw.trimStart().startsWith("this:"),
			ret: scanType(src, colon + 1),
		});
	}
	return out;
}

/** Drops the leading `this: InteractiveMode` parameter, if the helper declares one. */
function stripThis(params) {
	const trimmed = params.trimStart();
	if (!trimmed.startsWith("this:")) return oneLine(trimmed);
	const comma = topLevelComma(trimmed);
	return comma < 0 ? "" : oneLine(trimmed.slice(comma + 1));
}

/** Index of the first comma at bracket depth 0, or -1. */
function topLevelComma(text) {
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if ("([{".includes(ch)) depth++;
		else if (")]}".includes(ch)) depth--;
		else if (ch === "," && depth === 0) return i;
	}
	return -1;
}

/** Collapses a multi-line parameter list onto one line, keeping object types readable. */
function oneLine(text) {
	return text.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Reads one type expression, starting just after its `:`, and stops at the `;` that ends the
 * declaration. Brackets are tracked and `=>` is skipped whole. Types that do not fit on one line
 * keep the compiler's own layout.
 */
function scanType(text, from) {
	let depth = 0;
	for (let i = from; i < text.length; i++) {
		const ch = text[i];
		if (ch === "=" && text[i + 1] === ">") {
			i++;
			continue;
		}
		if (ch === "<" || "([{".includes(ch)) depth++;
		else if (ch === ">" || ")]}".includes(ch)) depth--;
		else if (ch === ";" && depth === 0) {
			const raw = text.slice(from, i).replace(/\s+$/, "");
			const flat = raw.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
			return flat.length <= 140 ? flat : raw.replace(/\n\s*/g, "\n\t");
		}
	}
	throw new Error(`unterminated return type: ${JSON.stringify(text.slice(from, from + 60))}`);
}

const helpers = new Map([...HELPERS].map(([base, ns]) => [ns, readHelpers(base)]));

// --- 3. walk the class surface --------------------------------------------

const modeDts = fs.readFileSync(path.join(emitted, "interactive-mode.d.ts"), "utf8").split("\n");
// The `implements` clause this file feeds back into the class makes the line grow, so match a prefix.
const classStart = modeDts.findIndex((l) => l.startsWith("export declare class InteractiveMode "));
const classEnd = modeDts.findIndex((l, i) => i > classStart && l === "}");
if (classStart < 0 || classEnd < 0) throw new Error("InteractiveMode declaration not found");
const body = modeDts.slice(classStart + 1, classEnd);

/** Split the class body into complete members: a `;` at bracket depth 0 ends one. */
const members = [];
let current = null;
let depth = 0;
for (const line of body) {
	if (!current) {
		if (!line.trim()) continue;
		current = { lines: [], doc: null };
	}
	const trimmed = line.trim();
	// A member's JSDoc is `/** ... */`; any other comment form is dropped with the source.
	if (trimmed.startsWith("/**")) {
		current.doc = trimmed;
		continue;
	}
	if (trimmed === "*/") {
		current.doc = current.doc ? `${current.doc}\n${trimmed}` : trimmed;
		continue;
	}
	if (/^\*(?!\/)/.test(trimmed)) {
		current.doc = current.doc ? `${current.doc}\n${trimmed}` : trimmed;
		continue;
	}
	current.lines.push(line);
	for (const ch of line) {
		// Angles are excluded: `() => void` and `ActiveEditor` would unbalance the counter.
		if ("{([".includes(ch)) depth++;
		else if ("})]".includes(ch)) depth--;
	}
	if (depth === 0 && line.endsWith(";")) {
		members.push(current);
		current = null;
	}
}
if (current) throw new Error(`unterminated class member: ${JSON.stringify(current.lines.join("\n").slice(0, 200))}`);

/** `get x(): T {` and `set x(v: T)` → one `readonly x: T;` (helpers only read). */
const ACCESSOR_RE = /^(\s*)(get|set) ([A-Za-z_$][\w$]*)\(\)\s*:\s*([\s\S]+?);$/;
/** `foo(...args: Parameters<typeof ns.bar>): ReturnType<typeof ns.bar>;` */
const FORWARD_RE =
	/^\s*([A-Za-z_$][\w$]*)(<[^>]*>)?\(\.\.\.args: Parameters<typeof ([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)>\)\s*:\s*ReturnType<typeof \3\.\4>;$/;

const emittedMembers = new Map();
const accessorsSeen = new Set();
const unresolved = [];

for (const { lines, doc } of members) {
	const code = lines.join("\n").trim();
	if (/^static\b/.test(code) || /^constructor\b/.test(code)) continue; // not instance surface
	if (/^#{0,2}[A-Za-z_$][\w$]*: never;/.test(code)) continue; // private-by-convention

	const accessor = ACCESSOR_RE.exec(code);
	if (accessor) {
		const [, , kind, name, type] = accessor;
		if (kind === "get" && !accessorsSeen.has(name)) {
			accessorsSeen.add(name);
			emittedMembers.set(name, `${doc ? `${doc}\n` : ""}readonly ${name}: ${oneLine(type)};`);
		}
		continue;
	}

	const forward = FORWARD_RE.exec(code);
	if (forward) {
		const [, name, generic = "", ns, fn] = forward;
		const sig = helpers.get(ns)?.get(fn);
		if (!sig) {
			unresolved.push(`${name} -> ${ns}.${fn}`);
			continue;
		}
		const ret = sig.ret ? `: ${sig.ret}` : "";
		// A helper with no `this` parameter is emitted as a free function that takes the instance.
		const params = sig.thisParam ? sig.params : `this: InteractiveHost${sig.params ? `, ${sig.params}` : ""}`;
		const head = `${name}${sig.generic || generic}`;
		const flat = `\t${head}(${params})${ret};`;
		const decl =
			params.includes("\n") || flat.length > 150
				? `\t${head}(\n\t\t${params.split(", ").join(",\n\t\t")}\n\t)${ret};`
				: flat;
		emittedMembers.set(name, `${doc ? `${doc}\n` : ""}${decl}`);
		continue;
	}

	// A declared field or a class method: kept verbatim, with an initializer turned into a type.
	const id = /^(?:readonly )?(["']?)([A-Za-z_$][\w$]*)\1/.exec(code);
	if (!id) throw new Error(`cannot identify member name: ${JSON.stringify(code.slice(0, 80))}`);
	const [, , name] = id;
	const normalized = shiftIndentation(code.replace(/ = ([\s\S]+);$/, ": $1;"), 1);
	emittedMembers.set(name, `${doc ? `${doc}\n` : ""}${normalized}`);
}

/** Indents a member so it nests under the interface, converting 4-space levels to tabs. */
function shiftIndentation(code, levels) {
	const pad = "\t".repeat(levels);
	return code
		.split("\n")
		.map((line) => shiftLine(line, pad))
		.join("\n");
}

/** 4 spaces per source level → one level per `pad`. Keeps bracket alignment intact. */
function shiftLine(line, pad) {
	const indent = /^ */.exec(line)[0].length;
	return pad + "\t".repeat(Math.floor(indent / 4)) + " ".repeat(indent % 4) + line.slice(indent);
}

if (unresolved.length) {
	console.error(`forwarders with no helper signature:\n  ${unresolved.join("\n  ")}`);
	throw new Error("regenerate after fixing the forwarders above");
}

// --- 4. imports ------------------------------------------------------------

/**
 * Collects the type imports the generated body needs, from the class's own declaration header and
 * from each helper's declaration header. Only named type imports are kept; the helper modules
 * themselves are never imported.
 */
const imports = new Map();
/** Module specifier → namespace alias, for specifiers imported with `import * as`. */
const namespaces = new Map();
/** Modules imported by the class's own header; their names win any collision. */
const ownModules = new Set();

/** Records every identifier imported from one module specifier. */
function collectImports(text, own = false) {
	for (const line of text.split("\n")) {
		if (!line.startsWith("import ")) continue;
		const from = /from "([^"]+)";$/.exec(line)?.[1];
		if (!from) continue;
		if ([...HELPERS].some(([base]) => from.endsWith(`/${base}.ts`))) continue;
		// The class's header now imports this interface back; importing it from itself is a no-op
		// and a self-reference, so it is dropped along with the class module itself.
		if (from.endsWith("/interactive-mode.ts") || from.endsWith("/interactive-host.ts")) continue;
		// `import * as TuiLayouts` is a value clause but is only ever used as a namespace qualifier
		// in a type position here, so it is carried across as an explicitly type-only import.
		const namespace = /^import \* as ([A-Za-z_$][\w$]*) from /.exec(line)?.[1];
		if (namespace) {
			if (!imports.has(from)) imports.set(from, new Set());
			if (own) ownModules.add(from);
			namespaces.set(from, namespace);
			continue;
		}
		const clause = /^import (?:type )?\{([^}]*)\}/.exec(line)?.[1];
		if (!clause) continue;
		const typeOnly = line.startsWith("import type ");
		const names = clause
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean)
			.map((part) => (typeOnly ? part : part.replace(/^type /, "").trim()));
		if (!names.length) continue;
		if (!imports.has(from)) imports.set(from, new Set());
		if (own) ownModules.add(from);
		for (const name of names) imports.get(from).add(name);
	}
}

collectImports(modeDts.join("\n"), true);
for (const base of HELPERS.keys()) {
	collectImports(fs.readFileSync(path.join(emitted, `${base}.d.ts`), "utf8"));
}


/**
 * Rewrites the emit's `import("./x.ts").Y` references into ordinary named imports.
 */
for (const [name, decl] of emittedMembers) {
	const rewritten = decl.replace(/import\("([^"]+)"\)\.([A-Za-z_$][\w$]*)/g, (_, from, type) => {
		if (!imports.has(from)) imports.set(from, new Set());
		if (ownModules.has(from)) ownModules.add(from);
		imports.get(from).add(type);
		return type;
	});
	if (rewritten !== decl) emittedMembers.set(name, rewritten);
}


/**
 * One import per module. The first module offering a name wins; the class's own header is read
 * first.
 */
const claimed = new Set();
const importLines = [...imports]
	.sort(([a], [b]) => (ownModules.has(a) === ownModules.has(b) ? a.localeCompare(b) : ownModules.has(a) ? -1 : 1))
	.flatMap(([from, names]) => {
		const kept = [...names].sort().filter((name) => !claimed.has(name));
		for (const name of kept) claimed.add(name);
		const alias = namespaces.get(from);
		return [alias ? `import type * as ${alias} from "${from}";` : null, kept.length ? `import type { ${kept.join(", ")} } from "${from}";` : null].filter(
			Boolean,
		);
	});

/** Indents any unindented JSDoc lines of a member so they nest under the interface. */
function indentDoc(decl) {
	return decl
		.split("\n")
		.map((line) => (line.startsWith("/**") || line.startsWith(" *") ? `\t${line}` : line))
		.join("\n");
}

// --- 5. write --------------------------------------------------------------

const sorted = [...emittedMembers].sort(([a], [b]) => a.localeCompare(b));
const names = sorted.map(([n]) => n);

const header = `/**
 * The surface \`modes/interactive/\` helper modules see when they read \`this\`.
 *
 * The helper modules annotate \`this: InteractiveHost\`; the class declares
 * \`implements InteractiveHost\`, so a missing or mismatched member fails \`tsc\`.
 *
 * GENERATED by \`packages/coding-agent/scripts/gen-interactive-host.mjs\` — do not hand-edit.
 * Re-run it after changing any of the helper modules or the class's instance members.
 */

${importLines.join("\n")}

export interface InteractiveHost {
${sorted.map(([, decl]) => indentDoc(decl)).join("\n\n")}
}
`;

fs.writeFileSync(outFile, header);
fs.rmSync(work, { recursive: true, force: true });

console.log(`wrote ${path.relative(repo, outFile)}`);
console.log(`members: ${sorted.length}`);
const fromHelpers = sorted.filter(([n]) => /^\t[A-Za-z_$][\w$]*(<[^>]*>)?\(/.test(emittedMembers.get(n))).length;
console.log(`  ${fromHelpers} callable, ${sorted.length - fromHelpers} fields`);
process.stdout.write(`first: ${names.slice(0, 6).join(", ")}\nlast:  ${names.slice(-6).join(", ")}\n`);
