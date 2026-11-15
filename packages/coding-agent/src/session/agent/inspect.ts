/**
 * Session tree / stats / export helpers for AgentSession.
 * Free functions take the single AgentSession instance (no second session class).
 */

import { contentText, type AssistantMessage, type Usage } from "pi-ai";
import {
	calculateContextTokens,
	collectEntriesForBranchSummary,
	estimateProjectedContextTokens,
	generateBranchSummary,
} from "../compaction/index.ts";
import type {
	ContextUsage,
	SessionBeforeTreeResult,
	TreePreparation,
} from "../../core/extensions/index.ts";
import { exportSessionToJsonl } from "../../persistence/session-export.ts";
import {
	type BranchSummaryEntry,
	getLatestCompactionEntry,
} from "../../persistence/session-manager.ts";
import { addUsageToTotals, createUsageTotals } from "../usage-totals.ts";
/** Host is the single AgentSession; typed loose so helpers can call private fields. */
type AgentSessionInspectHost = any;
import type { SessionStats } from "./types.ts";

export function sessionSetSessionName(session: AgentSessionInspectHost, name: string): void {

	session.sessionManager.appendSessionInfo(name);
	const event = { type: "session_info_changed", name: session.sessionManager.getSessionName() } as const;
	session._emit(event);
	void session._extensionRunner.emit(event);
}

export async function sessionNavigateTree(session: AgentSessionInspectHost, targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {

	if (session.isStreaming || session._run.promptPreflightCount > 0) {
		throw new Error("Wait for the current response to finish before navigating the session tree.");
	}
	if (session.isCompacting) {
		throw new Error(
			"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
		);
	}

	const oldLeafId = session.sessionManager.getLeafId();

	// No-op if already at target
	if (targetId === oldLeafId) {
		return { cancelled: false };
	}

	// Model required for summarization
	if (options.summarize && !session.model) {
		throw new Error("No model available for summarization");
	}

	const targetEntry = session.sessionManager.getEntry(targetId);
	if (!targetEntry) {
		throw new Error(`Entry ${targetId} not found`);
	}

	// Collect entries to summarize (from old leaf to common ancestor)
	const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
		session.sessionManager,
		oldLeafId,
		targetId,
	);

	// Prepare event data - mutable so extensions can override
	let customInstructions = options.customInstructions;
	let replaceInstructions = options.replaceInstructions;
	let label = options.label;

	const preparation: TreePreparation = {
		targetId,
		oldLeafId,
		commonAncestorId,
		entriesToSummarize,
		userWantsSummary: options.summarize ?? false,
		customInstructions,
		replaceInstructions,
		label,
	};

	// Set up abort controller for summarization
	const abortController = new AbortController();
	session._recovery.branchSummaryAbortController = abortController;

	try {
		let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
		let fromExtension = false;

		// Emit session_before_tree event
		if (session._extensionRunner.hasHandlers("session_before_tree")) {
			const result = (await session._extensionRunner.emit({
				type: "session_before_tree",
				preparation,
				signal: abortController.signal,
			})) as SessionBeforeTreeResult | undefined;

			if (result?.cancel) {
				return { cancelled: true };
			}

			if (result?.summary && options.summarize) {
				extensionSummary = result.summary;
				fromExtension = true;
			}

			// Allow extensions to override instructions and label
			if (result?.customInstructions !== undefined) {
				customInstructions = result.customInstructions;
			}
			if (result?.replaceInstructions !== undefined) {
				replaceInstructions = result.replaceInstructions;
			}
			if (result?.label !== undefined) {
				label = result.label;
			}
		}

		// Run default summarizer if needed
		let summaryText: string | undefined;
		let summaryDetails: unknown;
		let summaryUsage: Usage | undefined;
		if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
			const signal = abortController.signal;
			const branchSummarySettings = session.settingsManager.getBranchSummarySettings();
			const result = await generateBranchSummary(entriesToSummarize, {
				...(await session._getSummarizationRequestAuth(session.model!, signal)),
				signal,
				customInstructions,
				replaceInstructions,
				reserveTokens: branchSummarySettings.reserveTokens,
				streamFn: session.agent.streamFunction,
				retry: session.settingsManager.getRetrySettings(),
				callbacks: session._summarizationRetryCallbacks({ source: "branchSummary" }),
			});
			if (result.aborted) {
				return { cancelled: true, aborted: true };
			}
			if (result.error) {
				throw new Error(result.error);
			}
			summaryText = result.summary;
			summaryUsage = result.usage;
			summaryDetails = {
				readFiles: result.readFiles || [],
				modifiedFiles: result.modifiedFiles || [],
			};
		} else if (extensionSummary) {
			summaryText = extensionSummary.summary;
			summaryDetails = extensionSummary.details;
			summaryUsage = extensionSummary.usage;
		}

		// Determine the new leaf position based on target type
		let newLeafId: string | null;
		let editorText: string | undefined;

		if (targetEntry.type === "message" && targetEntry.message.role === "user") {
			// User message: leaf = parent (null if root), text goes to editor
			newLeafId = targetEntry.parentId;
			editorText = contentText(targetEntry.message.content, "");
		} else if (targetEntry.type === "custom_message") {
			// Custom message: leaf = parent (null if root), text goes to editor
			newLeafId = targetEntry.parentId;
			editorText = contentText(targetEntry.content, "");
		} else {
			// Non-user message: leaf = selected node
			newLeafId = targetId;
		}

		// Switch leaf (with or without summary)
		// Summary is attached at the navigation target position (newLeafId), not the old branch
		let summaryEntry: BranchSummaryEntry | undefined;
		if (summaryText) {
			// Create summary at target position (can be null for root)
			const summaryId = session.sessionManager.branchWithSummary(
				newLeafId,
				summaryText,
				summaryDetails,
				fromExtension,
				summaryUsage,
			);
			summaryEntry = session.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

			// Attach label to the summary entry
			if (label) {
				session.sessionManager.appendLabelChange(summaryId, label);
			}
		} else if (newLeafId === null) {
			// No summary, navigating to root - reset leaf
			session.sessionManager.resetLeaf();
		} else {
			// No summary, navigating to non-root
			session.sessionManager.branch(newLeafId);
		}

		// Attach label to target entry when not summarizing (no summary entry to label)
		if (label && !summaryText) {
			session.sessionManager.appendLabelChange(targetId, label);
		}

		// Update finalized context from the canonical session projection.
		session._refreshFinalizedContext();
		session._restoreToolsFromTranscript();

		// The selected context is installed; session_tree handlers may now prompt or navigate again.
		session._recovery.branchSummaryAbortController = undefined;
		await session._extensionRunner.emit({
			type: "session_tree",
			newLeafId: session.sessionManager.getLeafId(),
			oldLeafId,
			summaryEntry,
			fromExtension: summaryText ? fromExtension : undefined,
		});

		// Emit to custom tools

		return { editorText, cancelled: false, summaryEntry };
	} finally {
		// A navigation started from session_tree owns the controller now; do not clear it.
		if (session._recovery.branchSummaryAbortController === abortController) {
			session._recovery.branchSummaryAbortController = undefined;
		}
		session._resolveIdleWaitIfIdle();
	}
}

export function sessionGetUserMessagesForForking(session: AgentSessionInspectHost): Array<{ entryId: string; text: string }> {

	// Cold stubs have empty content; materialize so pre-compaction users stay forkable.
	session.sessionManager.hydrateAll("forkUserList");
	const entries = session.sessionManager.getEntries();
	const result: Array<{ entryId: string; text: string }> = [];

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		if (entry.message.role !== "user") continue;

		const text = contentText(entry.message.content, "");
		if (text) {
			result.push({ entryId: entry.id, text });
		}
	}

	return result;
}

export function sessionGetSessionStats(session: AgentSessionInspectHost): SessionStats {

	let userMessages = 0;
	let assistantMessages = 0;
	let toolResults = 0;
	let totalMessages = 0;
	let toolCalls = 0;
	const usageTotals = createUsageTotals();

	for (const entry of session.sessionManager.getEntries()) {
		if (entry.type === "usage") {
			addUsageToTotals(usageTotals, entry.usage);
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			addUsageToTotals(usageTotals, entry.usage);
		}
		if (entry.type !== "message") continue;
		totalMessages++;
		const message = entry.message;
		if (message.role === "user") {
			userMessages++;
		} else if (message.role === "toolResult") {
			toolResults++;
			if (message.usage) {
				addUsageToTotals(usageTotals, message.usage);
			}
		} else if (message.role === "assistant") {
			assistantMessages++;
			const assistantMsg = message as AssistantMessage;
			if (Array.isArray(assistantMsg.content)) {
				toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
			}
			addUsageToTotals(usageTotals, assistantMsg.usage);
		}
	}

	return {
		sessionFile: session.sessionFile,
		sessionId: session.sessionId,
		userMessages,
		assistantMessages,
		toolCalls,
		toolResults,
		totalMessages,
		tokens: {
			input: usageTotals.input,
			output: usageTotals.output,
			cacheRead: usageTotals.cacheRead,
			cacheWrite: usageTotals.cacheWrite,
			total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
		},
		cost: usageTotals.cost,
		contextUsage: session.getContextUsage(),
	};
}

export function sessionGetContextUsage(session: AgentSessionInspectHost): ContextUsage | undefined {

	const model = session._limitsModel();
	if (!model) return undefined;

	const contextWindow = model.contextWindow ?? 0;
	if (contextWindow <= 0) return undefined;

	// After compaction, the last assistant usage reflects pre-compaction context size.
	// We can only trust usage from an assistant that responded after the latest compaction.
	// If no such assistant exists, context token count is unknown until the next LLM response.
	const projection = session.sessionManager.buildSessionProjection();
	const branch = session.sessionManager.getBranch();
	const latestCompaction = getLatestCompactionEntry(branch);

	if (latestCompaction) {
		const projectedAssistants = new Set(
			projection.entries.flatMap((entry: any) =>
				entry.messages.some(
					(message: any) =>
						message.role === "assistant" &&
						message.stopReason !== "aborted" &&
						message.stopReason !== "error" &&
						calculateContextTokens(message.usage) > 0,
				)
					? [entry.sourceEntry.id]
					: [],
			),
		);
		const compactionIndex = branch.findIndex((entry: any) => entry.id === latestCompaction.id);
		const hasPostCompactionUsage = branch
			.slice(compactionIndex + 1)
			.some((entry: any) => projectedAssistants.has(entry.id));
		if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null };
	}

	const estimate = estimateProjectedContextTokens(projection, branch);
	const percent = (estimate.tokens / contextWindow) * 100;

	return {
		tokens: estimate.tokens,
		contextWindow,
		percent,
	};
}

export function sessionExportToJsonl(session: AgentSessionInspectHost, outputPath?: string): string {

	return exportSessionToJsonl(session.sessionManager, outputPath);
}

export function sessionGetLastAssistantText(session: AgentSessionInspectHost): string | undefined {

	const lastAssistant = session.messages
		.slice()
		.reverse()
		.find((m: any) => {
			if (m.role !== "assistant") return false;
			const msg = m as AssistantMessage;
			// Skip aborted messages with no content
			if (msg.stopReason === "aborted" && msg.content.length === 0) return false;
			return true;
		});

	if (!lastAssistant) return undefined;

	let text = "";
	for (const content of (lastAssistant as AssistantMessage).content) {
		if (content.type === "text") {
			text += content.text;
		}
	}

	return text.trim() || undefined;
}

