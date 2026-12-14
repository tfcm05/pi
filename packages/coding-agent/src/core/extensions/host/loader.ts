/** Extension loader: native ESM with a jiti compatibility path. */

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Provider } from "pi-ai";
import type { KeyId } from "pi-tui";
import type { createJiti, Jiti, JitiResolveOptions, ModuleCache, NodeModule } from "jiti";
import { CONFIG_DIR_NAME, getAgentDir, isBunBinary, isBundledNode, LEGACY_PACKAGE_SCOPES } from "../../../utils/storage/config.ts";
import { canonicalizePath, resolvePath } from "../../../utils/storage/paths.ts";
import { stripBom } from "../../../utils/render/text.ts";
import { createEventBus, type EventBus } from "../../../utils/event-bus.ts";
import type { ExecOptions } from "../../../utils/process/exec.ts";
import { execCommand } from "../../../utils/process/exec.ts";
import { type McpServerConfig, McpServerRegistry, mcpNamespace, validateMcpServerConfig } from "../../../shared/view/mcp-servers.ts";
import { readPiManifest, resolveExtensionEntries } from "../../../packages/pi-manifest.ts";
import { createSyntheticSourceInfo, getSyntheticPathSource, isSyntheticPath } from "../../../shared/view/source-info.ts";
import { time } from "../../../utils/process/timings.ts";
import type { ModelRouteRequest, VirtualModelDefinition } from "../../../models/routing/virtual-models.ts";
import type {
	EntryRenderer,
	Extension,
	ExtensionAPI,
	ExtensionFactory,
	ExtensionRuntime,
	ExtensionVirtualModel,
	LoadExtensionsResult,
	MarkdownMessageType,
	MarkdownTransformer,
	MarkdownTransformerOptions,
	MessageRenderer,
	ProviderConfig,
	RegisteredCommand,
	ToolDefinition,
	ToolRendererResolver,
} from "../contract/types.ts";
import { STALE_EXTENSION_CTX_MESSAGE } from "../contract/extension-values.ts";
import type * as ExtensionModuleCache from "./module-cache.ts";
import {
	bindToolLookup,
	extensionHostState,
	findToolInfo,
	refreshRegisteredTool,
	resolveExtensionHost,
} from "./registrations.ts";

const require = createRequire(import.meta.url);

const isNodeSeaBinary =
	("sea" in process.features && process.features.sea === true) ||
	process.getBuiltinModule("node:sea")?.isSea() === true;
const isTypeScriptSourceRuntime = !isBunBinary && path.extname(fileURLToPath(import.meta.url)) === ".ts";
const usesEmbeddedModules = isBunBinary || isNodeSeaBinary || isBundledNode;

let moduleCachePromise: Promise<typeof ExtensionModuleCache> | undefined;

/** Loaded on demand: cold paths (print/rpc startup) never pay for the cache module. */
function getModuleCache(): Promise<typeof ExtensionModuleCache> {
	moduleCachePromise ??= import("./module-cache.ts");
	return moduleCachePromise;
}

// The Node CLI and its synchronous deferred hook share the installed lazy transform.
const createNodeJiti: typeof createJiti = (id, options) => {
	const runtime = require("jiti") as { createJiti: typeof createJiti };
	return runtime.createJiti(id, options);
};

function getCreateJiti(): Promise<typeof createJiti> {
	return isBunBinary || isNodeSeaBinary
		? import("./jiti-static-loader.ts").then((module) => module.createJiti)
		: Promise.resolve(createNodeJiti);
}

let virtualModulesPromise: Promise<Record<string, unknown>> | undefined;

function getVirtualModules(): Promise<Record<string, unknown>> {
	virtualModulesPromise ??= (async () => {
		const virtual = await import("./virtual-modules.ts");
		const loadHost = await resolveExtensionHost();
		await virtual.preloadVirtualModules();
		// Keep the table stable across loads. Spreading it would evaluate every lazy getter.
		return virtual.createVirtualModules(loadHost);
	})();
	return virtualModulesPromise;
}

/**
 * Get aliases for jiti (used in built Node.js mode).
 * In compiled binary mode, virtualModules is used instead.
 */
let _aliases: Record<string, string> | null = null;
let _aliasesBuilding = false;

export function getAliases(): Record<string, string> {
	if (_aliases) return _aliases;
	if (_aliasesBuilding) {
		throw new Error("getAliases re-entered while building extension aliases");
	}
	_aliasesBuilding = true;
	try {
		return buildAliases();
	} finally {
		_aliasesBuilding = false;
	}
}

function buildAliases(): Record<string, string> {
	const __dirname = path.dirname(fileURLToPath(import.meta.url));
	// Extensions get the superset (root contract ∪ long tail), never the thin root:
	// a symbol missing from the committed root must not break an extension at
	// runtime. Same policy as pi-ai below.
	const packageExtensionEntry = path.resolve(__dirname, "../../../api/extension-entry.js");
	const packageCompatSurface = path.resolve(__dirname, "../../../api/compat-surface.js");

	const typeboxEntry = require.resolve("typebox");
	const typeboxCompileEntry = require.resolve("typebox/compile");
	const typeboxValueEntry = require.resolve("typebox/value");

	const packagesRoot = path.resolve(__dirname, "../../../../");
	const resolveWorkspaceOrImport = (workspaceRelativePath: string, specifier: string): string => {
		const workspacePath = path.join(packagesRoot, workspaceRelativePath);
		if (fs.existsSync(workspacePath)) {
			return workspacePath;
		}
		return fileURLToPath(import.meta.resolve(specifier));
	};

	const piAgentCoreEntry = resolveWorkspaceOrImport("agent/dist/index.js", "pi-agent-core");
	const piTuiEntry = resolveWorkspaceOrImport("tui/dist/index.js", "pi-tui");
	// Extensions resolve the pi-ai root to the compat entrypoint (a strict
	// superset of the core entrypoint): existing extensions using the old
	// global API keep working at runtime until compat is removed.
	const piAiCompatEntry = resolveWorkspaceOrImport("ai/dist/compat.js", "pi-ai/compat");
	const piAiModelsEntry = resolveWorkspaceOrImport("ai/dist/models.js", "pi-ai/models");
	const piAiOauthEntry = resolveWorkspaceOrImport("ai/dist/oauth.js", "pi-ai/oauth");
	const piAiProvidersEntry = resolveWorkspaceOrImport(
		"ai/dist/providers/all.js",
		"pi-ai/providers/all",
	);

	_aliases = {
		"pi-coding-agent": packageExtensionEntry,
		"pi-coding-agent/compat": packageCompatSurface,
		"pi-agent-core": piAgentCoreEntry,
		"pi-tui": piTuiEntry,
		"pi-ai/providers/all": piAiProvidersEntry,
		"pi-ai/compat": piAiCompatEntry,
		"pi-ai/models": piAiModelsEntry,
		"pi-ai/oauth": piAiOauthEntry,
		"pi-ai": piAiCompatEntry,
		typebox: typeboxEntry,
		"typebox/compile": typeboxCompileEntry,
		"typebox/value": typeboxValueEntry,
		"@sinclair/typebox": typeboxEntry,
		"@sinclair/typebox/compile": typeboxCompileEntry,
		"@sinclair/typebox/value": typeboxValueEntry,
	};
	// Scoped spellings share the bare target. Do not list them by hand.
	for (const key of Object.keys(_aliases)) {
		if (!key.startsWith("pi-")) continue;
		const target = _aliases[key];
		if (target === undefined) continue;
		for (const scope of LEGACY_PACKAGE_SCOPES) _aliases[`${scope}${key}`] = target;
	}

	return _aliases;
}

type HandlerFn = (...args: unknown[]) => Promise<unknown>;

/**
 * Create a runtime with throwing stubs for action methods.
 * Runner.bindCore() replaces these with real implementations.
 */
export function createExtensionRuntime(): ExtensionRuntime {
	const notInitialized = () => {
		throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
	};
	const state: { staleMessage?: string } = {};
	const eventBusUnsubscribers = new Set<() => void>();
	const assertActive = () => {
		if (state.staleMessage) {
			throw new Error(state.staleMessage);
		}
	};

	const runtime: ExtensionRuntime = {
		sendMessage: notInitialized,
		sendUserMessage: notInitialized,
		appendEntry: notInitialized,
		setSessionName: notInitialized,
		getSessionName: notInitialized,
		setLabel: notInitialized,
		getActiveTools: notInitialized,
		getAllTools: notInitialized,
		getSettings: notInitialized,
		setActiveTools: notInitialized,
		// registerTool() is valid during extension load; refresh is only needed post-bind.
		refreshTools: () => {},
		// registerCommand() may run pre-bind; the first post-bind rebuild covers it.
		refreshCommands: () => {},
		getCommands: notInitialized,
		setModel: () => Promise.reject(new Error("Extension runtime not initialized")),
		getThinkingLevel: notInitialized,
		setThinkingLevel: notInitialized,
		flagValues: new Map(),
		pendingProviderRegistrations: [],
		pendingNativeProviderRegistrations: [],
		mcpServers: new McpServerRegistry(),
		pendingVirtualModelRegistrations: [],
		createContext: notInitialized,
		assertActive,
		invalidate: (message) => {
			if (state.staleMessage) return;
			state.staleMessage =
				message ??
				STALE_EXTENSION_CTX_MESSAGE;
			for (const unsubscribe of eventBusUnsubscribers) unsubscribe();
			eventBusUnsubscribers.clear();
		},
		trackEventBusSubscription: (unsubscribe) => {
			let active = true;
			const trackedUnsubscribe = () => {
				if (!active) return;
				active = false;
				eventBusUnsubscribers.delete(trackedUnsubscribe);
				unsubscribe();
			};
			eventBusUnsubscribers.add(trackedUnsubscribe);
			return trackedUnsubscribe;
		},
		// Pre-bind: queue registrations so bindCore() can flush them once the
		// model registry is available. bindCore() replaces both with direct calls.
		registerProvider: (name, config, extensionPath = "<unknown>") => {
			runtime.pendingProviderRegistrations.push({ name, config, extensionPath });
		},
		registerNativeProvider: (provider, extensionPath = "<unknown>") => {
			runtime.pendingNativeProviderRegistrations.push({ provider, extensionPath });
		},
		unregisterProvider: (name) => {
			runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter((r) => r.name !== name);
			runtime.pendingNativeProviderRegistrations = runtime.pendingNativeProviderRegistrations.filter(
				(r) => r.provider.id !== name,
			);
		},
		registerVirtualModel: (definition, extensionPath = "<unknown>") => {
			runtime.pendingVirtualModelRegistrations.push({ definition, extensionPath });
		},
		unregisterVirtualModel: (provider, id) => {
			runtime.pendingVirtualModelRegistrations = runtime.pendingVirtualModelRegistrations.filter(
				({ definition }) => definition.provider !== provider || definition.id !== id,
			);
		},
	};

	return runtime;
}

/**
 * Create the ExtensionAPI for an extension.
 * Registration methods write to the extension object.
 * Action methods delegate to the shared runtime.
 */
const DEFAULT_MARKDOWN_MESSAGE_TYPES: readonly MarkdownMessageType[] = ["user", "assistant", "assistant-thinking"];
function createExtensionAPI(
	extension: Extension,
	runtime: ExtensionRuntime,
	cwd: string,
	eventBus: EventBus,
): { api: ExtensionAPI; commit: () => void; discard: () => void } {
	const pendingFlagValues = new Map<string, boolean | string>();
	const pendingRuntimeChanges: Array<() => void> = [];
	const loadingUnsubscribers: Array<() => void> = [];
	let state: "loading" | "active" | "failed" = "loading";
	const assertActive = () => {
		if (state === "failed") {
			throw new Error(`Extension "${extension.path}" failed to load and its API is no longer active.`);
		}
		runtime.assertActive();
	};
	const applyRuntimeChange = (change: () => void) => {
		if (state === "loading") pendingRuntimeChanges.push(change);
		else change();
	};
	const clearPending = () => {
		pendingFlagValues.clear();
		pendingRuntimeChanges.length = 0;
		loadingUnsubscribers.length = 0;
	};

	const api = {
		// Registration methods - write to extension
		on(event: string, handler: HandlerFn): () => void {
			assertActive();
			const registeredHandler: HandlerFn = (...args) => handler(...args);
			const list = extension.handlers.get(event) ?? [];
			list.push(registeredHandler);
			extension.handlers.set(event, list);

			return () => {
				const handlers = extension.handlers.get(event);
				if (!handlers) return;
				const handlerIndex = handlers.indexOf(registeredHandler);
				if (handlerIndex === -1) return;
				handlers.splice(handlerIndex, 1);
				if (handlers.length === 0) extension.handlers.delete(event);
			};
		},

		registerTool(tool: ToolDefinition): void {
			assertActive();
			if (typeof tool.parameters !== "object" || tool.parameters === null || Array.isArray(tool.parameters)) {
				throw new Error(
					`Tool "${tool.name}" registered by extension "${extension.path}" must define an object parameter schema.`,
				);
			}
			const { name } = tool;
			extension.tools.set(name, { definition: tool, sourceInfo: extension.sourceInfo });
			refreshRegisteredTool(api, runtime, name);
		},

		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			assertActive();
			if (typeof name !== "string" || name.length === 0) {
				throw new Error(
					`Command registered by extension "${extension.path}" must have a non-empty string name. Use pi.registerCommand("name", { description, handler }).`,
				);
			}
			if (typeof options?.handler !== "function") {
				throw new Error(`Command "/${name}" registered by extension "${extension.path}" must define handler().`);
			}
			extension.commands.set(name, {
				name,
				sourceInfo: extension.sourceInfo,
				...options,
			});
			runtime.refreshCommands();
		},

		registerShortcut(
			shortcut: KeyId,
			options: {
				description?: string;
				handler: (ctx: import("../contract/types.ts").ExtensionContext) => Promise<void> | void;
			},
		): void {
			assertActive();
			extension.shortcuts.set(shortcut, { shortcut, extensionPath: extension.path, ...options });
		},

		registerFlag(
			name: string,
			options: { description?: string; type: "boolean" | "string"; default?: boolean | string },
		): void {
			assertActive();
			if (options.default !== undefined && typeof options.default !== options.type) {
				throw new Error(
					`Invalid default for flag "${name}": expected ${options.type}, got ${typeof options.default}`,
				);
			}
			extension.flags.set(name, { name, extensionPath: extension.path, ...options });
			if (options.default !== undefined && !runtime.flagValues.has(name)) {
				if (state === "loading") {
					if (!pendingFlagValues.has(name)) pendingFlagValues.set(name, options.default);
				} else {
					runtime.flagValues.set(name, options.default);
				}
			}
		},

		registerMessageRenderer<T>(customType: string, renderer: MessageRenderer<T>): void {
			assertActive();
			extension.messageRenderers.set(customType, renderer as MessageRenderer);
		},

		registerMarkdownTransformer(transformer: MarkdownTransformer, options?: MarkdownTransformerOptions): void {
			assertActive();
			extension.markdownTransformer = {
				transformer,
				messageTypes: new Set(options?.messageTypes ?? DEFAULT_MARKDOWN_MESSAGE_TYPES),
			};
		},

		registerEntryRenderer<T>(customType: string, renderer: EntryRenderer<T>): void {
			assertActive();
			extension.entryRenderers ??= new Map();
			extension.entryRenderers.set(customType, renderer as EntryRenderer);
		},

		registerToolRenderer(resolver: ToolRendererResolver): void {
			assertActive();
			extension.toolRenderers ??= [];
			extension.toolRenderers.push(resolver);
		},

		// Flag access - checks extension registered it, reads from runtime
		getFlag(name: string): boolean | string | undefined {
			assertActive();
			if (!extension.flags.has(name)) return undefined;
			return runtime.flagValues.has(name) ? runtime.flagValues.get(name) : pendingFlagValues.get(name);
		},

		// Action methods - delegate to shared runtime
		sendMessage(message, options): void {
			assertActive();
			runtime.sendMessage(message, options);
		},

		sendUserMessage(content, options): void {
			assertActive();
			runtime.sendUserMessage(content, options);
		},

		appendEntry(customType: string, data?: unknown): void {
			assertActive();
			runtime.appendEntry(customType, data);
		},

		setSessionName(name: string): void {
			assertActive();
			runtime.setSessionName(name);
		},

		getSessionName(): string | undefined {
			assertActive();
			return runtime.getSessionName();
		},

		setLabel(entryId: string, label: string | undefined): void {
			assertActive();
			runtime.setLabel(entryId, label);
		},

		exec(command: string, args: string[], options?: ExecOptions) {
			assertActive();
			return execCommand(command, args, options?.cwd ?? cwd, options);
		},

		getActiveTools(): string[] {
			assertActive();
			return runtime.getActiveTools();
		},

		getAllTools() {
			assertActive();
			return runtime.getAllTools();
		},

		getSettings() {
			assertActive();
			return runtime.getSettings();
		},

		setActiveTools(toolNames: string[]): void {
			assertActive();
			runtime.setActiveTools(toolNames);
		},

		getCommands() {
			assertActive();
			return runtime.getCommands();
		},

		setModel(model) {
			assertActive();
			return runtime.setModel(model);
		},

		getThinkingLevel() {
			assertActive();
			return runtime.getThinkingLevel();
		},

		setThinkingLevel(level) {
			assertActive();
			runtime.setThinkingLevel(level);
		},

		registerProvider(providerOrName: Provider | string, config?: ProviderConfig) {
			assertActive();
			if (typeof providerOrName === "string") {
				if (!config) throw new Error("Provider config is required when registering by name");
				applyRuntimeChange(() => runtime.registerProvider(providerOrName, config, extension.path));
				return;
			}
			applyRuntimeChange(() => runtime.registerNativeProvider(providerOrName, extension.path));
		},

		unregisterProvider(name: string) {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterProvider(name, extension.path));
		},

		registerMcpServer(name: string, config: McpServerConfig) {
			assertActive();
			const validated = validateMcpServerConfig(name, config);
			if (typeof validated === "string") {
				throw new Error(`Invalid MCP server registered by extension "${extension.path}": ${validated}`);
			}
			const owner = runtime.mcpServers.get(name)?.extensionPath;
			if (owner !== undefined && owner !== extension.path) {
				throw new Error(`MCP server "${name}" is already registered by extension "${owner}"`);
			}
			// Names that differ only in `-` and `_` would share a namespace.
			const clash = runtime.mcpServers
				.list()
				.find((server) => server.name !== name && mcpNamespace(server.name) === mcpNamespace(name));
			if (clash) throw new Error(`MCP server "${name}" conflicts with registered server "${clash.name}"`);
			const server = { name, config: structuredClone(validated), extensionPath: extension.path };
			applyRuntimeChange(() => runtime.mcpServers.register(server));
		},

		unregisterMcpServer(name: string) {
			assertActive();
			applyRuntimeChange(() => runtime.mcpServers.unregister(name, extension.path));
		},

		getMcpServers() {
			assertActive();
			return runtime.mcpServers.list();
		},

		registerVirtualModel<TState>(model: ExtensionVirtualModel<TState>) {
			assertActive();
			// Routing runs after the runner binds, so the context is created per request. The state
			// comes from the session branch that this router wrote.
			const definition: VirtualModelDefinition = {
				...model,
				route: (request) => model.route(request as ModelRouteRequest<TState>, runtime.createContext()),
			};
			applyRuntimeChange(() => runtime.registerVirtualModel(definition, extension.path));
		},

		unregisterVirtualModel(provider: string, id: string) {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterVirtualModel(provider, id));
		},

		events: {
			emit(channel, data) {
				assertActive();
				eventBus.emit(channel, data);
			},
			on(channel, handler) {
				assertActive();
				const unsubscribe = runtime.trackEventBusSubscription(eventBus.on(channel, handler));
				if (state === "loading") loadingUnsubscribers.push(unsubscribe);
				return unsubscribe;
			},
		},
	} as ExtensionAPI;
	bindToolLookup(api, (name) => {
		assertActive();
		return findToolInfo(runtime, name);
	});

	return {
		api,
		commit: () => {
			if (state !== "loading") return;
			runtime.assertActive();
			for (const [name, value] of pendingFlagValues) {
				if (!runtime.flagValues.has(name)) runtime.flagValues.set(name, value);
			}
			for (const apply of pendingRuntimeChanges) apply();
			state = "active";
			clearPending();
		},
		discard: () => {
			if (state !== "loading") return;
			state = "failed";
			for (const unsubscribe of loadingUnsubscribers) unsubscribe();
			clearPending();
		},
	};
}

const JITI_SCRIPT = /\.[cm]?[jt]sx?$/i;

// moduleCache:false doesn't bypass native require(JSON) or the native import
// jiti attempts before transpiling JS. Never evict a different loader's modules
// or retry local JS after its top-level effects have started.
function evaluateJitiModule(
	jiti: Jiti,
	entry: string,
	deferred?: { source: string; onRead: (file: string, source: string) => void },
): unknown {
	const root = path.dirname(entry);
	const isDependency = (file: string) => path.relative(root, file).split(path.sep).includes("node_modules");
	const json = new Map<string, unknown>();

	function load(local: Jiti, file: string, async: boolean): unknown {
		if (json.has(file)) return json.get(file);
		const raw = fs.readFileSync(file, "utf8");
		deferred?.onRead(file, raw);
		if (!file.endsWith(".json")) {
			return local.evalModule(raw, { filename: file, async, cache, forceTranspile: true });
		}
		// Match jiti's non-enumerable default, but only on our private copy.
		const value: unknown = JSON.parse(stripBom(raw));
		if (value && typeof value === "object" && !("default" in value)) {
			Object.defineProperty(value, "default", { value });
		}
		json.set(file, value);
		return value;
	}

	// jiti 2.7 registers each module in evalModule's cache before calling it.
	// Only wrap its own bindings. Let jiti handle cycles, aliases and packages.
	const cache: ModuleCache = new Proxy(Object.create(null) as ModuleCache, {
		set(modules, filename: string, mod: NodeModule) {
			modules[filename] = mod;
			if (isDependency(filename)) return true;
			const local = mod.require as Jiti;
			const originalImport = local.import;
			function resolve(id: string, async: boolean, options?: JitiResolveOptions): string | undefined {
				if (!id.startsWith(".") && !id.startsWith("file:") && !path.isAbsolute(id)) return undefined;
				const name = id.startsWith("file:") ? fileURLToPath(id) : id;
				const target = async ? local.esmResolve(name, options) : local.resolve(name);
				if (!target) return undefined;
				const file = async ? fileURLToPath(target) : target;
				if (modules[file] || isDependency(file)) return undefined;
				return JITI_SCRIPT.test(file) || file.endsWith(".json") ? file : undefined;
			}
			local.import = async <T>(id: string, options?: JitiResolveOptions & { default?: true }) => {
				const file = resolve(id, true, options);
				if (!file) return originalImport<T>(id, options);
				const value = await load(local, file, true);
				return (options?.default ? (value as { default?: unknown } | null)?.default ?? value : value) as T;
			};
			mod.require = Object.assign((id: string) => {
				const file = resolve(id, false);
				return file ? load(local, file, false) : local(id);
			}, local);
			return true;
		},
	});
	const source = deferred?.source ?? fs.readFileSync(entry, "utf8");
	return jiti.evalModule(source, { filename: entry, async: !deferred, cache, forceTranspile: true });
}

async function loadExtensionModule(extensionPath: string): Promise<ExtensionFactory | undefined> {
	extensionHostState.onFileLoad?.();
	const file = canonicalizePath(extensionPath);
	const virtualModules = usesEmbeddedModules || isTypeScriptSourceRuntime ? await getVirtualModules() : undefined;
	const aliases = virtualModules ? undefined : getAliases();
	const resolutionOptions = usesEmbeddedModules
		? { virtualModules, tryNative: false }
		: isTypeScriptSourceRuntime
			? { virtualModules, tsconfigPaths: true }
			: { alias: aliases };
	const jitiOptions = { moduleCache: false, ...resolutionOptions };
	if (!isBunBinary && process.env.PI_EXTENSION_CACHE !== "0") {
		const { importExtensionModuleWithCache } = await getModuleCache();
		const cached = await importExtensionModuleWithCache(file, {
			aliases,
			virtualModules,
			// A computed dependency can first reveal its format after the factory
			// has started. The Node hook is synchronous and cannot replay the entry.
			loadDeferred(dependency, source, onRead) {
				return evaluateJitiModule(createNodeJiti(file, jitiOptions), dependency, { source, onRead });
			},
			onDiagnostic:
				process.env.PI_EXTENSION_CACHE_DEBUG === "1" ? (message: string) => console.warn(message) : undefined,
		});
		if (cached !== undefined) {
			// Node wraps the entire CommonJS exports object in the ESM default.
			let factory = (cached as { default?: unknown }).default;
			if (factory && typeof factory === "object" && "default" in factory && /\.c?js$/i.test(file)) {
				factory = factory.default;
			}
			return typeof factory === "function" ? (factory as ExtensionFactory) : undefined;
		}
	}
	const createJitiImpl = await getCreateJiti();
	const jiti = createJitiImpl(import.meta.url, jitiOptions);
	const mod = isBunBinary || !JITI_SCRIPT.test(file) ? await jiti.import(file) : await evaluateJitiModule(jiti, file);
	const factory = (mod as { default?: unknown } | undefined)?.default ?? mod;
	return typeof factory === "function" ? (factory as ExtensionFactory) : undefined;
}

/**
 * Create an Extension object with empty collections.
 */
function createExtension(extensionPath: string, resolvedPath: string): Extension {
	const source = getSyntheticPathSource(extensionPath) ?? "local";
	const baseDir = isSyntheticPath(extensionPath) ? undefined : path.dirname(resolvedPath);

	return {
		path: extensionPath,
		resolvedPath,
		sourceInfo: createSyntheticSourceInfo(extensionPath, { source, baseDir }),
		handlers: new Map(),
		tools: new Map(),
		messageRenderers: new Map(),
		entryRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

async function initializeExtension(
	factory: ExtensionFactory,
	extensionPath: string,
	resolvedPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
): Promise<Extension> {
	const extension = createExtension(extensionPath, resolvedPath);
	const load = createExtensionAPI(extension, runtime, cwd, eventBus);
	try {
		await factory(load.api);
		load.commit();
	} catch (error) {
		load.discard();
		throw error;
	}
	time(`${extensionPath} factory`, "extensions");
	return extension;
}

async function loadExtension(
	extensionPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	factories: Map<string, ExtensionFactory>,
): Promise<{ extension: Extension | null; error: string | null }> {
	const resolvedPath = resolvePath(extensionPath, cwd, { normalizeUnicodeSpaces: true });

	try {
		const factory = factories.get(resolvedPath) ?? (await loadExtensionModule(resolvedPath));
		time(`${extensionPath} module import`, "extensions");
		if (!factory) {
			return { extension: null, error: `Extension does not export a valid factory function: ${extensionPath}` };
		}
		factories.set(resolvedPath, factory);
		const extension = await initializeExtension(factory, extensionPath, resolvedPath, cwd, eventBus, runtime);

		return { extension, error: null };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { extension: null, error: `Failed to load extension: ${message}` };
	}
}

/**
 * Create an Extension from an inline factory function.
 */
export async function loadExtensionFromFactory(
	factory: ExtensionFactory,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	extensionPath = "<inline>",
): Promise<Extension> {
	const resolvedCwd = resolvePath(cwd);
	return initializeExtension(factory, extensionPath, extensionPath, resolvedCwd, eventBus, runtime);
}

/** Deduplicate factories within one load only. Later loads must revalidate the module graph. */
export async function loadExtensionsCached(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
): Promise<LoadExtensionsResult> {
	const extensions: Extension[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const warnings: Array<{ path: string; warning: string }> = [];
	const factories = new Map<string, ExtensionFactory>();
	const resolvedCwd = resolvePath(cwd);
	const resolvedEventBus = eventBus ?? createEventBus();
	const resolvedRuntime = runtime ?? createExtensionRuntime();

	for (const extPath of paths) {
		const { extension, error } = await loadExtension(
			extPath,
			resolvedCwd,
			resolvedEventBus,
			resolvedRuntime,
			factories,
		);

		if (error) {
			errors.push({ path: extPath, error });
			continue;
		}

		if (extension) {
			extensions.push(extension);
		}
	}

	return {
		extensions,
		errors,
		warnings,
		runtime: resolvedRuntime,
	};
}

function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js");
}

/**
 * Resolve extension entry points from a directory.
 *
 * Checks for:
 * 1. package.json with "pi.extensions" field -> returns declared paths
 * 2. index.ts or index.js -> returns the index file
 *
 * Returns resolved paths or null if no entry points found.
 */
/**
 * Discover extensions in a directory.
 *
 * Discovery rules:
 * 1. Direct files: `extensions/*.ts` or `*.js` → load
 * 2. Subdirectory with index: `extensions/* /index.ts` or `index.js` → load
 * 3. Subdirectory with package.json: `extensions/* /package.json` with "pi" field → load what it declares
 *
 * No recursion beyond one level. Complex packages must use package.json manifest.
 */
function discoverExtensionsInDir(dir: string): string[] {
	if (!fs.existsSync(dir)) {
		return [];
	}

	const discovered: string[] = [];

	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true });

		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);

			// 1. Direct files: *.ts or *.js
			if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
				discovered.push(entryPath);
				continue;
			}

			// 2 & 3. Subdirectories
			if (entry.isDirectory() || entry.isSymbolicLink()) {
				const entries = resolveExtensionEntries(entryPath);
				if (entries) {
					discovered.push(...entries);
				}
			}
		}
	} catch {
		return [];
	}

	return discovered;
}

/**
 * Discover and load extensions from standard locations.
 */
export async function discoverAndLoadExtensions(
	configuredPaths: string[],
	cwd: string,
	agentDir: string = getAgentDir(),
	eventBus?: EventBus,
): Promise<LoadExtensionsResult> {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const allPaths: string[] = [];
	const seen = new Set<string>();

	const addPaths = (paths: string[]) => {
		for (const p of paths) {
			const resolved = path.resolve(p);
			if (!seen.has(resolved)) {
				seen.add(resolved);
				allPaths.push(p);
			}
		}
	};

	// 1. Project-local extensions: cwd/${CONFIG_DIR_NAME}/extensions/
	const localExtDir = path.join(resolvedCwd, CONFIG_DIR_NAME, "extensions");
	addPaths(discoverExtensionsInDir(localExtDir));

	// 2. Global extensions: agentDir/extensions/
	const globalExtDir = path.join(resolvedAgentDir, "extensions");
	addPaths(discoverExtensionsInDir(globalExtDir));

	// 3. Explicitly configured paths
	for (const p of configuredPaths) {
		const resolved = resolvePath(p, resolvedCwd, { normalizeUnicodeSpaces: true });
		if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
			// Check for package.json with pi manifest or index.ts
			const entries = resolveExtensionEntries(resolved);
			if (entries) {
				addPaths(entries);
				continue;
			}
			// No explicit entries - discover individual files in directory
			addPaths(discoverExtensionsInDir(resolved));
			continue;
		}

		addPaths([resolved]);
	}

	return loadExtensionsCached(allPaths, resolvedCwd, eventBus);
}
