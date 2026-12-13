/**
 * ModelRegistry facade tests: the pass-through methods are
 * `declare` fields forwarded to the ModelRuntime through a constructor-installed Proxy, while
 * methods with real semantics stay in the class body. The public surface (method names, call
 * results) must be unchanged — extensions receive this instance as `ctx.modelRegistry`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionServices } from "../src/session/agent/services.ts";
import { ModelRegistry } from "../src/models/catalog/model-registry.ts";
import { ModelRuntime } from "../src/models/routing/model-runtime.ts";

async function makeRegistry(): Promise<ModelRegistry> {
	const runtime = await ModelRuntime.create({ modelsPath: null });
	return new ModelRegistry(runtime);
}

function anthropicModel(registry: ModelRegistry) {
	// Model IDs rotate with the local catalog. Test the facade against an actual listed chat model.
	const listed = registry.getAll().find((model) => model.provider === "anthropic");
	assert.ok(listed, "Anthropic chat catalog is populated");
	const model = registry.find("anthropic", listed.id);
	assert.ok(model);
	assert.equal(model.id, listed.id);
	assert.equal(model.provider, "anthropic");
	return model;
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
	const model = anthropicModel(registry);
	assert.equal(registry.findOfType("chat", model.provider, model.id)?.id, model.id);
	assert.equal(registry.find("anthropic", "no-such-model"), undefined);
	const classifier = registry.findOfType("classifier", "nothing", "nothing");
	assert.equal(classifier, undefined);
});

test("getApiKeyAndHeaders reports missing keys with the friendly message", async () => {
	const registry = await makeRegistry();
	const auth = await registry.getApiKeyAndHeaders(anthropicModel(registry));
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

test("provider bursts publish immediately and share one offline refresh", async (t) => {
	const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	const refresh = t.mock.method(runtime, "refresh");
	const provider = runtime.getProvider("anthropic");
	assert.ok(provider);
	runtime.registerNativeProvider(provider);
	runtime.unregisterProvider(provider.id);
	runtime.registerProvider(provider.id, { name: "Overlay" });
	assert.equal(runtime.getRegisteredProviderConfig(provider.id)?.name, "Overlay");
	await Promise.resolve();
	assert.equal(refresh.mock.callCount(), 1);
	assert.deepEqual(refresh.mock.calls[0].arguments, [{ allowNetwork: false }]);
	await refresh.mock.calls[0].result;
});

test("startup drains config, native and virtual registrations in order with one refresh", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-provider-batch-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const runtime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null });
	const provider = runtime.getProvider("anthropic");
	assert.ok(provider);
	const physical = provider.getModels()[0];
	const refresh = t.mock.method(runtime, "refresh");
	const { diagnostics, resourceLoader } = await createAgentSessionServices({
		cwd,
		agentDir: cwd,
		modelRuntime: runtime,
		resourceLoaderOptions: {
			noExtensions: true,
			extensionFactories: [
				{
					name: "fixture",
					factory(pi) {
						const route = () => ({ model: physical, thinkingLevel: "off" as const });
						pi.registerVirtualModel({ provider: provider.id, id: physical.id, name: "Conflict", route });
						pi.registerVirtualModel({ provider: provider.id, id: "virtual", name: "Virtual", route });
						pi.registerProvider(provider);
						pi.registerProvider(provider.id, { name: "Superseded" });
					},
				},
			],
		},
	});
	assert.equal(refresh.mock.callCount(), 1);
	assert.equal(runtime.getRegisteredNativeProvider(provider.id), provider);
	assert.equal(runtime.getRegisteredProviderConfig(provider.id), undefined);
	assert.equal(runtime.getModel(provider.id, "virtual")?.name, "Virtual");
	assert.equal(diagnostics.length, 1);
	assert.match(diagnostics[0].message, /<inline:fixture>.*conflicts with a physical model/);
	const queued = resourceLoader.getExtensions().runtime;
	assert.deepEqual(queued.pendingProviderRegistrations, []);
	assert.deepEqual(queued.pendingNativeProviderRegistrations, []);
	assert.deepEqual(queued.pendingVirtualModelRegistrations, []);
});
