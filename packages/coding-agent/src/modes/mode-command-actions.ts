/**
 * Shared ExtensionCommandContextActions for modes that bind via AgentSessionRuntime.
 * Print/rpc use this as-is. Interactive passes overrides only for UI side effects
 * (editor/status/chat); waitForIdle and other unset keys keep the factory base
 * (runtimeHost.session), which matches InteractiveMode.session.
 */

import { raceWithAbortSignal } from "pi-ai/utils/http/abort";
import type { ExtensionCommandContextActions, UserBashEventResult } from "../core/extensions/contract/types.ts";
import type { AgentSession } from "../session/agent/agent-session.ts";
import type { AgentSessionRuntime } from "../session/agent/runtime.ts";
import type { BashResult } from "../tools/bash/bash-executor.ts";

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

/** Interactive and RPC commands must stay cancellable while extensions decide whether to run them. */
export async function runUserBash(
	session: AgentSession,
	command: string,
	options: {
		id?: string;
		excludeFromContext?: boolean;
		isCurrent: () => boolean;
		onStart?: () => void;
		onChunk?: (chunk: string) => void;
	},
): Promise<BashResult> {
	const { extensionRunner, sessionManager } = session;
	const { bashAbortControllers } = session._queue;
	const header = sessionManager.getHeader();
	const pending = new AbortController();
	bashAbortControllers.add(pending);
	let decision: UserBashEventResult | undefined;
	try {
		const response = extensionRunner.emitUserBash({
			type: "user_bash",
			command,
			excludeFromContext: options.excludeFromContext ?? false,
			cwd: sessionManager.getCwd(),
		});
		decision = await raceWithAbortSignal(response, pending.signal);
	} catch (error) {
		if (!pending.signal.aborted) throw error;
	} finally {
		bashAbortControllers.delete(pending);
	}

	// Never interpret a cancelled or stale decision as permission to execute locally.
	if (
		pending.signal.aborted || !options.isCurrent() ||
		session.extensionRunner !== extensionRunner || sessionManager.getHeader() !== header
	) {
		return { output: "", exitCode: undefined, cancelled: true, truncated: false };
	}
	options.onStart?.();
	const { excludeFromContext, id, onChunk } = options;
	if (decision?.result) {
		if (decision.result.output) onChunk?.(decision.result.output);
		session.recordBashResult(command, decision.result, { excludeFromContext });
		return decision.result;
	}
	return session.executeBash(command, onChunk, { excludeFromContext, id, operations: decision?.operations });
}
