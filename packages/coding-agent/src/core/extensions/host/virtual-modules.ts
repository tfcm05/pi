import * as bundledPiAgentCore from "pi-agent-core";
import * as bundledPiAiCompat from "pi-ai/compat";
import * as bundledPiAiModels from "pi-ai/models";
import * as bundledPiAiOauth from "pi-ai/oauth";
import * as bundledPiAiProviders from "pi-ai/providers/all";
import * as bundledPiTui from "pi-tui";
import * as bundledTypebox from "typebox";
import { lazyModule } from "../../../utils/lazy.ts";
import { LEGACY_PACKAGE_SCOPES } from "../../../utils/storage/config.ts";
import type * as TypeboxTools from "./typebox-tools.ts";

const loadTypeboxTools = lazyModule<typeof TypeboxTools>(
	"./typebox-tools.js",
	() => require("./typebox-tools.js"),
	import.meta.url,
);

/** Only the extension's actual imports should evaluate the CLI facade and TypeBox validators. */
export function createVirtualModules(
	loadHost: () => object,
	tools?: { compile: object; value: object },
): Record<string, object> {
	let host: object | undefined;
	const modules: Record<string, object> = {
		get "pi-coding-agent"() {
			return host ??= loadHost();
		},
		get "pi-coding-agent/compat"() {
			return modules["pi-coding-agent"];
		},
		typebox: bundledTypebox,
		get "typebox/compile"() {
			return (tools ?? loadTypeboxTools()).compile;
		},
		get "typebox/value"() {
			return (tools ?? loadTypeboxTools()).value;
		},
		"pi-agent-core": bundledPiAgentCore,
		"pi-tui": bundledPiTui,
		// The pi-ai root includes the legacy global API for extensions.
		"pi-ai": bundledPiAiCompat,
		"pi-ai/compat": bundledPiAiCompat,
		"pi-ai/models": bundledPiAiModels,
		"pi-ai/oauth": bundledPiAiOauth,
		"pi-ai/providers/all": bundledPiAiProviders,
	};
	for (const key of Object.keys(modules)) {
		const scopes = key.startsWith("pi-") ? LEGACY_PACKAGE_SCOPES : ["@sinclair/"];
		for (const scope of scopes) {
			Object.defineProperty(modules, `${scope}${key}`, { enumerable: true, get: () => modules[key] });
		}
	}
	return Object.freeze(modules);
}
