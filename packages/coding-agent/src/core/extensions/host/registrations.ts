import { createRequire } from "node:module";
import type { AnyToolDefinition } from "../../../tools/tool-protocol.ts";
import { errorMessage } from "../../../utils/render/text.ts";
import type { ExtensionAPI, ExtensionError, ExtensionRuntime, ToolInfo } from "../contract/types.ts";

/** Node CLI entries supply a file; embedded runtimes and the SDK supply the namespace. */
type HostProvider = string | (() => Promise<object>);
let hostProvider: HostProvider | undefined;

/** Run before file evaluation: finish standalone CLI setup or track daemon request resources. */
export const extensionHostState: { onFileLoad?: () => void; retireAfterRequest: boolean } = {
	retireAfterRequest: false,
};

export function setExtensionHostProvider(provider: HostProvider): void {
	hostProvider = provider;
}

/** Node hooks and jiti read virtual modules synchronously, including from a deferred require(). */
export async function resolveExtensionHost(): Promise<() => object> {
	const provider = hostProvider;
	if (!provider) {
		throw new Error(
			"No extension host provider registered. Import the package root ('pi-coding-agent') or run through the pi CLI so the host namespace is bound before loading extensions.",
		);
	}
	if (typeof provider === "string") return () => createRequire(import.meta.url)(provider) as object;
	const host = await provider();
	return () => host;
}

// Bind to the reader, not its results: each session refresh replaces the definition map.
// Other hosts and extensions wrapping getAllTools() keep their own view and ordering.
type ToolSource = Pick<ExtensionAPI, "getAllTools">;
type ToolLookup = (name: string) => ToolInfo | undefined;
const toolLookups = new WeakMap<ToolSource["getAllTools"], ToolLookup>();

export function bindToolLookup(source: ToolSource, lookup: ToolLookup): void {
	toolLookups.set(source.getAllTools, lookup);
}

export function findToolInfo(source: ToolSource, name: string): ToolInfo | undefined {
	const lookup = toolLookups.get(source.getAllTools);
	return lookup ? lookup(name) : source.getAllTools().find((tool) => tool.name === name);
}

/** Only built-in, synchronous batches defer refresh. Public registerTool() stays immediately visible. */
type ToolBatch = { runtime?: ExtensionRuntime; names: string[] };
const toolBatches = new WeakMap<ExtensionAPI, ToolBatch>();
const batchRefresh = new WeakMap<ExtensionRuntime["refreshTools"], (order: readonly string[]) => void>();

/** Keep the zero-argument host action while letting the session recover registration order on reconnect. */
export function createToolRefreshHandler(refresh: (order?: readonly string[]) => void): () => void {
	const handler = () => refresh();
	batchRefresh.set(handler, refresh);
	return handler;
}

export function refreshRegisteredTool(api: ExtensionAPI, runtime: ExtensionRuntime, name: string): void {
	const batch = toolBatches.get(api);
	if (!batch) return runtime.refreshTools();
	batch.runtime = runtime;
	batch.names.push(name);
}

export function registerToolBatch(api: ExtensionAPI, tools: readonly AnyToolDefinition[]): void {
	const batch: ToolBatch | undefined = tools.length > 1 && !toolBatches.has(api) ? { names: [] } : undefined;
	if (batch) toolBatches.set(api, batch);
	try {
		for (const tool of tools) api.registerTool(tool);
	} finally {
		// Flush even a valid prefix on failure. Hooks may register more tools during refresh.
		if (batch) toolBatches.delete(api);
		if (batch?.runtime) {
			const refresh = batchRefresh.get(batch.runtime.refreshTools);
			if (refresh) refresh(batch.names);
			else batch.runtime.refreshTools();
		}
	}
}

export function extensionError(extensionPath: string, event: string, cause: unknown, prefix = ""): ExtensionError {
	const message = errorMessage(cause);
	return {
		extensionPath,
		event,
		error: prefix ? prefix + message : message,
		stack: cause instanceof Error ? cause.stack : undefined,
	};
}

type Registrars = Pick<ExtensionRuntime, "registerProvider" | "registerNativeProvider" | "registerVirtualModel">;

/** Startup and reload must apply the same queues in order, isolating failures per extension. */
export function flushPendingRegistrations(
	runtime: ExtensionRuntime,
	target: Registrars,
	onError: (error: ExtensionError) => void,
): void {
	function flush<T extends { extensionPath: string }>(queue: T[], event: string, register: (item: T) => void) {
		for (const item of queue) {
			try {
				register(item);
			} catch (error) {
				onError(extensionError(item.extensionPath, event, error));
			}
		}
	}

	flush(runtime.pendingProviderRegistrations, "register_provider", ({ name, config }) =>
		target.registerProvider(name, config),
	);
	runtime.pendingProviderRegistrations = [];
	flush(runtime.pendingNativeProviderRegistrations, "register_provider", ({ provider }) =>
		target.registerNativeProvider(provider),
	);
	runtime.pendingNativeProviderRegistrations = [];
	flush(runtime.pendingVirtualModelRegistrations, "register_virtual_model", ({ definition }) =>
		target.registerVirtualModel(definition),
	);
	runtime.pendingVirtualModelRegistrations = [];
}
