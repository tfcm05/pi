import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { configureHttpDispatcher } from "../src/models/observability/http-dispatcher.ts";

test("reuse only a live, current dispatcher with the same timeout and effective proxies", async (t) => {
	const original = getGlobalDispatcher();
	const originalFetch = globalThis.fetch;
	const proxies = ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY"];
	const saved = proxies.map((key) => [key, process.env[key]] as const);
	t.after(async () => {
		const last = getGlobalDispatcher();
		setGlobalDispatcher(original);
		globalThis.fetch = originalFetch;
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		if (last !== original) await last.close();
	});
	for (const key of proxies) delete process.env[key];
	const override: typeof fetch = async () => new Response("override");
	globalThis.fetch = override;
	configureHttpDispatcher(1000);
	const first = getGlobalDispatcher();
	configureHttpDispatcher(1000.9);
	assert.equal(getGlobalDispatcher(), first);
	assert.equal(globalThis.fetch, override);
	assert.throws(() => configureHttpDispatcher(-1), /Invalid HTTP idle timeout/);
	assert.equal(getGlobalDispatcher(), first);

	globalThis.fetch = originalFetch;
	configureHttpDispatcher(0);
	const disabled = getGlobalDispatcher();
	assert.notEqual(disabled, first);
	process.env.http_proxy = "http://127.0.0.1:1";
	configureHttpDispatcher(0);
	const proxy = getGlobalDispatcher();
	assert.notEqual(proxy, disabled);
	if (process.platform !== "win32") {
		process.env.HTTP_PROXY = "http://127.0.0.1:2";
		configureHttpDispatcher(0);
		assert.equal(getGlobalDispatcher(), proxy);
	}
	process.env.HTTPS_PROXY = "http://127.0.0.1:3";
	configureHttpDispatcher(0);
	const both = getGlobalDispatcher();
	assert.notEqual(both, proxy);

	// NO_PROXY changes are picked up at dispatch time, without rebuilding the pool.
	process.env.NO_PROXY = "127.0.0.1";
	configureHttpDispatcher(0);
	assert.equal(getGlobalDispatcher(), both);
	const server = createServer((_request, response) => {
		response.setHeader("Content-Encoding", "gzip");
		response.end(gzipSync('{"ok":true}'));
	});
	t.after(() => server.close());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const response = await fetch(`http://127.0.0.1:${address.port}/`, { signal: AbortSignal.timeout(5000) });
	assert.deepEqual(await response.json(), { ok: true });
	await both.close();
	configureHttpDispatcher(0);
	const reopened = getGlobalDispatcher();
	assert.notEqual(reopened, both);
	const external = new Agent();
	setGlobalDispatcher(external);
	globalThis.fetch = override;
	configureHttpDispatcher(0);
	assert.notEqual(getGlobalDispatcher(), external);
	assert.notEqual(getGlobalDispatcher(), reopened);
	assert.equal(globalThis.fetch, override);
	await Promise.all([first.close(), disabled.close(), proxy.close(), reopened.close(), external.close()]);
});
