/**
 * Extension package aliases: bare `pi-*` and `@earendil-works/pi-*` must resolve to the same
 * bundled module, and the extension namespace must stay a strict superset of the root contract.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as host from "../src/api/extension-entry.ts";
import * as rootContract from "../src/index.ts";
import { getAliases } from "../src/core/extensions/loader.ts";
import { VIRTUAL_MODULES, bindCodingAgentModule } from "../src/core/extensions/virtual-modules.ts";
import { HOST_PROVIDED_EXTENSION_PACKAGES } from "../src/resources/resource-loader.ts";

bindCodingAgentModule(host);

/** Every aliasable entry point, plus the scoped spelling of each. */
const PACKAGE_KEYS = [
	"pi-coding-agent",
	"pi-agent-core",
	"pi-tui",
	"pi-ai",
	"pi-ai/compat",
	"pi-ai/models",
	"pi-ai/oauth",
	"pi-ai/providers/all",
];
const SCOPED_PREFIXES = ["@earendil-works/"];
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

test("bare and scoped aliases point at the same module", () => {
	for (const key of PACKAGE_KEYS) {
		assert.ok(key in VIRTUAL_MODULES, `VIRTUAL_MODULES missing ${key}`);
		assert.ok(key in aliases, `getAliases missing ${key}`);
		for (const prefix of SCOPED_PREFIXES) {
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

test("host-provided packages cover bare and scoped top-level names", () => {
	for (const name of HOST_TOP_LEVEL) {
		assert.ok(HOST_PROVIDED_EXTENSION_PACKAGES.has(name), `HOST_PROVIDED missing bare ${name}`);
		assert.ok(HOST_PROVIDED_EXTENSION_PACKAGES.has(`@earendil-works/${name}`), `HOST_PROVIDED missing scoped ${name}`);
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
	assert.equal(VIRTUAL_MODULES["@earendil-works/pi-coding-agent"], host);
	assert.equal(VIRTUAL_MODULES["pi-coding-agent/compat"], host);
	assert.equal(VIRTUAL_MODULES["@earendil-works/pi-coding-agent/compat"], host);
	for (const key of ["pi-coding-agent", "@earendil-works/pi-coding-agent"]) {
		assert.match(aliases[key], /api[\\/]extension-entry\.js$/);
	}
	for (const key of ["pi-coding-agent/compat", "@earendil-works/pi-coding-agent/compat"]) {
		assert.match(aliases[key], /api[\\/]compat-surface\.js$/);
	}
});
