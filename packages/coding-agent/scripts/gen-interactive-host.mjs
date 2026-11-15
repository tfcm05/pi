/**
 * Generates `src/modes/interactive/interactive-host.ts`, the surface the
 * `modes/interactive/` helper modules are written against.
 *
 * It emits declarations to a temp directory and reads `interactive-mode.d.ts`, so member types
 * come from the compiler. Forwarders that refer to a helper module are rewritten from that
 * helper's own `.d.ts`, dropping its `this` parameter.
 *
 * Run: node packages/coding-agent/scripts/gen-interactive-host.mjs [--check]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createScanner, LanguageVariant, SyntaxKind as K } from "typescript/unstable/ast";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const pkg = path.join(repo, "packages/coding-agent");
const modeDir = path.join(pkg, "src/modes/interactive");
const modeSplitDir = path.join(modeDir, "mode");
const outFile = path.join(modeSplitDir, "interactive-host.ts");

const checkMode = process.argv.includes("--check");
// Reports stay write-mode-only; the check verdict is a single stdout/stderr line at the end.
if (checkMode) console.log = () => {};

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

const emitted = path.join(dtsDir, "packages/coding-agent/src/modes/interactive/mode");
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

const SLICES = [
	["interactive-format.ts", "InteractiveFormatHost"],
	["interactive-status.ts", "InteractiveStatusHost"],
	["interactive-extension-ui.ts", "InteractiveExtensionUiHost"],
	["interactive-render.ts", "InteractiveRenderHost"],
	["interactive-lifecycle.ts", "InteractiveLifecycleHost"],
	["interactive-selectors.ts", "InteractiveSelectorsHost"],
	["interactive-event.ts", "InteractiveEventHost"],
	["interactive-commands.ts", "InteractiveCommandsHost"],
	["interactive-editor.ts", "InteractiveEditorHost"],
	["interactive-ui-helpers.ts", "InteractiveUiHelpersHost"],
];


/** Names after `host.` / `host?.` in one sibling. `host` is the parameter these modules take. */
function hostMembersUsed(file) {
	const text = fs.readFileSync(file, "utf8");
	return [...scanHostMembersInRange(text, 0, text.length, file)].sort();
}

function lineAt(text, index) {
	return text.slice(0, index).split("\n").length;
}

function skipWhitespace(text, i) {
	while (i < text.length && /\s/.test(text[i])) i++;
	return i;
}

function skipStringLiteral(text, i) {
	const q = text[i];
	i++;
	while (i < text.length) {
		if (text[i] === "\\") {
			i += 2;
			continue;
		}
		if (text[i] === q) return i + 1;
		i++;
	}
	return i;
}

function skipGenericAngle(text, i) {
	i = skipWhitespace(text, i);
	if (text[i] !== "<") return i;
	let depth = 0;
	for (; i < text.length; i++) {
		const ch = text[i];
		if (ch === '"' || ch === "'" || ch === "`") {
			i = skipStringLiteral(text, i) - 1;
			continue;
		}
		if (ch === "<") depth++;
		else if (ch === ">") {
			depth--;
			if (depth === 0) return i + 1;
		}
	}
	return i;
}

function findMatchingParen(text, openIdx) {
	let depth = 0;
	for (let i = openIdx; i < text.length; i++) {
		const ch = text[i];
		if (ch === '"' || ch === "'" || ch === "`") {
			i = skipStringLiteral(text, i) - 1;
			continue;
		}
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function skipTypeAnnotation(text, start) {
	let i = skipWhitespace(text, start);
	if (text[i] === "{") {
		const close = findMatchingBrace(text, i);
		if (close < 0) return start;
		const next = skipWhitespace(text, close);
		if (text[next] === "{") return next;
		return close;
	}
	let angle = 0;
	let paren = 0;
	let bracket = 0;
	for (; i < text.length; i++) {
		const ch = text[i];
		if (ch === '"' || ch === "'" || ch === "`") {
			i = skipStringLiteral(text, i) - 1;
			continue;
		}
		if (ch === "<") angle++;
		else if (ch === ">" && angle > 0) angle--;
		else if (ch === "(") paren++;
		else if (ch === ")" && paren > 0) paren--;
		else if (ch === "[") bracket++;
		else if (ch === "]" && bracket > 0) bracket--;
		else if (ch === "{" && angle === 0 && paren === 0 && bracket === 0) return i;
	}
	return i;
}

function skipReturnTypeToBody(text, afterParams) {
	let i = skipWhitespace(text, afterParams + 1);
	if (text[i] === ":") {
		i = skipTypeAnnotation(text, i + 1);
	} else if (text[i] !== "{") {
		return -1;
	}
	i = skipWhitespace(text, i);
	return text[i] === "{" ? i : -1;
}

/**
 * Position after the `}` matching the `{` at openIdx, or -1. Token-based: the char-level
 * walker mis-paired on apostrophes in comments, regex literals, and nested templates.
 * Scans from 0 so regex/template state at openIdx is right; O(file) per call.
 */
function findMatchingBrace(text, openIdx) {
	const sc = createScanner(true, LanguageVariant.Standard);
	sc.setText(text);
	const regexPrev = new Set([
		K.OpenBraceToken, K.OpenParenToken, K.OpenBracketToken, K.CommaToken, K.SemicolonToken,
		K.ColonToken, K.EqualsToken, K.BarBarToken, K.AmpersandAmpersandToken, K.QuestionQuestionToken,
		K.PlusToken, K.MinusToken, K.TildeToken, K.ExclamationToken, K.ReturnKeyword, K.ThrowKeyword,
		K.TypeOfKeyword, K.VoidKeyword, K.DeleteKeyword, K.AwaitKeyword, K.YieldKeyword, K.CaseKeyword,
		K.ElseKeyword, K.EqualsGreaterThanToken, K.QuestionToken,
	]);
	const OB = K.OpenBraceToken;
	const CB = K.CloseBraceToken;
	let prev = -1;
	let brace = 0;
	const interp = [];
	let target = -1;
	while (true) {
		let k = sc.scan();
		if (k === K.EndOfFile) return -1;
		if ((k === K.SlashToken || k === K.SlashEqualsToken) && (prev < 0 || regexPrev.has(prev))) k = sc.reScanSlashToken();
		if (k === K.GreaterThanToken) k = sc.reScanGreaterToken();
		if (k === K.LessThanToken) k = sc.reScanLessThanToken();
		if (k === K.TemplateHead || k === K.TemplateMiddle) interp.push(brace);
		if (k === CB && interp.length && brace === interp[interp.length - 1]) {
			const pos = sc.getTokenStart();
			sc.setText(text);
			sc.resetTokenState(pos);
			k = sc.reScanTemplateToken(false);
			interp.pop();
			if (k === K.TemplateMiddle) interp.push(brace);
			prev = k;
			continue;
		}
		if (k === OB) {
			brace++;
			if (target < 0 && sc.getTokenStart() === openIdx) target = brace;
		} else if (k === CB) {
			brace--;
			if (target >= 0 && brace === target - 1) return sc.getTokenEnd();
		}
		prev = k;
	}
}

function scanHostMembersInRange(text, rangeStart, rangeEnd, fileLabel) {
	const sc = createScanner(true, LanguageVariant.Standard);
	sc.setText(text);
	const regexPrev = new Set([
		K.OpenBraceToken, K.OpenParenToken, K.OpenBracketToken, K.CommaToken, K.SemicolonToken,
		K.ColonToken, K.EqualsToken, K.BarBarToken, K.AmpersandAmpersandToken, K.QuestionQuestionToken,
		K.PlusToken, K.MinusToken, K.TildeToken, K.ExclamationToken, K.ReturnKeyword, K.ThrowKeyword,
		K.TypeOfKeyword, K.VoidKeyword, K.DeleteKeyword, K.AwaitKeyword, K.YieldKeyword, K.CaseKeyword,
		K.ElseKeyword, K.EqualsGreaterThanToken, K.QuestionToken,
	]);
	const OB = K.OpenBraceToken;
	const CB = K.CloseBraceToken;
	let prev = -1;
	let brace = 0;
	const interp = [];
	const used = new Set();
	const unknown = [];
	let expectDot = false;
	let expectMember = false;
	while (true) {
		let k = sc.scan();
		if (k === K.EndOfFile) break;
		// The full normalization pipeline runs for every token up to rangeEnd: skipping the
		// rescan/template-dance for pre-range tokens corrupts tokenization (a template `}` left
		// un-rescanned makes the scanner swallow the next backtick into a bogus template token).
		if ((k === K.SlashToken || k === K.SlashEqualsToken) && (prev < 0 || regexPrev.has(prev))) k = sc.reScanSlashToken();
		if (k === K.GreaterThanToken) k = sc.reScanGreaterToken();
		if (k === K.LessThanToken) k = sc.reScanLessThanToken();
		const tokStart = sc.getTokenStart();
		const tokEnd = sc.getTokenEnd();
		if (tokStart >= rangeEnd) break;
		if (k === K.TemplateHead || k === K.TemplateMiddle) interp.push(brace);
		if (k === CB && interp.length && brace === interp[interp.length - 1]) {
			const pos = sc.getTokenStart();
			sc.setText(text);
			sc.resetTokenState(pos);
			k = sc.reScanTemplateToken(false);
			interp.pop();
			if (k === K.TemplateMiddle) interp.push(brace);
			prev = k;
			expectDot = false;
			expectMember = false;
			continue;
		}
		if (k === OB) brace++;
		else if (k === CB) brace--;
		if (expectMember && k === K.Identifier) {
			if (tokEnd > rangeStart) {
				const name = sc.getTokenText();
				if (emittedMembers.has(name)) used.add(name);
				else if (fileLabel) unknown.push(`${path.basename(String(fileLabel))} host.${name}`);
			}
			expectMember = false;
			prev = k;
			continue;
		}
		if (expectDot && (k === K.DotToken || k === K.QuestionDotToken)) {
			expectMember = true;
			expectDot = false;
			prev = k;
			continue;
		}
		expectDot = false;
		expectMember = false;
		if (k === K.Identifier && sc.getTokenText() === "host" && prev !== K.DotToken && prev !== K.QuestionDotToken) {
			expectDot = true;
		}
		prev = k;
	}
	if (unknown.length && fileLabel) {
		console.error(unknown.join("\n"));
		throw new Error("host member scan saw names that are not on InteractiveHost");
	}
	return used;
}

function listInteractiveModuleFiles() {
	return fs
		.readdirSync(modeSplitDir)
		.filter((name) => name.startsWith("interactive-") && name.endsWith(".ts") && name !== "interactive-host.ts")
		.sort();
}

function parseModuleImports(text) {
	const namespaces = new Map();
	const named = new Map();
	const importRe =
		/import\s+(?:type\s+)?(?:\*\s+as\s+([A-Za-z_$][\w$]*)|\{([\s\S]*?)\})\s+from\s+"\.\/(interactive-[^"]+\.ts)"/g;
	let m;
	while ((m = importRe.exec(text))) {
		const from = m[3];
		if (m[1]) namespaces.set(m[1], from);
		if (m[2]) {
			for (const part of m[2].split(",")) {
				const trimmed = part.trim().replace(/^type\s+/, "");
				if (!trimmed) continue;
				const asMatch = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(trimmed);
				if (!asMatch) continue;
				const exportName = asMatch[1];
				const local = asMatch[2] || exportName;
				named.set(local, { basename: from, exportName });
			}
		}
	}
	return { namespaces, named };
}

function buildFunctionIndex(moduleFiles) {
	const exported = new Map();
	const all = new Map();
	for (const basename of moduleFiles) {
		const text = fs.readFileSync(path.join(modeSplitDir, basename), "utf8");
		const exp = new Set();
		const every = new Set();
		const re = /^(export\s+)?(async\s+)?function\s+([A-Za-z_$][\w$]*)/gm;
		let m;
		while ((m = re.exec(text))) {
			every.add(m[3]);
			if (m[1]) exp.add(m[3]);
		}
		exported.set(basename, exp);
		all.set(basename, every);
	}
	return { exported, all };
}

function findExportedHostFunctions(text, basename) {
	const fns = [];
	const re = /^(?:export\s+)?(async\s+)?function\s+([A-Za-z_$][\w$]*)/gm;
	let m;
	while ((m = re.exec(text))) {
		const name = m[2];
		let i = m.index + m[0].length;
		i = skipGenericAngle(text, i);
		i = skipWhitespace(text, i);
		if (text[i] !== "(") continue;
		const paramsEnd = findMatchingParen(text, i);
		if (paramsEnd < 0) continue;
		const params = text.slice(i + 1, paramsEnd);
		if (!/^\s*host\s*:/m.test(params)) continue;
		const bodyOpen = skipReturnTypeToBody(text, paramsEnd);
		if (bodyOpen < 0) continue;
		const bodyEnd = findMatchingBrace(text, bodyOpen);
		if (bodyEnd < 0) continue;
		fns.push({
			basename,
			name,
			key: `${basename}:${name}`,
			bodyStart: bodyOpen,
			bodyEnd,
			line: lineAt(text, m.index),
		});
	}
	return fns;
}

/**
 * All tokens in [rangeStart, rangeEnd) with full scanner normalization. The rescan/template
 * pipeline must run for every token from 0 — skipping it for pre-range tokens corrupts
 * tokenization (a template `}` left un-rescanned swallows the next backtick).
 */
function tokenizeRange(text, rangeStart, rangeEnd) {
	const sc = createScanner(true, LanguageVariant.Standard);
	sc.setText(text);
	const regexPrev = new Set([
		K.OpenBraceToken, K.OpenParenToken, K.OpenBracketToken, K.CommaToken, K.SemicolonToken,
		K.ColonToken, K.EqualsToken, K.BarBarToken, K.AmpersandAmpersandToken, K.QuestionQuestionToken,
		K.PlusToken, K.MinusToken, K.TildeToken, K.ExclamationToken, K.ReturnKeyword, K.ThrowKeyword,
		K.TypeOfKeyword, K.VoidKeyword, K.DeleteKeyword, K.AwaitKeyword, K.YieldKeyword, K.CaseKeyword,
		K.ElseKeyword, K.EqualsGreaterThanToken, K.QuestionToken,
	]);
	const tokens = [];
	let prev = -1;
	let brace = 0;
	const interp = [];
	while (true) {
		let k = sc.scan();
		if (k === K.EndOfFile) break;
		if ((k === K.SlashToken || k === K.SlashEqualsToken) && (prev < 0 || regexPrev.has(prev))) k = sc.reScanSlashToken();
		if (k === K.GreaterThanToken) k = sc.reScanGreaterToken();
		if (k === K.LessThanToken) k = sc.reScanLessThanToken();
		if (sc.getTokenStart() >= rangeEnd) break;
		if (k === K.TemplateHead || k === K.TemplateMiddle) interp.push(brace);
		if (k === K.CloseBraceToken && interp.length && brace === interp[interp.length - 1]) {
			const pos = sc.getTokenStart();
			sc.setText(text);
			sc.resetTokenState(pos);
			k = sc.reScanTemplateToken(false);
			interp.pop();
			if (k === K.TemplateMiddle) interp.push(brace);
			prev = k;
			continue;
		}
		if (k === K.OpenBraceToken) brace++;
		else if (k === K.CloseBraceToken) brace--;
		if (sc.getTokenEnd() > rangeStart) {
			tokens.push({ kind: k, start: sc.getTokenStart(), end: sc.getTokenEnd(), text: sc.getTokenText() });
		}
		prev = k;
	}
	return tokens;
}

/** Callee of the call whose `(` is tokens[idx], from the identifier(s) right before it. */
function calleeFromTokens(tokens, idx) {
	const t = tokens[idx - 1];
	if (!t || t.kind !== K.Identifier) return null;
	if (tokens[idx - 2]?.kind === K.NewKeyword) return null; // constructor call, not a module edge
	const prevKind = tokens[idx - 2]?.kind;
	if (prevKind === K.DotToken || prevKind === K.QuestionDotToken) {
		const ns = tokens[idx - 3];
		if (ns && ns.kind === K.Identifier) return { qualifier: ns.text, name: t.text };
		return null;
	}
	return { qualifier: null, name: t.text };
}

function resolveCalleeToken(callee, imports, basename, exportIndex) {
	if (callee.qualifier !== null) {
		const mod = imports.namespaces.get(callee.qualifier);
		if (mod && exportIndex.exported.get(mod)?.has(callee.name)) {
			return { targetKey: `${mod}:${callee.name}`, label: `${callee.qualifier}.${callee.name}` };
		}
		return null;
	}
	const imp = imports.named.get(callee.name);
	if (imp) {
		if (exportIndex.exported.get(imp.basename)?.has(imp.exportName)) {
			return { targetKey: `${imp.basename}:${imp.exportName}`, label: callee.name };
		}
		return null;
	}
	if (exportIndex.all.get(basename)?.has(callee.name)) {
		return { targetKey: `${basename}:${callee.name}`, label: callee.name };
	}
	return null;
}

/**
 * Edges caller -> host-taking module function for every call in [bodyStart, bodyEnd) that
 * passes `host` as a bare top-level argument. Token-based: the previous char-level paren
 * walk desynced on parens inside comments/regexes and skipped real edges.
 */
function findHostPassingEdges(text, bodyStart, bodyEnd, imports, basename, exportIndex, warnings) {
	const tokens = tokenizeRange(text, bodyStart, bodyEnd);
	const match = new Map();
	const stack = [];
	for (let idx = 0; idx < tokens.length; idx++) {
		const t = tokens[idx];
		if (t.kind === K.OpenParenToken || t.kind === K.OpenBraceToken || t.kind === K.OpenBracketToken) stack.push(idx);
		else if (t.kind === K.CloseParenToken || t.kind === K.CloseBraceToken || t.kind === K.CloseBracketToken) {
			for (let j = stack.length - 1; j >= 0; j--) {
				const o = tokens[stack[j]];
				const pair =
					(o.kind === K.OpenParenToken && t.kind === K.CloseParenToken) ||
					(o.kind === K.OpenBraceToken && t.kind === K.CloseBraceToken) ||
					(o.kind === K.OpenBracketToken && t.kind === K.CloseBracketToken);
				if (pair) {
					match.set(stack[j], idx);
					stack.length = j;
					break;
				}
			}
		}
	}
	const edges = [];
	for (let idx = 0; idx < tokens.length; idx++) {
		const t = tokens[idx];
		if (t.kind !== K.OpenParenToken) continue;
		const close = match.get(idx);
		if (close === undefined) continue;
		let paren = 1;
		let braceDepth = 0;
		let bracket = 0;
		let passes = false;
		for (let j = idx + 1; j < close; j++) {
			const u = tokens[j];
			if (u.kind === K.OpenParenToken) paren++;
			else if (u.kind === K.CloseParenToken) paren--;
			else if (u.kind === K.OpenBraceToken) braceDepth++;
			else if (u.kind === K.CloseBraceToken) braceDepth--;
			else if (u.kind === K.OpenBracketToken) bracket++;
			else if (u.kind === K.CloseBracketToken) bracket--;
			else if (u.kind === K.Identifier && u.text === "host" && paren === 1 && braceDepth === 0 && bracket === 0) {
				const pv = tokens[j - 1];
				const nx = tokens[j + 1];
				// `host.member` reads off the host; only a standalone `host` argument hands it over.
				if (
					(!pv || (pv.kind !== K.DotToken && pv.kind !== K.QuestionDotToken)) &&
					(!nx || (nx.kind !== K.DotToken && nx.kind !== K.QuestionDotToken))
				) {
					passes = true;
					break;
				}
			}
		}
		if (!passes) continue;
		const callee = calleeFromTokens(tokens, idx);
		if (!callee) continue;
		if (callee.qualifier !== null && !imports.namespaces.has(callee.qualifier)) continue; // local method call
		const resolved = resolveCalleeToken(callee, imports, basename, exportIndex);
		if (resolved) edges.push(resolved);
		else {
			const label = callee.qualifier ? `${callee.qualifier}.${callee.name}` : callee.name;
			warnings.push(`${basename}:${lineAt(text, t.start)} ${label}(host, …)`);
		}
	}
	return edges;
}

function computeNeedsFixpoint(allFns, fnDirect, fnEdges) {
	const needs = new Map();
	const prov = new Map();
	for (const fn of allFns) {
		needs.set(fn.key, new Set(fnDirect.get(fn.key) ?? []));
		prov.set(fn.key, new Map());
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const fn of allFns) {
			for (const edge of fnEdges.get(fn.key) ?? []) {
				const calleeNeeds = needs.get(edge.targetKey);
				if (!calleeNeeds) continue;
				const callerNeeds = needs.get(fn.key);
				const callerProv = prov.get(fn.key);
				for (const m of calleeNeeds) {
					if (!callerNeeds.has(m)) {
						callerNeeds.add(m);
						callerProv.set(m, edge.label);
						changed = true;
					}
				}
			}
		}
	}
	return { needs, prov };
}

function detectHostEdgeCycles(allFns, fnEdges) {
	const adj = new Map();
	for (const fn of allFns) adj.set(fn.key, []);
	for (const fn of allFns) {
		for (const edge of fnEdges.get(fn.key) ?? []) {
			// Self-recursion is not a wave-blocking cycle; the fixpoint already handles it.
			if (edge.targetKey !== fn.key) adj.get(fn.key).push(edge.targetKey);
		}
	}
	const cycles = [];
	const visiting = new Set();
	const visited = new Set();
	const stack = [];
	function dfs(node) {
		if (visited.has(node)) return;
		if (visiting.has(node)) {
			const idx = stack.indexOf(node);
			if (idx >= 0) cycles.push(stack.slice(idx).concat(node));
			return;
		}
		visiting.add(node);
		stack.push(node);
		for (const next of adj.get(node) ?? []) dfs(next);
		stack.pop();
		visiting.delete(node);
		visited.add(node);
	}
	for (const fn of allFns) dfs(fn.key);
	return cycles;
}

function computeModulePickSets(sliceBasenames, allFns, needs, moduleHostEdges, emittedMemberNames) {
	const moduleUnion = new Map();
	for (const basename of sliceBasenames) {
		moduleUnion.set(basename, new Set());
	}
	for (const fn of allFns) {
		if (!moduleUnion.has(fn.basename)) continue;
		for (const m of needs.get(fn.key) ?? []) {
			if (emittedMemberNames.has(m)) moduleUnion.get(fn.basename).add(m);
		}
	}
	const pickSet = new Map();
	for (const basename of sliceBasenames) {
		pickSet.set(basename, new Set(moduleUnion.get(basename)));
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const basename of sliceBasenames) {
			const fromSet = pickSet.get(basename);
			for (const toMod of moduleHostEdges.get(basename) ?? []) {
				const toPick = pickSet.get(toMod);
				if (!toPick) continue;
				for (const m of toPick) {
					if (!fromSet.has(m)) {
						fromSet.add(m);
						changed = true;
					}
				}
			}
		}
	}
	return { moduleUnion, pickSet };
}

function moduleClosureForFile(basename, pickSet, emittedMemberNames) {
	const closure = new Set();
	for (const m of pickSet.get(basename) ?? []) {
		if (!emittedMemberNames.has(m)) {
			console.warn(`closure skip ${basename}: host.${m} not on InteractiveHost`);
			continue;
		}
		closure.add(m);
	}
	return closure;
}

function addedMemberProvenance(m, file, allFns, fnDirect, needs, prov, moduleHostEdges, pickSet) {
	const labels = new Set();
	for (const fn of allFns) {
		if (fn.basename !== file) continue;
		if ((needs.get(fn.key)?.has(m) ?? false) && !(fnDirect.get(fn.key)?.has(m) ?? false)) {
			labels.add(prov.get(fn.key)?.get(m) ?? "callee");
		}
	}
	if (labels.size === 0) {
		for (const toMod of [...(moduleHostEdges.get(file) ?? [])].sort()) {
			if (pickSet.get(toMod)?.has(m)) labels.add(toMod);
		}
	}
	return [...labels].sort().join(", ");
}

function computeWaveOrder(sliceBasenames, moduleEdges) {
	const modules = [...sliceBasenames];
	const modSet = new Set(modules);
	const deps = new Map(modules.map((m) => [m, new Set()]));
	for (const [from, toSet] of moduleEdges) {
		if (!modSet.has(from)) continue;
		for (const toMod of toSet) {
			if (modSet.has(toMod)) deps.get(from).add(toMod);
		}
	}
	const waves = [];
	const placed = new Set();
	const remaining = new Set(modules);
	while (remaining.size) {
		const wave = [...remaining].filter((m) => {
			for (const d of deps.get(m) ?? []) {
				if (remaining.has(d)) return false;
			}
			return true;
		});
		if (!wave.length) {
			return { waves: null, cyclic: [...remaining].sort() };
		}
		wave.sort();
		waves.push(wave);
		for (const m of wave) {
			remaining.delete(m);
			placed.add(m);
		}
	}
	return { waves, cyclic: [] };
}

// --- closure analysis ------------------------------------------------------

const interactiveModules = listInteractiveModuleFiles();
const exportIndex = buildFunctionIndex(interactiveModules);
const allHostFns = [];
const fnDirect = new Map();
const fnEdges = new Map();
const unresolvedCallees = [];

for (const basename of interactiveModules) {
	const filePath = path.join(modeSplitDir, basename);
	const text = fs.readFileSync(filePath, "utf8");
	const imports = parseModuleImports(text);
	const fns = findExportedHostFunctions(text, basename);
	for (const fn of fns) {
		allHostFns.push(fn);
		const direct = scanHostMembersInRange(text, fn.bodyStart, fn.bodyEnd, null);
		fnDirect.set(fn.key, direct);
		const edges = findHostPassingEdges(text, fn.bodyStart, fn.bodyEnd, imports, basename, exportIndex, unresolvedCallees);
		fnEdges.set(
			fn.key,
			edges.map((e) => ({ targetKey: e.targetKey, label: e.label })),
		);
	}
}

const { needs, prov } = computeNeedsFixpoint(allHostFns, fnDirect, fnEdges);
const hostEdgeCycles = detectHostEdgeCycles(allHostFns, fnEdges);
const moduleHostEdges = new Map();
for (const fn of allHostFns) {
	for (const edge of fnEdges.get(fn.key) ?? []) {
		if (!moduleHostEdges.has(fn.basename)) moduleHostEdges.set(fn.basename, new Set());
		const toMod = edge.targetKey.split(":")[0];
		if (toMod !== fn.basename) moduleHostEdges.get(fn.basename).add(toMod);
	}
}

const sliceFiles = SLICES.map(([f]) => f);
const { pickSet } = computeModulePickSets(sliceFiles, allHostFns, needs, moduleHostEdges, emittedMembers);

const sliceProvExamples = new Map();

const sliceTypes = SLICES.map(([file, typeName]) => {
	const filePath = path.join(modeSplitDir, file);
	const directKeys = hostMembersUsed(filePath);
	const directSet = new Set(directKeys);
	const closureSet = moduleClosureForFile(file, pickSet, emittedMembers);
	const closureKeys = [...closureSet].sort();
	const added = closureKeys.filter((k) => !directSet.has(k));
	const examples = new Map();
	for (const m of added) {
		examples.set(
			m,
			addedMemberProvenance(m, file, allHostFns, fnDirect, needs, prov, moduleHostEdges, pickSet),
		);
	}
	sliceProvExamples.set(file, { direct: directKeys.length, closure: closureKeys.length, added, examples });
	console.log(`\n=== slice ${typeName} (${file}) ===`);
	console.log(`  direct → closure: ${directKeys.length} → ${closureKeys.length}`);
	for (const m of added.sort()) {
		console.log(`  + ${m} ← ${examples.get(m) || "?"}`);
	}
	const union = closureKeys.map((key) => `\t| "${key}"`).join("\n");
	return `/** Members ${file} needs on the host, including callees it passes host to. */\nexport type ${typeName} = Pick<\n\tInteractiveHost,\n${union}\n>;`;
}).join("\n\n");

console.log("\n=== module host-pass edges ===");
for (const from of [...sliceFiles].sort()) {
	const to = [...(moduleHostEdges.get(from) ?? [])].filter((t) => t !== from).sort();
	if (to.length) console.log(`  ${from} → ${to.join(", ")}`);
}

console.log("\n=== WAVE REPORT ===");
const wave = computeWaveOrder(sliceFiles, moduleHostEdges);
if (wave.waves) {
	wave.waves.forEach((group, i) => {
		console.log(`  wave ${i + 1}: ${group.join(", ")}`);
	});
} else {
	console.log(`  cycles force grouping; unresolved modules: ${wave.cyclic.join(", ")}`);
	console.log("  module host-pass edges among wave set:");
	for (const m of [...sliceFiles].sort()) {
		const to = [...(moduleHostEdges.get(m) ?? [])].filter((t) => t !== m).sort();
		if (to.length) console.log(`    ${m} → ${to.join(", ")}`);
	}
}

console.log("\n=== host-passing edge cycles (function-level) ===");
if (hostEdgeCycles.length) {
	for (const cyc of hostEdgeCycles) console.log(`  ${cyc.join(" → ")}`);
} else console.log("  none");

console.log("\n=== unresolved host-pass callees ===");
if (unresolvedCallees.length) {
	for (const w of unresolvedCallees) console.log(`  ${w}`);
} else console.log("  none");


const header = `/**
 * The surface \`modes/interactive/\` helper modules see when they read \`this\`.
 *
 * The helper modules annotate \`this: InteractiveHost\`; the class declares
 * \`implements InteractiveHost\`, so a missing or mismatched member fails \`tsc\`.
 *
 * Per-module aliases at the bottom are \`Pick\` slices of the members that sibling reads.
 *
 * GENERATED by \`packages/coding-agent/scripts/gen-interactive-host.mjs\` — do not hand-edit.
 * Re-run it after changing any of the helper modules or the class's instance members.
 */

${importLines.join("\n")}

export interface InteractiveHost {
${sorted.map(([, decl]) => indentDoc(decl)).join("\n\n")}
}

${sliceTypes}
`;

if (checkMode) {
	fs.rmSync(work, { recursive: true, force: true });
	const current = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
	if (current === header) {
		process.stdout.write(`OK interactive-host: generated product in sync (${path.relative(repo, outFile)})\n`);
	} else {
		console.error(`FAIL interactive-host: ${path.relative(repo, outFile)} is stale — re-run packages/coding-agent/scripts/gen-interactive-host.mjs`);
		process.exit(1);
	}
} else {
	fs.writeFileSync(outFile, header);
	fs.rmSync(work, { recursive: true, force: true });
	console.log(`wrote ${path.relative(repo, outFile)}`);
	console.log(`members: ${sorted.length}`);
	const fromHelpers = sorted.filter(([n]) => /^\t[A-Za-z_$][\w$]*(<[^>]*>)?\(/.test(emittedMembers.get(n))).length;
	console.log(`  ${fromHelpers} callable, ${sorted.length - fromHelpers} fields`);
	process.stdout.write(`first: ${names.slice(0, 6).join(", ")}\nlast:  ${names.slice(-6).join(", ")}\n`);
}
