import { APP_NAME, CONFIG_DIR_NAME } from "../utils/storage/config.ts";
import { SETTINGS_DEFAULTS } from "../shared/settings/settings-defaults.ts";
import type { DefaultProjectTrust } from "./settings-manager.ts";
import {
	getProjectTrustOptions,
	hasTrustRequiringProjectResources,
	type ProjectTrustOption,
	type ProjectTrustStore,
} from "./trust-manager.ts";

export type AppMode = "interactive" | "print" | "json" | "rpc";

/**
 * Result of asking extensions to decide project trust. The caller injects the behaviour.
 */
export interface ProjectTrustExtensionDecision {
	trusted: boolean;
	remember?: boolean;
}

export interface ProjectTrustExtensionBridge {
	/**
	 * Run the `project_trust` event. Returns the first extension decision plus any handler errors.
	 * `undefined` means every handler was undecided and the normal trust policy applies.
	 */
	requestDecision(): Promise<{ decision?: ProjectTrustExtensionDecision; errors: string[] }>;
}

export interface ResolveProjectTrustedOptions {
	cwd: string;
	trustStore: ProjectTrustStore;
	trustOverride?: boolean;
	defaultProjectTrust?: DefaultProjectTrust;
	/** Present only when extensions were loaded; absent skips the event entirely. */
	extensionBridge?: ProjectTrustExtensionBridge;
	/** Whether a user prompt may be shown, and the function that shows it. */
	selectTrustOption?: (prompt: string, options: ProjectTrustOption[]) => Promise<ProjectTrustOption | undefined>;
	onExtensionError?: (message: string) => void;
}

function formatProjectTrustPrompt(cwd: string): string {
	return `Trust project folder?\n${cwd}\n\nThis allows ${APP_NAME} to load ${CONFIG_DIR_NAME} settings and resources, install missing project packages, and execute project extensions.`;
}

function saveProjectTrustPromptResult(trustStore: ProjectTrustStore, result: ProjectTrustOption): void {
	if (result.updates.length > 0) {
		trustStore.setMany(result.updates);
	}
}

export async function resolveProjectTrusted(options: ResolveProjectTrustedOptions): Promise<boolean> {
	if (options.trustOverride !== undefined) {
		return options.trustOverride;
	}
	if (!hasTrustRequiringProjectResources(options.cwd)) {
		return true;
	}

	if (options.extensionBridge) {
		const { decision, errors } = await options.extensionBridge.requestDecision();
		for (const error of errors) {
			options.onExtensionError?.(error);
		}
		if (decision) {
			if (decision.remember === true) {
				options.trustStore.set(options.cwd, decision.trusted);
			}
			return decision.trusted;
		}
	}

	const recorded = options.trustStore.get(options.cwd);
	if (recorded !== null) {
		return recorded;
	}

	switch (options.defaultProjectTrust ?? SETTINGS_DEFAULTS.defaultProjectTrust) {
		case "always":
			return true;
		case "never":
			return false;
		case "ask":
			break;
	}

	if (!options.selectTrustOption) {
		return false;
	}

	const candidates = getProjectTrustOptions(options.cwd, { includeSessionOnly: true });
	const selected = await options.selectTrustOption(formatProjectTrustPrompt(options.cwd), candidates);
	if (selected !== undefined) {
		saveProjectTrustPromptResult(options.trustStore, selected);
		return selected.trusted;
	}
	return false;
}
