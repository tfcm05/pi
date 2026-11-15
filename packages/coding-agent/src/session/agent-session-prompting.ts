/**
 * Prompting / system-prompt loadout helpers for AgentSession.
 * Single AgentSession authority; no second session.
 */

import { readFileSync } from "node:fs";
import type { PrepareNextTurnContext } from "pi-agent-core";
import type { AgentMessage } from "pi-agent-core";
import { getCurrentSystemMessage, type ImageContent, type SystemMessage } from "pi-ai";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { processImage } from "../utils/image-process.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "../models/auth-guidance.ts";
import type { InputSource } from "../core/extensions/index.ts";
import type { BeforeAgentStartTrigger } from "../core/extensions/runner.ts";
import { expandPromptTemplate } from "../resources/prompt-templates.ts";
import {
	buildSystemPromptSections,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
} from "../resources/system-prompt.ts";
import type { PromptOptions } from "./agent-session-types.ts";

import type { AgentSessionPromptingHost } from "./agent-session-host.ts";


export function session_installAgentNextTurnRefresh(session: AgentSessionPromptingHost): void {
	const previousPrepareNextTurnWithContext =
		session.agent.prepareNextTurnWithContext ??
		(session.agent.prepareNextTurn
			? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await session.agent.prepareNextTurn?.(signal)
			: undefined);
	session.agent.prepareNextTurnWithContext = async (turn: any, signal: any) => {
		const context = await session._compactBeforeNextAssistantResponse(turn.context);
		const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
		const nextContext = previousSnapshot?.context ?? context;
		const runOptions = session._runSystemPromptOptions ?? session._baseSystemPromptOptions;
		const options = normalizeBuildSystemPromptOptions({
			...runOptions,
			selectedTools: session.getActiveToolNames(),
			toolSnippets: { ...session._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
			toolGuidelines: { ...session._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
		});
		const updateMessage = session._preparePromptAndToolLoadout(options, nextContext.messages);
		// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
		session._runSystemPromptOptions = options;

		return {
			...previousSnapshot,
			context: {
				...nextContext,
				tools: session.agent.state.tools.slice(),
			},
			messages: updateMessage
				? [...(previousSnapshot?.messages ?? []), updateMessage]
				: previousSnapshot?.messages,
			model: session.agent.state.model,
			thinkingLevel: session.agent.state.thinkingLevel,
		};
	};
}

export function session_rebuildSystemPrompt(
	session: AgentSessionPromptingHost,
	toolNames: string[]
): void {
	const validToolNames = toolNames.filter((name) => session._toolRegistry.has(name));
	const toolSnippets: Record<string, string> = {};
	for (const name of session._toolRegistry.keys()) {
		const snippet = session._toolPromptSnippets.get(name);
		// Tools without a snippet are not listed.
		if (snippet) toolSnippets[name] = snippet;
	}

	const loaderSystemPrompt = session._resourceLoader.getSystemPrompt();
	const loaderAppendSystemPrompt = session._resourceLoader.getAppendSystemPrompt();
	const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";
	const loadedSkills = session._resourceLoader.getSkills().skills;
	const loadedContextFiles = session._resourceLoader.getAgentsFiles().agentsFiles;

	session._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
		cwd: session._cwd,
		skills: loadedSkills,
		contextFiles: loadedContextFiles,
		customPrompt: loaderSystemPrompt,
		appendSystemPrompt,
		selectedTools: validToolNames,
		hiddenTools: [...session._hiddenDeclarations],
		toolSnippets,
		toolGuidelines: Object.fromEntries(session._toolPromptGuidelines),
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
 * {@link _installAgentForcedPromptProjection}.
 */
export function session_preparePromptAndToolLoadout(
	session: AgentSessionPromptingHost,
	options: NormalizedBuildSystemPromptOptions,
	messages: AgentMessage[] = session.agent.state.messages,
): SystemMessage | undefined {
	options.selectedTools = session._applyToolLoadout(options.selectedTools).map((tool: any) => tool.name);
	// The tool list and rules must match the declarations the request carries.
	options.hiddenTools = [...session._hiddenDeclarations];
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
export function session_installHiddenDeclarationsProjection(session: AgentSessionPromptingHost): void {
	const previousTransformContext = session.agent.transformContext;
	session.agent.transformContext = async (messages: any, signal: any) => {
		const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
		const hidden = session._hiddenDeclarations;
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
export function session_installAgentForcedPromptProjection(session: AgentSessionPromptingHost): void {
	const previousTransformContext = session.agent.transformContext;
	session.agent.transformContext = async (messages: any, signal: any) => {
		const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
		const forced = session._runSystemPromptOptions?.forceSystemPrompt;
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
	session: AgentSessionPromptingHost,
	trigger: BeforeAgentStartTrigger, onStarted?: () => void
): Promise<void> {
	session._run.isAgentRunActive = true;
	session._run.agentRunAbortRequested = false;
	let messages: AgentMessage[];
	try {
		messages = await session._prepareRun(trigger);
	} catch (error) {
		session._run.isAgentRunActive = false;
		session._flushPendingBashMessages();
		session._flushPendingCustomMessages();
		session._resolveIdleWaitIfIdle();
		throw error;
	}
	// Messages held while the run was starting go before its starting messages, as they would
	// have while idle. No run exists yet, so they cannot split a tool call from its result.
	session._flushPendingBashMessages();
	session._flushPendingCustomMessages();
	onStarted?.();

	// Compaction before the prompt may have scheduled a retry; the new prompt replaces it.
	session._run.failedResponse = undefined;
	session._recordSelection();
	// The run records the loadout in the transcript; restored tools that did not register by now
	// are dropped, so a tool that never registers does not stay pending.
	session._pendingToolNames.clear();
	try {
		await session.agent.prompt(messages);
		while (!session._run.agentRunAbortRequested) {
			if (await session._handlePostAgentRun()) {
				if (session._run.agentRunAbortRequested) break;
				await session.agent.continue();
				continue;
			}
			if (session._run.agentRunAbortRequested || !(await session._runBeforeSettleBoundary())) break;
			if (session._run.agentRunAbortRequested) break;
			await session.agent.continue();
		}
	} finally {
		if (session._run.agentRunAbortRequested) session._finishCancelledRetry();
		session._run.failedResponse = undefined;
		session._runSystemPromptOptions = undefined;
		session._flushPendingBashMessages();
		session._flushPendingCustomMessages();
		await session._emitAgentSettled();
	}
}

/**
 * Prepare a run and return its starting messages: compact first when needed, emit
 * before_agent_start, apply the run's prompt options and tool loadout, and build the starting
 * message followed by pending nextTurn messages (consumed here) and handler messages, with a
 * system patch first when the prompt changed.
 */
export async function session_prepareRun(
	session: AgentSessionPromptingHost,
	trigger: BeforeAgentStartTrigger
): Promise<AgentMessage[]> {
	// Check if we need to compact before sending (catches aborted responses).
	// The starting message is sent below, so do not call agent.continue() here.
	const lastAssistant = session._findLastAssistantMessage();
	if (lastAssistant) {
		await session._checkCompaction(lastAssistant, false);
	}

	const selectedToolsBefore = session._baseSystemPromptOptions.selectedTools;
	const result = await session._extensionRunner.emitBeforeAgentStart(trigger, session._baseSystemPromptOptions);
	// Handlers may edit event.systemPromptOptions.selectedTools or call setActiveTools(),
	// which updates the live loadout instead. An explicit edit wins; otherwise the live
	// loadout is authoritative, so a setActiveTools() call is not undone here.
	const handlerEditedTools =
		result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
		result.systemPromptOptions.selectedTools.some((name: any, index: any) => name !== selectedToolsBefore[index]);
	if (!handlerEditedTools) result.systemPromptOptions.selectedTools = session.getActiveToolNames();

	const messages: AgentMessage[] = [];
	if (trigger.messageType === "custom") {
		messages.push(trigger.message);
	} else {
		// Normalize images after before_agent_start so extension-driven model selection
		// determines the resize profile used for the request and history.
		const normalized = await session._normalizePromptImages(trigger.images);
		const text =
			normalized.hints.length > 0 ? `${trigger.prompt}\n\n${normalized.hints.join("\n")}` : trigger.prompt;
		messages.push({
			role: "user",
			content: [{ type: "text", text }, ...normalized.images],
			timestamp: Date.now(),
		});
	}
	// Inject any pending "nextTurn" messages as context alongside the starting message
	messages.push(...session._queue.pendingNextTurnMessages);
	session._queue.pendingNextTurnMessages = [];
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
	const updateMessage = session._preparePromptAndToolLoadout(result.systemPromptOptions);
	session._runSystemPromptOptions = result.systemPromptOptions;
	if (updateMessage) messages.unshift(updateMessage);
	return messages;
}

export async function session_runInputHandlers(
	session: AgentSessionPromptingHost,
	text: string,
	images: ImageContent[] | undefined,
	source: InputSource,
	streamingBehavior?: "steer" | "followUp",
): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
	if (!session._extensionRunner.hasHandlers("input")) {
		return { text, images };
	}

	const inputResult = await session._extensionRunner.emitInput(text, images, source, streamingBehavior);
	if (inputResult.action === "handled") {
		return undefined;
	}
	if (inputResult.action === "transform") {
		return { text: inputResult.text, images: inputResult.images ?? images };
	}
	return { text, images };
}

export async function session_normalizePromptImages(
	session: AgentSessionPromptingHost,
	images: ImageContent[] | undefined,
): Promise<{ images: ImageContent[]; hints: string[] }> {
	if (!images) return { images: [], hints: [] };

	const normalizedImages: ImageContent[] = [];
	const hints: string[] = [];
	for (const image of images) {
		const processed = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
			autoResizeImages: session.settingsManager.getImageAutoResize(),
			resizeOptions: session._limitsModel()?.inputLimits?.images?.resize,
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
	session: AgentSessionPromptingHost,
	text: string, options?: PromptOptions
): Promise<void> {
	if (session._run.isEmittingAgentSettled) {
		session._run.deferredSettledActions.push(async () => await session.prompt(text, options));
		return;
	}
	const expandPromptTemplates = options?.expandPromptTemplates ?? true;
	const preflightResult = options?.preflightResult;
	// Handle extension commands first (execute immediately, even during streaming)
	// Extension commands manage their own LLM interaction via pi.sendMessage()
	if (expandPromptTemplates && text.startsWith("/")) {
		const handled = await session._tryExecuteExtensionCommand(text);
		if (handled) {
			// Extension command executed, no prompt to send
			preflightResult?.("handled");
			return;
		}
	}

	if (session._recovery.compactionAbortController !== undefined) {
		throw new Error(
			"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
		);
	}

	// Emit input event for extension interception (before skill/template expansion)
	const processedInput = await session._runInputHandlers(
		text,
		options?.images,
		options?.source ?? "interactive",
		session.isStreaming ? options?.streamingBehavior : undefined,
	);
	if (!processedInput) {
		preflightResult?.("handled");
		return;
	}
	const { text: currentText, images: currentImages } = processedInput;

	// Expand skill commands (/skill:name args) and prompt templates (/template args)
	let expandedText = currentText;
	if (expandPromptTemplates) {
		expandedText = session._expandSkillCommand(expandedText);
		expandedText = expandPromptTemplate(expandedText, [...session.promptTemplates]);
	}

	// If streaming, queue via steer() or followUp() based on option
	if (session.isStreaming) {
		if (!options?.streamingBehavior) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		if (options.streamingBehavior === "followUp") {
			await session._queueFollowUp(expandedText, currentImages);
		} else {
			await session._queueSteer(expandedText, currentImages);
		}
		preflightResult?.("queued");
		return;
	}

	// Validate model
	if (!session.model) {
		throw new Error(formatNoModelSelectedMessage());
	}

	const hasConfiguredAuth =
		session._modelRuntime.hasConfiguredAuth(session.model.provider) ||
		(await session._modelRuntime.checkAuth(session.model.provider)) !== undefined;
	if (!hasConfiguredAuth) {
		const isOAuth = session._modelRuntime.isUsingOAuth(session.model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${session.model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${session.model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(session.model.provider));
	}

	await session._startRun({ messageType: "user", prompt: expandedText, images: currentImages }, () =>
		preflightResult?.("started"),
	);
}

/**
 * Try to execute an extension command. Returns true if command was found and executed.
 */
export async function session_tryExecuteExtensionCommand(
	session: AgentSessionPromptingHost,
	text: string
): Promise<boolean> {
	// Parse command name and args
	const spaceIndex = text.indexOf(" ");
	const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
	const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

	const command = session._extensionRunner.getCommand(commandName);
	if (!command) return false;

	// Get command context from extension runner (includes session control methods)
	const ctx = session._extensionRunner.createCommandContext();

	try {
		await command.handler(args, ctx);
		return true;
	} catch (err) {
		// Emit error via extension runner
		session._extensionRunner.emitError({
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
	session: AgentSessionPromptingHost,
	text: string
): string {
	if (!text.startsWith("/skill:")) return text;

	const spaceIndex = text.indexOf(" ");
	const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
	const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

	const skill = session.resourceLoader.getSkills().skills.find((s: any) => s.name === skillName);
	if (!skill) return text; // Unknown skill, pass through

	try {
		const content = readFileSync(skill.filePath, "utf-8");
		const body = stripFrontmatter(content).trim();
		const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
		return args ? `${skillBlock}\n\n${args}` : skillBlock;
	} catch (err) {
		// Emit error like extension commands do
		session._extensionRunner.emitError({
			extensionPath: skill.filePath,
			event: "skill_expansion",
			error: err instanceof Error ? err.message : String(err),
		});
		return text; // Return original on error
	}
}

