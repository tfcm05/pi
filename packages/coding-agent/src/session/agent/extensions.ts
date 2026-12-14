/**
 * Extension binding helpers for AgentSession (single authority; no second session).
 */

import { basename, dirname } from "node:path";
import type { ResourceExtensionPaths } from "../../resources/resource-loader.ts";
import type { SlashCommandInfo } from "../../shared/view/slash-commands.ts";
import { isSyntheticPath } from "../../shared/view/source-info.ts";
import type { Agent, AgentToolCallOutcome, ThinkingLevel } from "pi-agent-core";
import type { Model } from "pi-ai";
import type { ContextUsage, ExtensionRunner, ExecuteToolOptions, SessionStartEvent, ToolInfo } from "../../core/extensions/index.ts";
import { createToolRefreshHandler } from "../../core/extensions/host/registrations.ts";
import type { ModelRuntime } from "../../models/routing/model-runtime.ts";
import type { PromptTemplate } from "../../resources/prompt-templates.ts";
import type { ResourceLoader } from "../../resources/resource-loader.ts";
import type { SessionManager } from "../../persistence/session-manager.ts";
import type { SettingsManager } from "../../settings/settings-manager.ts";
import type { AgentTool } from "pi-agent-core";
import type { AgentSessionEvent, ExtensionBindings } from "./types.ts";
import type { AgentSessionExtensionState } from "./state.ts";
import type { NormalizedBuildSystemPromptOptions } from "../../resources/system-prompt.ts";
import type { CompactionResult } from "../compaction/index.ts";

export type SessionExtensionBindAccess = {
	_ext: AgentSessionExtensionState;
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	promptTemplates: ReadonlyArray<PromptTemplate>;
	getSystemPrompt: () => string;
	getThinkingLevel: () => ThinkingLevel;
	getModel: () => Model<any> | undefined;
	getPendingMessageCount: () => number;
	isIdle: () => boolean;
	_cwd: string;
	_extensionRunner: ExtensionRunner;
	_sessionStartEvent: SessionStartEvent;
	_resourceLoader: ResourceLoader;
	_modelRuntime: ModelRuntime;
	_scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	_baseSystemPromptOptions: NormalizedBuildSystemPromptOptions;
	emit: (event: AgentSessionEvent) => void;
	rebuildSystemPrompt: (toolNames: string[]) => void;
	refreshToolRegistry: (order?: readonly string[]) => void;
	refreshCurrentModelFromRegistry: () => void | Promise<void>;
	getCallableTools: (active?: ReadonlySet<string>) => AgentTool[];
	executeNestedToolCall: (
		callerId: string,
		name: string,
		args: unknown,
		options?: ExecuteToolOptions,
	) => Promise<AgentToolCallOutcome>;
	abort: () => Promise<void>;
	compact: (customInstructions?: string) => Promise<CompactionResult>;
	getActiveToolNames: () => string[];
	getAllTools: () => ToolInfo[];
	getContextUsage: () => ContextUsage | undefined;
	prompt: (text: string, options?: unknown) => Promise<void>;
	sendCustomMessage: (message: unknown, options?: unknown) => Promise<void>;
	sendUserMessage: (content: unknown, options?: unknown) => Promise<void>;
	setActiveToolsByName: (toolNames: string[]) => void;
	setModel: (model: Model<any>, options?: unknown) => Promise<unknown> | unknown;
	setSessionName: (name: string) => void;
	setThinkingLevel: (level: ThinkingLevel) => void;
};


export async function sessionBindExtensions(access: SessionExtensionBindAccess, bindings: ExtensionBindings): Promise<void> {
	if (bindings.uiContext !== undefined) {
		access._ext.extensionUIContext = bindings.uiContext;
	}
	if (bindings.mode !== undefined) {
		access._ext.extensionMode = bindings.mode;
	}
	if (bindings.commandContextActions !== undefined) {
		access._ext.extensionCommandContextActions = bindings.commandContextActions;
	}
	if (bindings.abortHandler !== undefined) {
		access._ext.extensionAbortHandler = bindings.abortHandler;
	}
	if (bindings.shutdownHandler !== undefined) {
		access._ext.extensionShutdownHandler = bindings.shutdownHandler;
	}
	if (bindings.onError !== undefined) {
		access._ext.extensionErrorListener = bindings.onError;
	if (bindings.refreshCommands !== undefined) {
		access._ext.extensionRefreshCommandsHandler = bindings.refreshCommands;
	}
	}

	session_applyExtensionBindings(access, access._extensionRunner);
	await access._extensionRunner.emit(access._sessionStartEvent);
	access._extensionRunner.reportUnhandledMcpServers();
	await sessionExtendResourcesFromExtensions(access, access._sessionStartEvent.reason === "reload" ? "reload" : "startup");
}

export async function sessionExtendResourcesFromExtensions(access: SessionExtensionBindAccess, reason: "startup" | "reload"): Promise<void> {
	if (!access._extensionRunner.hasHandlers("resources_discover")) {
		return;
	}

	const { skillPaths, promptPaths, themePaths } = await access._extensionRunner.emitResourcesDiscover(
		access._cwd,
		reason,
	);

	if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
		return;
	}

	const extensionPaths: ResourceExtensionPaths = {
		skillPaths: sessionBuildExtensionResourcePaths(access, skillPaths),
		promptPaths: sessionBuildExtensionResourcePaths(access, promptPaths),
		themePaths: sessionBuildExtensionResourcePaths(access, themePaths),
	};

	access._resourceLoader.extendResources(extensionPaths);
	access.rebuildSystemPrompt(access.getActiveToolNames());
}

export function sessionBuildExtensionResourcePaths(access: SessionExtensionBindAccess, entries: Array<{ path: string; extensionPath: string }>): Array<{
	path: string;
	metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
}> {
	return entries.map((entry) => {
		const source = sessionGetExtensionSourceLabel(access, entry.extensionPath);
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

export function sessionGetExtensionSourceLabel(access: SessionExtensionBindAccess, extensionPath: string): string {
	if (isSyntheticPath(extensionPath)) {
		return `extension:${extensionPath.replace(/[<>]/g, "")}`;
	}
	const base = basename(extensionPath);
	const name = base.replace(/\.(ts|js)$/, "");
	return `extension:${name}`;
}

export function session_applyExtensionBindings(access: SessionExtensionBindAccess, runner: ExtensionRunner): void {
	runner.setUIContext(access._ext.extensionUIContext, access._ext.extensionMode);
	runner.bindCommandContext(access._ext.extensionCommandContextActions);

	access._ext.extensionErrorUnsubscriber?.();
	access._ext.extensionErrorUnsubscriber = access._ext.extensionErrorListener
		? runner.onError(access._ext.extensionErrorListener)
		: undefined;
}

export function session_bindExtensionCore(access: SessionExtensionBindAccess, runner: ExtensionRunner): void {
	const getCommands = (): SlashCommandInfo[] => {
		const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
			name: command.invocationName,
			description: command.description,
			source: "extension",
			sourceInfo: command.sourceInfo,
		}));

		const templates: SlashCommandInfo[] = access.promptTemplates.map((template: any) => ({
			name: template.name,
			description: template.description,
			source: "prompt",
			sourceInfo: template.sourceInfo,
		}));

		const skills: SlashCommandInfo[] = access._resourceLoader.getSkills().skills.map((skill: any) => ({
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
				access.sendCustomMessage(message, options).catch((err: any) => {
					runner.emitError({
						extensionPath: "<runtime>",
						event: "send_message",
						error: err instanceof Error ? err.message : String(err),
					});
				});
			},
			sendUserMessage: (content, options) => {
				access.sendUserMessage(content, options).catch((err: any) => {
					runner.emitError({
						extensionPath: "<runtime>",
						event: "send_user_message",
						error: err instanceof Error ? err.message : String(err),
					});
				});
			},
			appendEntry: (customType, data) => {
				const entryId = access.sessionManager.appendCustomEntry(customType, data);
				const entry = access.sessionManager.getEntry(entryId);
				if (entry) {
					access.emit({ type: "entry_appended", entry });
				}
			},
			setSessionName: (name) => {
				access.setSessionName(name);
			},
			getSessionName: () => {
				return access.sessionManager.getSessionName();
			},
			setLabel: (entryId, label) => {
				access.sessionManager.appendLabelChange(entryId, label);
			},
			getActiveTools: () => access.getActiveToolNames(),
			getAllTools: () => access.getAllTools(),
			getSettings: () => access.settingsManager.getSettings(),
			setActiveTools: (toolNames) => access.setActiveToolsByName(toolNames),
			refreshTools: createToolRefreshHandler(access.refreshToolRegistry),
			refreshCommands: () => access._ext.extensionRefreshCommandsHandler?.(),
			getCommands,
			setModel: async (model) => {
				if (!access._modelRuntime.hasConfiguredAuth(model.provider)) return false;
				await access.setModel(model);
				return true;
			},
			getThinkingLevel: () => access.getThinkingLevel(),
			setThinkingLevel: (level) => access.setThinkingLevel(level),
		},
		{
			getModel: () => access.getModel(),
			getScopedModels: () => access._scopedModels,
			isIdle: () => access.isIdle(),
			isProjectTrusted: () => access.settingsManager.isProjectTrusted(),
			getSignal: () => access.agent.signal,
			abort: () => {
				if (access._ext.extensionAbortHandler) {
					access._ext.extensionAbortHandler();
					return;
				}
				void access.abort();
			},
			hasPendingMessages: () => access.getPendingMessageCount() > 0,
			shutdown: () => {
				access._ext.extensionShutdownHandler?.();
			},
			getContextUsage: () => access.getContextUsage(),
			compact: (options) => {
				void (async () => {
					try {
						const result = await access.compact(options?.customInstructions);
						options?.onComplete?.(result);
					} catch (error) {
						const err = error instanceof Error ? error : new Error(String(error));
						options?.onError?.(err);
					}
				})();
			},
			getSystemPrompt: () => access.getSystemPrompt(),
			getSystemPromptOptions: () => access._baseSystemPromptOptions,
			executeTool: (callerId, name, args, options) => access.executeNestedToolCall(callerId, name, args, options),
			getCallableTools: () => access.getCallableTools(),
		},
		{
			registerProvider: (name, config) => {
				access._modelRuntime.registerProvider(name, config);
				access.refreshCurrentModelFromRegistry();
			},
			registerNativeProvider: (provider) => {
				access._modelRuntime.registerNativeProvider(provider);
				access.refreshCurrentModelFromRegistry();
			},
			unregisterProvider: (name) => {
				access._modelRuntime.unregisterProvider(name);
				access.refreshCurrentModelFromRegistry();
			},
			registerVirtualModel: (definition) => {
				access._modelRuntime.registerVirtualModel(definition);
				access.refreshCurrentModelFromRegistry();
			},
			unregisterVirtualModel: (provider, id) => {
				access._modelRuntime.unregisterVirtualModel(provider, id);
				access.refreshCurrentModelFromRegistry();
			},
		},
	);
}
