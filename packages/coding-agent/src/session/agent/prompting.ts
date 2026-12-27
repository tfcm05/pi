/**
 * Prompting / system-prompt loadout helpers for AgentSession.
 * Single AgentSession authority; no second session.
 */

import { readFileSync } from "node:fs";
import type { AgentContext, AgentMessage, AgentTool, PrepareNextTurnContext } from "pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	contentText,
	getCurrentSystemMessage,
	type ImageContent,
	type Model,
	type SystemMessage,
} from "pi-ai";
import type { BeforeAgentStartTrigger } from "../../core/extensions/host/runner.ts";
import type { InputSource } from "../../core/extensions/index.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "../../models/auth/auth-guidance.ts";
import type { ModelRuntime } from "../../models/routing/model-runtime.ts";
import { expandPromptTemplate } from "../../resources/prompt-templates.ts";
import type { ResourceLoader } from "../../resources/resource-loader.ts";
import {
	buildSystemPromptSections,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
} from "../../resources/system-prompt.ts";
import type { SettingsManager } from "../../settings/settings-manager.ts";
import { processImage } from "../../utils/image/image-process.ts";
import { stripFrontmatter } from "../../utils/storage/frontmatter.ts";
import { convertAgentMessageToLlm } from "../../shared/schema/messages.ts";
import type { SessionQueueAccess } from "./queue.ts";
import type { AgentSessionRecoveryState } from "./state.ts";
import type { PromptOptions } from "./types.ts";

/** Read the session directly: tool hooks replace the registry and visibility set during a run. */
export interface SessionPromptingAccess extends SessionQueueAccess {
	_recovery: AgentSessionRecoveryState;
	settingsManager: SettingsManager;
	resourceLoader: ResourceLoader;
	model: Model<Api> | undefined;
	_cwd: string;
	_pendingToolNames: Set<string>;
	_hiddenDeclarations: ReadonlySet<string>;
	_toolRegistry: Map<string, AgentTool>;
	_toolPromptSnippets: Map<string, string>;
	_toolPromptGuidelines: Map<string, string[]>;
	_baseSystemPromptOptions: NormalizedBuildSystemPromptOptions;
	_runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;
	_modelRuntime: ModelRuntime;
	_limitsModel(): Model<Api> | undefined;
	getActiveToolNames(): string[];
	_applyToolLoadout(toolNames: string[]): AgentTool[];
	_compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext>;
	_continueInterrupted(): Promise<boolean>;
	_emitAgentSettled(): Promise<void>;
	_findLastAssistantMessage(): AssistantMessage | undefined;
	_flushPendingBashMessages(): void;
	_flushPendingCustomMessages(): void;
	_handlePostAgentRun(): Promise<boolean>;
	_normalizePromptImages(images?: ImageContent[]): Promise<{ images: ImageContent[]; hints: string[] }>;
	_preparePromptAndToolLoadout(
		options: NormalizedBuildSystemPromptOptions,
		messages?: AgentMessage[],
	): SystemMessage | undefined;
	_prepareRun(trigger: BeforeAgentStartTrigger): Promise<AgentMessage[]>;
	_omitRecoveryAttempt(message: AssistantMessage): void;
	_refreshFinalizedContext(): void;
	_recordSelection(): void;
	_resolveIdleWaitIfIdle(): void;
	_runBeforeSettleBoundary(): Promise<boolean>;
	_startRun(trigger: BeforeAgentStartTrigger, onStarted?: () => void): Promise<void>;
	_tryExecuteExtensionCommand(text: string): Promise<boolean>;
	prompt(text: string, options?: PromptOptions): Promise<void>;
}

export function session_installAgentNextTurnRefresh(access: SessionPromptingAccess): void {
	const previousPrepareNextTurnWithContext =
		access.agent.prepareNextTurnWithContext ??
		(access.agent.prepareNextTurn
			? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await access.agent.prepareNextTurn?.(signal)
			: undefined);
	access.agent.prepareNextTurnWithContext = async (turn, signal) => {
		const context = await access._compactBeforeNextAssistantResponse(turn.context);
		const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
		const nextContext = previousSnapshot?.context ?? context;
		// Keep handler edits isolated, but pick up tools registered since the run started.
		const base = access._baseSystemPromptOptions;
		const options = normalizeBuildSystemPromptOptions(access._runSystemPromptOptions ?? base, base);
		options.selectedTools = access.getActiveToolNames();
		const updateMessage = access._preparePromptAndToolLoadout(options, nextContext.messages);
		access._runSystemPromptOptions = options;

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

export function session_rebuildSystemPrompt(access: SessionPromptingAccess, toolNames: string[]): void {
	const loader = access.resourceLoader;
	const toolSnippets: Record<string, string> = {};
	for (const name of access._toolRegistry.keys()) {
		const snippet = access._toolPromptSnippets.get(name);
		if (snippet) toolSnippets[name] = snippet;
	}
	access._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
		cwd: access._cwd,
		customPrompt: loader.getSystemPrompt(),
		appendSystemPrompt: loader.getAppendSystemPrompt().join("\n\n"),
		skills: loader.getSkills().skills,
		contextFiles: loader.getAgentsFiles().agentsFiles,
		selectedTools: toolNames.filter((name) => access._toolRegistry.has(name)),
		hiddenTools: [...access._hiddenDeclarations],
		toolSnippets,
		toolGuidelines: Object.fromEntries(access._toolPromptGuidelines),
	});
}

/**
 * Apply a prompt and tool loadout for the next request. Sets the executable tools and
 * returns a system message patching the prompt sections the model currently has (replayed
 * from `messages`), or undefined when the prompt is unchanged. Tool changes are declared by
 * the agent loop before the request.
 *
 * A forced prompt does not affect the transcript: the structured sections are still diffed
 * and persisted, and the forced text is projected onto the request by
 * {@link session_installPromptProjection}.
 */
export function session_preparePromptAndToolLoadout(
	access: SessionPromptingAccess,
	options: NormalizedBuildSystemPromptOptions,
	messages: AgentMessage[] = access.agent.state.messages,
): SystemMessage | undefined {
	options.selectedTools = access._applyToolLoadout(options.selectedTools).map((tool) => tool.name);
	// The tool list and rules must match the declarations the request carries.
	options.hiddenTools = [...access._hiddenDeclarations];
	const sections = diffSystemPromptSections(
		getCurrentSystemMessage(messages)?.sections ?? {},
		buildSystemPromptSections(options),
	);
	return sections ? { role: "system", content: "", sections, timestamp: Date.now() } : undefined;
}

/**
 * Project the live loadout after `context` handlers. Hidden tools remain callable and persisted.
 * A forced prompt replaces all system text on the wire only, with the current tools at the head.
 */
export function session_installPromptProjection(access: SessionPromptingAccess): void {
	const previous = access.agent.transformContext;
	access.agent.transformContext = async (messages, signal) => {
		const transformed = previous ? await previous(messages, signal) : messages;
		const hidden = access._hiddenDeclarations;
		const forced = access._runSystemPromptOptions?.forceSystemPrompt;
		if (forced !== undefined) {
			const current = getCurrentSystemMessage(transformed);
			const tools = hidden.size ? current?.toolsAdded?.filter((tool) => !hidden.has(tool.name)) : current?.toolsAdded;
			const head: SystemMessage = { role: "system", content: forced, timestamp: current?.timestamp ?? Date.now() };
			if (tools?.length) head.toolsAdded = tools;
			const result: AgentMessage[] = [head];
			for (const message of transformed) if (message.role !== "system") result.push(message);
			return result;
		}
		if (!hidden.size) return transformed;
		return transformed.map((message) => {
			if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
			const { toolsAdded, toolsRemoved, ...rest } = message;
			const added = toolsAdded?.filter((tool) => !hidden.has(tool.name));
			const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name));
			return {
				...rest,
				...(added?.length ? { toolsAdded: added } : {}),
				...(removed?.length ? { toolsRemoved: removed } : {}),
			};
		});
	};
}

interface PreparedAgentRun {
	messages: AgentMessage[];
	failedResponse?: AssistantMessage;
}

/**
 * Execute a run and its retry/boundary continuations. The session counts as busy from here on
 * so messages sent while preparation runs are queued into this run.
 */
async function session_runAgent(
	access: SessionPromptingAccess,
	prepare: () => Promise<PreparedAgentRun>,
	onStarted?: () => void,
): Promise<void> {
	access._run.isAgentRunActive = true;
	access._run.agentRunAbortRequested = false;
	let prepared: PreparedAgentRun;
	try {
		prepared = await prepare();
	} catch (error) {
		access._run.isAgentRunActive = false;
		access._flushPendingBashMessages();
		access._flushPendingCustomMessages();
		access._resolveIdleWaitIfIdle();
		throw error;
	}
	// Flush messages held during startup before the run's first messages.
	access._flushPendingBashMessages();
	access._flushPendingCustomMessages();
	onStarted?.();

	access._run.failedResponse = prepared.failedResponse;
	access._recordSelection();
	// The run records the loadout in the transcript; restored tools that did not register by now
	// are dropped, so a tool that never registers does not stay pending.
	access._pendingToolNames.clear();
	try {
		await access.agent.prompt(prepared.messages);
		while (!access._run.agentRunAbortRequested) {
			if (await access._handlePostAgentRun()) {
				if (access._run.agentRunAbortRequested) break;
				await access.agent.continue();
				continue;
			}
			if (access._run.agentRunAbortRequested || !(await access._runBeforeSettleBoundary())) break;
			if (access._run.agentRunAbortRequested) break;
			await access.agent.continue();
		}
	} finally {
		if (access._run.agentRunAbortRequested) access._finishCancelledRetry();
		access._run.failedResponse = undefined;
		access._runSystemPromptOptions = undefined;
		access._flushPendingBashMessages();
		access._flushPendingCustomMessages();
		await access._emitAgentSettled();
	}
}

/**
 * Start a run from a user or custom message. The session counts as busy from here on, so
 * messages sent while before_agent_start handlers run are queued into this run instead of
 * starting another, and an abort requested meanwhile aborts the run as soon as it exists.
 * @param onStarted Called once the run's messages are prepared, before the first request.
 */
export async function session_startRun(
	access: SessionPromptingAccess,
	trigger: BeforeAgentStartTrigger,
	onStarted?: () => void,
): Promise<void> {
	await session_runAgent(
		access,
		async () => ({ messages: await access._prepareRun(trigger), failedResponse: undefined }),
		onStarted,
	);
}

/**
 * Prepare a run and return its starting messages: compact first when needed, emit
 * before_agent_start, apply the run's prompt options and tool loadout, and build the starting
 * message followed by pending nextTurn messages (consumed here) and handler messages, with a
 * system patch first when the prompt changed.
 */
export async function session_prepareRun(
	access: SessionPromptingAccess,
	trigger: BeforeAgentStartTrigger,
): Promise<AgentMessage[]> {
	// Check if we need to compact before sending (catches aborted responses).
	// The starting message is sent below, so do not call agent.continue() here.
	const lastAssistant = access._findLastAssistantMessage();
	if (lastAssistant) await access._checkCompaction(lastAssistant, false);

	const selectedToolsBefore = access._baseSystemPromptOptions.selectedTools;
	const result = await access._extensionRunner.emitBeforeAgentStart(trigger, access._baseSystemPromptOptions);
	// Handlers may edit event.systemPromptOptions.selectedTools or call setActiveTools(),
	// which updates the live loadout instead. An explicit edit wins; otherwise the live
	// loadout is authoritative, so a setActiveTools() call is not undone here.
	const handlerEditedTools =
		result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
		result.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);
	if (!handlerEditedTools) result.systemPromptOptions.selectedTools = access.getActiveToolNames();

	const messages: AgentMessage[] = [];
	if (trigger.messageType === "custom") {
		messages.push(trigger.message);
	} else {
		// Normalize images after before_agent_start so extension-driven model selection
		// determines the resize profile used for the request and history.
		const normalized = await access._normalizePromptImages(trigger.images);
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
	const updateMessage = access._preparePromptAndToolLoadout(result.systemPromptOptions);
	access._runSystemPromptOptions = result.systemPromptOptions;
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
			resizeOptions: access._limitsModel()?.inputLimits?.images?.resize,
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
interface ContinuationPlan {
	omitted: AssistantMessage[];
}

function sessionPlanContinuation(access: SessionPromptingAccess): ContinuationPlan | undefined {
	access._refreshFinalizedContext();
	const messages = access.agent.state.messages;
	const omitted: AssistantMessage[] = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		const converted = convertAgentMessageToLlm(message);
		if (!converted || converted.role === "system") continue;
		if (
			converted.role === "assistant" &&
			message.role === "assistant" &&
			(message.stopReason === "aborted" || message.stopReason === "error")
		) {
			omitted.push(message);
			continue;
		}
		if (converted.role === "assistant") return undefined;
		return omitted.length > 0 ? { omitted } : undefined;
	}
	return undefined;
}

function sessionLastVisibleRole(messages: AgentMessage[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const converted = convertAgentMessageToLlm(messages[index]);
		if (!converted || converted.role === "system") continue;
		return converted.role;
	}
	return undefined;
}

function sessionFindContinuationTrigger(access: SessionPromptingAccess): BeforeAgentStartTrigger | undefined {
	const messages = access.agent.state.messages;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "user") continue;
		const content = message.content;
		const images =
			typeof content === "string" ? [] : content.filter((block): block is ImageContent => block.type === "image");
		return {
			messageType: "user",
			prompt: contentText(content),
			images: images.length > 0 ? images : undefined,
		};
	}
	return undefined;
}

async function sessionPrepareContinuationOptions(
	access: SessionPromptingAccess,
): Promise<NormalizedBuildSystemPromptOptions> {
	const trigger = sessionFindContinuationTrigger(access);
	if (!trigger) {
		const options = normalizeBuildSystemPromptOptions(access._baseSystemPromptOptions, access._baseSystemPromptOptions);
		options.selectedTools = access.getActiveToolNames();
		return options;
	}
	const selectedToolsBefore = access._baseSystemPromptOptions.selectedTools;
	const result = await access._extensionRunner.emitBeforeAgentStart(trigger, access._baseSystemPromptOptions);
	const handlerEditedTools =
		result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
		result.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);
	if (!handlerEditedTools) result.systemPromptOptions.selectedTools = access.getActiveToolNames();
	return result.systemPromptOptions;
}

async function sessionPrepareContinuation(
	access: SessionPromptingAccess,
	plan: ContinuationPlan,
): Promise<PreparedAgentRun> {
	// Hide interrupted attempts before estimating context or compacting.
	for (const message of plan.omitted) access._omitRecoveryAttempt(message);
	access._refreshFinalizedContext();

	const interrupted = plan.omitted[0];
	if (interrupted) await access._checkCompaction(interrupted, false);
	access._refreshFinalizedContext();
	const remainingRole = sessionLastVisibleRole(access.agent.state.messages);
	if (!remainingRole || remainingRole === "assistant") throw new Error("Nothing to continue");

	const options = await sessionPrepareContinuationOptions(access);
	const updateMessage = access._preparePromptAndToolLoadout(options);
	access._runSystemPromptOptions = options;
	return {
		messages: updateMessage ? [updateMessage] : [],
		failedResponse: plan.omitted.find((message) => message.stopReason === "error"),
	};
}

export async function session_continueInterrupted(access: SessionPromptingAccess): Promise<boolean> {
	if (access._run.isEmittingAgentSettled) {
		access._run.deferredSettledActions.push(async () => {
			await access._continueInterrupted();
		});
		return true;
	}
	if (access._recovery.compactionAbortController !== undefined || access._recovery.branchSummaryAbortController !== undefined) {
		throw new Error("Cannot continue while compaction is in progress. Wait for compaction to finish and retry.");
	}
	if (access.isStreaming || access._run.promptPreflightCount > 0) {
		throw new Error("Agent is already processing. Wait for completion before continuing.");
	}

	const plan = sessionPlanContinuation(access);
	if (!plan) return false;
	access._run.promptPreflightCount++;
	try {
		await sessionValidateModelAuth(access);
	} finally {
		access._run.promptPreflightCount--;
	}
	if (access.isStreaming || access._run.promptPreflightCount > 0) {
		throw new Error("Agent is already processing. Wait for completion before continuing.");
	}
	await session_runAgent(access, () => sessionPrepareContinuation(access, plan));
	return true;
}

export async function sessionPrompt(access: SessionPromptingAccess, text: string, options?: PromptOptions): Promise<void> {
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
	if (trigger) await access._startRun(trigger, () => options?.preflightResult?.("started"));
}

/**
 * Run input hooks, expand templates, queue while streaming, and validate model and auth.
 * Returns the run trigger, or undefined when the prompt was handled or queued.
 */
async function sessionPreparePrompt(
	access: SessionPromptingAccess,
	text: string,
	options?: PromptOptions,
): Promise<BeforeAgentStartTrigger | undefined> {
	// Route the input according to the state at submission, even if a hook awaits.
	const { isStreaming } = access;
	const templates = options?.expandPromptTemplates === false ? undefined : access.promptTemplates;
	const preflightResult = options?.preflightResult;
	// Handle extension commands first (execute immediately, even during streaming)
	// Extension commands manage their own LLM interaction via pi.sendMessage()
	if (templates && text.startsWith("/") && (await access._tryExecuteExtensionCommand(text))) {
		preflightResult?.("handled");
		return undefined;
	}

	// Emit input event for extension interception (before skill/template expansion)
	const processedInput = await access._runInputHandlers(
		text,
		options?.images,
		options?.source ?? "interactive",
		isStreaming ? options?.streamingBehavior : undefined,
	);
	if (!processedInput) {
		preflightResult?.("handled");
		return undefined;
	}
	const { text: currentText, images: currentImages } = processedInput;

	// Expand skill commands (/skill:name args) and prompt templates (/template args)
	const expandedText = templates ? expandPromptTemplate(access._expandSkillCommand(currentText), templates) : currentText;

	if (isStreaming) {
		if (!options?.streamingBehavior) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		if (options.streamingBehavior === "followUp") {
			await access._queueFollowUp(expandedText, currentImages);
		} else {
			await access._queueSteer(expandedText, currentImages);
		}
		preflightResult?.("queued");
		return undefined;
	}

	await sessionValidateModelAuth(access);

	return { messageType: "user", prompt: expandedText, images: currentImages };
}

async function sessionValidateModelAuth(access: SessionPromptingAccess): Promise<void> {
	const model = access.model;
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
}

/**
 * Try to execute an extension command. Returns true if command was found and executed.
 */
export async function session_tryExecuteExtensionCommand(access: SessionPromptingAccess, text: string): Promise<boolean> {
	// Parse command name and args
	const spaceIndex = text.indexOf(" ");
	const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
	const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

	const runner = access._extensionRunner;
	const command = runner.getCommand(commandName);
	if (!command) return false;

	// Get command context from extension runner (includes session control methods)
	const ctx = runner.createCommandContext();

	try {
		await command.handler(args, ctx);
		return true;
	} catch (err) {
		runner.emitError({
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
export function session_expandSkillCommand(access: SessionPromptingAccess, text: string): string {
	if (!text.startsWith("/skill:")) return text;

	const spaceIndex = text.indexOf(" ");
	const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
	const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

	const skill = access.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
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

