/**
 * Session boundary helpers for AgentSession (turn_end / agent_before_settle drafts).
 * Single AgentSession authority; no second session.
 */

import type { Agent, AgentMessage } from "pi-agent-core";
import { sessionTurnGovernor } from "./turn-governor.ts";
import type { AssistantMessage, ToolResultMessage } from "pi-ai";
import type { BoundaryContextPreview, ExtensionRunner, SessionBoundaryDraft } from "../../core/extensions/index.ts";
import { estimateProjectedContextTokens } from "../compaction/index.ts";
import { convertAgentMessageToLlm, convertToLlm } from "../../shared/schema/messages.ts";
import { getResidentBranch, hydrateSessionEntries, SessionManager } from "../../persistence/session-manager.ts";
import { projectSessionPath } from "../../persistence/session-projection.ts";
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
	_emit(event: AgentSessionEvent): void;
	_flushPendingCustomMessages(): void;
};

type Boundary = "turn_end" | "agent_before_settle";

/** Recheck live context after commit: listeners can append messages or change the queues. */
function canContinue(
	access: SessionBoundaryAccess,
	boundary: Boundary,
	messages = access.sessionManager.buildSessionProjection().messages,
): boolean {
	if (access._queue.pendingCustomMessages.length) return true;
	const queued = access.agent.hasQueuedMessages();
	if (queued && boundary === "turn_end") return true;
	// Only the last visible role and the presence of non-system context matter.
	let systemTail = false;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = convertAgentMessageToLlm(messages[i]);
		if (!message) continue;
		if (message.role !== "system") return systemTail || message.role !== "assistant" || queued;
		systemTail = true;
	}
	return false;
}

export async function session_dispatchTurnEndBoundary(
	access: SessionBoundaryAccess,
	message: AssistantMessage,
	toolResults: ToolResultMessage[],
): Promise<boolean> {
	access._run.lastActivityOutcome =
		message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
	if (!access._extensionRunner.hasHandlers("turn_end")) return false;
	const messageEntryId = access.sessionManager.getEntryIdByMessage(message);
	if (!messageEntryId) {
		access._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event: "turn_end",
			error: "turn_end could not resolve the persisted assistant entry ID",
		});
		return false;
	}
	const toolResultEntryIds: string[] = [];
	for (const result of toolResults) {
		const entryId = access.sessionManager.getEntryIdByMessage(result);
		if (entryId) toolResultEntryIds.push(entryId);
	}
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
		(entries) => session_buildBoundaryContext(access, entries, "turn_end"),
	);
	session_commitBoundaryDrafts(access, boundary.entries);
	if (boundary.continue && !canContinue(access, "turn_end")) {
		session_reportInvalidBoundaryContinuation(access, "turn_end");
		return false;
	}
	return boundary.continue;
}

export function session_installAgentBoundaryHooks(
	access: SessionBoundaryAccess,
	dispatchTurnEndBoundary: (message: AssistantMessage, toolResults: ToolResultMessage[]) => Promise<boolean>,
): void {
	const previousFinishTurn = access.agent.finishTurn;
	access.agent.finishTurn = async (turn, signal) => {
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
	// The AgentState setter takes its own copy of the array.
	agent.state.messages = sessionManager.buildSessionProjection().messages;
}

export function session_applyBoundaryDrafts(manager: SessionManager, drafts: SessionBoundaryDraft[]): SessionEntry[] {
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
					getResidentBranch(manager),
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
	const source = access.sessionManager;
	const header = source.getHeader();
	if (!header) throw new Error("Session header is missing");
	let path = getResidentBranch(source);
	// Only a new cut can bring cold bodies back into the preview. Edits need just the target id and role.
	if (!source.isFullyHydrated() && drafts.some((entry) => entry.type === "compaction")) {
		path = hydrateSessionEntries(source, path);
	}
	const manager = SessionManager.inMemory(access._cwd, undefined, [header, ...path]);
	session_applyBoundaryDrafts(manager, drafts);
	return manager;
}

export function session_getPendingBoundaryMessages(access: SessionBoundaryAccess): AgentMessage[] {
	const pending = access.agent.peekQueuedMessages();
	for (const message of access._queue.pendingCustomMessages) pending.push(message);
	return pending;
}

export function session_buildBoundaryContext(
	access: SessionBoundaryAccess,
	drafts: SessionBoundaryDraft[],
	boundary: Boundary,
): BoundaryContextPreview {
	// Even a read-only preview needs its own arrays: extensions can mutate the preview or retain it.
	const projection =
		Array.isArray(drafts) && drafts.length === 0
			? projectSessionPath(getResidentBranch(access.sessionManager))
			: session_createBoundaryPreviewManager(access, drafts).buildSessionProjection();
	const pendingMessages = session_getPendingBoundaryMessages(access);
	const llmMessages = convertToLlm(projection.messages);
	return {
		contextEntries: projection.entries,
		contextMessages: projection.messages,
		llmMessages,
		pendingMessages,
		canContinue: canContinue(access, boundary, llmMessages),
	};
}

export function session_commitBoundaryDrafts(
	access: SessionBoundaryAccess,
	drafts: SessionBoundaryDraft[],
): void {
	const appended = session_applyBoundaryDrafts(access.sessionManager, drafts);
	session_refreshFinalizedContext(access.agent, access.sessionManager);
	for (const entry of appended) access._emit({ type: "entry_appended", entry });
}

export function session_reportInvalidBoundaryContinuation(access: SessionBoundaryAccess, event: Boundary): void {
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
			(entries) => session_buildBoundaryContext(access, entries, "agent_before_settle"),
		);
		session_commitBoundaryDrafts(access, result.entries);
		access._flushPendingCustomMessages();
		if (access._run.abortDuringBeforeSettle) return false;
		const shouldContinue = result.continue || access.agent.hasQueuedMessages();
		if (shouldContinue && !canContinue(access, "agent_before_settle")) {
			if (result.continue) session_reportInvalidBoundaryContinuation(access, "agent_before_settle");
			return false;
		}
		return shouldContinue;
	} finally {
		access._run.isBeforeSettle = false;
	}
}
