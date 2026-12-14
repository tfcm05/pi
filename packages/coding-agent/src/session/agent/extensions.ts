import { basename, dirname } from "node:path";
import type { AgentTool, ThinkingLevel } from "pi-agent-core";
import type { Api, Model } from "pi-ai";
import { createToolRefreshHandler } from "../../core/extensions/host/registrations.ts";
import type {
	ContextUsage,
	ExtensionContextActions,
	ReplacedSessionContext,
	SessionStartEvent,
	ToolInfo,
} from "../../core/extensions/index.ts";
import type { ModelRuntime } from "../../models/routing/model-runtime.ts";
import type { SessionManager } from "../../persistence/session-manager.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "../../resources/resource-loader.ts";
import type { NormalizedBuildSystemPromptOptions } from "../../resources/system-prompt.ts";
import type { SettingsManager } from "../../settings/settings-manager.ts";
import type { SlashCommandInfo } from "../../shared/view/slash-commands.ts";
import { isSyntheticPath } from "../../shared/view/source-info.ts";
import type { CompactionResult } from "../compaction/index.ts";
import type { AgentSessionExtensionState } from "./state.ts";
import { session_refreshToolRegistry, type SessionToolsAccess } from "./tools.ts";
import type { AgentSessionEvent, ExtensionBindings } from "./types.ts";

/** Hold the session, not a snapshot of collections replaced by discovery or model selection. */
interface SessionExtensionBindAccess extends SessionToolsAccess {
	_ext: AgentSessionExtensionState;
	_cwd: string;
	_resourceLoader: ResourceLoader;
	_modelRuntime: ModelRuntime;
	_baseSystemPromptOptions: NormalizedBuildSystemPromptOptions;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	readonly model: Model<Api> | undefined;
	readonly scopedModels: ReplacedSessionContext["scopedModels"];
	readonly thinkingLevel: ThinkingLevel;
	readonly systemPrompt: string;
	readonly pendingMessageCount: number;
	readonly isIdle: boolean;
	_emit(event: AgentSessionEvent): void;
	_refreshCurrentModelFromRegistry(): void;
	_getCallableTools(): AgentTool[];
	_executeNestedToolCall: NonNullable<ExtensionContextActions["executeTool"]>;
	abort(): Promise<void>;
	compact(customInstructions?: string): Promise<CompactionResult>;
	getActiveToolNames(): string[];
	getAllTools(): ToolInfo[];
	getContextUsage(): ContextUsage | undefined;
	sendCustomMessage: ReplacedSessionContext["sendMessage"];
	sendUserMessage: ReplacedSessionContext["sendUserMessage"];
	setActiveToolsByName(toolNames: string[]): void;
	setModel(model: Model<Api>): Promise<void>;
	setSessionName(name: string): void;
	setThinkingLevel(level: ThinkingLevel): void;
}

/** Partial rebinds update only supplied callbacks. A new runner inherits all current bindings. */
export function session_applyExtensionBindings(session: SessionExtensionBindAccess, bindings?: ExtensionBindings): void {
	const { _ext: state, _extensionRunner: runner } = session;
	if (bindings) {
		if (bindings.uiContext !== undefined) state.extensionUIContext = bindings.uiContext;
		if (bindings.mode !== undefined) state.extensionMode = bindings.mode;
		if (bindings.commandContextActions !== undefined) state.extensionCommandContextActions = bindings.commandContextActions;
		if (bindings.abortHandler !== undefined) state.extensionAbortHandler = bindings.abortHandler;
		if (bindings.shutdownHandler !== undefined) state.extensionShutdownHandler = bindings.shutdownHandler;
		if (bindings.onError !== undefined) state.extensionErrorListener = bindings.onError;
		if (bindings.refreshCommands !== undefined) state.extensionRefreshCommandsHandler = bindings.refreshCommands;
	}
	runner.setUIContext(state.extensionUIContext, state.extensionMode);
	runner.bindCommandContext(state.extensionCommandContextActions);
	state.extensionErrorUnsubscriber?.();
	state.extensionErrorUnsubscriber = state.extensionErrorListener && runner.onError(state.extensionErrorListener);
}

export async function sessionStartExtensions(session: SessionExtensionBindAccess, event: SessionStartEvent): Promise<void> {
	const runner = session._extensionRunner;
	await runner.emit(event);
	if (runner !== session._extensionRunner) return;
	runner.reportUnhandledMcpServers();
	if (!runner.hasHandlers("resources_discover")) return;

	const reason = event.reason === "reload" ? "reload" : "startup";
	const { skillPaths, promptPaths, themePaths } = await runner.emitResourcesDiscover(session._cwd, reason);
	// A reload can finish while a discovery handler is awaiting IO.
	if (runner !== session._extensionRunner || !(skillPaths.length || promptPaths.length || themePaths.length)) return;
	session._resourceLoader.extendResources({
		skillPaths: sessionBuildExtensionResourcePaths(skillPaths),
		promptPaths: sessionBuildExtensionResourcePaths(promptPaths),
		themePaths: sessionBuildExtensionResourcePaths(themePaths),
	});
	session._rebuildSystemPrompt(session.getActiveToolNames());
}

function sessionBuildExtensionResourcePaths(
	entries: Array<{ path: string; extensionPath: string }>,
): ResourceExtensionPaths["skillPaths"] {
	return entries.map(({ path, extensionPath }) => {
		const synthetic = isSyntheticPath(extensionPath);
		const name = synthetic ? extensionPath.replace(/[<>]/g, "") : basename(extensionPath).replace(/\.(ts|js)$/, "");
		return {
			path,
			metadata: {
				source: `extension:${name}`,
				scope: "temporary",
				origin: "top-level",
				baseDir: synthetic ? undefined : dirname(extensionPath),
			},
		};
	});
}

export function session_bindExtensionCore(session: SessionExtensionBindAccess): void {
	const { _extensionRunner: runner, _ext: state, sessionManager } = session;
	const report = (event: string, error: unknown) => {
		runner.emitError({ extensionPath: "<runtime>", event, error: error instanceof Error ? error.message : String(error) });
	};
	runner.bindCore(
		{
			sendMessage: (message, options) => {
				session.sendCustomMessage(message, options).catch((error) => report("send_message", error));
			},
			sendUserMessage: (content, options) => {
				session.sendUserMessage(content, options).catch((error) => report("send_user_message", error));
			},
			appendEntry: (customType, data) => {
				const entry = sessionManager.getEntry(sessionManager.appendCustomEntry(customType, data));
				if (entry) session._emit({ type: "entry_appended", entry });
			},
			setSessionName: (name) => session.setSessionName(name),
			getSessionName: () => sessionManager.getSessionName(),
			setLabel: (entryId, label) => {
				sessionManager.appendLabelChange(entryId, label);
			},
			getActiveTools: () => session.getActiveToolNames(),
			getAllTools: () => session.getAllTools(),
			getSettings: () => session.settingsManager.getSettings(),
			setActiveTools: (toolNames) => session.setActiveToolsByName(toolNames),
			refreshTools: createToolRefreshHandler((registrationOrder) =>
				session_refreshToolRegistry(session, { registrationOrder }),
			),
			refreshCommands: () => state.extensionRefreshCommandsHandler?.(),
			getCommands: () => {
				const commands: SlashCommandInfo[] = [];
				for (const { invocationName, description, sourceInfo } of runner.getRegisteredCommands()) {
					commands.push({ name: invocationName, description, source: "extension", sourceInfo });
				}
				for (const { name, description, sourceInfo } of session._resourceLoader.getPrompts().prompts) {
					commands.push({ name, description, source: "prompt", sourceInfo });
				}
				for (const { name, description, sourceInfo } of session._resourceLoader.getSkills().skills) {
					commands.push({ name: `skill:${name}`, description, source: "skill", sourceInfo });
				}
				return commands;
			},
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
			getScopedModels: () => session.scopedModels,
			isIdle: () => session.isIdle,
			isProjectTrusted: () => session.settingsManager.isProjectTrusted(),
			getSignal: () => session.agent.signal,
			abort: () => {
				if (state.extensionAbortHandler) state.extensionAbortHandler();
				else void session.abort();
			},
			hasPendingMessages: () => session.pendingMessageCount > 0,
			shutdown: () => state.extensionShutdownHandler?.(),
			getContextUsage: () => session.getContextUsage(),
			compact: (options) => {
				void session
					.compact(options?.customInstructions)
					.then((result) => {
						options?.onComplete?.(result);
					})
					.catch((error) => options?.onError?.(error instanceof Error ? error : new Error(String(error))));
			},
			getSystemPrompt: () => session.systemPrompt,
			getSystemPromptOptions: () => session._baseSystemPromptOptions,
			executeTool: (callerId, name, args, options) => session._executeNestedToolCall(callerId, name, args, options ?? {}),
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
