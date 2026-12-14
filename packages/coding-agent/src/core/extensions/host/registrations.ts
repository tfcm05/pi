import { createRequire } from "node:module";
import type { ExtensionError, ExtensionRuntime } from "../contract/types.ts";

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
				onError({
					extensionPath: item.extensionPath,
					event,
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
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
