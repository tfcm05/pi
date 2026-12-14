import type { Agent } from "pi-agent-core";
import { isContextOverflow, isRecoverableLength, type Api, type AssistantMessage, type Model } from "pi-ai";
import type { ExtensionRunner, SessionCompactFailedEvent } from "../../core/extensions/index.ts";
import {
	getResidentBranch,
	getResidentEntries,
	hasProjectedContextEdits,
	type SessionManager,
} from "../../persistence/session-manager.ts";
import type { SettingsManager } from "../../settings/settings-manager.ts";
import {
	buildEntryIndexById,
	calculateContextTokens,
	compact,
	type CompactionResult,
	estimateContextTokens,
	estimateProjectedContextTokens,
	prepareCompaction,
	shouldCompact,
} from "../compaction/index.ts";
import type { AgentSessionRecoveryState, AgentSessionRunState } from "./state.ts";
import { sessionTurnGovernor } from "./turn-governor.ts";
import { type AgentSessionEvent, estimateMessagesTokens } from "./types.ts";

interface SessionCompactionAccess {
	_recovery: AgentSessionRecoveryState;
	_run: AgentSessionRunState;
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	readonly model: Model<Api> | undefined;
	_extensionRunner: ExtensionRunner;
	_emit(event: AgentSessionEvent): void;
	_refreshFinalizedContext(): void;
	_resolveIdleWaitIfIdle(): void;
	_emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void>;
	_omitRecoveryAttempt(message: AssistantMessage): void;
	_modelForMessage(message: AssistantMessage): Model<Api> | undefined;
	abort(): Promise<void>;
}

type Reason = SessionCompactFailedEvent["reason"];

async function reportFailure(
	session: SessionCompactionAccess,
	reason: Reason,
	errorMessage: string | undefined,
	aborted: boolean,
	fromExtension: boolean,
): Promise<void> {
	session._emit({ type: "compaction_end", reason, result: undefined, aborted, willRetry: false, errorMessage });
	await session._emitSessionCompactFailed({ reason, errorMessage, aborted, willRetry: false, fromExtension });
}

function finishManual(session: SessionCompactionAccess, controller: AbortController): void {
	// End listeners can submit a prompt or start another compaction. Release only our own handle first.
	if (session._recovery.compactionAbortController !== controller) return;
	session._recovery.compactionAbortController = undefined;
	session._resolveIdleWaitIfIdle();
}

/** Manual compaction returns its result or rejects. Automatic compaction decides whether to continue. */
export function sessionCompact(
	session: SessionCompactionAccess,
	reason: "manual",
	willRetry: false,
	customInstructions?: string,
): Promise<CompactionResult>;
export function sessionCompact(
	session: SessionCompactionAccess,
	reason: "overflow" | "threshold",
	willRetry: boolean,
): Promise<boolean>;
export async function sessionCompact(
	session: SessionCompactionAccess,
	reason: Reason,
	willRetry: boolean,
	customInstructions?: string,
): Promise<CompactionResult | boolean> {
	const manual = reason === "manual";
	if (manual) await session.abort();
	const { sessionManager: manager, _extensionRunner: runner, _recovery: recovery } = session;
	let controller: AbortController | undefined;
	let fromExtension = false;
	let cancelled = false;
	let result: CompactionResult;
	try {
		// Manual requests report even an empty session. Automatic checks with no work stay silent.
		if (manual) {
			controller = new AbortController();
			recovery.compactionAbortController = controller;
			session._emit({ type: "compaction_start", reason });
		} else if (!session.model) {
			return false;
		}

		const settings = session.settingsManager.getCompactionSettings();
		const branchEntries = getResidentBranch(manager);
		const preparation = prepareCompaction(branchEntries, settings, manager.buildSessionProjection());
		if (!preparation) {
			if (!manual) return false;
			if (branchEntries.at(-1)?.type === "compaction") throw new Error("Already compacted");
			throw new Error("Nothing to compact (session too small)");
		}
		if (!controller) {
			controller = new AbortController();
			recovery.autoCompactionAbortController = controller;
			session._emit({ type: "compaction_start", reason });
			controller.signal.throwIfAborted();
		}

		const { signal } = controller;
		let supplied: CompactionResult | undefined;
		if (runner.hasHandlers("session_before_compact")) {
			const response = await runner.emit({
				type: "session_before_compact",
				preparation,
				branchEntries: manager.getBranch(),
				customInstructions,
				reason,
				willRetry,
				signal,
			});
			cancelled = !!response?.cancel;
			if (cancelled) throw new Error("Compaction cancelled");
			supplied = response?.compaction || undefined;
			fromExtension = !!supplied;
		}
		if (signal.aborted) throw new Error("Compaction cancelled");

		// Only the offline compiler needs global (file-order) positions for recall references.
		const { summary, firstKeptEntryId, tokensBefore, usage, details } =
			supplied ?? compact(preparation, buildEntryIndexById(getResidentEntries(manager)));
		if (signal.aborted) throw new Error("Compaction cancelled");
		const id = manager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
		session._refreshFinalizedContext();
		const estimatedTokensAfter = estimateMessagesTokens(session.agent.state.messages);
		if (runner.hasHandlers("session_compact")) {
			// Summaries can repeat, even on different branches. The append id identifies this exact entry.
			const compactionEntry = manager.getEntry(id);
			if (compactionEntry?.type === "compaction") {
				await runner.emit({ type: "session_compact", compactionEntry, fromExtension, reason, willRetry });
			}
		}
		result = { summary, firstKeptEntryId, tokensBefore, estimatedTokensAfter, usage, details };
		if (!manual) {
			session._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });
			// Steering or follow-up messages may have arrived during compaction.
			return willRetry || session.agent.hasQueuedMessages();
		}
	} catch (error) {
		if (!controller) return false;
		const aborted = cancelled || controller.signal.aborted;
		const message = error instanceof Error ? error.message : manual ? String(error) : "compaction failed";
		const prefix = reason === "overflow" ? "Context overflow recovery" : manual ? "Compaction" : "Auto-compaction";
		if (manual) finishManual(session, controller);
		await reportFailure(session, reason, aborted ? undefined : `${prefix} failed: ${message}`, aborted, fromExtension);
		if (manual) throw error;
		return false;
	} finally {
		if (!manual) {
			if (recovery.autoCompactionAbortController === controller) recovery.autoCompactionAbortController = undefined;
			session._resolveIdleWaitIfIdle();
		}
	}
	finishManual(session, controller);
	session._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });
	return result;
}

/** Only a potential overflow needs the source id and the edits after that response. */
function matchesOverflowContext(manager: SessionManager, message: AssistantMessage): boolean {
	const id = manager.getEntryIdByMessage(message);
	if (id === undefined) return true;
	const branch = getResidentBranch(manager);
	let edited = false;
	let compacted = false;
	let omitted: boolean | undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.id === id) break;
		if (entry.type === "compaction") compacted = true;
		if (entry.type === "context_edit") {
			edited = true;
			if (entry.targetId === id) omitted ??= entry.replacement === null;
		}
	}
	// An explicit provider error survives unrelated edits; a usage-based inference does not.
	return !edited || (message.stopReason === "error" && !compacted && !omitted);
}

export async function session_checkCompaction(
	session: SessionCompactionAccess,
	message: AssistantMessage,
	skipAbortedCheck = true,
): Promise<boolean> {
	const settings = session.settingsManager.getCompactionSettings();
	const skipAborted = skipAbortedCheck && message.stopReason === "aborted";
	if (!settings.enabled || skipAborted) return false;

	const manager = session.sessionManager;
	const projection = manager.buildSessionProjection();
	// The latest checkpoint, if present, is always the first projected entry.
	const first = projection.entries[0]?.sourceEntry;
	const lastCut = first?.type === "compaction" ? Date.parse(first.timestamp) : undefined;
	const beforeLatestCompaction = lastCut !== undefined && message.timestamp <= lastCut;
	if (beforeLatestCompaction) return false;

	// For virtual selections use the physical route. A different model's overflow is not ours.
	const messageModel = session._modelForMessage(message);
	const contextWindow = (messageModel ?? session.model)?.contextWindow ?? 0;
	const contextOverflow =
		!!messageModel && isContextOverflow(message, contextWindow) && matchesOverflowContext(manager, message);
	const overflow = contextOverflow || (!!messageModel && isRecoverableLength(message, messageModel.maxTokens));
	let staleUsageEstimate = false;
	let exceedsThreshold = false;
	if (!overflow) {
		let tokens = message.usage ? calculateContextTokens(message.usage) : 0;
		if (hasProjectedContextEdits(manager, projection)) {
			tokens = estimateProjectedContextTokens(projection, getResidentBranch(manager)).tokens;
		} else if (message.stopReason === "error" || tokens === 0) {
			// Keep counting context on errors and zero usage, but not from a response kept across a cut.
			const messages = session.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			tokens = estimate.tokens;
			if (lastCut !== undefined && estimate.lastUsageIndex !== null) {
				const source = messages[estimate.lastUsageIndex];
				staleUsageEstimate = source.role === "assistant" && source.timestamp <= lastCut;
			}
		}
		exceedsThreshold = shouldCompact(tokens, contextWindow, settings);
	}

	const verdict = sessionTurnGovernor.decidePostTurnCompact({
		enabled: settings.enabled,
		skipAborted,
		beforeLatestCompaction,
		overflow,
		willRetryOverflow: message.stopReason !== "stop",
		overflowRecoveryAttempted: session._run.overflowRecoveryAttempted,
		staleUsageEstimate,
		exceedsThreshold,
	});
	if (verdict.action === "skip") return false;
	if (verdict.action === "overflow_recovery_failed") {
		const errorMessage = contextOverflow
			? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
			: "Truncated response recovery failed after one compact-and-retry attempt.";
		await reportFailure(session, "overflow", errorMessage, false, false);
		return false;
	}
	if (verdict.reason === "overflow" && verdict.omitRecoveryAttempt) {
		session._run.overflowRecoveryAttempted = true;
		session._omitRecoveryAttempt(message);
	}
	const willRetry = verdict.reason === "overflow" && verdict.willRetry;
	const retry = await sessionCompact(session, verdict.reason, willRetry);
	if (willRetry && retry) session._run.failedResponse = message;
	return retry;
}
