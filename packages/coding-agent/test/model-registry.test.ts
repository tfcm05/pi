/**
 * ModelRegistry facade tests (§2.3 of the optimization plan): the pass-through methods are
 * `declare` fields forwarded to the ModelRuntime through a constructor-installed Proxy, while
 * methods with real semantics stay in the class body. The public surface (method names, call
 * results) must be unchanged — extensions receive this instance as `ctx.modelRegistry`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelRegistry } from "../src/models/model-registry.ts";
import { ModelRuntime } from "../src/models/model-runtime.ts";

async function makeRegistry(): Promise<ModelRegistry> {
	const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false });
	return new ModelRegistry(runtime);
}

test("pass-through methods resolve through the proxy and forward to the runtime", async () => {
	const registry = await makeRegistry();
	assert.equal(typeof registry.refresh, "function");
	assert.equal(typeof registry.classify, "function");
	assert.equal(typeof registry.stream, "function");
	assert.equal(typeof registry.getModelOfType, "function");
	assert.equal(typeof registry.getRegisteredProviderIds, "function");
	// A forwarded method that reads runtime state works (correct `this` binding):
	assert.ok(registry.getRegisteredProviderIds().length >= 0);
	assert.equal(registry.getError(), undefined);
});

test("methods with real semantics still return registry copies", async () => {
	const registry = await makeRegistry();
	const all = registry.getAll();
	assert.ok(Array.isArray(all));
	assert.ok(all.length > 0, "builtin catalog loaded even with modelsPath: null");
	// Mutating the returned array must not affect the registry.
	const before = registry.getAll().length;
	all.pop();
	assert.equal(registry.getAll().length, before);

	const available = registry.getAvailable();
	assert.ok(Array.isArray(available));

	const provider = registry.getProvider("anthropic");
	assert.ok(provider);
	assert.equal(registry.getProviderDisplayName("anthropic"), provider!.name);
	assert.equal(registry.getProviderDisplayName("not-a-provider"), "not-a-provider");
});

test("registerProvider/unregisterProvider round-trip through the facade", async () => {
	const registry = await makeRegistry();
	const provider = {
		id: "test-facade-provider",
		name: "Test Facade Provider",
		auth: { type: "api_key" },
		models: [
			{
				id: "test-model",
				name: "Test Model",
				api: "openai-completions",
				baseUrl: "http://localhost:1",
				known: false,
			},
		],
	} as never;
	registry.registerProvider(provider);
	assert.ok(registry.getProvider("test-facade-provider"));
	registry.unregisterProvider("test-facade-provider");
	assert.equal(registry.getProvider("test-facade-provider"), undefined);
});

test("find and findOfType look up models", async () => {
	const registry = await makeRegistry();
	const model = registry.find("anthropic", "claude-sonnet-4-5");
	assert.ok(model, "chat model found");
	assert.equal(model!.provider, "anthropic");
	assert.equal(registry.find("anthropic", "no-such-model"), undefined);
	const classifier = registry.findOfType("classifier", "nothing", "nothing");
	assert.equal(classifier, undefined);
});

test("getApiKeyAndHeaders reports missing keys with the friendly message", async () => {
	const registry = await makeRegistry();
	const model = registry.find("anthropic", "claude-sonnet-4-5");
	assert.ok(model);
	const auth = await registry.getApiKeyAndHeaders(model!);
	// With no configured credential and no compatibility header: ok:false with the friendly
	// message. Ambient CI credentials or a compatibility header both yield ok:true.
	if (!auth.ok) {
		assert.match(auth.error, /No API key found/);
	} else {
		assert.equal(typeof auth.ok, "boolean");
	}
});

test("the proxy serves the facade identity and forwards runtime methods", async () => {
	const registry = await makeRegistry();
	const runtime = (registry as unknown as { runtime: ModelRuntime }).runtime;
	assert.notEqual(registry, runtime);
	assert.ok(registry instanceof ModelRegistry);
	// Pass-through resolution reaches the runtime's own state:
	assert.ok(registry.getRegisteredProviderIds().length >= 0);
	assert.equal(typeof registry.getProviderAuthStatus, "function");
});
