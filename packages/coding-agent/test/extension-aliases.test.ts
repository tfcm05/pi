/**
 * Extension package aliases: bare `pi-*` names and each legacy scope must resolve
 * to the same bundled module, and the extension namespace must stay a strict
 * superset of the root contract. Scoped spellings come only from LEGACY_PACKAGE_SCOPES.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as compile from "typebox/compile";
import * as value from "typebox/value";
import * as host from "../src/api/extension-entry.ts";
import * as rootContract from "../src/index.ts";
import { getAliases, loadExtensionsCached } from "../src/core/extensions/host/loader.ts";
import { createVirtualModules } from "../src/core/extensions/host/virtual-modules.ts";
import { HOST_PROVIDED_EXTENSION_PACKAGES } from "../src/resources/resource-loader.ts";
import { THEME_KEYS } from "../src/ui-kit/theme/theme-global.ts";
import { ENV_AGENT_DIR, LEGACY_PACKAGE_SCOPES } from "../src/utils/storage/config.ts";

const VIRTUAL_MODULES = createVirtualModules(() => host);

/** Every aliasable entry point, plus the scoped spelling of each. */
const PACKAGE_KEYS = [
	"pi-coding-agent",
	"pi-coding-agent/compat",
	"pi-agent-core",
	"pi-tui",
	"pi-ai",
	"pi-ai/compat",
	"pi-ai/models",
	"pi-ai/oauth",
	"pi-ai/providers/all",
];
/** Top-level packages the host warns about when listed in extension dependencies. */
const HOST_TOP_LEVEL = ["pi-agent-core", "pi-ai", "pi-coding-agent", "pi-tui"];

const aliases = getAliases();
const typeOnlyNames = (surfaceSource: string): Set<string> => {
	const types = new Set<string>();
	const re = /export\s+(type\s+)?\{([\s\S]*?)\}\s+from/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(surfaceSource))) {
		const blockIsType = !!m[1];
		const body = m[2].replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
		for (const raw of body.split(",")) {
			const part = raw.trim();
			if (!part) continue;
			const mm = part.match(/^(type\s+)?(\w+)(?:\s+as\s+(type\s+)?(\w+))?$/);
			if (!mm) continue;
			if (blockIsType || mm[1] || mm[3]) types.add(mm[4] || mm[2]);
		}
	}
	return types;
};

test("enumeration and TypeBox aliases do not bind the coding-agent namespace", () => {
	let calls = 0;
	const modules = createVirtualModules(() => {
		calls++;
		return host;
	});
	assert.deepEqual(Object.keys(modules).sort(), Object.keys(aliases).sort());
	assert.equal(modules["typebox/compile"], compile);
	assert.equal(modules["@sinclair/typebox/compile"], compile);
	assert.equal(modules["typebox/value"], value);
	assert.equal(modules["@sinclair/typebox/value"], value);
	assert.equal(calls, 0);
	assert.equal(modules[`${LEGACY_PACKAGE_SCOPES[0]}pi-coding-agent/compat`], host);
	assert.equal(modules["pi-coding-agent"], host);
	assert.equal(calls, 1);
});

test("bare and scoped aliases point at the same module", () => {
	for (const key of PACKAGE_KEYS) {
		assert.ok(key in VIRTUAL_MODULES, `VIRTUAL_MODULES missing ${key}`);
		assert.ok(key in aliases, `getAliases missing ${key}`);
		for (const prefix of LEGACY_PACKAGE_SCOPES) {
			const scoped = `${prefix}${key}`;
			assert.ok(scoped in VIRTUAL_MODULES, `VIRTUAL_MODULES missing ${scoped}`);
			assert.ok(scoped in aliases, `getAliases missing ${scoped}`);
			assert.equal(VIRTUAL_MODULES[scoped], VIRTUAL_MODULES[key], `${scoped} must alias ${key}`);
			assert.equal(aliases[scoped], aliases[key], `getAliases ${scoped} must alias ${key}`);
		}
	}
});

test("the retired @mariozechner scope is gone", () => {
	for (const key of Object.keys(VIRTUAL_MODULES)) {
		assert.ok(!key.startsWith("@mariozechner/"), `VIRTUAL_MODULES still has ${key}`);
	}
	for (const key of Object.keys(aliases)) {
		assert.ok(!key.startsWith("@mariozechner/"), `getAliases still has ${key}`);
	}
	for (const name of HOST_PROVIDED_EXTENSION_PACKAGES) {
		assert.ok(!name.startsWith("@mariozechner/"), `HOST_PROVIDED still has ${name}`);
	}
});

test("legacy scopes are the only extra package spellings", () => {
	assert.ok(LEGACY_PACKAGE_SCOPES.length > 0);
	const extra = (keys: Iterable<string>) =>
		[...keys].filter((key) => key.startsWith("@") && !key.startsWith("@sinclair/"));
	for (const key of extra(Object.keys(VIRTUAL_MODULES))) {
		assert.ok(
			LEGACY_PACKAGE_SCOPES.some((scope) => key.startsWith(scope)),
			`VIRTUAL_MODULES has ${key} outside LEGACY_PACKAGE_SCOPES`,
		);
	}
	for (const key of extra(Object.keys(aliases))) {
		assert.ok(
			LEGACY_PACKAGE_SCOPES.some((scope) => key.startsWith(scope)),
			`getAliases has ${key} outside LEGACY_PACKAGE_SCOPES`,
		);
	}
	for (const name of extra(HOST_PROVIDED_EXTENSION_PACKAGES)) {
		assert.ok(
			LEGACY_PACKAGE_SCOPES.some((scope) => name.startsWith(scope)),
			`HOST_PROVIDED has ${name} outside LEGACY_PACKAGE_SCOPES`,
		);
	}
	assert.deepEqual(
		THEME_KEYS.map((key) => key.description),
		["pi-coding-agent:theme", ...LEGACY_PACKAGE_SCOPES.map((scope) => `${scope}pi-coding-agent:theme`)],
	);
});

test("host-provided packages cover bare and scoped top-level names", () => {
	for (const name of HOST_TOP_LEVEL) {
		assert.ok(HOST_PROVIDED_EXTENSION_PACKAGES.has(name), `HOST_PROVIDED missing bare ${name}`);
		for (const scope of LEGACY_PACKAGE_SCOPES) {
			assert.ok(HOST_PROVIDED_EXTENSION_PACKAGES.has(`${scope}${name}`), `HOST_PROVIDED missing ${scope}${name}`);
		}
		assert.ok(!HOST_PROVIDED_EXTENSION_PACKAGES.has(`@mariozechner/${name}`), `HOST_PROVIDED still has scoped ${name}`);
	}
});
test("extensions can resolve every name in the committed root contract", () => {
	const declaredTypes = typeOnlyNames(readFileSync(new URL("../src/api/public-surface.ts", import.meta.url), "utf8"));
	const keep: string[] = JSON.parse(readFileSync(new URL("../src/api/keep.json", import.meta.url), "utf8"));
	const unresolved = keep.filter((name) => !(name in host) && !declaredTypes.has(name));
	assert.deepEqual(unresolved, [], `extensions cannot resolve keep.json names: ${unresolved.join(", ")}`);

	const rootNames = Object.keys(rootContract);
	const notInExt = rootNames.filter((name) => !(name in host));
	assert.deepEqual(notInExt, [], `extension entry is missing root names: ${notInExt.join(", ")}`);
	assert.ok(
		Object.keys(host).length > rootNames.length,
		`extension entry must be a strict superset of the root (root ${rootNames.length}, ext ${Object.keys(host).length})`,
	);
});

test("coding-agent aliases resolve to the superset entry, /compat to the long tail", () => {
	assert.equal(VIRTUAL_MODULES["pi-coding-agent"], host);
	assert.equal(VIRTUAL_MODULES["pi-coding-agent/compat"], host);
	assert.match(aliases["pi-coding-agent"], /api[\\/]extension-entry\.js$/);
	assert.match(aliases["pi-coding-agent/compat"], /api[\\/]compat-surface\.js$/);
	for (const scope of LEGACY_PACKAGE_SCOPES) {
		assert.equal(VIRTUAL_MODULES[`${scope}pi-coding-agent`], host);
		assert.equal(VIRTUAL_MODULES[`${scope}pi-coding-agent/compat`], host);
		assert.match(aliases[`${scope}pi-coding-agent`], /api[\\/]extension-entry\.js$/);
		assert.match(aliases[`${scope}pi-coding-agent/compat`], /api[\\/]compat-surface\.js$/);
	}
});

function extensionDir(t: TestContext): string {
	const cwd = mkdtempSync(join(tmpdir(), "pi-ext-interop-"));
	const agent = process.env[ENV_AGENT_DIR];
	process.env[ENV_AGENT_DIR] = join(cwd, "agent");
	t.after(() => {
		if (agent === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = agent;
		rmSync(cwd, { recursive: true, force: true });
	});
	return cwd;
}

test("a new load in the same project sees edits without resetting a process-wide factory cache", async (t) => {
	const cwd = extensionDir(t);
	const entry = join(cwd, "extension.ts");
	for (const name of ["before", "after"]) {
		writeFileSync(entry, `export default (pi) => pi.registerFlag("${name}", { type: "boolean" });`);
		const result = await loadExtensionsCached([entry], cwd);
		assert.deepEqual(result.errors, []);
		assert.deepEqual([...result.extensions[0].flags.keys()], [name]);
	}
});

test("file loads isolate failed registrations and initialize repeated paths in order", async (t) => {
	const cwd = extensionDir(t);
	const entry = join(cwd, "extension.ts");
	const invalid = join(cwd, "invalid.ts");
	writeFileSync(invalid, "export default 0;");
	writeFileSync(entry, `let calls = 0;
		export default async pi => {
			const n = ++calls;
			pi.registerFlag(String(n), { type: "boolean", default: true });
			if (n === 1) throw new Error("first failed");
		}`);
	const result = await loadExtensionsCached([entry, invalid, entry, entry], cwd);
	assert.deepEqual(result.errors, [
		{ path: entry, error: "Failed to load extension: first failed" },
		{ path: invalid, error: `Extension does not export a valid factory function: ${invalid}` },
	]);
	assert.deepEqual(result.extensions.map((ext) => [...ext.flags.keys()]), [["2"], ["3"]]);
	assert.deepEqual([...result.runtime.flagValues.keys()], ["2", "3"]);
});

test("a symlink uses the target's format and dependencies but keeps the configured extension path", async (t) => {
	const cwd = extensionDir(t);
	const entry = join(cwd, "extension.ts");
	for (const [name, source] of [
		["first.cjs", `exports.default = pi => pi.registerFlag(require("./value.json"), { type: "boolean" });`],
		["second.ts", `import { flag } from "./value.js"; export default pi => pi.registerFlag(flag, { type: "boolean" });`],
	]) {
		const dir = join(cwd, name);
		mkdirSync(dir);
		writeFileSync(join(dir, name), source);
		writeFileSync(join(dir, "value.json"), JSON.stringify(name));
		writeFileSync(join(dir, "value.ts"), `export const flag = "${name}";`);
		rmSync(entry, { force: true });
		symlinkSync(join(dir, name), entry);
		const result = await loadExtensionsCached([entry], cwd);
		assert.deepEqual(result.errors, []);
		assert.equal(result.extensions[0].resolvedPath, entry);
		assert.deepEqual([...result.extensions[0].flags.keys()], [name]);
	}
});

test("a throwing static dependency runs once per revision, before the entry factory", async (t) => {
	const cwd = extensionDir(t);
	const entry = join(cwd, "extension.ts");
	const marker = join(cwd, "marker");
	writeFileSync(entry, `import "./init.js"; export default () => {};`);
	for (const value of ["a", "b"]) {
		writeFileSync(join(cwd, "init.ts"), `import { appendFileSync } from "node:fs";
			appendFileSync(${JSON.stringify(marker)}, "${value}"); throw new Error("init ${value}");`);
		const result = await loadExtensionsCached([entry], cwd);
		assert.equal(result.errors.length, 1);
		assert.ok(result.errors[0].error.includes(`init ${value}`));
	}
	assert.equal(readFileSync(marker, "utf8"), "ab");
});

test("a top-level exception is reported without rerunning extension side effects through jiti", async (t) => {
	const cwd = extensionDir(t);
	const entry = join(cwd, "throw.ts");
	const marker = join(cwd, "marker");
	writeFileSync(entry, `import { appendFileSync } from "node:fs";
		appendFileSync(${JSON.stringify(marker)}, "run");
		throw new Error("fixture failed");`);
	const result = await loadExtensionsCached([entry], cwd);
	assert.equal(result.errors.length, 1);
	assert.match(result.errors[0].error, /fixture failed/);
	assert.equal(readFileSync(marker, "utf8"), "run");
});

test("CommonJS globals work without replaying top-level effects", async (t) => {
	const cwd = extensionDir(t);
	writeFileSync(join(cwd, "package.json"), `{"type":"module"}`);
	for (const [name, expression] of [
		["dirname.ts", "__dirname"],
		["filename.js", "__filename"],
		["require.mjs", 'require("node:path").sep'],
		["require-reference.ts", "require"],
		["module.ts", "module.filename"],
		["alias.ts", 'require("pi-tui").Text'],
	]) {
		const entry = join(cwd, name);
		const marker = `${entry}.marker`;
		writeFileSync(entry, `import { appendFileSync } from "node:fs";
			appendFileSync(${JSON.stringify(marker)}, "run");
			const value = ${expression};
			export default (pi) => { if (value) pi.registerFlag("ok", { type: "boolean" }); };`);
		const result = await loadExtensionsCached([entry], cwd);
		assert.deepEqual(result.errors, []);
		assert.ok(result.extensions[0].flags.has("ok"));
		assert.equal(readFileSync(marker, "utf8"), "run", expression);
	}
});

test("a CommonJS entry refreshes on edit without a second native execution", async (t) => {
	const cwd = extensionDir(t);
	const entry = join(cwd, "extension.cjs");
	const marker = join(cwd, "marker");
	for (const name of ["first", "second"]) {
		writeFileSync(entry, `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "${name}");
			module.exports = pi => pi.registerFlag("${name}", { type: "boolean" });`);
		const result = await loadExtensionsCached([entry], cwd);
		assert.deepEqual(result.errors, []);
		assert.deepEqual([...result.extensions[0].flags.keys()], [name]);
	}
	assert.equal(readFileSync(marker, "utf8"), "firstsecond");
});

test("transpiled CommonJS factories keep their default export and refresh local JSON", async (t) => {
	const cwd = extensionDir(t);
	for (const ext of ["cjs", "js"]) {
		const entry = join(cwd, `extension.${ext}`);
		writeFileSync(entry, `Object.defineProperty(exports, "__esModule", { value: true });
			const config = require("./config.json");
			exports.default = pi => pi.registerFlag(config.name, { type: "boolean" });`);
		for (const name of ["before", "after"]) {
			writeFileSync(join(cwd, "config.json"), JSON.stringify({ name }));
			const result = await loadExtensionsCached([entry], cwd);
			assert.deepEqual(result.errors, [], ext);
			assert.deepEqual([...result.extensions[0].flags.keys()], [name], ext);
		}
	}
});

test("a mixed ESM dependency runs once and rechecks its local require on reload", async (t) => {
	const cwd = extensionDir(t);
	const entry = join(cwd, "extension.ts");
	const marker = join(cwd, "marker");
	writeFileSync(entry, `import { name } from "./dep.mjs"; export default pi => pi.registerFlag(name, { type: "boolean" });`);
	writeFileSync(join(cwd, "dep.mjs"), `import { appendFileSync } from "node:fs";
		appendFileSync(${JSON.stringify(marker)}, "run");
		export const name = require("./value.json").name;`);
	for (const name of ["first", "second"]) {
		writeFileSync(join(cwd, "value.json"), JSON.stringify({ name }));
		const result = await loadExtensionsCached([entry], cwd);
		assert.deepEqual(result.errors, []);
		assert.deepEqual([...result.extensions[0].flags.keys()], [name]);
	}
	assert.equal(readFileSync(marker, "utf8"), "runrun");
});

for (const mode of ["disabled", "fallback", "deferred"] as const) {
	test(`jiti ${mode}: local JS and JSON reload without replay or global cache eviction`, async (t) => {
		const cwd = extensionDir(t);
		const saved = process.env.PI_EXTENSION_CACHE;
		process.env.PI_EXTENSION_CACHE = mode === "disabled" ? "0" : "1";
		t.after(() => {
			if (saved === undefined) delete process.env.PI_EXTENSION_CACHE;
			else process.env.PI_EXTENSION_CACHE = saved;
		});
		const entry = join(cwd, "extension.ts");
		const marker = join(cwd, "marker");
		const config = join(cwd, "config.json");
		const require = createRequire(entry);
		mkdirSync(join(cwd, "node_modules", "dependency"), { recursive: true });
		writeFileSync(join(cwd, "node_modules", "dependency", "index.js"), `module.exports = {};`);
		const dependency = require("dependency") as { loaded?: boolean };
		dependency.loaded = true;
		writeFileSync(config, `{"name":"outside"}`);
		const outside: unknown = require(config);
		writeFileSync(join(cwd, "helper.cjs"), `module.exports = { config: require("./config.json") };`);
		writeFileSync(join(cwd, "mixed.mjs"), `import { appendFileSync } from "node:fs";
			appendFileSync(${JSON.stringify(marker)}, "run");
			export const config = require("./helper.cjs").config;`);
		writeFileSync(join(cwd, "local.cts"), `import { config } from "./mixed.mjs";
			if (!require("dependency").loaded) throw new Error("duplicate package");
			if (require("./config.json") !== config) throw new Error("duplicate JSON");
			export const name: string = config.name;`);
		writeFileSync(entry, mode === "deferred"
			? `export default async pi => {
				const file = "./local.cts";
				const { name } = await import(file);
				pi.registerFlag(name, { type: "boolean" });
			}`
			: `import { name } from "./local.cts"; export default pi => pi.registerFlag(name, { type: "boolean" });`);
		for (const name of ["first", "other"]) {
			writeFileSync(config, `\uFEFF${JSON.stringify({ name })}`);
			const result = await loadExtensionsCached([entry], cwd);
			assert.deepEqual(result.errors, []);
			assert.deepEqual([...result.extensions[0].flags.keys()], [name]);
			assert.equal(require(config), outside);
			assert.equal(require("dependency"), dependency);
		}
		assert.equal(readFileSync(marker, "utf8"), "runrun");
	});
}

test("jiti shares manifestless CommonJS dependencies with Node in either load order under an ESM parent", async (t) => {
	const cwd = extensionDir(t);
	const installed = join(cwd, "node_modules", "@scope", "extension");
	mkdirSync(join(installed, "src"), { recursive: true });
	const entry = join(installed, "src", "extension.cts");
	const require = createRequire(entry);
	const dir = join(cwd, "node_modules", "dependency");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(cwd, "package.json"), `{"type":"module"}`);
	writeFileSync(join(dir, "index.js"), `module.exports = { state: {}, default: 42 };`);
	writeFileSync(join(dir, "child.js"), `module.exports = { state: require("./initial.cts").state };`);
	writeFileSync(join(dir, "initial.cts"), `export const state: { count?: number } = {};`);
	const helper = join(installed, "helper.js");
	writeFileSync(helper, `module.exports = 0;`);
	assert.equal(require(helper), 0);
	const host = require("dependency") as { state: { ready?: boolean } };
	host.state.ready = true;
	writeFileSync(entry, `const dep = require("dependency");
		const child = require("dependency/child");
		export default async () => {
			if (!dep.state.ready) throw new Error("duplicate host dependency");
			if ((await import("dependency")).default.state !== dep.state) throw new Error("wrong import default");
			child.state.count = (child.state.count ?? 0) + 1;
			if (require("../helper.js") !== child.state.count) throw new Error("stale local helper");
		};`);
	for (const count of [1, 2]) {
		writeFileSync(helper, `module.exports = ${count};`);
		const result = await loadExtensionsCached([entry], cwd);
		assert.deepEqual(result.errors, []);
		assert.equal(require("dependency"), host);
		assert.deepEqual(require("dependency/child"), { state: { count } });
		assert.equal(require(helper), 0);
	}
});

test("a top-level dynamic link failure never replays an already executing graph", async (t) => {
	const cwd = extensionDir(t);
	const entry = join(cwd, "extension.ts");
	const marker = join(cwd, "marker");
	writeFileSync(entry, `import { appendFileSync } from "node:fs";
		appendFileSync(${JSON.stringify(marker)}, "run");
		await import("./missing"); export default () => {};`);
	const result = await loadExtensionsCached([entry], cwd);
	assert.equal(result.errors.length, 1);
	assert.match(result.errors[0].error, /missing/);
	assert.equal(readFileSync(marker, "utf8"), "run");
});

test("extension factories can use virtual aliases, CommonJS and jiti-only dependencies", async (t) => {
	const cwd = extensionDir(t);
	writeFileSync(join(cwd, "helper.cts"), `export const name: string = "compat";`);
	for (const [name, source] of [
		["host.ts", `import { Text } from "pi-tui";
			export default async (pi) => {
				const scoped = await import("${LEGACY_PACKAGE_SCOPES[0]}pi-tui");
				if (scoped.Text !== Text) throw new Error("duplicate host");
				pi.registerFlag("host", { type: "boolean" });
			};`],
		["common.cjs", `module.exports = pi => pi.registerFlag("common", { type: "boolean" });`],
		["compat.ts", `export default async (pi) => {
			const { name } = await import("./helper.cts");
			pi.registerFlag(name, { type: "boolean" });
		};`],
		["computed.ts", `export default async (pi) => {
			const file = "./helper.cts";
			const { name } = await import(file);
			if (name === "compat") pi.registerFlag("computed", { type: "boolean" });
		};`],
	]) {
		const entry = join(cwd, name);
		writeFileSync(entry, source);
		const result = await loadExtensionsCached([entry], cwd);
		assert.deepEqual(result.errors, [], name);
		assert.deepEqual([...result.extensions[0].flags.keys()], [name.split(".")[0]]);
	}
});
