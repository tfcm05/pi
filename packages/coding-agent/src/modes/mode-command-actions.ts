/**
 * Shared ExtensionCommandContextActions for modes that bind via AgentSessionRuntime.
 * Print/rpc use this as-is. Interactive passes overrides only for UI side effects
 * (editor/status/chat); waitForIdle and other unset keys keep the factory base
 * (runtimeHost.session), which matches InteractiveMode.session.
 */

import type { AgentSessionRuntime } from "../session/agent/runtime.ts";
import type { ExtensionCommandContextActions } from "../core/extensions/contract/types.ts";

export function createModeCommandActions(
	runtimeHost: AgentSessionRuntime,
	overrides?: Partial<ExtensionCommandContextActions>,
): ExtensionCommandContextActions {
	const base: ExtensionCommandContextActions = {
		waitForIdle: () => runtimeHost.session.waitForIdle(),
		newSession: async (options) => runtimeHost.newSession(options),
		fork: async (entryId, forkOptions) => {
			const result = await runtimeHost.fork(entryId, forkOptions);
			return { cancelled: result.cancelled };
		},
		navigateTree: async (targetId, navigateOptions) => {
			const result = await runtimeHost.session.navigateTree(targetId, {
				summarize: navigateOptions?.summarize,
				customInstructions: navigateOptions?.customInstructions,
				replaceInstructions: navigateOptions?.replaceInstructions,
				label: navigateOptions?.label,
			});
			return { cancelled: result.cancelled };
		},
		switchSession: async (sessionPath, switchOptions) => {
			return runtimeHost.switchSession(sessionPath, switchOptions);
		},
		reload: async () => {
			await runtimeHost.session.reload();
		},
	};
	return overrides ? { ...base, ...overrides } : base;
}
