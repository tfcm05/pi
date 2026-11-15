/**
 * Extension binding helpers for AgentSession (single authority; no second session).
 */

import { basename, dirname } from "node:path";
import type { ExtensionRunner } from "../core/extensions/index.ts";
import type { ResourceExtensionPaths } from "../resources/resource-loader.ts";
import type { SlashCommandInfo } from "../shared/slash-commands.ts";
import { isSyntheticPath } from "../shared/source-info.ts";
import type { ExtensionBindings } from "./agent-session-types.ts";

import type { AgentSessionExtensionsHost } from "./agent-session-host.ts";


export async function sessionBindExtensions(session: AgentSessionExtensionsHost, bindings: ExtensionBindings): Promise<void> {
	if (bindings.uiContext !== undefined) {
		session._ext.extensionUIContext = bindings.uiContext;
	}
	if (bindings.mode !== undefined) {
		session._ext.extensionMode = bindings.mode;
	}
	if (bindings.commandContextActions !== undefined) {
		session._ext.extensionCommandContextActions = bindings.commandContextActions;
	}
	if (bindings.abortHandler !== undefined) {
		session._ext.extensionAbortHandler = bindings.abortHandler;
	}
	if (bindings.shutdownHandler !== undefined) {
		session._ext.extensionShutdownHandler = bindings.shutdownHandler;
	}
	if (bindings.onError !== undefined) {
		session._ext.extensionErrorListener = bindings.onError;
	}

	session_applyExtensionBindings(session, session._extensionRunner);
	await session._extensionRunner.emit(session._sessionStartEvent);
	session._extensionRunner.reportUnhandledMcpServers();
	await sessionExtendResourcesFromExtensions(session, session._sessionStartEvent.reason === "reload" ? "reload" : "startup");
}

export async function sessionExtendResourcesFromExtensions(session: AgentSessionExtensionsHost, reason: "startup" | "reload"): Promise<void> {
	if (!session._extensionRunner.hasHandlers("resources_discover")) {
		return;
	}

	const { skillPaths, promptPaths, themePaths } = await session._extensionRunner.emitResourcesDiscover(
		session._cwd,
		reason,
	);

	if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
		return;
	}

	const extensionPaths: ResourceExtensionPaths = {
		skillPaths: sessionBuildExtensionResourcePaths(session, skillPaths),
		promptPaths: sessionBuildExtensionResourcePaths(session, promptPaths),
		themePaths: sessionBuildExtensionResourcePaths(session, themePaths),
	};

	session._resourceLoader.extendResources(extensionPaths);
	session._rebuildSystemPrompt(session.getActiveToolNames());
}

export function sessionBuildExtensionResourcePaths(session: AgentSessionExtensionsHost, entries: Array<{ path: string; extensionPath: string }>): Array<{
	path: string;
	metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
}> {
	return entries.map((entry) => {
		const source = sessionGetExtensionSourceLabel(session, entry.extensionPath);
		const baseDir = isSyntheticPath(entry.extensionPath) ? undefined : dirname(entry.extensionPath);
		return {
			path: entry.path,
			metadata: {
				source,
				scope: "temporary",
				origin: "top-level",
				baseDir,
			},
		};
	});
}

export function sessionGetExtensionSourceLabel(session: AgentSessionExtensionsHost, extensionPath: string): string {
	if (isSyntheticPath(extensionPath)) {
		return `extension:${extensionPath.replace(/[<>]/g, "")}`;
	}
	const base = basename(extensionPath);
	const name = base.replace(/\.(ts|js)$/, "");
	return `extension:${name}`;
}

export function session_applyExtensionBindings(session: AgentSessionExtensionsHost, runner: ExtensionRunner): void {
	runner.setUIContext(session._ext.extensionUIContext, session._ext.extensionMode);
	runner.bindCommandContext(session._ext.extensionCommandContextActions);

	session._ext.extensionErrorUnsubscriber?.();
	session._ext.extensionErrorUnsubscriber = session._ext.extensionErrorListener
		? runner.onError(session._ext.extensionErrorListener)
		: undefined;
}

export function session_bindExtensionCore(session: AgentSessionExtensionsHost, runner: ExtensionRunner): void {
	const getCommands = (): SlashCommandInfo[] => {
		const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
			name: command.invocationName,
			description: command.description,
			source: "extension",
			sourceInfo: command.sourceInfo,
		}));

		const templates: SlashCommandInfo[] = session.promptTemplates.map((template: any) => ({
			name: template.name,
			description: template.description,
			source: "prompt",
			sourceInfo: template.sourceInfo,
		}));

		const skills: SlashCommandInfo[] = session._resourceLoader.getSkills().skills.map((skill: any) => ({
			name: `skill:${skill.name}`,
			description: skill.description,
			source: "skill",
			sourceInfo: skill.sourceInfo,
		}));

		return [...extensionCommands, ...templates, ...skills];
	};

	runner.bindCore(
		{
			sendMessage: (message, options) => {
				session.sendCustomMessage(message, options).catch((err: any) => {
					runner.emitError({
						extensionPath: "<runtime>",
						event: "send_message",
						error: err instanceof Error ? err.message : String(err),
					});
				});
			},
			sendUserMessage: (content, options) => {
				session.sendUserMessage(content, options).catch((err: any) => {
					runner.emitError({
						extensionPath: "<runtime>",
						event: "send_user_message",
						error: err instanceof Error ? err.message : String(err),
					});
				});
			},
			appendEntry: (customType, data) => {
				const entryId = session.sessionManager.appendCustomEntry(customType, data);
				const entry = session.sessionManager.getEntry(entryId);
				if (entry) {
					session._emit({ type: "entry_appended", entry });
				}
			},
			setSessionName: (name) => {
				session.setSessionName(name);
			},
			getSessionName: () => {
				return session.sessionManager.getSessionName();
			},
			setLabel: (entryId, label) => {
				session.sessionManager.appendLabelChange(entryId, label);
			},
			getActiveTools: () => session.getActiveToolNames(),
			getAllTools: () => session.getAllTools(),
			getSettings: () => session.settingsManager.getSettings(),
			setActiveTools: (toolNames) => session.setActiveToolsByName(toolNames),
			refreshTools: () => session._refreshToolRegistry(),
			getCommands,
			setModel: async (model) => {
				if (!session._modelRuntime.hasConfiguredAuth(model.provider)) return false;
				await session.setModel(model);
				return true;
			},
			getThinkingLevel: () => session.thinkingLevel,
			setThinkingLevel: (level) => session.setThinkingLevel(level),
		},
		{
			getModel: () => session.model,
			getScopedModels: () => session._scopedModels,
			isIdle: () => session.isIdle,
			isProjectTrusted: () => session.settingsManager.isProjectTrusted(),
			getSignal: () => session.agent.signal,
			abort: () => {
				if (session._ext.extensionAbortHandler) {
					session._ext.extensionAbortHandler();
					return;
				}
				void session.abort();
			},
			hasPendingMessages: () => session.pendingMessageCount > 0,
			shutdown: () => {
				session._ext.extensionShutdownHandler?.();
			},
			getContextUsage: () => session.getContextUsage(),
			compact: (options) => {
				void (async () => {
					try {
						const result = await session.compact(options?.customInstructions);
						options?.onComplete?.(result);
					} catch (error) {
						const err = error instanceof Error ? error : new Error(String(error));
						options?.onError?.(err);
					}
				})();
			},
			getSystemPrompt: () => session.systemPrompt,
			getSystemPromptOptions: () => session._baseSystemPromptOptions,
			executeTool: (callerId, name, args, options) => session._executeNestedToolCall(callerId, name, args, options),
			getCallableTools: () => session._getCallableTools(),
		},
		{
			registerProvider: (name, config) => {
				session._modelRuntime.registerProvider(name, config);
				session._refreshCurrentModelFromRegistry();
			},
			registerNativeProvider: (provider) => {
				session._modelRuntime.registerNativeProvider(provider);
				session._refreshCurrentModelFromRegistry();
			},
			unregisterProvider: (name) => {
				session._modelRuntime.unregisterProvider(name);
				session._refreshCurrentModelFromRegistry();
			},
			registerVirtualModel: (definition) => {
				session._modelRuntime.registerVirtualModel(definition);
				session._refreshCurrentModelFromRegistry();
			},
			unregisterVirtualModel: (provider, id) => {
				session._modelRuntime.unregisterVirtualModel(provider, id);
				session._refreshCurrentModelFromRegistry();
			},
		},
	);
}
