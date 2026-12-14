import { join } from "node:path";
import type { LoadExtensionsResult } from "../../core/extensions/contract/types.ts";
import { flushPendingRegistrations } from "../../core/extensions/host/registrations.ts";
import { getAgentDir } from "../../utils/storage/config.ts";
import { getFileRevision, resolvePath } from "../../utils/storage/paths.ts";
import { ModelRuntime } from "../../models/routing/model-runtime.ts";
import {
	DefaultResourceLoader,
	type DefaultResourceLoaderOptions,
	type ResourceLoader,
	type ResourceLoaderReloadOptions,
} from "../../resources/resource-loader.ts";
import { SettingsManager } from "../../settings/settings-manager.ts";
import type { AgentSessionRuntimeDiagnostic } from "../../shared/view/diagnostics.ts";
export type { AgentSessionRuntimeDiagnostic };

/**
 * Inputs for creating cwd-bound runtime services.
 *
 * These services are recreated whenever the effective session cwd changes.
 * CLI-provided resource paths should be resolved to absolute paths before they
 * reach this function, so later cwd switches do not reinterpret them.
 */
export interface CreateAgentSessionServicesOptions {
	cwd: string;
	agentDir?: string;
	settingsManager?: SettingsManager;
	modelRuntime?: ModelRuntime;
	modelRuntimeSignal?: AbortSignal;
	extensionFlagValues?: Map<string, boolean | string>;
	resourceLoaderOptions?: Omit<DefaultResourceLoaderOptions, "cwd" | "agentDir" | "settingsManager">;
	resourceLoaderReloadOptions?: ResourceLoaderReloadOptions;
}

/**
 * Coherent cwd-bound runtime services for one effective session cwd.
 *
 * This is infrastructure only. The AgentSession itself is created separately so
 * session options can be resolved against these services first.
 */
export interface AgentSessionServices {
	cwd: string;
	agentDir: string;
	modelRuntime: ModelRuntime;
	settingsManager: SettingsManager;
	resourceLoader: ResourceLoader;
	diagnostics: AgentSessionRuntimeDiagnostic[];
}

function applyExtensionFlagValues(
	extensionsResult: LoadExtensionsResult,
	extensionFlagValues: Map<string, boolean | string> | undefined,
	diagnostics: AgentSessionRuntimeDiagnostic[],
): void {
	if (!extensionFlagValues?.size) return;
	const registeredFlags = new Map<string, "boolean" | "string">();
	for (const extension of extensionsResult.extensions) {
		for (const [name, flag] of extension.flags) registeredFlags.set(name, flag.type);
	}

	const unknownFlags: string[] = [];
	for (const [name, value] of extensionFlagValues) {
		const type = registeredFlags.get(name);
		if (!type) {
			unknownFlags.push(name);
		} else if (type === "boolean" || typeof value === "string") {
			extensionsResult.runtime.flagValues.set(name, type === "boolean" ? true : value);
		} else {
			diagnostics.push({ type: "error", message: `Extension flag "--${name}" requires a value` });
		}
	}

	if (unknownFlags.length > 0) {
		diagnostics.push({
			type: "error",
			message: `Unknown option${unknownFlags.length === 1 ? "" : "s"}: ${unknownFlags.map((name) => `--${name}`).join(", ")}`,
		});
	}
}

/**
 * Create cwd-bound runtime services.
 *
 * Returns services plus diagnostics. It does not create an AgentSession.
 */
export async function createAgentSessionServices(
	options: CreateAgentSessionServicesOptions,
): Promise<AgentSessionServices> {
	const cwd = resolvePath(options.cwd);
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getAgentDir();
	// Registrations validate against the pre-factory catalog. Another process can change
	// either file during discovery, even with extensions disabled.
	const authPath = join(agentDir, "auth.json");
	const modelsPath = join(agentDir, "models.json");
	const authRevision = options.modelRuntime ? undefined : getFileRevision(authPath);
	const modelsRevision = options.modelRuntime ? undefined : getFileRevision(modelsPath);
	const modelRuntime =
		options.modelRuntime ?? (await ModelRuntime.create({ authPath, modelsPath, signal: options.modelRuntimeSignal }));
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const loaderOptions = { ...options.resourceLoaderOptions, cwd, agentDir, settingsManager };
	const resourceLoader = new DefaultResourceLoader(loaderOptions);
	await resourceLoader.reload(options.resourceLoaderReloadOptions);

	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	const loaded = resourceLoader.getExtensions();
	// Even failed factories and resource overrides can change environment-based credentials.
	if (
		loaded.extensions.length ||
		loaded.errors.length ||
		options.modelRuntime ||
		options.modelRuntimeSignal?.aborted ||
		options.resourceLoaderReloadOptions?.resolveProjectTrust ||
		Object.values(loaderOptions).some((value) => typeof value === "function") ||
		modelRuntime.getError() ||
		authRevision !== getFileRevision(authPath) ||
		modelsRevision !== getFileRevision(modelsPath)
	) {
		flushPendingRegistrations(loaded.runtime, modelRuntime, ({ extensionPath, error }) => {
			diagnostics.push({ type: "error", message: `Extension "${extensionPath}" error: ${error}` });
		});
		await modelRuntime.refresh({ allowNetwork: false });
	}
	applyExtensionFlagValues(loaded, options.extensionFlagValues, diagnostics);

	return { cwd, agentDir, modelRuntime, settingsManager, resourceLoader, diagnostics };
}
