/**
 * Session boundary helpers for AgentSession (turn_end / agent_before_settle drafts).
 * Single AgentSession authority; no second session.
 */

import type { Agent, AgentMessage } from "pi-agent-core";
import { sessionTurnGovernor } from "./turn-governor.ts";
import type { AssistantMessage, ToolResultMessage } from "pi-ai";
import type { BoundaryContextPreview, ExtensionRunner, SessionBoundaryDraft } from "../../core/extensions/index.ts";
import { estimateProjectedContextTokens } from "../compaction/index.ts";
import { convertToLlm } from "../../shared/schema/messages.ts";
import { SessionManager } from "../../persistence/session-manager.ts";
import type { SessionEntry } from "../../shared/schema/session-entry.ts";
import type { AgentSessionEvent } from "./types.ts";
import type { AgentSessionQueueState, AgentSessionRunState } from "./state.ts";

export type SessionBoundaryAccess = {
	_run: AgentSessionRunState;
	_queue: AgentSessionQueueState;
	agent: Agent;
	sessionManager: SessionManager;
	_cwd: string;
	_extensionRunner: ExtensionRunner;
	emit: (event: AgentSessionEvent) => void;
	applyBoundaryDrafts: (manager: SessionManager, drafts: SessionBoundaryDraft[]) => SessionEntry[];
	buildBoundaryContext: (
		drafts: SessionBoundaryDraft[],
		boundary: "turn_end" | "agent_before_settle",
	) => BoundaryContextPreview;
	commitBoundaryDrafts: (drafts: SessionBoundaryDraft[]) => void;
	createBoundaryPreviewManager: (drafts: SessionBoundaryDraft[]) => SessionManager;
	getPendingBoundaryMessages: () => AgentMessage[];
	flushPendingCustomMessages: () => void;
	reportInvalidBoundaryContinuation: (event: "turn_end" | "agent_before_settle") => void;
};

export async function session_dispatchTurnEndBoundary(
	access: SessionBoundaryAccess,
	message: AssistantMessage,
	toolResults: ToolResultMessage[],
): Promise<boolean> {
	access._run.lastActivityOutcome =
		message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
	const messageEntryId = access.sessionManager.getEntryIdByMessage(message);
	if (!access._extensionRunner.hasHandlers("turn_end")) return false;
	if (!messageEntryId) {
		access._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event: "turn_end",
			error: "turn_end could not resolve the persisted assistant entry ID",
		});
		return false;
	}
	const toolResultEntryIds = toolResults.flatMap((result) => {
		const entryId = access.sessionManager.getEntryIdByMessage(result);
		return entryId ? [entryId] : [];
	});
	const boundary = await access._extensionRunner.emitBoundary(
		{
			type: "turn_end",
			turnIndex: access._run.turnIndex,
			message,
			toolResults,
			messageEntryId,
			toolResultEntryIds,
			outcome: access._run.lastActivityOutcome,
		},
		(entries: any) => access.buildBoundaryContext(entries, "turn_end"),
	);
	access.commitBoundaryDrafts(boundary.entries);
	if (boundary.continue && !access.buildBoundaryContext([], "turn_end").canContinue) {
		access.reportInvalidBoundaryContinuation("turn_end");
		return false;
	}
	return boundary.continue;
}

export function session_installAgentBoundaryHooks(
	access: SessionBoundaryAccess,
	dispatchTurnEndBoundary: (message: AssistantMessage, toolResults: ToolResultMessage[]) => Promise<boolean>,
): void {
	const previousFinishTurn = access.agent.finishTurn;
	access.agent.finishTurn = async (turn: any, signal: any) => {
		access._run.boundaryDispatchedMessages.add(turn.message);
		const extensionContinue = await dispatchTurnEndBoundary(turn.message, turn.toolResults);
		const previousDecision = await previousFinishTurn?.(turn, signal);
		return sessionTurnGovernor.decideFinishTurn({
			previousDecision: previousDecision ?? undefined,
			extensionContinue,
		});
	};
}

export function session_refreshFinalizedContext(agent: Agent, sessionManager: SessionManager): void {
	agent.state.messages = sessionManager.buildSessionProjection().messages.slice();
}

export function session_applyBoundaryDrafts(
	_managerAccess: SessionBoundaryAccess,
	manager: SessionManager,
	drafts: SessionBoundaryDraft[],
): SessionEntry[] {
	const appended: SessionEntry[] = [];
	for (const draft of drafts) {
		let entryId: string;
		switch (draft.type) {
			case "custom":
				entryId = manager.appendCustomEntry(draft.customType, draft.data);
				break;
			case "custom_message":
				entryId = manager.appendCustomMessageEntry(
					draft.customType,
					draft.content,
					draft.display,
					draft.details,
				);
				break;
			case "context_edit":
				entryId = manager.appendContextEdit(draft.targetId, draft.replacement);
				break;
			case "compaction": {
				const tokensBefore = estimateProjectedContextTokens(
					manager.buildSessionProjection(),
					manager.getBranch(),
				).tokens;
				entryId = manager.appendCompaction(
					draft.summary,
					draft.firstKeptEntryId,
					tokensBefore,
					draft.details,
					true,
					draft.usage,
				);
				break;
			}
		}
		const entry = manager.getEntry(entryId);
		if (entry) appended.push(entry);
	}
	return appended;
}

export function session_createBoundaryPreviewManager(
	access: SessionBoundaryAccess,
	drafts: SessionBoundaryDraft[],
): SessionManager {
	const header = access.sessionManager.getHeader();
	if (!header) throw new Error("Session header is missing");
	// The manager below starts with an empty cold set, so its own guards can never revive the payloads
	// it is handed. Cold stubs are invisible to the preview projection, but anything that later reads
	// or persists these entries would keep hollow messages, so the source branch is hydrated first.
	access.sessionManager.hydrateAll("boundaryPreview");
	const manager = SessionManager.inMemory(access._cwd, undefined, [header, ...access.sessionManager.getBranch()]);
	session_applyBoundaryDrafts(access, manager, drafts);
	return manager;
}

export function session_getPendingBoundaryMessages(
	access: SessionBoundaryAccess,
): AgentMessage[] {
	return [...access.agent.peekQueuedMessages(), ...access._queue.pendingCustomMessages];
}

export function session_buildBoundaryContext(
	access: SessionBoundaryAccess,
	drafts: SessionBoundaryDraft[],
	boundary: "turn_end" | "agent_before_settle",
): BoundaryContextPreview {
	const projection = session_createBoundaryPreviewManager(access, drafts).buildSessionProjection();
	const pendingMessages = session_getPendingBoundaryMessages(access);
	const llmMessages = convertToLlm(projection.messages);
	const finalRole = llmMessages[llmMessages.length - 1]?.role;
	const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
	const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
	const pendingCustomContext = access._queue.pendingCustomMessages.length > 0;
	return {
		contextEntries: projection.entries,
		contextMessages: projection.messages,
		llmMessages,
		pendingMessages,
		canContinue:
			contextCanContinue ||
			pendingCustomContext ||
			(boundary === "turn_end"
				? access.agent.hasQueuedMessages()
				: finalRole === "assistant" && access.agent.hasQueuedMessages()),
	};
}

export function session_commitBoundaryDrafts(
	access: SessionBoundaryAccess,
	drafts: SessionBoundaryDraft[],
): void {
	const appended = session_applyBoundaryDrafts(access, access.sessionManager, drafts);
	session_refreshFinalizedContext(access.agent, access.sessionManager);
	for (const entry of appended) access.emit({ type: "entry_appended", entry });
}

export function session_reportInvalidBoundaryContinuation(
	access: SessionBoundaryAccess,
	event: "turn_end" | "agent_before_settle",
): void {
	access._extensionRunner.emitError({
		extensionPath: "<boundary>",
		event,
		error: `${event} requested continuation without runnable model context`,
	});
}

export async function session_runBeforeSettleBoundary(access: SessionBoundaryAccess): Promise<boolean> {
	if (!access._extensionRunner.hasHandlers("agent_before_settle")) return access.agent.hasQueuedMessages();
	access._run.isBeforeSettle = true;
	access._run.abortDuringBeforeSettle = false;
	try {
		const result = await access._extensionRunner.emitBoundary(
			{ type: "agent_before_settle", outcome: access._run.lastActivityOutcome },
			(entries: any) => access.buildBoundaryContext(entries, "agent_before_settle"),
		);
		access.commitBoundaryDrafts(result.entries);
		access.flushPendingCustomMessages();
		const finalContext = access.buildBoundaryContext([], "agent_before_settle");
		if (access._run.abortDuringBeforeSettle) return false;
		const shouldContinue = result.continue || access.agent.hasQueuedMessages();
		if (shouldContinue && !finalContext.canContinue) {
			if (result.continue) access.reportInvalidBoundaryContinuation("agent_before_settle");
			return false;
		}
		return shouldContinue;
	} finally {
		access._run.isBeforeSettle = false;
	}
}
