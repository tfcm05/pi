import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { importExtensionModuleWithCache } from "../src/core/extensions/host/module-cache.ts";

interface Fixture {
	root: string;
	entry: string;
	cacheRoot: string;
	write(rel: string, content: string): void;
	dispose(): void;
}

function createFixture(manifest: Record<string, unknown>, files: Record<string, string>): Fixture {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-cache-"));
	const root = path.join(base, "fixture-ext");
	fs.mkdirSync(root, { recursive: true });
	const write = (rel: string, content: string): void => {
		const target = path.join(root, rel);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content);
	};
	write("package.json", JSON.stringify({ name: "fixture-ext", version: "1.0.0", type: "module", ...manifest }));
	for (const [rel, content] of Object.entries(files)) write(rel, content);
	return {
		root,
		entry: path.join(root, "src/index.ts"),
		cacheRoot: path.join(base, "cache"),
		write,
		dispose: () => fs.rmSync(base, { recursive: true, force: true }),
	};
}

const EXTENSION_FILES = {
	"src/index.ts": `
import { greet } from "./greet";
import { label } from "./nested/label.ts";

type Ignored = { nope: string };

enum Mode {
	Fast = "fast",
}

export default async function extension() {
	const lazy = await import("./lazy");
	const here = import.meta.url;
	return { greet, label, lazy: lazy.value, mode: Mode.Fast, here, ignored: null as Ignored | null };
}
`,
	"src/greet.ts": `export const greet: string = "hello";\n`,
	"src/nested/label.ts": `export const label = "nested";\n`,
	"src/lazy.ts": `export const value = "lazy";\n`,
};

test("cached module graph loads without jiti and keeps relative imports working", async () => {
	const fixture = createFixture({ pi: { extensions: ["./src/index.ts"] } }, EXTENSION_FILES);
	try {
		const namespace = (await importExtensionModuleWithCache(fixture.entry, { cacheRoot: fixture.cacheRoot })) as {
			default: () => Promise<{ greet: string; label: string; lazy: string; mode: string; here: string }>;
		};
		assert.equal(typeof namespace.default, "function");
		const result = await namespace.default();
		assert.equal(result.greet, "hello");
		assert.equal(result.label, "nested");
		assert.equal(result.lazy, "lazy");
		assert.equal(result.mode, "fast");
		assert.equal(result.here, pathToFileURL(fixture.entry).href);
	} finally {
		fixture.dispose();
	}
});

test("a package enclosing its own cache never fingerprints or copies the generated mirrors", async () => {
	const fixture = createFixture({}, { "src/index.ts": "export default () => 42;" });
	const cacheRoot = path.join(fixture.root, "cache", "extensions");
	try {
		const first = await importExtensionModuleWithCache(fixture.entry, { cacheRoot });
		assert.ok(first);
		assert.equal(await importExtensionModuleWithCache(fixture.entry, { cacheRoot }), first);
		assert.equal(fs.readdirSync(cacheRoot).length, 1);
	} finally {
		fixture.dispose();
	}
});

test("replacing a package dependency at the same size and mtime invalidates its mirror", async () => {
	const fixture = createFixture({ pi: { extensions: ["./src/index.ts"] } }, EXTENSION_FILES);
	try {
		const helper = path.join(fixture.root, "src/greet.ts");
		const stamp = new Date(1700000000000);
		fs.utimesSync(helper, stamp, stamp);
		await importExtensionModuleWithCache(fixture.entry, { cacheRoot: fixture.cacheRoot });
		const first = fs.readdirSync(fixture.cacheRoot);
		assert.equal(first.length, 1);
		fixture.write("src/next.ts", `export const greet: string = "world";\n`);
		fs.utimesSync(path.join(fixture.root, "src/next.ts"), stamp, stamp);
		fs.renameSync(path.join(fixture.root, "src/next.ts"), helper);
		const loaded = (await importExtensionModuleWithCache(fixture.entry, { cacheRoot: fixture.cacheRoot })) as {
			default: () => Promise<{ greet: string }>;
		};
		assert.equal((await loaded.default()).greet, "world");
		const second = fs.readdirSync(fixture.cacheRoot);
		assert.equal(second.length, 2);
		assert.notDeepEqual(second.sort(), first.sort());
	} finally {
		fixture.dispose();
	}
});

test("aliased host packages are rewritten to the running runtime", async () => {
	const fixture = createFixture({ pi: { extensions: ["./src/index.ts"] } }, {
		"src/index.ts": `import { hostValue } from "host-contract";\nexport default () => hostValue;\n`,
	});
	const hostEntry = path.join(path.dirname(fixture.root), "host-contract.js");
	fs.writeFileSync(hostEntry, `export const hostValue = "from-host";\n`);
	try {
		const namespace = (await importExtensionModuleWithCache(fixture.entry, {
			cacheRoot: fixture.cacheRoot,
			aliases: { "host-contract": hostEntry },
		})) as { default: () => string };
		assert.equal(namespace.default(), "from-host");
	} finally {
		fixture.dispose();
	}
});

test("a mirror generates only referenced shims, including deferred host imports", async () => {
	const fixture = createFixture({}, {
		"src/index.ts": `import { token } from "used";
			export default async () => [token, (await import("used")).token, (await import("deferred")).other];`,
	});
	const globals = globalThis as Record<string, unknown>;
	const key = "__PI_EXTENSION_VIRTUAL_MODULES__";
	const previous = globals[key];
	try {
		const token = {};
		const other = {};
		const options = {
			cacheRoot: fixture.cacheRoot,
			virtualModules: { used: { token }, unused: { token }, deferred: { other } },
		};
		const mod = (await importExtensionModuleWithCache(fixture.entry, options)) as { default: () => Promise<object[]> };
		assert.equal(await importExtensionModuleWithCache(fixture.entry, options), mod);
		const [entry] = fs.readdirSync(fixture.cacheRoot);
		assert.equal(fs.readdirSync(path.join(fixture.cacheRoot, entry, "__pi_virtual__")).length, 2);
		const values = await mod.default();
		assert.equal(values[0], token);
		assert.equal(values[1], token);
		assert.equal(values[2], other);
	} finally {
		if (previous === undefined) delete globals[key];
		else globals[key] = previous;
		fixture.dispose();
	}
});

test("import.meta.resolve keeps resolving from the installed package", async () => {
	const fixture = createFixture({ pi: { extensions: ["./src/index.ts"] } }, {
		"src/index.ts": `export default () => import.meta.resolve("node:path");\n`,
	});
	try {
		const namespace = (await importExtensionModuleWithCache(fixture.entry, {
			cacheRoot: fixture.cacheRoot,
		})) as { default: () => string };
		assert.equal(namespace.default(), "node:path");
	} finally {
		fixture.dispose();
	}
});

test("packages the cache cannot represent fall back to jiti", async () => {
	const fixture = createFixture({ pi: { extensions: ["./src/index.ts"] } }, {
		"src/index.ts": `import "./other.cts";\nexport default () => 1;\n`,
		"src/other.cts": `export const value = 1;\n`,
	});
	try {
		assert.equal(await importExtensionModuleWithCache(fixture.entry, { cacheRoot: fixture.cacheRoot }), undefined);
		assert.equal(fs.existsSync(fixture.cacheRoot), false);
	} finally {
		fixture.dispose();
	}
});

test("a single file extension outside a package is cached by its own graph", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-single-"));
	const entry = path.join(base, "extension.ts");
	const helper = path.join(base, "helper.ts");
	const cacheRoot = path.join(base, "cache");
	const writeAll = (value: string): void => {
		fs.writeFileSync(entry, `import { value } from "./helper.ts";\nexport default () => value;\n`);
		fs.writeFileSync(helper, `export const value = "${value}";\n`);
	};
	writeAll("first");
	try {
		const load = async (): Promise<string | undefined> => {
			const namespace = (await importExtensionModuleWithCache(entry, { cacheRoot })) as
				| { default: () => string }
				| undefined;
			return namespace?.default();
		};
		assert.equal(await load(), "first");
		const entries = fs.readdirSync(cacheRoot);
		assert.equal(entries.length, 1);
		assert.match(entries[0] as string, /^extension-[0-9a-f]{16}-[0-9a-f]{16}$/);

		// The graph, not the directory, decides the key: a sibling edit rebuilds,
		// an unrelated file next to it does not.
		writeAll("second");
		assert.equal(await load(), "second");
		fs.writeFileSync(path.join(base, "unrelated.ts"), `export const x = 1;\n`);
		await importExtensionModuleWithCache(entry, { cacheRoot });
		assert.equal(fs.readdirSync(cacheRoot).length, 2);
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("keeps only the newest versions of one extension", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-cache-"));
	const entry = path.join(base, "extension.ts");
	const cacheRoot = path.join(base, "cache");
	const write = (value: string): void => {
		fs.writeFileSync(entry, `export default () => "${value}";\n`);
	};
	try {
		const load = async (): Promise<string | undefined> => {
			const namespace = (await importExtensionModuleWithCache(entry, { cacheRoot })) as
				| { default: () => string }
				| undefined;
			return namespace?.default();
		};
		for (const value of ["one", "two", "three", "four"]) {
			write(value);
			// Even same-size edits on a coarse clock must be distinguished.
			const stamp = new Date(1700000000000);
			fs.utimesSync(entry, stamp, stamp);
			assert.equal(await load(), value);
			assert.ok(fs.readdirSync(cacheRoot).length <= 2, `cache grew past the retained versions: ${value}`);
		}
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("pruning in another process preserves a live mirror until its first deferred import", async () => {
	const fixture = createFixture({}, EXTENSION_FILES);
	try {
		const options = { cacheRoot: fixture.cacheRoot };
		const first = (await importExtensionModuleWithCache(fixture.entry, options)) as {
			default: () => Promise<{ lazy: string }>;
		};
		const [version] = fs.readdirSync(fixture.cacheRoot);
		const oldest = path.join(fixture.cacheRoot, version);
		const child = path.join(path.dirname(fixture.root), "update.mjs");
		const moduleUrl = new URL("../src/core/extensions/host/module-cache.ts", import.meta.url);
		fs.writeFileSync(child, `
			import { writeFileSync } from "node:fs";
			import { importExtensionModuleWithCache } from ${JSON.stringify(moduleUrl.href)};
			const [entry, cacheRoot, lazy] = process.argv.slice(2);
			for (const value of ["second", "third", "fourth"]) {
				writeFileSync(lazy, 'export const value = "' + value + '";');
				const mod = await importExtensionModuleWithCache(entry, { cacheRoot });
				if ((await mod.default()).lazy !== value) throw new Error("stale module");
			}
		`);
		execFileSync(process.execPath, [
			"--no-warnings", child, fixture.entry, fixture.cacheRoot, path.join(fixture.root, "src/lazy.ts"),
		]);
		assert.equal((await first.default()).lazy, "lazy");
		// Dead processes must not pin the other versions indefinitely, even on a hit.
		fs.utimesSync(oldest, 1, 1);
		await importExtensionModuleWithCache(fixture.entry, options);
		assert.ok(fs.existsSync(oldest));
		assert.ok(fs.readdirSync(fixture.cacheRoot).length <= 3);
	} finally {
		fixture.dispose();
	}
});

test("a standalone extension rebuilds when a dynamically imported module changes", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-dynamic-"));
	const entry = path.join(base, "extension.ts");
	const helper = path.join(base, "helper.ts");
	const cacheRoot = path.join(base, "cache");
	const writeHelper = (value: string): void => {
		fs.writeFileSync(entry, `export default async () => (await import("./helper.ts")).value;\n`);
		fs.writeFileSync(helper, `export const value = "${value}";\n`);
	};
	writeHelper("first");
	try {
		const load = async (): Promise<string | undefined> => {
			const namespace = (await importExtensionModuleWithCache(entry, { cacheRoot })) as
				| { default: () => Promise<string> }
				| undefined;
			return namespace ? await namespace.default() : undefined;
		};
		assert.equal(await load(), "first");
		const first = fs.readdirSync(cacheRoot);
		assert.equal(first.length, 1);

		writeHelper("second");
		const stamp = new Date(Date.now() + 2000);
		fs.utimesSync(helper, stamp, stamp);
		assert.equal(await load(), "second");
		const second = fs.readdirSync(cacheRoot);
		assert.equal(second.length, 2);
		assert.notDeepEqual(second.sort(), first.sort());
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("pruning one extension does not delete another extension's cache dirs", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-isolate-"));
	const cacheRoot = path.join(base, "cache");
	const currentDirName = /^(.+)-[0-9a-f]{16}$/;
	const writePackage = (name: string, value: string): string => {
		const root = path.join(base, "packages", name);
		fs.mkdirSync(path.join(root, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(root, "package.json"),
			JSON.stringify({ name, version: "1.0.0", type: "module" }),
		);
		const entry = path.join(root, "src/index.ts");
		fs.writeFileSync(entry, `export default () => "${value}";\n`);
		return entry;
	};
	const writeStandalone = (dirName: string, value: string): string => {
		const dir = path.join(base, dirName);
		fs.mkdirSync(dir, { recursive: true });
		const entry = path.join(dir, "extension.ts");
		fs.writeFileSync(entry, `export default () => "${value}";\n`);
		return entry;
	};
	const originOf = (dir: string): string => {
		const match = currentDirName.exec(dir);
		assert.ok(match, `unexpected cache dir name: ${dir}`);
		return match[1] as string;
	};
	const bumpAndLoad = async (entry: string, write: () => void): Promise<void> => {
		write();
		const stamp = new Date(Date.now() + Math.floor(Math.random() * 1000) + 1000);
		fs.utimesSync(entry, stamp, stamp);
		const namespace = (await importExtensionModuleWithCache(entry, { cacheRoot })) as
			| { default: () => string }
			| undefined;
		assert.equal(typeof namespace?.default, "function");
	};
	try {
		const fooEntry = writePackage("foo", "foo-1");
		const fooBarEntry = writePackage("foo-bar", "foobar-1");
		const extA = writeStandalone("ext-a", "a-1");
		const extB = writeStandalone("ext-b", "b-1");

		await bumpAndLoad(fooEntry, () => {});
		await bumpAndLoad(fooBarEntry, () => {});
		await bumpAndLoad(extA, () => {});
		await bumpAndLoad(extB, () => {});
		const originsAfterFirst = new Set(fs.readdirSync(cacheRoot).map(originOf));
		assert.equal(originsAfterFirst.size, 4, `expected four isolated origins, got ${[...originsAfterFirst].join(", ")}`);

		for (const [entry, write] of [
			[fooEntry, (value: string) => fs.writeFileSync(fooEntry, `export default () => "${value}";\n`)],
			[fooBarEntry, (value: string) => fs.writeFileSync(fooBarEntry, `export default () => "${value}";\n`)],
			[extA, (value: string) => fs.writeFileSync(extA, `export default () => "${value}";\n`)],
			[extB, (value: string) => fs.writeFileSync(extB, `export default () => "${value}";\n`)],
		] as const) {
			for (const value of ["two", "three", "four"]) {
				await bumpAndLoad(entry, () => write(value));
			}
		}

		const dirs = fs.readdirSync(cacheRoot);
		const byOrigin = new Map<string, string[]>();
		for (const dir of dirs) {
			const origin = originOf(dir);
			const list = byOrigin.get(origin) ?? [];
			list.push(dir);
			byOrigin.set(origin, list);
		}
		assert.equal(byOrigin.size, 4, `an origin disappeared: ${[...byOrigin.keys()].join(", ")}`);
		for (const [origin, list] of byOrigin) {
			assert.ok(list.length >= 1 && list.length <= 2, `${origin} retained ${list.length} dirs`);
		}
		assert.equal(
			[...byOrigin.keys()].filter((origin) => origin.startsWith("foo-") && !origin.startsWith("foo-bar-")).length,
			1,
		);
		assert.equal([...byOrigin.keys()].filter((origin) => origin.startsWith("foo-bar-")).length, 1);
		assert.equal([...byOrigin.keys()].filter((origin) => origin.startsWith("extension-")).length, 2);
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("old-format cache directories are left in place and do not count as siblings", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-legacy-"));
	const cacheRoot = path.join(base, "cache");
	fs.mkdirSync(cacheRoot, { recursive: true });
	const leftovers = ["foo-aaaaaaaaaaaaaaaa", "foo-bar-bbbbbbbbbbbbbbbb", "extension-cccccccccccccccc"];
	for (const name of leftovers) fs.mkdirSync(path.join(cacheRoot, name));
	const fooRoot = path.join(base, "packages", "foo");
	fs.mkdirSync(path.join(fooRoot, "src"), { recursive: true });
	fs.writeFileSync(path.join(fooRoot, "package.json"), JSON.stringify({ name: "foo", version: "1.0.0", type: "module" }));
	const fooEntry = path.join(fooRoot, "src/index.ts");
	const extEntry = path.join(base, "loose", "extension.ts");
	fs.mkdirSync(path.dirname(extEntry), { recursive: true });
	try {
		const load = async (entry: string, value: string): Promise<void> => {
			fs.writeFileSync(entry, `export default () => "${value}";\n`);
			const stamp = new Date(Date.now() + Math.floor(Math.random() * 1000) + 1000);
			fs.utimesSync(entry, stamp, stamp);
			await importExtensionModuleWithCache(entry, { cacheRoot });
		};
		for (const value of ["one", "two", "three"]) await load(fooEntry, value);
		for (const value of ["one", "two", "three"]) await load(extEntry, value);
		const dirs = new Set(fs.readdirSync(cacheRoot));
		for (const name of leftovers) {
			assert.ok(dirs.has(name), `old-format directory was removed: ${name}`);
		}
		const current = [...dirs].filter((name) => !leftovers.includes(name));
		assert.ok(current.some((name) => /^foo-[0-9a-f]{16}-[0-9a-f]{16}$/.test(name)));
		assert.ok(current.some((name) => /^extension-[0-9a-f]{16}-[0-9a-f]{16}$/.test(name)));
		assert.ok(
			current.filter((name) => /^foo-[0-9a-f]{16}-[0-9a-f]{16}$/.test(name)).length <= 2,
			"legacy dirs must not push a new origin past the retained-version cap",
		);
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("sweeps half-built cache directories left by a killed process", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-cache-"));
	const entry = path.join(base, "extension.ts");
	const cacheRoot = path.join(base, "cache");
	fs.writeFileSync(entry, `export default () => "value";\n`);
	const abandoned = path.join(cacheRoot, "extension-0123456789abcdef.tmp-999999-deadbeef");
	const running = path.join(cacheRoot, `extension-0123456789abcdef.tmp-${process.pid}-cafe`);
	try {
		for (const dir of [abandoned, running]) {
			fs.mkdirSync(dir, { recursive: true });
			const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
			fs.utimesSync(dir, past, past);
		}
		await importExtensionModuleWithCache(entry, { cacheRoot });
		assert.equal(fs.existsSync(abandoned), false);
		assert.equal(fs.existsSync(running), true, "a live process keeps its in-flight directory");
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

async function assertPackageComputedImportIsNotCached(source: string, entryRel = "src/index.ts"): Promise<void> {
	const fixture = createFixture({ pi: { extensions: [`./${entryRel}`] } }, {
		[entryRel]: source,
		"src/helper.ts": `export const value = "helper";\n`,
	});
	try {
		const entry = path.join(fixture.root, entryRel);
		assert.equal(await importExtensionModuleWithCache(entry, { cacheRoot: fixture.cacheRoot }), undefined);
		assert.equal(fs.existsSync(fixture.cacheRoot), false);
		assert.equal(cacheHasOkMarker(fixture.cacheRoot), false);
	} finally {
		fixture.dispose();
	}
}

function cacheHasOkMarker(cacheRoot: string): boolean {
	if (!fs.existsSync(cacheRoot)) return false;
	for (const name of fs.readdirSync(cacheRoot)) {
		if (fs.existsSync(path.join(cacheRoot, name, ".ok"))) return true;
	}
	return false;
}

test("a package with a computed import of a .js path is not cached", async () => {
	await assertPackageComputedImportIsNotCached(
		`export default async (name: string) => import("./" + name + ".js");\n`,
	);
});

test("a package with a computed import of a .ts path is not cached", async () => {
	await assertPackageComputedImportIsNotCached(
		`export default async (name: string) => import("./" + name + ".ts");\n`,
	);
});

test("a package with an extensionless computed import is not cached", async () => {
	await assertPackageComputedImportIsNotCached(
		`export default async (name: string) => import("./" + name);\n`,
	);
});

test("a package with a literal import still caches and rebuilds when the target changes", async () => {
	const fixture = createFixture({ pi: { extensions: ["./src/index.ts"] } }, {
		"src/index.ts": `export default async () => (await import("./helper.ts")).value;\n`,
		"src/helper.ts": `export const value = "first";\n`,
	});
	try {
		const load = async (): Promise<string | undefined> => {
			const namespace = (await importExtensionModuleWithCache(fixture.entry, { cacheRoot: fixture.cacheRoot })) as
				| { default: () => Promise<string> }
				| undefined;
			return namespace ? await namespace.default() : undefined;
		};
		assert.equal(await load(), "first");
		const first = fs.readdirSync(fixture.cacheRoot);
		assert.equal(first.length, 1);
		assert.equal(fs.existsSync(path.join(fixture.cacheRoot, first[0] as string, ".ok")), true);

		fixture.write("src/helper.ts", `export const value = "second";\n`);
		const stamp = new Date(Date.now() + 2000);
		fs.utimesSync(path.join(fixture.root, "src/helper.ts"), stamp, stamp);
		assert.equal(await load(), "second");
		const second = fs.readdirSync(fixture.cacheRoot);
		assert.equal(second.length, 2);
		assert.notDeepEqual(second.sort(), first.sort());
	} finally {
		fixture.dispose();
	}
});

test("a loose entry with a computed import is not cached", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-loose-"));
	const entry = path.join(base, "extension.ts");
	const cacheRoot = path.join(base, "cache");
	fs.writeFileSync(entry, `export default async (name: string) => import("./" + name + ".js");\n`);
	try {
		assert.equal(await importExtensionModuleWithCache(entry, { cacheRoot }), undefined);
		assert.equal(fs.existsSync(cacheRoot), false);
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

// A package ships files the extension never loads (dev scripts, fixtures). One
// dangling import inside those must not disable the whole mirror.
test("a dangling import in a file the extension never loads does not disable the mirror", async () => {
	const fixture = createFixture({ pi: { extensions: ["./src/index.ts"] } }, {
		"src/index.ts": `export default async () => "entry";\n`,
		"scripts/dev.mjs": `import "./missing-module.js";\n`,
	});
	try {
		const namespace = (await importExtensionModuleWithCache(fixture.entry, { cacheRoot: fixture.cacheRoot })) as
			| { default: () => Promise<string> }
			| undefined;
		assert.equal(namespace ? await namespace.default() : undefined, "entry");
		const dirs = fs.readdirSync(fixture.cacheRoot);
		assert.equal(dirs.length, 1);
		assert.equal(fs.existsSync(path.join(fixture.cacheRoot, dirs[0] as string, ".ok")), true);
	} finally {
		fixture.dispose();
	}
});

test("a package with a computed import is not cached when the same file uses import.meta.url", async () => {
	await assertPackageComputedImportIsNotCached(
		`const here = import.meta.url;\nexport default async (name: string) => import("./" + name + ".ts");\n`,
	);
});

test("a package with a computed import is not cached when a string mentions import.meta.url", async () => {
	await assertPackageComputedImportIsNotCached(
		`const mention = "import.meta.url";\nexport default async (name: string) => import("./" + name + ".ts");\n`,
	);
});

// import.meta.* is rewritten to the installed package, so a specifier derived from
// the module's own location resolves to the same file from the mirror.
test("a specifier computed from the module's own location is cached", async () => {
	const fixture = createFixture({ pi: { extensions: ["./src/index.ts"] } }, {
		"src/index.ts": `export default async () => (await import(new URL("./helper.js", import.meta.url).href)).value;\n`,
		"src/helper.js": `export const value = "helper";\n`,
	});
	try {
		const namespace = (await importExtensionModuleWithCache(fixture.entry, { cacheRoot: fixture.cacheRoot })) as
			| { default: () => Promise<string> }
			| undefined;
		assert.equal(namespace ? await namespace.default() : undefined, "helper");
		const dirs = fs.readdirSync(fixture.cacheRoot);
		assert.equal(dirs.length, 1);
	} finally {
		fixture.dispose();
	}
});

test("a .js computed import with a comment between import and the paren is not cached", async () => {
	await assertPackageComputedImportIsNotCached(
		`export default async (name) => import /* skip */ ("./" + name + ".js");\n`,
		"src/index.js",
	);
});

test("a .mjs computed import with a comment between import and the paren is not cached", async () => {
	await assertPackageComputedImportIsNotCached(
		`export default async (name) => import /* skip */ ("./" + name + ".js");\n`,
		"src/index.mjs",
	);
});

test("a computed import is not cached when its argument comment mentions a location binding", async () => {
	await assertPackageComputedImportIsNotCached(
		`export default async (name) => import(name /* import.meta.url */);\n`,
		"src/index.js",
	);
	await assertPackageComputedImportIsNotCached(
		`export default async (name) => import(name /* __piModuleUrl */);\n`,
		"src/index.js",
	);
});

test("a computed import is not cached when its argument string mentions a location binding", async () => {
	await assertPackageComputedImportIsNotCached(
		`export default async (name) => import(name + "see import.meta.url");\n`,
		"src/index.js",
	);
	await assertPackageComputedImportIsNotCached(
		`export default async (name) => import(name + "see __piModuleUrl");\n`,
		"src/index.js",
	);
});

test("a computed import is not cached when a location binding is only mentioned in a comma, &&, ternary, or void expression", async () => {
	const sources = [
		`export default async (name) => import((import.meta.url, "./" + name + ".js"));\n`,
		`export default async (name) => import(import.meta.url && ("./" + name + ".js"));\n`,
		`export default async (name) => import(false ? import.meta.url : "./" + name + ".js");\n`,
		`export default async (name) => import((void import.meta.url, "./" + name + ".js"));\n`,
	];
	for (const source of sources) {
		await assertPackageComputedImportIsNotCached(source, "src/index.js");
		await assertPackageComputedImportIsNotCached(source, "src/index.ts");
	}
});

test("a computed import is not cached when import and the paren are separated by ECMAScript whitespace", async () => {
	await assertPackageComputedImportIsNotCached(
		`export default async (name) => import\u00A0("./" + name + ".js");\n`,
		"src/index.js",
	);
	await assertPackageComputedImportIsNotCached(
		`export default async (name) => import\u3000("./" + name + ".js");\n`,
		"src/index.js",
	);
	await assertPackageComputedImportIsNotCached(
		`export default async (name) => import\u00A0("./" + name + ".js");\n`,
		"src/index.ts",
	);
});

test("a computed import is not cached after a method call on a location binding", async () => {
	const sources = [
		`export default async (name) => import(import.meta.url.substring(0, 0) + "./" + name + ".js");\n`,
		`export default async (name) => import(import.meta.dirname.replace(import.meta.dirname, ".") + "/" + name + ".js");\n`,
		"export default async (name) => import(`${import.meta.url.substring(0,0)}${\"./\" + name + \".js\"}`);\n",
		`export default async (name) => import(new URL(import.meta.url.substring(0, 0) + "./" + name + ".js").href);\n`,
	];
	for (const source of sources) {
		await assertPackageComputedImportIsNotCached(source, "src/index.js");
		await assertPackageComputedImportIsNotCached(source, "src/index.ts");
	}
});

test("a specifier concatenated from the module's own directory is cached", async () => {
	const fixture = createFixture({ pi: { extensions: ["./src/index.ts"] } }, {
		"src/index.ts": `export default async (name: string) => (await import(import.meta.dirname + "/" + name + ".js")).value;\n`,
		"src/helper.js": `export const value = "helper";\n`,
	});
	try {
		const namespace = (await importExtensionModuleWithCache(fixture.entry, { cacheRoot: fixture.cacheRoot })) as
			| { default: (name: string) => Promise<string> }
			| undefined;
		assert.equal(namespace ? await namespace.default("helper") : undefined, "helper");
		const dirs = fs.readdirSync(fixture.cacheRoot);
		assert.equal(dirs.length, 1);
		assert.equal(fs.existsSync(path.join(fixture.cacheRoot, dirs[0] as string, ".ok")), true);
	} finally {
		fixture.dispose();
	}
});

test("a specifier interpolated from the module's own directory is cached", async () => {
	const fixture = createFixture({ pi: { extensions: ["./src/index.ts"] } }, {
		"src/index.ts": "export default async (name: string) => (await import(`${import.meta.dirname}/${name}.js`)).value;\n",
		"src/helper.js": `export const value = "helper";\n`,
	});
	try {
		const namespace = (await importExtensionModuleWithCache(fixture.entry, { cacheRoot: fixture.cacheRoot })) as
			| { default: (name: string) => Promise<string> }
			| undefined;
		assert.equal(namespace ? await namespace.default("helper") : undefined, "helper");
		const dirs = fs.readdirSync(fixture.cacheRoot);
		assert.equal(dirs.length, 1);
		assert.equal(fs.existsSync(path.join(fixture.cacheRoot, dirs[0] as string, ".ok")), true);
	} finally {
		fixture.dispose();
	}
});
