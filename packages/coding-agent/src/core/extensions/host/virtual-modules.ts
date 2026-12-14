import * as bundledPiAgentCore from "pi-agent-core";
import * as bundledPiAiModels from "pi-ai/models";
import * as bundledPiAiOauth from "pi-ai/oauth";
import * as bundledPiAiProviders from "pi-ai/providers/all";
import type * as PiTui from "pi-tui";
import { lazyModule, needsEsmPreload } from "../../../utils/lazy.ts";
import { LEGACY_PACKAGE_SCOPES } from "../../../utils/storage/config.ts";
import type * as TypeboxApi from "./typebox-api.ts";
import type * as TypeboxTools from "./typebox-tools.ts";

const loadTui = lazyModule<typeof PiTui>("pi-tui", () => require("pi-tui"));
const loadTypeboxApi = lazyModule<typeof TypeboxApi>(
	"./typebox-api.js",
	() => require("./typebox-api.js"),
	import.meta.url,
);
const loadTypeboxTools = lazyModule<typeof TypeboxTools>(
	"./typebox-tools.js",
	() => require("./typebox-tools.js"),
	import.meta.url,
);

export async function preloadVirtualModules(): Promise<void> {
	if (needsEsmPreload) {
		await Promise.all([
			loadTui.preload("tui-entry"),
			loadTypeboxApi.preload("typebox-api"),
			loadTypeboxTools.preload("typebox-tools"),
		]);
	}
}

/** Only runtime imports should evaluate the CLI facade, interactive TUI or full TypeBox API. */
export function createVirtualModules(loadHost: () => object): Record<string, object> {
	let host: object | undefined;
	const modules: Record<string, object> = {
		get "pi-coding-agent"() {
			return host ??= loadHost();
		},
		get "pi-coding-agent/compat"() {
			return modules["pi-coding-agent"];
		},
		get typebox() {
			return loadTypeboxApi().typebox;
		},
		get "typebox/compile"() {
			return loadTypeboxTools().compile;
		},
		get "typebox/value"() {
			return loadTypeboxTools().value;
		},
		"pi-agent-core": bundledPiAgentCore,
		get "pi-tui"() {
			return loadTui();
		},
		// The pi-ai root includes the legacy global API for extensions.
		get "pi-ai"() {
			return loadTypeboxApi().ai;
		},
		get "pi-ai/compat"() {
			return loadTypeboxApi().ai;
		},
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
