import type { ExtensionError, ExtensionRuntime } from "../contract/types.ts";

/** Root entries register the host without loading the virtual module table or its SDKs. */
let hostProvider: (() => Promise<object>) | undefined;

/** Only a daemon worker needs to observe file imports, including failed ones. */
export const extensionHostState: { onFileLoad?: () => void; retireAfterRequest: boolean } = {
	retireAfterRequest: false,
};

export function setExtensionHostProvider(provider: () => Promise<object>): void {
	hostProvider = provider;
}

export function resolveExtensionHost(): Promise<object> {
	if (!hostProvider) {
		throw new Error(
			"No extension host provider registered. Import the package root ('pi-coding-agent') or run through the pi CLI so the host namespace is bound before loading extensions.",
		);
	}
	return hostProvider();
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
