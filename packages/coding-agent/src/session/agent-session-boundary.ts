/**
 * Session boundary helpers for AgentSession (turn_end / agent_before_settle drafts).
 * Single AgentSession authority; no second session.
 */

import type { AgentMessage } from "pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "pi-ai";
import type { BoundaryContextPreview, SessionBoundaryDraft } from "../core/extensions/index.ts";
import { estimateProjectedContextTokens } from "./compaction/index.ts";
import { convertToLlm } from "../shared/messages.ts";
import { type SessionEntry, SessionManager } from "../persistence/session-manager.ts";

import type { AgentSessionBoundaryHost } from "./agent-session-host.ts";


export async function session_dispatchTurnEndBoundary(
	session: AgentSessionBoundaryHost,
	message: AssistantMessage,
	toolResults: ToolResultMessage[],
): Promise<boolean> {
	session._run.lastActivityOutcome =
		message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
	const messageEntryId = session.sessionManager.getEntryIdByMessage(message);
	if (!session._extensionRunner.hasHandlers("turn_end")) return false;
	if (!messageEntryId) {
		session._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event: "turn_end",
			error: "turn_end could not resolve the persisted assistant entry ID",
		});
		return false;
	}
	const toolResultEntryIds = toolResults.flatMap((result) => {
		const entryId = session.sessionManager.getEntryIdByMessage(result);
		return entryId ? [entryId] : [];
	});
	const boundary = await session._extensionRunner.emitBoundary(
		{
			type: "turn_end",
			turnIndex: session._run.turnIndex,
			message,
			toolResults,
			messageEntryId,
			toolResultEntryIds,
			outcome: session._run.lastActivityOutcome,
		},
		(entries: any) => session._buildBoundaryContext(entries, "turn_end"),
	);
	session._commitBoundaryDrafts(boundary.entries);
	if (boundary.continue && !session._buildBoundaryContext([], "turn_end").canContinue) {
		session._reportInvalidBoundaryContinuation("turn_end");
		return false;
	}
	return boundary.continue;
}

export function session_installAgentBoundaryHooks(session: AgentSessionBoundaryHost): void {
	const previousFinishTurn = session.agent.finishTurn;
	session.agent.finishTurn = async (turn: any, signal: any) => {
		session._run.boundaryDispatchedMessages.add(turn.message);
		const extensionContinue = await session._dispatchTurnEndBoundary(turn.message, turn.toolResults);
		const previousDecision = await previousFinishTurn?.(turn, signal);
		if (previousDecision?.action === "end") return previousDecision;
		if (extensionContinue || previousDecision?.action === "continue") return { action: "continue" };
		return undefined;
	};
}

export function session_refreshFinalizedContext(session: AgentSessionBoundaryHost): void {
	// §2.2: the message→entryId mapping is the memoized projection view
	// (sessionManager.getEntryIdByMessage); no WeakMap backfill needed here anymore.
	session.agent.state.messages = session.sessionManager.buildSessionProjection().messages;
}

export function session_applyBoundaryDrafts(
	session: AgentSessionBoundaryHost,
	manager: SessionManager, drafts: SessionBoundaryDraft[]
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
	session: AgentSessionBoundaryHost,
	drafts: SessionBoundaryDraft[]
): SessionManager {
	const header = session.sessionManager.getHeader();
	if (!header) throw new Error("Session header is missing");
	const manager = SessionManager.inMemory(session._cwd, undefined, [header, ...session.sessionManager.getBranch()]);
	session._applyBoundaryDrafts(manager, drafts);
	return manager;
}

export function session_getPendingBoundaryMessages(session: AgentSessionBoundaryHost): AgentMessage[] {
	return [...session.agent.peekQueuedMessages(), ...session._queue.pendingCustomMessages];
}

export function session_buildBoundaryContext(
	session: AgentSessionBoundaryHost,
	drafts: SessionBoundaryDraft[],
	boundary: "turn_end" | "agent_before_settle",
): BoundaryContextPreview {
	const projection = session._createBoundaryPreviewManager(drafts).buildSessionProjection();
	const pendingMessages = session._getPendingBoundaryMessages();
	const llmMessages = convertToLlm(projection.messages);
	const finalRole = llmMessages[llmMessages.length - 1]?.role;
	const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
	const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
	const pendingCustomContext = session._queue.pendingCustomMessages.length > 0;
	return {
		contextEntries: projection.entries,
		contextMessages: projection.messages,
		llmMessages,
		pendingMessages,
		canContinue:
			contextCanContinue ||
			pendingCustomContext ||
			(boundary === "turn_end"
				? session.agent.hasQueuedMessages()
				: finalRole === "assistant" && session.agent.hasQueuedMessages()),
	};
}

export function session_commitBoundaryDrafts(
	session: AgentSessionBoundaryHost,
	drafts: SessionBoundaryDraft[]
): void {
	const appended = session._applyBoundaryDrafts(session.sessionManager, drafts);
	session._refreshFinalizedContext();
	for (const entry of appended) session._emit({ type: "entry_appended", entry });
}

export function session_reportInvalidBoundaryContinuation(
	session: AgentSessionBoundaryHost,
	event: "turn_end" | "agent_before_settle"
): void {
	session._extensionRunner.emitError({
		extensionPath: "<boundary>",
		event,
		error: `${event} requested continuation without runnable model context`,
	});
}

export async function session_runBeforeSettleBoundary(session: AgentSessionBoundaryHost): Promise<boolean> {
	if (!session._extensionRunner.hasHandlers("agent_before_settle")) return session.agent.hasQueuedMessages();
	session._run.isBeforeSettle = true;
	session._run.abortDuringBeforeSettle = false;
	try {
		const result = await session._extensionRunner.emitBoundary(
			{ type: "agent_before_settle", outcome: session._run.lastActivityOutcome },
			(entries: any) => session._buildBoundaryContext(entries, "agent_before_settle"),
		);
		session._commitBoundaryDrafts(result.entries);
		session._flushPendingCustomMessages();
		const finalContext = session._buildBoundaryContext([], "agent_before_settle");
		if (session._run.abortDuringBeforeSettle) return false;
		const shouldContinue = result.continue || session.agent.hasQueuedMessages();
		if (shouldContinue && !finalContext.canContinue) {
			if (result.continue) session._reportInvalidBoundaryContinuation("agent_before_settle");
			return false;
		}
		return shouldContinue;
	} finally {
		session._run.isBeforeSettle = false;
	}
}

