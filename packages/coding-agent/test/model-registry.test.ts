/**
 * ModelRegistry facade tests: the pass-through methods are
 * `declare` fields forwarded to the ModelRuntime through a constructor-installed Proxy, while
 * methods with real semantics stay in the class body. The public surface (method names, call
 * results) must be unchanged — extensions receive this instance as `ctx.modelRegistry`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AnyModel, fauxProvider } from "pi-ai";
import { ModelConfig } from "../src/models/catalog/model-config.ts";
import { ModelRegistry } from "../src/models/catalog/model-registry.ts";
import { ModelRuntime } from "../src/models/routing/model-runtime.ts";
import { composeModelProvider } from "../src/models/routing/provider-composer.ts";
import { createAgentSessionServices } from "../src/session/agent/services.ts";
import { SettingsManager } from "../src/settings/settings-manager.ts";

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

test("models.json inherits from preceding definitions and replaces the first chat slot in place", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-model-defaults-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const path = join(cwd, "models.json");
	const models = [
		{ id: "first", api: "custom", baseUrl: "first" },
		{ id: "before" },
		{ id: "second", api: "openai-completions", baseUrl: "second" },
		{ id: "after" },
		{ id: "first", api: "openai-completions", baseUrl: "replaced" },
		{ id: "last" },
	];
	writeFileSync(path, JSON.stringify({ providers: { demo: { models } } }));
	const config = await ModelConfig.load(path);
	assert.equal(config.getError(), undefined);
	const provider = composeModelProvider("demo", undefined, config, undefined);
	assert.deepEqual(provider.getModels().map(({ id, api, baseUrl }) => [id, api, baseUrl]), [
		["first", "openai-completions", "replaced"],
		["before", "custom", "first"],
		["second", "openai-completions", "second"],
		["after", "openai-completions", "second"],
		["last", "openai-completions", "replaced"],
	]);
});

test("extension defaults prefer the same operation and ID, then the model API, and track catalog refreshes", async () => {
	const faux = fauxProvider();
	const shared = { ...faux.getModel(), id: "shared" };
	const catalog: AnyModel[] = [
		{ ...shared, type: "image", api: "images", baseUrl: "image", output: ["image"] },
		{ ...shared, api: "other", baseUrl: "first" },
		{ ...shared, api: "other", baseUrl: "duplicate" },
		{ ...shared, id: "fallback", api: "openai-completions", baseUrl: "chat" },
	];
	const base = { ...faux.provider, getAllModels: () => catalog };
	const entry = { ...shared, api: undefined, baseUrl: undefined };
	const provider = composeModelProvider(base.id, base, await ModelConfig.load(undefined), {
		api: "other",
		models: [
			{ ...entry, type: "image", output: ["image"] },
			{ ...entry, api: "openai-completions" },
			{ ...entry, id: "by-api", api: "other" },
			{ ...entry, id: "by-provider" },
		],
	});
	assert.deepEqual(provider.getAllModels?.().map(({ api, baseUrl }) => [api, baseUrl]), [
		["images", "image"],
		["openai-completions", "first"],
		["other", "first"],
		["other", "chat"],
	]);
	catalog.splice(1, 1);
	assert.equal(provider.getModels()[0].baseUrl, "duplicate");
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

test("extension flags and models.json edits take effect even without model registrations", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-startup-flags-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { modelRuntime, diagnostics, resourceLoader } = await createAgentSessionServices({
		cwd,
		agentDir: cwd,
		extensionFlagValues: new Map<string, string | boolean>([
			["flag", "ignored"],
			["text", "value"],
			["empty", true],
			["missing", true],
		]),
		resourceLoaderOptions: {
			noExtensions: true,
			extensionFactories: [
				(pi) => {
					assert.ok(existsSync(join(cwd, "auth.json")));
					pi.registerFlag("flag", { type: "boolean" });
					pi.registerFlag("text", { type: "string" });
					pi.registerFlag("empty", { type: "string" });
					const providers = { anthropic: { baseUrl: "https://example.invalid" } };
					writeFileSync(join(cwd, "models.json"), JSON.stringify({ providers }));
				},
			],
		},
	});
	assert.equal(modelRuntime.getModels("anthropic")[0].baseUrl, "https://example.invalid");
	const values = resourceLoader.getExtensions().runtime.flagValues;
	assert.equal(values.get("flag"), true);
	assert.equal(values.get("text"), "value");
	assert.deepEqual(diagnostics.map((d) => d.message), [
		'Extension flag "--empty" requires a value',
		"Unknown option: --missing",
	]);
});

test("virtual model conflicts use the catalog before a factory rewrites models.json", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-startup-virtual-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const path = join(cwd, "models.json");
	const model = { id: "startup-physical", name: "Physical", api: "openai-completions" };
	writeFileSync(path, JSON.stringify({ providers: { anthropic: { models: [model] } } }));
	const { modelRuntime, diagnostics } = await createAgentSessionServices({
		cwd,
		agentDir: cwd,
		resourceLoaderOptions: {
			noExtensions: true,
			extensionFactories: [
				(pi) => {
					rmSync(path);
					pi.registerVirtualModel({
						provider: "anthropic",
						id: model.id,
						name: "Virtual",
						route() {
							throw new Error("not used");
						},
					});
				},
			],
		},
	});
	assert.equal(diagnostics.length, 1);
	assert.match(diagnostics[0].message, /startup-physical conflicts with a physical model/);
	assert.equal(modelRuntime.getModel("anthropic", model.id), undefined);
});

test("only a fresh uninterrupted runtime without extensions or overrides skips the second refresh", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-startup-catalog-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "auth.json"), "{}");
	const refresh = t.mock.method(ModelRuntime.prototype, "refresh");
	const options = { cwd, agentDir: cwd, resourceLoaderOptions: { noExtensions: true } };
	await createAgentSessionServices(options);
	assert.equal(refresh.mock.callCount(), 0);
	const { modelRuntime } = await createAgentSessionServices({ ...options, modelRuntimeSignal: AbortSignal.abort() });
	assert.equal(refresh.mock.callCount(), 1);
	const next = await createAgentSessionServices({ ...options, modelRuntime });
	assert.equal(next.modelRuntime, modelRuntime);
	assert.equal(refresh.mock.callCount(), 2);
	await createAgentSessionServices({
		...options,
		resourceLoaderOptions: { noExtensions: true, skillsOverride: (skills) => skills },
	});
	assert.equal(refresh.mock.callCount(), 3);
	for (const call of refresh.mock.calls) assert.deepEqual(call.arguments, [{ allowNetwork: false }]);
});

test("extension-free startup notices file changes during resource discovery", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-startup-files-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "auth.json"), "{}");
	const settingsManager = SettingsManager.inMemory();
	const options = { cwd, agentDir: cwd, settingsManager, resourceLoaderOptions: { noExtensions: true } };
	const reload = t.mock.method(settingsManager, "reload");
	reload.mock.mockImplementationOnce(async () => {
		const providers = { anthropic: { baseUrl: "https://changed.invalid" } };
		writeFileSync(join(cwd, "models.json"), JSON.stringify({ providers }));
	});
	const first = await createAgentSessionServices(options);
	assert.equal(first.modelRuntime.getModels("anthropic")[0].baseUrl, "https://changed.invalid");
	reload.mock.mockImplementationOnce(async () => {
		const anthropic = { type: "api_key", key: "local-test-key" };
		writeFileSync(join(cwd, "auth.json"), JSON.stringify({ anthropic }));
	});
	const second = await createAgentSessionServices(options);
	assert.equal(second.modelRuntime.getProviderAuthStatus("anthropic").source, "stored");
});
