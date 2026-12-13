import * as bundledPiAgentCore from "pi-agent-core";
import * as bundledPiAiCompat from "pi-ai/compat";
import * as bundledPiAiModels from "pi-ai/models";
import * as bundledPiAiOauth from "pi-ai/oauth";
import * as bundledPiAiProviders from "pi-ai/providers/all";
import * as bundledPiTui from "pi-tui";
import * as bundledTypebox from "typebox";
import * as bundledTypeboxCompile from "typebox/compile";
import * as bundledTypeboxValue from "typebox/value";
import { LEGACY_PACKAGE_SCOPES } from "../../../utils/storage/config.ts";
import { resolveExtensionHost } from "./registrations.ts";

export { setExtensionHostProvider } from "./registrations.ts";

// Never statically import api/extension-entry here: it re-exports the loader and would
// re-enter this module under jiti with moduleCache disabled.
let bundledPiCodingAgent: object | undefined;

/** Bind the host coding-agent namespace once the host graph is ready. */
export function bindCodingAgentModule(moduleNamespace: object): void {
	bundledPiCodingAgent = moduleNamespace;
}

/** Resolve and bind the host namespace through the registered provider. Throws if none is registered. */
export async function bindHostViaProvider(): Promise<void> {
	if (!bundledPiCodingAgent) bindCodingAgentModule(await resolveExtensionHost());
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
};

// Lazy own-properties so `key in VIRTUAL_MODULES` / Object.keys stay correct,
// while the value is only read after bindCodingAgentModule. One getter covers
// the package root and /compat (same namespace, so instanceof holds).
for (const key of ["pi-coding-agent", "pi-coding-agent/compat"]) {
	Object.defineProperty(VIRTUAL_MODULES, key, {
		enumerable: true,
		configurable: true,
		get: codingAgentModule,
	});
}

for (const key of Object.keys(VIRTUAL_MODULES)) {
	if (!key.startsWith("pi-")) continue;
	const desc = Object.getOwnPropertyDescriptor(VIRTUAL_MODULES, key);
	if (!desc) continue;
	for (const scope of LEGACY_PACKAGE_SCOPES) {
		Object.defineProperty(VIRTUAL_MODULES, `${scope}${key}`, {
			enumerable: true,
			configurable: true,
			get: desc.get ?? (() => desc.value),
		});
	}
}
