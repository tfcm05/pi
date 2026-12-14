import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import type * as Undici from "undici";
import { configureHttpDispatcher, setupCliHttpDispatcher } from "../src/models/observability/http-dispatcher.ts";

// Keep this in its own test process: importing undici installs a default global dispatcher.
test("the first CLI fetch installs one coherent HTTP runtime with the last configured timeout", async (t) => {
	const require = createRequire(import.meta.url);
	const entry = require.resolve("undici");
	const saved = process.env;
	const env = { ...saved };
	for (const key of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY"]) delete env[key];
	process.env = env;
	t.after(() => {
		process.env = saved;
	});

	const activate = setupCliHttpDispatcher();
	assert.ok(activate);
	configureHttpDispatcher(0);
	configureHttpDispatcher(4321.5);
	assert.throws(() => configureHttpDispatcher(-1), /Invalid HTTP idle timeout/);
	assert.equal(require.cache[entry], undefined);

	// Proxy variables are sampled at configuration, not when a provider captures fetch.
	env.http_proxy = "invalid-proxy";
	const captured = globalThis.fetch;
	assert.ok(require.cache[entry]);
	const undici = require(entry) as typeof Undici;
	const dispatcher = undici.getGlobalDispatcher();
	t.after(() => dispatcher.close());
	assert.ok(dispatcher instanceof undici.EnvHttpProxyAgent);
	assert.equal(captured, undici.fetch);
	assert.equal(Request, undici.Request);
	assert.equal(Headers, undici.Headers);
	assert.equal(Response, undici.Response);
	assert.ok((await captured(new Request("data:text/plain,ok"))) instanceof Response);

	delete env.http_proxy;
	activate();
	configureHttpDispatcher(4321);
	assert.equal(undici.getGlobalDispatcher(), dispatcher);
});
