import chalk from "chalk";
import { emitProjectTrustEvent } from "../../core/extensions/host/runner.ts";
import type { LoadExtensionsResult, ProjectTrustContext } from "../../core/extensions/contract/types.ts";
import {
	type AppMode,
	type ProjectTrustExtensionBridge,
	type ResolveProjectTrustedOptions,
	resolveProjectTrusted,
} from "../../settings/project-trust.ts";
import type { SettingsManager } from "../../settings/settings-manager.ts";
import type { ProjectTrustOption } from "../../settings/trust-manager.ts";

export { resolveProjectTrusted };

export function createProjectTrustContext(options: {
	cwd: string;
	mode: AppMode;
	settingsManager: SettingsManager;
	hasUI: boolean;
}): ProjectTrustContext {
	return {
		cwd: options.cwd,
		mode: options.mode === "interactive" ? "tui" : options.mode,
		hasUI: options.hasUI,
		ui: {
			select: async (title, selectOptions) => {
				if (!options.hasUI) {
					return undefined;
				}
				if (options.mode !== "interactive") {
					return undefined;
				}
				const { showStartupSelector } = await import("../startup-ui.ts");
				return showStartupSelector(
					options.settingsManager,
					title,
					selectOptions.map((option) => ({ label: option, value: option })),
				);
			},
			confirm: async (title, message) => {
				if (!options.hasUI) {
					return false;
				}
				if (options.mode !== "interactive") {
					return false;
				}
				const { showStartupSelector } = await import("../startup-ui.ts");
				return (
					(await showStartupSelector(options.settingsManager, `${title}\n${message}`, [
						{ label: "Yes", value: true },
						{ label: "No", value: false },
					])) ?? false
				);
			},
			input: async (title, placeholder) => {
				if (!options.hasUI) {
					return undefined;
				}
				if (options.mode !== "interactive") {
					return undefined;
				}
				const { showStartupInput } = await import("../startup-ui.ts");
				return showStartupInput(options.settingsManager, title, placeholder);
			},
			notify: (message, type = "info") => {
				if (options.mode !== "interactive") {
					const color = type === "error" ? chalk.red : type === "warning" ? chalk.yellow : chalk.cyan;
					console.error(color(message));
				}
			},
		},
	};
}

/** Wires the extension `project_trust` event into the settings-layer trust policy. */
export function createProjectTrustExtensionBridge(options: {
	extensionsResult: LoadExtensionsResult;
	cwd: string;
	context: ProjectTrustContext;
	onError?: (message: string) => void;
}): ProjectTrustExtensionBridge {
	return {
		async requestDecision() {
			const { result, errors } = await emitProjectTrustEvent(
				options.extensionsResult,
				{ type: "project_trust", cwd: options.cwd },
				options.context,
			);
			const messages: string[] = [];
			for (const error of errors) {
				const message = `Extension "${error.extensionPath}" project_trust error: ${error.error}`;
				messages.push(message);
				options.onError?.(message);
			}
			if (!result) {
				return { errors: messages };
			}
			return { decision: { trusted: result.trusted === "yes", remember: result.remember }, errors: messages };
		},
	};
}

/** Builds the bridge from a loaded extension set and the trust prompt context, then delegates. */
export async function resolveProjectTrustedWithExtensions(
	options: Omit<
		ResolveProjectTrustedOptions,
		"extensionBridge" | "selectTrustOption"
	> & {
		extensionsResult?: LoadExtensionsResult;
		projectTrustContext: ProjectTrustContext;
	},
): Promise<boolean> {
	const { extensionsResult, projectTrustContext, ...rest } = options;
	const ctx = projectTrustContext;
	return resolveProjectTrusted({
		...rest,
		extensionBridge: extensionsResult
			? createProjectTrustExtensionBridge({
					extensionsResult,
					cwd: options.cwd,
					context: ctx,
					onError: options.onExtensionError,
				})
			: undefined,
		selectTrustOption: ctx.hasUI
			? async (prompt, candidates) => {
					const labels = candidates.map((option) => option.label);
					const selected = await ctx.ui.select(prompt, labels);
					return candidates.find((option) => option.label === selected);
				}
			: undefined,
	});
}
