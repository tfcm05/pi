import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { type ExtensionModuleCacheOptions, importExtensionModuleWithCache } from "../src/core/extensions/host/module-cache.ts";
import { extensionHostState } from "../src/core/extensions/host/registrations.ts";

function createFixture(t: TestContext, files: Record<string, string>, entryRel = "src/index.ts") {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-cache-"));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const root = path.join(base, "fixture-ext");
	const cacheRoot = path.join(base, "cache");
	const objects = path.join(cacheRoot, "objects");
	const entry = path.join(root, entryRel);
	const write = (rel: string, content: string): void => {
		const target = path.join(root, rel);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content);
	};
	write("package.json", JSON.stringify({ name: "fixture-ext", type: "module" }));
	for (const [rel, content] of Object.entries(files)) write(rel, content);
	const load = async (options?: ExtensionModuleCacheOptions, file = entry) => {
		const mod = await importExtensionModuleWithCache(file, {
			cacheRoot,
			onDiagnostic: (message) => assert.fail(message),
			...options,
		});
		assert.ok(mod && typeof mod === "object" && "default" in mod && typeof mod.default === "function");
		return mod as { default: (...args: string[]) => unknown };
	};
	return { root, cacheRoot, objects, entry, write, load };
}

const EXTENSION_FILES = {
	"src/index.ts": `
import { greet } from "./greet";
import { label } from "./nested/module.ts";
type Ignored = { nope: string };
enum Mode { Fast = "fast" }
export default async function extension() {
	const lazy = await import("./lazy");
	return [greet, label, lazy.value, Mode.Fast, import.meta.url, null as Ignored | null];
}`,
	"src/greet.ts": `export const greet: string = "hello";`,
	"src/nested/module.ts": `export const label = "nested";`,
	"src/lazy.ts": `export const value = "lazy";`,
};

test("native graph resolves extensionless TS, enums and deferred imports without jiti", async (t) => {
	const { entry, objects, load } = createFixture(t, EXTENSION_FILES);
	const mod = await load();
	assert.equal(fs.readdirSync(objects).length, 3, "an unexecuted lazy module is not transpiled");
	assert.deepEqual(await mod.default(), ["hello", "nested", "lazy", "fast", pathToFileURL(entry).href, null]);
	assert.equal(fs.readdirSync(objects).length, 4);
	assert.equal(await load(), mod);
});

test("an enclosing package never scans generated objects, unrelated scripts or tests", async (t) => {
	const { root, load, write } = createFixture(t, {
		"src/index.ts": `export default () => 42;`,
		"scripts/dev.mjs": `import "./missing-module.js";`,
		"test/broken.ts": "invalid TypeScript",
	});
	const cacheRoot = path.join(root, "cache", "extensions");
	const first = await load({ cacheRoot });
	write("unrelated.ts", `throw new Error("unexpected");`);
	assert.equal(await load({ cacheRoot }), first);
	assert.equal(fs.readdirSync(path.join(cacheRoot, "objects")).length, 1);
});

for (const loose of [true, false]) {
	test(`${loose ? "loose" : "packaged"} graph detects same-size edits at the same mtime`, async (t) => {
		const { root, write, load, objects } = createFixture(t, {
			"src/index.ts": `import { value } from "./helper.js"; export default () => value;`,
			"src/helper.ts": `export const value = "one";`,
		});
		if (loose) fs.unlinkSync(path.join(root, "package.json"));
		const target = path.join(root, "src/helper.ts");
		const stamp = new Date(1700000000000);
		fs.utimesSync(target, stamp, stamp);
		const first = await load();
		assert.equal(first.default(), "one");
		const original = fs.readdirSync(objects);
		write("src/next.ts", `export const value = "two";`);
		fs.utimesSync(path.join(root, "src/next.ts"), stamp, stamp);
		fs.renameSync(path.join(root, "src/next.ts"), target);
		assert.equal((await load()).default(), "two");
		assert.equal(first.default(), "one");
		assert.equal(fs.readdirSync(objects).filter((name) => !original.includes(name)).length, 1);
		write("src/helper.js", `export const value = "three";`);
		assert.equal((await load()).default(), "three", "a newly created .js file takes precedence over .ts");
	});
}

test("byte validation matches the loader's UTF-8 decoding and detects in-place edits", async (t) => {
	const { entry, load } = createFixture(t, {}, "index.ts");
	const stamp = new Date(1700000000000);
	const write = (value: string) => {
		fs.writeFileSync(entry, Buffer.concat([Buffer.from(`export default () => "${value}"; // `), Buffer.from([0xff])]));
		fs.utimesSync(entry, stamp, stamp);
	};
	write("一");
	const first = await load();
	assert.equal(first.default(), "一");
	assert.equal(await load(), first);
	write("二");
	assert.equal((await load()).default(), "二");
});

test("local CommonJS and JSON imports refresh independently without changing older instances", async (t) => {
	const { load, write } = createFixture(t, {
		"src/index.ts": `import config from "./config.json" with { type: "json" };
			import helper, { label } from "./helper.cjs";
			export default () => [config.name, helper.label, label];`,
		"src/config.json": `{"name":"v1"}`,
		"src/helper.cjs": `exports.label = "a";`,
	});
	const first = await load();
	assert.deepEqual(first.default(), ["v1", "a", "a"]);
	assert.equal(await load(), first);
	write("src/config.json", `{"name":"v2"}`);
	const second = await load();
	assert.deepEqual(second.default(), ["v2", "a", "a"]);
	write("src/helper.cjs", `exports.label = "b";`);
	assert.deepEqual((await load()).default(), ["v2", "b", "b"]);
	assert.deepEqual(second.default(), ["v2", "a", "a"]);
	assert.deepEqual(first.default(), ["v1", "a", "a"]);
});

test("nested CommonJS requires are refreshed when only a local JSON dependency changes", async (t) => {
	const { load, write } = createFixture(t, {
		"src/index.ts": `import value from "./helper.cjs"; export default () => value;`,
		"src/helper.cjs": `module.exports = require("./value.json").name;`,
		"src/value.json": `{"name":"before"}`,
	});
	const first = await load();
	assert.equal(first.default(), "before");
	write("src/value.json", `{"name":"after"}`);
	assert.equal((await load()).default(), "after");
	assert.equal(first.default(), "before");
});

test("createRequire refreshes local dependencies without evicting installed packages", async (t) => {
	const { load, write } = createFixture(t, {
		"src/index.ts": `import { createRequire } from "node:module";
			const require = createRequire(import.meta.url);
			const value = require("./helper.cjs");
			export default () => [value, require("dependency")];`,
		"src/helper.cjs": `module.exports = require("./value.json").name;`,
		"src/value.json": `{"name":"before"}`,
		"node_modules/dependency/index.js": `module.exports = {};`,
	});
	const first = await load();
	const [before, dependency] = first.default() as unknown[];
	assert.equal(before, "before");
	assert.equal(await load(), first);
	write("src/value.json", `{"name":"after"}`);
	const [after, sameDependency] = (await load()).default() as unknown[];
	assert.equal(after, "after");
	assert.equal(sameDependency, dependency);
	assert.deepEqual(first.default(), ["before", dependency]);
});

test("CommonJS entries and dependencies resolve host aliases and recheck local requires", async (t) => {
	const { load, write, root } = createFixture(t, {
		"src/index.ts": `import read from "./entry.cjs"; export default read;`,
		"src/entry.cjs": `"use strict";
			const api = require("api");
			const value = require("./data.json");
			module.exports = function () { return [api.token, value.name, this === undefined]; };`,
		"src/data.json": `{"name":"before"}`,
	});
	const virtualModules = { api: { token: "host" } };
	for (const name of ["before", "after"]) {
		write("src/data.json", JSON.stringify({ name }));
		for (const file of ["index.ts", "entry.cjs"]) {
			const { default: read } = await load({ virtualModules }, path.join(root, "src", file));
			assert.deepEqual(read(), ["host", name, true]);
		}
	}
});

test("deferred CommonJS and JSON preserve the bytes pinned by each revision", async (t) => {
	const { load, write } = createFixture(t, {
		"src/index.ts": `export default async () => [
			(await import("./data.json", { with: { type: "json" } })).default.name,
			(await import("./value.cjs")).default,
			(await import("./nested.cjs")).default,
		];`,
		"src/data.json": `{"name":"old"}`,
		"src/value.cjs": `module.exports = 1;`,
		"src/nested.cjs": `module.exports = require("./data.json").name;`,
	});
	const old = await load();
	write("src/data.json", `{"name":"new"}`);
	write("src/value.cjs", `module.exports = 2;`);
	const latest = await load();
	assert.deepEqual(await latest.default(), ["new", 2, "new"]);
	assert.deepEqual(await old.default(), ["old", 1, "old"]);
	assert.deepEqual(await latest.default(), ["new", 2, "new"]);
});

test("revisions can share deferred text without consuming another revision's snapshot", async (t) => {
	const { load, write, root } = createFixture(t, {
		"src/index.ts": `export default async () => (await import("./lazy.js")).value;`,
		"src/lazy.ts": `export const value = "old";`,
	});
	const first = await load();
	write("src/index.ts", `export default async () => "second:" + (await import("./lazy.js")).value;`);
	const second = await load();
	write("src/lazy.ts", `export const value = "new";`);
	const third = await load();
	fs.rmSync(path.join(root, "src"), { recursive: true });
	assert.equal(await second.default(), "second:old");
	assert.equal(await first.default(), "old");
	assert.equal(await third.default(), "second:new");
});

test("literal lazy imports and their transitive dependencies survive upgrades and cache removal", async (t) => {
	const { entry, load, cacheRoot, root } = createFixture(t, {
		"src/index.ts": `export default async () => (await import("./lazy.js")).value;`,
		"src/lazy.ts": `export { value } from "./helper";`,
		"src/helper.ts": `export const value = "one";`,
	});
	const first = await load();
	const child = path.join(root, "update.mjs");
	const moduleUrl = new URL("../src/core/extensions/host/module-cache.ts", import.meta.url);
	fs.writeFileSync(child, `
		import { writeFileSync, rmSync } from "node:fs";
		import { importExtensionModuleWithCache } from ${JSON.stringify(moduleUrl.href)};
		const [entry, cacheRoot, helper] = process.argv.slice(2);
		for (const value of ["two", "three", "four"]) {
			writeFileSync(helper, 'export const value = "' + value + '";');
			const mod = await importExtensionModuleWithCache(entry, { cacheRoot });
			if (await mod.default() !== value) throw new Error("stale module");
		}
		rmSync(cacheRoot, { recursive: true });
	`);
	execFileSync(process.execPath, ["--no-warnings", child, entry, cacheRoot, path.join(root, "src/helper.ts")]);
	assert.equal(await (await load()).default(), "four");
	fs.rmSync(path.join(root, "src"), { recursive: true });
	assert.equal(await first.default(), "one");
});

test("identical source shares transformed text, never ESM state or the original location", async (t) => {
	const source = `let calls = 0; export default () => [++calls, import.meta.filename];`;
	const { root, load, objects, entry } = createFixture(t, { "src/index.ts": source, "other/index.ts": source });
	const other = path.join(root, "other/index.ts");
	const [a, b] = await Promise.all([load(), load({}, other)]);
	assert.deepEqual(a.default(), [1, entry]);
	assert.deepEqual(b.default(), [1, other]);
	assert.deepEqual(a.default(), [2, entry]);
	assert.equal(fs.readdirSync(objects).length, 1);
});

test("validated graphs reuse the live namespace without another entry resolution", async (t) => {
	const { entry, load, write } = createFixture(t, {
		"src/index.ts": `import { name } from "./name.ts";
			let read = () => { read = () => name + "!"; return name; };
			export { read as default };`,
		"src/name.ts": `export const name = "one";`,
	});
	const first = await load();
	assert.equal(first.default(), "one");
	const url = pathToFileURL(entry).href;
	let resolutions = 0;
	const hook = registerHooks({
		resolve(specifier, context, next) {
			if (specifier.startsWith(url)) resolutions++;
			return next(specifier, context);
		},
	});
	t.after(() => hook.deregister());
	assert.equal((await load()).default(), "one!");
	assert.equal(resolutions, 0);
	write("src/name.ts", `export const name = "two";`);
	assert.equal((await load()).default(), "two");
	assert.ok(resolutions > 0);
	assert.equal(first.default(), "one!");
});

test("concurrent loads wait for the entry's top-level await before exposing its exports", async (t) => {
	const { load } = createFixture(t, {
		"src/index.ts": `import { entered, ready } from "gate";
			entered(); await ready; export default () => 42;`,
	});
	const entered = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<void>();
	const virtualModules = { gate: { entered: entered.resolve, ready: ready.promise } };
	const first = load({ virtualModules });
	await entered.promise;
	const second = load({ virtualModules });
	setImmediate(ready.resolve);
	const [a, b] = await Promise.all([first, second]);
	assert.equal(a, b);
	assert.equal(b.default(), 42);
});

test("thenable entries can resolve to a different module namespace on each import", async (t) => {
	const { load } = createFixture(t, {
		"src/index.ts": `let calls = 0;
			export function then(resolve) { resolve(++calls === 1 ? import("./one.ts") : import("./two.ts")); }`,
		"src/one.ts": `export default () => 1;`,
		"src/two.ts": `export default () => 2;`,
	});
	assert.equal((await load()).default(), 1);
	assert.equal((await load()).default(), 2);
});

test("cycles use one module identity across extensionless, .js and .ts paths", async (t) => {
	const { load } = createFixture(t, {
		"src/index.ts": `import { read } from "./nested"; export const token = {}; export default () => read() === token;`,
		"src/nested/index.mts": `import { token } from "../index.js"; export const read = () => token;`,
	});
	assert.equal((await load()).default(), true);
});

test("metadata uses real file URLs without rewriting strings, comments, query parameters or fragments", async (t) => {
	const { root, entry, load } = createFixture(t, {
		"src/index.ts": `import { here } from "./a%20b.ts?user=1#fragment";
			export default () => [import.meta.url, import.meta.dirname, import.meta.filename,
				import.meta.resolve("node:path"), import.meta.resolve("./a%20b.ts"), here,
				"import.meta.url", "import.meta.resolve", 'import("./missing")'];`,
		"src/a b.ts": `export const here = import.meta.url;`,
	});
	const helper = pathToFileURL(path.join(root, "src/a b.ts")).href;
	assert.deepEqual((await load()).default(), [
		pathToFileURL(entry).href, path.dirname(entry), entry, "node:path", helper, `${helper}?user=1#fragment`,
		"import.meta.url", "import.meta.resolve", 'import("./missing")',
	]);
});

test("paths only observed via import.meta.resolve are still checked when reusing a graph", async (t) => {
	const { root, load } = createFixture(t, {
		"src/index.ts": `const url = import.meta.resolve("./helper.js"); export default () => url;`,
		"src/helper.ts": `throw new Error("not imported");`,
		"src/helper.mts": `throw new Error("not imported");`,
	});
	const first = await load();
	assert.equal(first.default(), pathToFileURL(path.join(root, "src/helper.ts")).href);
	fs.unlinkSync(path.join(root, "src/helper.ts"));
	assert.equal((await load()).default(), pathToFileURL(path.join(root, "src/helper.mts")).href);
});

test("aliases use the host file, while third-party packages use their own dependencies and import condition", async (t) => {
	const { load, write, root } = createFixture(t, {
		"src/index.ts": `import { token } from "api"; import { value } from "lib"; export default () => [token, value];`,
		"host.mjs": `export const token = "host";`,
		"node_modules/lib/package.json": JSON.stringify({ exports: { import: "./esm.mjs", require: "./not-found.cjs" } }),
		"node_modules/lib/esm.mjs": `import { token } from "api"; export const value = token;`,
	});
	write("node_modules/api/package.json", JSON.stringify({ type: "module", exports: "./index.js" }));
	write("node_modules/api/index.js", `export const token = "dependency";`);
	const mod = await load({ aliases: { api: path.join(root, "host.mjs") } });
	assert.deepEqual(mod.default(), ["host", "dependency"]);
});

test("TypeScript extensions installed under node_modules resolve relative sources and package imports", async (t) => {
	const { load } = createFixture(t, {
		"node_modules/ext/package.json": JSON.stringify({ imports: { "#lib": "./lib.mjs" } }),
		"node_modules/ext/lib.mjs": `export const value = 20;`,
		"node_modules/ext/entry.ts": `import { value } from "#lib"; import { n } from "./n.js"; export default () => value + n;`,
		"node_modules/ext/n.ts": `export const n: number = 22;`,
	}, "node_modules/ext/entry.ts");
	assert.equal((await load()).default(), 42);
});

test("virtual aliases share one host instance and deferred imports retain the correct host", async (t) => {
	const { load, objects } = createFixture(t, {
		"src/index.ts": `import * as api from "api";
			export default async () => [api, await import("alias"), (await import("later")).default];`,
	});
	const api = { token: {}, "not-an-identifier": 2, class: 3 };
	const one = { default: {} };
	const two = { default: {} };
	const virtualModules = { api, alias: api, later: one, get unused() { return assert.fail("unused bridge"); } };
	const first = await load({ virtualModules });
	assert.equal(first, await load({ virtualModules }));
	const second = await load({ virtualModules: { api, alias: api, later: two } });
	const [a, b, later] = await first.default() as [typeof api, typeof api, object];
	assert.equal(a, b);
	assert.equal(a.token, api.token);
	assert.equal(a["not-an-identifier"], 2);
	assert.equal(a.class, 3);
	assert.equal(later, one.default);
	assert.equal((await second.default() as object[])[2], two.default);
	assert.equal(fs.readdirSync(objects).length, 1, "no per-host bridge files");
});

// These expressions used to need a hand-written parser to decide whether the
// mirror was safe. Exercise the actual dynamic import, not just a cache marker.
const computed = [
	`import("./" + name + ".js")`,
	`import("./" + name + ".ts")`,
	`import("./" + name)`,
	`import /* comment */ ("./" + name + ".js")`,
	`import\u00a0("./" + name + ".js")`,
	`import\u3000("./" + name + ".js")`,
	`import("./" + name /* import.meta.url */)`,
	`import((import.meta.url, "./" + name))`,
	`import(import.meta.url && ("./" + name))`,
	`import(false ? import.meta.url : "./" + name)`,
	`import((void import.meta.url, "./" + name))`,
	`import(import.meta.url.substring(0, 0) + "./" + name)`,
	`import(import.meta.dirname.replace(import.meta.dirname, ".") + "/" + name)`,
	`import(new URL("./" + name + ".js", import.meta.url).href)`,
	`import(import.meta.dirname + "/" + name + ".js")`,
	"import(`${import.meta.dirname}/${name}.js`)",
	"import(`${import.meta.url.substring(0, 0)}${'./' + name + '.js'}`)",
];
for (const ext of ["ts", "js", "mjs"]) {
	for (const [i, expression] of computed.entries()) {
		test(`${ext} computed import: ${expression}`, async (t) => {
			const file = `src/index.${ext}`;
			const { load, root, write } = createFixture(t, {
				[file]: `export default async (name) => (await ${expression}).value;`,
				"src/helper.ts": `export const value = "before";`,
			}, file);
			if (i % 2) fs.unlinkSync(path.join(root, "package.json"));
			const first = await load();
			assert.equal(await first.default("helper"), "before");
			write("src/helper.ts", `export const value = "after";`);
			assert.equal(await (await load()).default("helper"), "after");
			assert.equal(await first.default("helper"), "before");
		});
	}
}

test("the cache can be disabled and unsupported modules request jiti", async (t) => {
	const { entry, root, cacheRoot, write } = createFixture(t, { "src/index.ts": `export default () => 1;` });
	const previous = process.env.PI_EXTENSION_CACHE;
	try {
		process.env.PI_EXTENSION_CACHE = "0";
		assert.equal(await importExtensionModuleWithCache(entry, { cacheRoot }), undefined);
		assert.equal(fs.existsSync(cacheRoot), false);
	} finally {
		if (previous === undefined) delete process.env.PI_EXTENSION_CACHE;
		else process.env.PI_EXTENSION_CACHE = previous;
	}
	for (const ext of ["cts", "tsx", "jsx"]) {
		write(`src/other.${ext}`, `module.exports = () => 2;`);
		assert.equal(await importExtensionModuleWithCache(path.join(root, `src/other.${ext}`), { cacheRoot }), undefined);
	}
	write("src/index.ts", `import "./other.cts"; export default () => 3;`);
	assert.equal(await importExtensionModuleWithCache(entry, { cacheRoot }), undefined);
});

test("a stable jiti fallback keeps the worker warm and retries native loading after an edit", async (t) => {
	const { entry, cacheRoot, load, write } = createFixture(t, {
		"src/index.ts": `import { n } from "./helper.js"; export default () => n;`,
		"src/helper.ts": `import { n } from "./data.cts"; export { n };`,
		"src/data.cts": `exports.n = 1;`,
	});
	const saved = extensionHostState.retireAfterRequest;
	t.after(() => {
		extensionHostState.retireAfterRequest = saved;
	});
	extensionHostState.retireAfterRequest = false;
	const diagnostics: string[] = [];
	for (let i = 0; i < 3; i++) {
		const mod = await importExtensionModuleWithCache(entry, { cacheRoot, onDiagnostic: (msg) => diagnostics.push(msg) });
		assert.equal(mod, undefined);
		assert.match(diagnostics[i], /unsupported extension dependency .*data\.cts/);
		assert.equal(extensionHostState.retireAfterRequest, false);
	}
	write("src/helper.js", `export const n = 42;`);
	assert.equal((await load()).default(), 42);
	assert.equal(extensionHostState.retireAfterRequest, true);
});

test("a failed link leaves no stale graph after a dependency is installed", async (t) => {
	const { entry, cacheRoot, load, write } = createFixture(t, {
		"src/index.ts": `import { n } from "./missing.js"; export default () => n;`,
	});
	const diagnostics: string[] = [];
	assert.equal(await importExtensionModuleWithCache(entry, { cacheRoot, onDiagnostic: (msg) => diagnostics.push(msg) }), undefined);
	assert.match(diagnostics[0], /missing\.js/);
	write("src/missing.ts", `export const n = 42;`);
	assert.equal((await load()).default(), 42);
});

test("corruption, concurrent deletion and an unwritable object store never replace or disable valid code", async (t) => {
	const code = `export default () => "valid";`;
	const { load, root, cacheRoot, objects } = createFixture(t, { "src/index.ts": code, "src/other.ts": code });
	assert.equal((await load()).default(), "valid");
	const object = path.join(objects, fs.readdirSync(objects)[0]);
	fs.writeFileSync(object, `export default () => "corrupt";`);
	assert.equal((await load({}, path.join(root, "src/other.ts"))).default(), "valid");
	assert.ok(!fs.readFileSync(object, "utf8").includes("corrupt"));
	fs.rmSync(cacheRoot, { recursive: true });
	fs.writeFileSync(cacheRoot, "not a directory");
	assert.equal((await load({ cacheRoot: objects })).default(), "valid");
});

test("cleanup removes only expired objects and abandoned writes, never legacy mirrors or unrelated files", async (t) => {
	const { load, cacheRoot, objects } = createFixture(t, { "src/index.ts": `export default () => 42;` });
	const legacy = path.join(cacheRoot, "extension-0123456789abcdef-0123456789abcdef");
	fs.mkdirSync(legacy, { recursive: true });
	fs.mkdirSync(objects);
	const stale = path.join(objects, "a".repeat(64));
	const abandoned = `${stale}.tmp-01234567-89ab-cdef-0123-456789abcdef`;
	const live = `${stale}.tmp-12345678-9abc-def0-1234-56789abcdef0`;
	const unrelated = path.join(objects, "other");
	for (const file of [stale, abandoned, live, unrelated]) {
		fs.writeFileSync(file, "");
		if (file !== live) fs.utimesSync(file, 1, 1);
	}
	assert.equal((await load()).default(), 42);
	for (const file of [stale, abandoned]) assert.equal(fs.existsSync(file), false);
	for (const file of [legacy, live, unrelated]) assert.equal(fs.existsSync(file), true);
});
