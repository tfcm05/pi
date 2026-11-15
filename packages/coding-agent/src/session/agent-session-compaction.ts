/**
 * Compaction helpers for AgentSession (single authority; no second session).
 */

import {
	isContextOverflow,
	isRecoverableLength,
	type AssistantMessage,
	type Model,
	type Usage,
} from "pi-ai";
import {
	type CompactionPreparation,
	type CompactionResult,
	calculateContextTokens,
	estimateContextTokens,
	estimateProjectedContextTokens,
	pickCompactionFields,
	prepareCompaction,
	runDefaultSessionCompaction,
	shouldCompact,
} from "./compaction/index.ts";
import type { Agent } from "pi-agent-core";
import type {
	ExtensionRunner,
	SessionBeforeCompactResult,
	SessionCompactFailedEvent,
} from "../core/extensions/index.ts";
import type { SessionManager } from "../persistence/session-manager.ts";
import type { SettingsManager } from "../settings/settings-manager.ts";
import type { AgentSessionEvent } from "./agent-session-types.ts";
import type { AgentSessionRecoveryState, AgentSessionRunState } from "./agent-session-state.ts";
import type { RetryCallbacks } from "pi-ai";
import {
	type CompactionEntry,
	type ContextEditEntry,
	getLatestCompactionEntry,
} from "../persistence/session-manager.ts";
import { formatNoModelSelectedMessage } from "../models/auth-guidance.ts";
import { estimateMessagesTokens } from "./agent-session-types.ts";

export type SessionCompactionAccess = {
	_recovery: AgentSessionRecoveryState;
	_run: AgentSessionRunState;
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	getModel: () => Model<any> | undefined;
	_extensionRunner: ExtensionRunner;
	emit: (event: AgentSessionEvent) => void;
	getSummarizationRequestAuth: (model: Model<any>, signal?: AbortSignal) => Promise<any>;
	summarizationRetryCallbacks: (
		ctx:
			| { source: "branchSummary" }
			| { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	) => RetryCallbacks;
	refreshFinalizedContext: () => void;
	resolveIdleWaitIfIdle: () => void;
	emitSessionCompactFailed: (event: Omit<SessionCompactFailedEvent, "type">) => Promise<void>;
	omitRecoveryAttempt: (message: AssistantMessage) => void;
	modelForMessage: (message: AssistantMessage) => Model<any> | undefined;
	abort: () => Promise<unknown>;
};

export async function session_runDefaultCompaction(access: SessionCompactionAccess, preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",): Promise<CompactionResult> {

	// Resolve the request only when Pi summarizes itself: routing may call models or fail.
	const request = await access.getSummarizationRequestAuth(model, signal);
	return runDefaultSessionCompaction({
		preparation,
		request,
		customInstructions,
		signal,
		streamFunction: access.agent.streamFunction,
		retrySettings: access.settingsManager.getRetrySettings(),
		retryCallbacks: access.summarizationRetryCallbacks({ source: "compaction", reason }),
	});
}

export function session_clearManualCompactionState(
	access: Pick<SessionCompactionAccess, "_recovery" | "resolveIdleWaitIfIdle">,
): void {
	access._recovery.compactionAbortController = undefined;
	access.resolveIdleWaitIfIdle();
}

export async function sessionCompact(access: SessionCompactionAccess, customInstructions?: string): Promise<CompactionResult> {
	await access.abort();
	access._recovery.compactionAbortController = new AbortController();
	access.emit({ type: "compaction_start", reason: "manual" });
	let fromExtension = false;
	let cancelledByExtension = false;

	try {
		const model = access.getModel();
		if (!model) {
			throw new Error(formatNoModelSelectedMessage());
		}

		const settings = access.settingsManager.getCompactionSettings(model);
		const pathEntries = access.sessionManager.getBranch();

		const preparation = prepareCompaction(pathEntries, settings);
		if (!preparation) {
			// Check why we can't compact
			const lastEntry = pathEntries[pathEntries.length - 1];
			if (lastEntry?.type === "compaction") {
				throw new Error("Already compacted");
			}
			throw new Error("Nothing to compact (session too small)");
		}

		let extensionCompaction: CompactionResult | undefined;

		if (access._extensionRunner.hasHandlers("session_before_compact")) {
			const result = (await access._extensionRunner.emit({
				type: "session_before_compact",
				preparation,
				branchEntries: pathEntries,
				customInstructions,
				reason: "manual",
				willRetry: false,
				signal: access._recovery.compactionAbortController.signal,
			})) as SessionBeforeCompactResult | undefined;

			if (result?.cancel) {
				cancelledByExtension = true;
				throw new Error("Compaction cancelled");
			}

			if (result?.compaction) {
				extensionCompaction = result.compaction;
				fromExtension = true;
			}
		}

		let summary: string;
		let firstKeptEntryId: string;
		let tokensBefore: number;
		let usage: Usage | undefined;
		let details: unknown;

		if (extensionCompaction) {
			({ summary, firstKeptEntryId, tokensBefore, usage, details } = pickCompactionFields(extensionCompaction));
		} else {
			// Shared default summary generator, also used by automatic compaction.
			const result = await session_runDefaultCompaction(access,
				preparation,
				model,
				customInstructions,
				access._recovery.compactionAbortController.signal,
				"manual",
			);
			({ summary, firstKeptEntryId, tokensBefore, usage, details } = pickCompactionFields(result));
		}

		if (access._recovery.compactionAbortController.signal.aborted) {
			throw new Error("Compaction cancelled");
		}

		access.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
		const newEntries = access.sessionManager.getEntries();
		access.refreshFinalizedContext();
		const estimatedTokensAfter = estimateMessagesTokens(access.sessionManager.buildSessionProjection().messages);

		// Get the saved compaction entry for the extension event
		const savedCompactionEntry = newEntries.find((e: any) => e.type === "compaction" && e.summary === summary) as
			| CompactionEntry
			| undefined;

		if (access._extensionRunner && savedCompactionEntry) {
			await access._extensionRunner.emit({
				type: "session_compact",
				compactionEntry: savedCompactionEntry,
				fromExtension,
				reason: "manual",
				willRetry: false,
			});
		}

		const compactionResult: CompactionResult = {
			summary,
			firstKeptEntryId,
			tokensBefore,
			estimatedTokensAfter,
			usage,
			details,
		};
		// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
		session_clearManualCompactionState(access);
		access.emit({
			type: "compaction_end",
			reason: "manual",
			result: compactionResult,
			aborted: false,
			willRetry: false,
		});
		return compactionResult;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const aborted = access._recovery.compactionAbortController.signal.aborted || cancelledByExtension;
		const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
		session_clearManualCompactionState(access);
		access.emit({
			type: "compaction_end",
			reason: "manual",
			result: undefined,
			aborted,
			willRetry: false,
			errorMessage,
		});
		await access.emitSessionCompactFailed({
			reason: "manual",
			errorMessage,
			aborted,
			willRetry: false,
			fromExtension,
		});
		throw error;
	} finally {
		session_clearManualCompactionState(access);
	}
}

export function sessionAbortCompaction(recovery: AgentSessionRecoveryState): void {
	recovery.compactionAbortController?.abort();
	recovery.autoCompactionAbortController?.abort();
}

export function sessionAbortBranchSummary(recovery: AgentSessionRecoveryState): void {
	recovery.branchSummaryAbortController?.abort();
}

export async function session_checkCompaction(access: SessionCompactionAccess, assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {

	const settings = access.settingsManager.getCompactionSettings(access.getModel());
	if (!settings.enabled) return false;

	// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
	if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

	// Skip overflow check if the message came from a different model.
	// This handles the case where user switched from a smaller-context model (e.g. opus)
	// to a larger-context model (e.g. codex) - the overflow error from the old model
	// shouldn't trigger compaction for the new model. Under a virtual selection, the
	// physical model that produced the message supplies the limits.
	const messageModel = access.modelForMessage(assistantMessage);
	const sameModel = messageModel !== undefined;
	const contextWindow = (messageModel ?? access.getModel())?.contextWindow ?? 0;

	// Skip compaction checks if this assistant message is older than the latest
	// compaction boundary. This prevents a stale pre-compaction usage/error
	// from retriggering compaction on the first prompt after compaction.
	const compactionEntry = getLatestCompactionEntry(access.sessionManager.getBranch());
	const assistantIsFromBeforeCompaction =
		compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
	if (assistantIsFromBeforeCompaction) {
		return false;
	}

	// Automatic cases 1 and 2: context overflow.
	// A length stop is recoverable when output ended below the model's original desired limit,
	// independent of the configured context size or any context-clamped provider request limit.
	const currentProjection = access.sessionManager.buildSessionProjection();
	const assistantEntryId = access.sessionManager.getEntryIdByMessage(assistantMessage);
	const assistantIsProjected =
		assistantEntryId === undefined ||
		currentProjection.entries.some(
			(entry: any) =>
				entry.sourceEntry.id === assistantEntryId &&
				entry.messages.some((message: any) => message.role === "assistant"),
		);
	const branch = access.sessionManager.getBranch();
	const assistantIndex = assistantEntryId ? branch.findIndex((entry: any) => entry.id === assistantEntryId) : -1;
	const entriesAfterAssistant = assistantIndex >= 0 ? branch.slice(assistantIndex + 1) : [];
	const hasPostAssistantContextEdit = entriesAfterAssistant.some((entry: any) => entry.type === "context_edit");
	const latestAssistantEdit = entriesAfterAssistant
		.filter(
			(entry: any): entry is ContextEditEntry => entry.type === "context_edit" && entry.targetId === assistantEntryId,
		)
		.at(-1);
	const assistantRetainedForExplicitRecovery =
		assistantEntryId === undefined ||
		(!entriesAfterAssistant.some((entry: any) => entry.type === "compaction") &&
			latestAssistantEdit?.replacement !== null);
	const assistantUsageMatchesProjection = assistantIsProjected && !hasPostAssistantContextEdit;
	const explicitOverflow = assistantMessage.stopReason === "error" && isContextOverflow(assistantMessage);
	const contextOverflow =
		sameModel &&
		((explicitOverflow && assistantRetainedForExplicitRecovery) ||
			(assistantUsageMatchesProjection && isContextOverflow(assistantMessage, contextWindow)));
	const recoverableLength =
		sameModel && assistantIsProjected && isRecoverableLength(assistantMessage, messageModel.maxTokens);
	if (contextOverflow || recoverableLength) {
		const willRetry = assistantMessage.stopReason !== "stop";

		// Case 2: the response completed successfully. Compact, but do not retry because
		// agent.continue() cannot continue from a completed assistant response.
		if (!willRetry) {
			return await session_runAutoCompaction(access, "overflow", false);
		}

		if (access._run.overflowRecoveryAttempted) {
			const errorMessage = contextOverflow
				? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
				: "Truncated response recovery failed after one compact-and-retry attempt.";
			access.emit({
				type: "compaction_end",
				reason: "overflow",
				result: undefined,
				aborted: false,
				willRetry: false,
				errorMessage,
			});
			await access.emitSessionCompactFailed({
				reason: "overflow",
				errorMessage,
				aborted: false,
				willRetry: false,
				fromExtension: false,
			});
			return false;
		}

		// Persistently omit the selected final attempt before post-run recovery compaction.
		access._run.overflowRecoveryAttempted = true;
		access.omitRecoveryAttempt(assistantMessage);
		const retry = await session_runAutoCompaction(access, "overflow", willRetry);
		if (retry) access._run.failedResponse = assistantMessage;
		return retry;
	}

	// Case 3: threshold compaction without retry.
	// For error messages or all-zero usage messages, estimate from the last valid response.
	// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
	// responses can still compact and do not reset context accounting.
	let contextTokens: number;
	const projection = currentProjection;
	const hasContextEdits = projection.entries.some((entry: any) => entry.sourceEntry.type === "context_edit");
	const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
	if (hasContextEdits) {
		contextTokens = estimateProjectedContextTokens(projection, branch).tokens;
	} else if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
		const messages = access.agent.state.messages;
		const estimate = estimateContextTokens(messages);
		// Without provider usage, estimate.tokens is the pure message-size estimate.
		// Only usage-backed estimates need the stale pre-compaction check.
		if (estimate.lastUsageIndex !== null) {
			// Verify the usage source is post-compaction. Kept pre-compaction messages
			// have stale usage reflecting the old (larger) context and would falsely
			// trigger compaction right after one just finished.
			const usageMsg = messages[estimate.lastUsageIndex];
			if (
				compactionEntry &&
				usageMsg.role === "assistant" &&
				(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
			) {
				return false;
			}
		}
		contextTokens = estimate.tokens;
	} else {
		contextTokens = directContextTokens;
	}
	if (shouldCompact(contextTokens, contextWindow, settings)) {
		return await session_runAutoCompaction(access, "threshold", false);
	}
	return false;
}

export async function session_runAutoCompaction(access: SessionCompactionAccess, reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {

	const model = access.getModel();
	const settings = access.settingsManager.getCompactionSettings(model);
	let abortController: AbortController | undefined;
	let started = false;
	let fromExtension = false;
	let cancelledByExtension = false;

	try {
		if (!model) {
			return false;
		}

		const pathEntries = access.sessionManager.getBranch();
		const preparation = prepareCompaction(pathEntries, settings);
		if (!preparation) {
			return false;
		}

		abortController = new AbortController();
		access._recovery.autoCompactionAbortController = abortController;
		started = true;
		access.emit({ type: "compaction_start", reason });
		abortController.signal.throwIfAborted();

		let extensionCompaction: CompactionResult | undefined;

		if (access._extensionRunner.hasHandlers("session_before_compact")) {
			const extensionResult = (await access._extensionRunner.emit({
				type: "session_before_compact",
				preparation,
				branchEntries: pathEntries,
				customInstructions: undefined,
				reason,
				willRetry,
				signal: abortController.signal,
			})) as SessionBeforeCompactResult | undefined;

			if (extensionResult?.cancel) {
				cancelledByExtension = true;
				throw new Error("Compaction cancelled");
			}

			if (extensionResult?.compaction) {
				extensionCompaction = extensionResult.compaction;
				fromExtension = true;
			}
		}
		abortController.signal.throwIfAborted();

		let summary: string;
		let firstKeptEntryId: string;
		let tokensBefore: number;
		let usage: Usage | undefined;
		let details: unknown;

		if (extensionCompaction) {
			({ summary, firstKeptEntryId, tokensBefore, usage, details } = pickCompactionFields(extensionCompaction));
		} else {
			// Shared default summary generator, also used by manual compaction.
			const compactResult = await session_runDefaultCompaction(access,
				preparation,
				model,
				undefined,
				abortController.signal,
				reason,
			);
			({ summary, firstKeptEntryId, tokensBefore, usage, details } = pickCompactionFields(compactResult));
		}
		abortController.signal.throwIfAborted();

		access.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
		const newEntries = access.sessionManager.getEntries();
		access.refreshFinalizedContext();
		const estimatedTokensAfter = estimateMessagesTokens(access.sessionManager.buildSessionProjection().messages);

		// Get the saved compaction entry for the extension event
		const savedCompactionEntry = newEntries.find((e: any) => e.type === "compaction" && e.summary === summary) as
			| CompactionEntry
			| undefined;

		if (access._extensionRunner && savedCompactionEntry) {
			await access._extensionRunner.emit({
				type: "session_compact",
				compactionEntry: savedCompactionEntry,
				fromExtension,
				reason,
				willRetry,
			});
		}

		const result: CompactionResult = {
			summary,
			firstKeptEntryId,
			tokensBefore,
			estimatedTokensAfter,
			usage,
			details,
		};
		access.emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

		if (willRetry) return true;

		// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
		// Continue once so queued messages are delivered.
		return access.agent.hasQueuedMessages();
	} catch (error) {
		const message = error instanceof Error ? error.message : "compaction failed";
		const aborted = abortController?.signal.aborted === true || cancelledByExtension;
		if (started) {
			const errorMessage = aborted
				? undefined
				: reason === "overflow"
					? `Context overflow recovery failed: ${message}`
					: `Auto-compaction failed: ${message}`;
			access.emit({
				type: "compaction_end",
				reason,
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			await access.emitSessionCompactFailed({
				reason,
				errorMessage,
				aborted,
				willRetry: false,
				fromExtension,
			});
		}
		return false;
	} finally {
		if (access._recovery.autoCompactionAbortController === abortController) {
			access._recovery.autoCompactionAbortController = undefined;
		}
		access.resolveIdleWaitIfIdle();
	}
}

export function sessionSetAutoCompactionEnabled(settingsManager: SettingsManager, enabled: boolean): void {
	settingsManager.setCompactionEnabled(enabled);
}

export function sessionAutoCompactionEnabled(settingsManager: SettingsManager): boolean {
	return settingsManager.getCompactionEnabled();
}

