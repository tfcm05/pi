import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import type * as Undici from "undici";

// Exercise the bundle input before the package root can initialize the default dispatcher or web globals.
test("the CLI fetch entry supplies the same dispatcher API and globals as the pinned Undici", async () => {
	const require = createRequire(import.meta.url);
	const api = ["Client", "Pool", "EnvHttpProxyAgent", "getGlobalDispatcher", "setGlobalDispatcher"] as const;
	const runtime = require("../scripts/undici-fetch.cjs") as Pick<typeof Undici, (typeof api)[number] | "install">;
	assert.equal(require.cache[require.resolve("undici")], undefined);
	runtime.install();
	const response = await fetch(new Request("data:text/plain,ok"));
	assert.ok(response instanceof Response && response.headers instanceof Headers);
	assert.equal(await response.text(), "ok");

	const full = require("undici") as typeof Undici;
	for (const name of api) assert.equal(runtime[name], full[name], name);
	const { installedExports } = require("undici/lib/global.js") as { installedExports: string[] };
	for (const name of installedExports) {
		// Each entry wraps the same fetch implementation for stack traces.
		if (name !== "fetch") assert.equal(Reflect.get(globalThis, name), Reflect.get(full, name), name);
	}
});
