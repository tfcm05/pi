import * as bundledPiAgentCore from "pi-agent-core";
import * as bundledPiAiCompat from "pi-ai/compat";
import * as bundledPiAiModels from "pi-ai/models";
import * as bundledPiAiOauth from "pi-ai/oauth";
import * as bundledPiAiProviders from "pi-ai/providers/all";
import * as bundledPiTui from "pi-tui";
import * as bundledTypebox from "typebox";
import * as bundledTypeboxCompile from "typebox/compile";
import * as bundledTypeboxValue from "typebox/value";

/**
 * Host `pi-coding-agent` namespace for extensions.
 *
 * Do **not** statically import `../../api/extension-entry.ts` here: it re-exports loader
 * (`discoverAndLoadExtensions`, …), and loader lazily imports this file for
 * `VIRTUAL_MODULES`. A static index import recreates
 * virtual-modules → index → loader → virtual-modules, which under jiti
 * (`moduleCache: false`) / some bundlers can surface as
 * `Maximum call stack size exceeded` when extensions resolve
 * `@earendil-works/pi-coding-agent`.
 *
 * The bound namespace is the superset entry (root contract ∪ long tail), so the
 * committed keep.json can never strand an extension at runtime.
 *
 * have finished evaluating, using the namespace returned by the provider that a
 * root entry registered via `setExtensionHostProvider` (or directly by tests).
 */
let bundledPiCodingAgent: object | undefined;

/**
 * Deferred provider for the host namespace, registered by the process entry points that are
 * allowed to import `api/` (root entries: cli.ts, rpc-entry.ts, src/index.ts). Keeping the
 * provider out of core removes the last core → api edge: the loader no longer imports the
 * entry itself, it only asks the registered provider when an extension actually resolves
 * `pi-coding-agent`. The import stays lazy (an arrow returning a dynamic `import()`), so
 * cold paths (print / rpc) still never evaluate the API surface.
 */
let hostProvider: (() => Promise<object>) | undefined;

/** Register the lazy provider that resolves the host `pi-coding-agent` namespace. Last registration wins. */
export function setExtensionHostProvider(provider: () => Promise<object>): void {
	hostProvider = provider;
}

/** Bind the host coding-agent namespace once the host graph is ready. */
export function bindCodingAgentModule(moduleNamespace: object): void {
	bundledPiCodingAgent = moduleNamespace;
}

/** True once the host namespace is bound (by provider or direct bind). */
export function isHostBound(): boolean {
	return bundledPiCodingAgent !== undefined;
}

/** Resolve and bind the host namespace through the registered provider. Throws if none is registered. */
export async function bindHostViaProvider(): Promise<void> {
	if (bundledPiCodingAgent) return;
	if (!hostProvider) {
		throw new Error(
			"No extension host provider registered. Import the package root ('pi-coding-agent') or run through the pi CLI so the host namespace is bound before loading extensions.",
		);
	}
	bindCodingAgentModule(await hostProvider());
}

function codingAgentModule(): object {
	if (!bundledPiCodingAgent) {
		throw new Error(
			"pi-coding-agent virtual module is not bound yet; load extensions through the host loader",
		);
	}
	return bundledPiCodingAgent;
}

/** Modules available to extensions in source and compiled binary runtimes. */
export const VIRTUAL_MODULES: Record<string, unknown> = {
	typebox: bundledTypebox,
	"typebox/compile": bundledTypeboxCompile,
	"typebox/value": bundledTypeboxValue,
	"@sinclair/typebox": bundledTypebox,
	"@sinclair/typebox/compile": bundledTypeboxCompile,
	"@sinclair/typebox/value": bundledTypeboxValue,
	"pi-agent-core": bundledPiAgentCore,
	"pi-tui": bundledPiTui,
	// Extensions resolve the pi-ai root to the compat entrypoint (a strict
	// superset of the core entrypoint): existing extensions using the old
	// global API keep working at runtime until compat is removed.
	"pi-ai": bundledPiAiCompat,
	"pi-ai/compat": bundledPiAiCompat,
	"pi-ai/models": bundledPiAiModels,
	"pi-ai/oauth": bundledPiAiOauth,
	"pi-ai/providers/all": bundledPiAiProviders,
	// Compat for extensions still importing the pre-unscoped fork package names.
	"@earendil-works/pi-agent-core": bundledPiAgentCore,
	"@earendil-works/pi-tui": bundledPiTui,
	"@earendil-works/pi-ai": bundledPiAiCompat,
	"@earendil-works/pi-ai/compat": bundledPiAiCompat,
	"@earendil-works/pi-ai/models": bundledPiAiModels,
	"@earendil-works/pi-ai/oauth": bundledPiAiOauth,
	"@earendil-works/pi-ai/providers/all": bundledPiAiProviders,
};

// Lazy own-properties so `key in VIRTUAL_MODULES` / Object.keys stay correct,
// while the value is only read after bindCodingAgentModule.
Object.defineProperty(VIRTUAL_MODULES, "pi-coding-agent", {
	enumerable: true,
	configurable: true,
	get: codingAgentModule,
});
Object.defineProperty(VIRTUAL_MODULES, "@earendil-works/pi-coding-agent", {
	enumerable: true,
	configurable: true,
	get: codingAgentModule,
});
// The root is a superset of the old surface, so "/compat" resolves to the same
// namespace. Values stay identical so `instanceof` and class identity hold.
Object.defineProperty(VIRTUAL_MODULES, "pi-coding-agent/compat", {
	enumerable: true,
	configurable: true,
	get: codingAgentModule,
});
Object.defineProperty(VIRTUAL_MODULES, "@earendil-works/pi-coding-agent/compat", {
	enumerable: true,
	configurable: true,
	get: codingAgentModule,
});
