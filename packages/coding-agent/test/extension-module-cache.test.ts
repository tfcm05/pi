import assert from "node:assert/strict";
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

test("cache entries are keyed by source content so edits rebuild", async () => {
	const fixture = createFixture({ pi: { extensions: ["./src/index.ts"] } }, EXTENSION_FILES);
	try {
		await importExtensionModuleWithCache(fixture.entry, { cacheRoot: fixture.cacheRoot });
		const first = fs.readdirSync(fixture.cacheRoot);
		assert.equal(first.length, 1);
		fixture.write("src/greet.ts", `export const greet: string = "changed";\n`);
		const future = new Date(Date.now() + 5000);
		fs.utimesSync(path.join(fixture.root, "src/greet.ts"), future, future);
		await importExtensionModuleWithCache(fixture.entry, { cacheRoot: fixture.cacheRoot });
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
		assert.match(entries[0] as string, /^extension-[0-9a-f]{16}$/);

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
			// The key reads mtime in whole milliseconds; a same-size edit inside one
			// millisecond would otherwise look unchanged.
			const stamp = new Date(Date.now() + Math.floor(Math.random() * 1000) + 1000);
			fs.utimesSync(entry, stamp, stamp);
			assert.equal(await load(), value);
			assert.ok(fs.readdirSync(cacheRoot).length <= 2, `cache grew past the retained versions: ${value}`);
		}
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
