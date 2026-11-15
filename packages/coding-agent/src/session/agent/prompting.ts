/**
 * Prompting / system-prompt loadout helpers for AgentSession.
 * Single AgentSession authority; no second session.
 */

import { readFileSync } from "node:fs";
import type { PrepareNextTurnContext } from "pi-agent-core";
import { getCurrentSystemMessage, type ImageContent, type SystemMessage } from "pi-ai";
import { stripFrontmatter } from "../../utils/storage/frontmatter.ts";
import { processImage } from "../../utils/image/image-process.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "../../models/auth/auth-guidance.ts";
import type { InputSource } from "../../core/extensions/index.ts";
import type { BeforeAgentStartTrigger } from "../../core/extensions/host/runner.ts";
import { expandPromptTemplate } from "../../resources/prompt-templates.ts";
import {
	buildSystemPromptSections,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
} from "../../resources/system-prompt.ts";
import type { Agent, AgentMessage } from "pi-agent-core";
import type { AssistantMessage, Model } from "pi-ai";
import type { ExtensionRunner } from "../../core/extensions/index.ts";
import type { ModelRuntime } from "../../models/routing/model-runtime.ts";
import type { PromptTemplate } from "../../resources/prompt-templates.ts";
import type { ResourceLoader } from "../../resources/resource-loader.ts";
import type { SettingsManager } from "../../settings/settings-manager.ts";
import type { AgentTool } from "pi-agent-core";
import type { PromptOptions } from "./types.ts";
import type { AgentSessionQueueState, AgentSessionRecoveryState, AgentSessionRunState } from "./state.ts";
import { sessionGetActiveToolNames } from "./tools.ts";

export type SessionPromptingAccess = {
	_queue: AgentSessionQueueState;
	_recovery: AgentSessionRecoveryState;
	_run: AgentSessionRunState;
	agent: Agent;
	settingsManager: SettingsManager;
	resourceLoader: ResourceLoader;
	promptTemplates: ReadonlyArray<PromptTemplate>;
	isStreaming: boolean;
	getModel: () => Model<any> | undefined;
	_cwd: string;
	_pendingToolNames: Set<string>;
	_hiddenDeclarations: ReadonlySet<string>;
	_toolRegistry: Map<string, AgentTool>;
	_toolPromptSnippets: Map<string, string>;
	_toolPromptGuidelines: Map<string, string[]>;
	_baseSystemPromptOptions: NormalizedBuildSystemPromptOptions;
	_runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;
	setRunSystemPromptOptions: (options: NormalizedBuildSystemPromptOptions | undefined) => void;
	setBaseSystemPromptOptions: (options: NormalizedBuildSystemPromptOptions) => void;
	_extensionRunner: ExtensionRunner;
	_modelRuntime: ModelRuntime;
	limitsModel: () => Model<any> | undefined;
	applyToolLoadout: (toolNames: string[]) => AgentTool[];
	compactBeforeNextAssistantResponse: (context: any) => Promise<any>;
	checkCompaction: (message: AssistantMessage, skipAbortedCheck?: boolean) => Promise<boolean>;
	emitAgentSettled: () => Promise<void>;
	expandSkillCommand: (text: string) => string;
	findLastAssistantMessage: () => AssistantMessage | undefined;
	finishCancelledRetry: () => void;
	flushPendingBashMessages: () => void;
	flushPendingCustomMessages: () => void;
	handlePostAgentRun: () => Promise<boolean>;
	normalizePromptImages: (images: ImageContent[] | undefined) => Promise<{ images: ImageContent[]; hints: string[] }>;
	preparePromptAndToolLoadout: (
		options: NormalizedBuildSystemPromptOptions,
		messages?: AgentMessage[],
	) => SystemMessage | undefined;
	prepareRun: (trigger: BeforeAgentStartTrigger) => Promise<AgentMessage[]>;
	queueFollowUp: (text: string, images?: ImageContent[]) => Promise<void>;
	queueSteer: (text: string, images?: ImageContent[]) => Promise<void>;
	recordSelection: () => void;
	resolveIdleWaitIfIdle: () => void;
	runBeforeSettleBoundary: () => Promise<boolean>;
	runInputHandlers: (
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	) => Promise<{ text: string; images: ImageContent[] | undefined } | undefined>;
	startRun: (trigger: BeforeAgentStartTrigger, onStarted?: () => void) => Promise<void>;
	tryExecuteExtensionCommand: (text: string) => Promise<boolean>;
	prompt: (text: string, options?: PromptOptions) => Promise<void>;
};


export function session_installAgentNextTurnRefresh(access: SessionPromptingAccess): void {
	const previousPrepareNextTurnWithContext =
		access.agent.prepareNextTurnWithContext ??
		(access.agent.prepareNextTurn
			? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await access.agent.prepareNextTurn?.(signal)
			: undefined);
	access.agent.prepareNextTurnWithContext = async (turn: any, signal: any) => {
		const context = await access.compactBeforeNextAssistantResponse(turn.context);
		const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
		const nextContext = previousSnapshot?.context ?? context;
		const runOptions = access._runSystemPromptOptions ?? access._baseSystemPromptOptions;
		const options = normalizeBuildSystemPromptOptions({
			...runOptions,
			selectedTools: sessionGetActiveToolNames(access.agent),
			toolSnippets: { ...access._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
			toolGuidelines: { ...access._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
		});
		const updateMessage = access.preparePromptAndToolLoadout(options, nextContext.messages);
		// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
		access.setRunSystemPromptOptions(options);

		return {
			...previousSnapshot,
			context: {
				...nextContext,
				tools: access.agent.state.tools.slice(),
			},
			messages: updateMessage
				? [...(previousSnapshot?.messages ?? []), updateMessage]
				: previousSnapshot?.messages,
			model: access.agent.state.model,
			thinkingLevel: access.agent.state.thinkingLevel,
		};
	};
}

export function session_rebuildSystemPrompt(
	access: SessionPromptingAccess,
	toolNames: string[]
): void {
	const validToolNames = toolNames.filter((name) => access._toolRegistry.has(name));
	const toolSnippets: Record<string, string> = {};
	for (const name of access._toolRegistry.keys()) {
		const snippet = access._toolPromptSnippets.get(name);
		// Tools without a snippet are not listed.
		if (snippet) toolSnippets[name] = snippet;
	}

	const loaderSystemPrompt = access.resourceLoader.getSystemPrompt();
	const loaderAppendSystemPrompt = access.resourceLoader.getAppendSystemPrompt();
	const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";
	const loadedSkills = access.resourceLoader.getSkills().skills;
	const loadedContextFiles = access.resourceLoader.getAgentsFiles().agentsFiles;

	access.setBaseSystemPromptOptions(
		normalizeBuildSystemPromptOptions({
			cwd: access._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			hiddenTools: [...access._hiddenDeclarations],
			toolSnippets,
			toolGuidelines: Object.fromEntries(access._toolPromptGuidelines),
		}),
	);
}

/**
 * Apply a prompt and tool loadout for the next request. Sets the executable tools and
 * returns a system message patching the prompt sections the model currently has (replayed
 * from `messages`), or undefined when the prompt is unchanged. Tool changes are declared by
 * the agent loop before the request.
 *
 * A forced prompt does not affect the transcript: the structured sections are still diffed
 * and persisted, and the forced text is projected onto the request by
 * {@link _installAgentForcedPromptProjection}.
 */
export function session_preparePromptAndToolLoadout(
	access: SessionPromptingAccess,
	options: NormalizedBuildSystemPromptOptions,
	messages: AgentMessage[] = access.agent.state.messages,
): SystemMessage | undefined {
	options.selectedTools = access.applyToolLoadout(options.selectedTools).map((tool: any) => tool.name);
	// The tool list and rules must match the declarations the request carries.
	options.hiddenTools = [...access._hiddenDeclarations];
	const sections = diffSystemPromptSections(
		getCurrentSystemMessage(messages)?.sections ?? {},
		buildSystemPromptSections(options),
	);
	return sections ? { role: "system", content: "", sections, timestamp: Date.now() } : undefined;
}

/**
 * Remove the declarations that `prepareLoadout` hooks hide from every request. The whole
 * transcript is filtered with the current set, so the projected declarations stay consistent
 * across requests and only change when the loadout does.
 */
export function session_installHiddenDeclarationsProjection(access: SessionPromptingAccess): void {
	const previousTransformContext = access.agent.transformContext;
	access.agent.transformContext = async (messages: any, signal: any) => {
		const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
		const hidden = access._hiddenDeclarations;
		if (hidden.size === 0) return transformed;
		return transformed.map((message: any) => {
			if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
			const { toolsAdded, toolsRemoved, ...rest } = message;
			const added = toolsAdded?.filter((tool: any) => !hidden.has(tool.name)) ?? [];
			const removed = toolsRemoved?.filter((tool: any) => !hidden.has(tool.name)) ?? [];
			return {
				...rest,
				...(added.length > 0 ? { toolsAdded: added } : {}),
				...(removed.length > 0 ? { toolsRemoved: removed } : {}),
			};
		});
	};
}

/**
 * Send a forced prompt as the provider's leading system prompt without recording it.
 *
 * A `before_agent_start` handler that returns `systemPrompt` needs that exact text at the
 * head of the request; a mid-conversation system message would leave the original prompt
 * in place. The forced text is a rendering of the current prompt, so the transcript keeps
 * its structured sections and the request is projected instead: the system messages
 * collapse into one head holding the forced text and the current tools. Runs after the
 * `context` extension handlers.
 */
export function session_installAgentForcedPromptProjection(access: SessionPromptingAccess): void {
	const previousTransformContext = access.agent.transformContext;
	access.agent.transformContext = async (messages: any, signal: any) => {
		const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
		const forced = access._runSystemPromptOptions?.forceSystemPrompt;
		if (forced === undefined) return transformed;
		const current = getCurrentSystemMessage(transformed);
		const head: SystemMessage = {
			role: "system",
			content: forced,
			...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
			timestamp: current?.timestamp ?? Date.now(),
		};
		return [head, ...transformed.filter((message: any) => message.role !== "system")];
	};
}

/**
 * Start a run from a user or custom message. The session counts as busy from here on, so
 * messages sent while before_agent_start handlers run are queued into this run instead of
 * starting another, and an abort requested meanwhile aborts the run as soon as it exists.
 * @param onStarted Called once the run's messages are prepared, before the first request.
 */
export async function session_startRun(
	access: SessionPromptingAccess,
	trigger: BeforeAgentStartTrigger, onStarted?: () => void
): Promise<void> {
	access._run.isAgentRunActive = true;
	access._run.agentRunAbortRequested = false;
	let messages: AgentMessage[];
	try {
		messages = await access.prepareRun(trigger);
	} catch (error) {
		access._run.isAgentRunActive = false;
		access.flushPendingBashMessages();
		access.flushPendingCustomMessages();
		access.resolveIdleWaitIfIdle();
		throw error;
	}
	// Messages held while the run was starting go before its starting messages, as they would
	// have while idle. No run exists yet, so they cannot split a tool call from its result.
	access.flushPendingBashMessages();
	access.flushPendingCustomMessages();
	onStarted?.();

	// Compaction before the prompt may have scheduled a retry; the new prompt replaces it.
	access._run.failedResponse = undefined;
	access.recordSelection();
	// The run records the loadout in the transcript; restored tools that did not register by now
	// are dropped, so a tool that never registers does not stay pending.
	access._pendingToolNames.clear();
	try {
		await access.agent.prompt(messages);
		while (!access._run.agentRunAbortRequested) {
			if (await access.handlePostAgentRun()) {
				if (access._run.agentRunAbortRequested) break;
				await access.agent.continue();
				continue;
			}
			if (access._run.agentRunAbortRequested || !(await access.runBeforeSettleBoundary())) break;
			if (access._run.agentRunAbortRequested) break;
			await access.agent.continue();
		}
	} finally {
		if (access._run.agentRunAbortRequested) access.finishCancelledRetry();
		access._run.failedResponse = undefined;
		access.setRunSystemPromptOptions(undefined);
		access.flushPendingBashMessages();
		access.flushPendingCustomMessages();
		await access.emitAgentSettled();
	}
}

/**
 * Prepare a run and return its starting messages: compact first when needed, emit
 * before_agent_start, apply the run's prompt options and tool loadout, and build the starting
 * message followed by pending nextTurn messages (consumed here) and handler messages, with a
 * system patch first when the prompt changed.
 */
export async function session_prepareRun(
	access: SessionPromptingAccess,
	trigger: BeforeAgentStartTrigger
): Promise<AgentMessage[]> {
	// Check if we need to compact before sending (catches aborted responses).
	// The starting message is sent below, so do not call agent.continue() here.
	const lastAssistant = access.findLastAssistantMessage();
	if (lastAssistant) {
		await access.checkCompaction(lastAssistant, false);
	}

	const selectedToolsBefore = access._baseSystemPromptOptions.selectedTools;
	const result = await access._extensionRunner.emitBeforeAgentStart(trigger, access._baseSystemPromptOptions);
	// Handlers may edit event.systemPromptOptions.selectedTools or call setActiveTools(),
	// which updates the live loadout instead. An explicit edit wins; otherwise the live
	// loadout is authoritative, so a setActiveTools() call is not undone here.
	const handlerEditedTools =
		result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
		result.systemPromptOptions.selectedTools.some((name: any, index: any) => name !== selectedToolsBefore[index]);
	if (!handlerEditedTools) result.systemPromptOptions.selectedTools = sessionGetActiveToolNames(access.agent);

	const messages: AgentMessage[] = [];
	if (trigger.messageType === "custom") {
		messages.push(trigger.message);
	} else {
		// Normalize images after before_agent_start so extension-driven model selection
		// determines the resize profile used for the request and history.
		const normalized = await access.normalizePromptImages(trigger.images);
		const text =
			normalized.hints.length > 0 ? `${trigger.prompt}\n\n${normalized.hints.join("\n")}` : trigger.prompt;
		messages.push({
			role: "user",
			content: [{ type: "text", text }, ...normalized.images],
			timestamp: Date.now(),
		});
	}
	// Inject any pending "nextTurn" messages as context alongside the starting message
	messages.push(...access._queue.pendingNextTurnMessages);
	access._queue.pendingNextTurnMessages = [];
	for (const msg of result.messages) {
		messages.push({
			role: "custom",
			customType: msg.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: msg.content ?? [],
			display: msg.display,
			details: msg.details,
			timestamp: Date.now(),
		});
	}
	const updateMessage = access.preparePromptAndToolLoadout(result.systemPromptOptions);
	access.setRunSystemPromptOptions(result.systemPromptOptions);
	if (updateMessage) messages.unshift(updateMessage);
	return messages;
}

export async function session_runInputHandlers(
	access: SessionPromptingAccess,
	text: string,
	images: ImageContent[] | undefined,
	source: InputSource,
	streamingBehavior?: "steer" | "followUp",
): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
	if (!access._extensionRunner.hasHandlers("input")) {
		return { text, images };
	}

	const inputResult = await access._extensionRunner.emitInput(text, images, source, streamingBehavior);
	if (inputResult.action === "handled") {
		return undefined;
	}
	if (inputResult.action === "transform") {
		return { text: inputResult.text, images: inputResult.images ?? images };
	}
	return { text, images };
}

export async function session_normalizePromptImages(
	access: SessionPromptingAccess,
	images: ImageContent[] | undefined,
): Promise<{ images: ImageContent[]; hints: string[] }> {
	if (!images) return { images: [], hints: [] };

	const normalizedImages: ImageContent[] = [];
	const hints: string[] = [];
	for (const image of images) {
		const processed = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
			autoResizeImages: access.settingsManager.getImageAutoResize(),
			resizeOptions: access.limitsModel()?.inputLimits?.images?.resize,
		});
		if (!processed.ok) {
			hints.push(processed.message);
			continue;
		}
		normalizedImages.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
		hints.push(...processed.hints);
	}
	return { images: normalizedImages, hints };
}

/**
 * Send a prompt to the agent.
 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
 * - Expands file-based prompt templates by default
 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
 * - Validates model and API key before sending (when not streaming)
 * @throws Error if streaming and no streamingBehavior specified
 * @throws Error if no model selected or no API key available (when not streaming)
 */
export async function sessionPrompt(
	access: SessionPromptingAccess,
	text: string, options?: PromptOptions
): Promise<void> {
	if (access._run.isEmittingAgentSettled) {
		access._run.deferredSettledActions.push(async () => await access.prompt(text, options));
		return;
	}
	if (access._recovery.compactionAbortController !== undefined || access._recovery.branchSummaryAbortController !== undefined) {
		throw new Error(
			"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
		);
	}

	// Reserve the context through async input hooks and auth checks so tree navigation cannot
	// start meanwhile. _startRun marks the run active synchronously, so there is no gap.
	access._run.promptPreflightCount++;
	let trigger: BeforeAgentStartTrigger | undefined;
	try {
		trigger = await sessionPreparePrompt(access, text, options);
	} finally {
		access._run.promptPreflightCount--;
	}
	if (trigger) await access.startRun(trigger, () => options?.preflightResult?.("started"));
}

/**
 * Run input hooks, expand templates, queue while streaming, and validate model and auth.
 * Returns the run trigger, or undefined when the prompt was handled or queued.
 */
async function sessionPreparePrompt(
	access: SessionPromptingAccess,
	text: string, options?: PromptOptions
): Promise<BeforeAgentStartTrigger | undefined> {
	const expandPromptTemplates = options?.expandPromptTemplates ?? true;
	const preflightResult = options?.preflightResult;
	// Handle extension commands first (execute immediately, even during streaming)
	// Extension commands manage their own LLM interaction via pi.sendMessage()
	if (expandPromptTemplates && text.startsWith("/")) {
		const handled = await access.tryExecuteExtensionCommand(text);
		if (handled) {
			// Extension command executed, no prompt to send
			preflightResult?.("handled");
			return undefined;
		}
	}

	// Emit input event for extension interception (before skill/template expansion)
	const processedInput = await access.runInputHandlers(
		text,
		options?.images,
		options?.source ?? "interactive",
		access.isStreaming ? options?.streamingBehavior : undefined,
	);
	if (!processedInput) {
		preflightResult?.("handled");
		return undefined;
	}
	const { text: currentText, images: currentImages } = processedInput;

	// Expand skill commands (/skill:name args) and prompt templates (/template args)
	let expandedText = currentText;
	if (expandPromptTemplates) {
		expandedText = access.expandSkillCommand(expandedText);
		expandedText = expandPromptTemplate(expandedText, [...access.promptTemplates]);
	}

	// If streaming, queue via steer() or followUp() based on option
	if (access.isStreaming) {
		if (!options?.streamingBehavior) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		if (options.streamingBehavior === "followUp") {
			await access.queueFollowUp(expandedText, currentImages);
		} else {
			await access.queueSteer(expandedText, currentImages);
		}
		preflightResult?.("queued");
		return undefined;
	}

	// Validate model
	const model = access.getModel();
	if (!model) {
		throw new Error(formatNoModelSelectedMessage());
	}

	const hasConfiguredAuth =
		access._modelRuntime.hasConfiguredAuth(model.provider) ||
		(await access._modelRuntime.checkAuth(model.provider)) !== undefined;
	if (!hasConfiguredAuth) {
		const isOAuth = access._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	return { messageType: "user", prompt: expandedText, images: currentImages };
}

/**
 * Try to execute an extension command. Returns true if command was found and executed.
 */
export async function session_tryExecuteExtensionCommand(
	access: SessionPromptingAccess,
	text: string
): Promise<boolean> {
	// Parse command name and args
	const spaceIndex = text.indexOf(" ");
	const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
	const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

	const command = access._extensionRunner.getCommand(commandName);
	if (!command) return false;

	// Get command context from extension runner (includes session control methods)
	const ctx = access._extensionRunner.createCommandContext();

	try {
		await command.handler(args, ctx);
		return true;
	} catch (err) {
		// Emit error via extension runner
		access._extensionRunner.emitError({
			extensionPath: `command:${commandName}`,
			event: "command",
			error: err instanceof Error ? err.message : String(err),
		});
		return true;
	}
}

/**
 * Expand skill commands (/skill:name args) to their full content.
 * Returns the expanded text, or the original text if not a skill command or skill not found.
 * Emits errors via extension runner if file read fails.
 */
export function session_expandSkillCommand(
	access: SessionPromptingAccess,
	text: string
): string {
	if (!text.startsWith("/skill:")) return text;

	const spaceIndex = text.indexOf(" ");
	const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
	const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

	const skill = access.resourceLoader.getSkills().skills.find((s: any) => s.name === skillName);
	if (!skill) return text; // Unknown skill, pass through

	try {
		const content = readFileSync(skill.filePath, "utf-8");
		const body = stripFrontmatter(content).trim();
		const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
		return args ? `${skillBlock}\n\n${args}` : skillBlock;
	} catch (err) {
		// Emit error like extension commands do
		access._extensionRunner.emitError({
			extensionPath: skill.filePath,
			event: "skill_expansion",
			error: err instanceof Error ? err.message : String(err),
		});
		return text; // Return original on error
	}
}

