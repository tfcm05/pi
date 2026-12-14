import { contentText, type Api, type Model } from "pi-ai";
import type { ContextUsage, ExtensionRunner, SessionBeforeTreeResult } from "../../core/extensions/index.ts";
import {
	getProjectedContextTokens,
	getResidentEntries,
	getSessionMessageCounts,
	hydrateSessionMessages,
	type SessionManager,
} from "../../persistence/session-manager.ts";
import type { BranchSummaryEntry } from "../../shared/schema/session-entry.ts";
import {
	buildEntryIndexById,
	collectEntriesForBranchSummary,
	estimateDisplayedContextTokens,
	generateBranchSummary,
} from "../compaction/index.ts";
import type { AgentSessionRecoveryState, AgentSessionRunState } from "./state.ts";
import type { SessionStats } from "./types.ts";

interface SessionTreeAccess {
	sessionManager: SessionManager;
	readonly model: Model<Api> | undefined;
	isStreaming: boolean;
	isCompacting: boolean;
	_run: AgentSessionRunState;
	_recovery: AgentSessionRecoveryState;
	_extensionRunner: ExtensionRunner;
	_refreshFinalizedContext(): void;
	_resolveIdleWaitIfIdle(): void;
}

export async function sessionNavigateTree(
	session: SessionTreeAccess,
	targetId: string,
	options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string },
	restoreTools: () => void,
): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
	if (session.isStreaming || session._run.promptPreflightCount > 0) {
		throw new Error("Wait for the current response to finish before navigating the session tree.");
	}
	if (session.isCompacting) {
		throw new Error("Wait for the current compaction or tree navigation to finish before navigating the session tree.");
	}

	const { sessionManager: manager, _recovery: recovery } = session;
	const oldLeafId = manager.getLeafId();
	if (targetId === oldLeafId) return { cancelled: false };
	const { summarize = false, customInstructions, replaceInstructions, label } = options;
	if (summarize && !session.model) throw new Error("No model available for summarization");
	const target = manager.getEntry(targetId);
	if (!target) throw new Error(`Entry ${targetId} not found`);

	// A plain jump has no consumer for the abandoned branch, which may still be on disk.
	const beforeTree = session._extensionRunner.hasHandlers("session_before_tree");
	const controller = new AbortController();
	recovery.branchSummaryAbortController = controller;
	try {
		const abandoned = summarize || beforeTree ? collectEntriesForBranchSummary(manager, oldLeafId, targetId) : undefined;
		let hook: SessionBeforeTreeResult | undefined;
		if (beforeTree && abandoned) {
			hook = await session._extensionRunner.emit({
				type: "session_before_tree",
				signal: controller.signal,
				preparation: {
					targetId,
					oldLeafId,
					commonAncestorId: abandoned.commonAncestorId,
					entriesToSummarize: abandoned.entries,
					userWantsSummary: summarize,
					customInstructions,
					replaceInstructions,
					label,
				},
			});
			if (controller.signal.aborted) return { cancelled: true, aborted: true };
			if (hook?.cancel) return { cancelled: true };
		}

		let summary = summarize ? hook?.summary : undefined;
		if (summarize && !summary && abandoned?.entries.length) {
			const { summary: text, readFiles, modifiedFiles } = generateBranchSummary(
				abandoned.entries,
				buildEntryIndexById(getResidentEntries(manager)),
			);
			summary = { summary: text, details: { readFiles, modifiedFiles } };
		}

		// Editable messages go back into the editor. Attach a summary at their parent, even at root.
		let editorText: string | undefined;
		if (target.type === "message" && target.message.role === "user") editorText = contentText(target.message.content, "");
		else if (target.type === "custom_message") editorText = contentText(target.content, "");
		const parent = editorText === undefined ? targetId : target.parentId;
		let summaryEntry: BranchSummaryEntry | undefined;
		if (summary?.summary) {
			const id = manager.branchWithSummary(parent, summary.summary, summary.details, !!hook?.summary, summary.usage);
			const saved = manager.getEntry(id);
			if (saved?.type === "branch_summary") summaryEntry = saved;
		} else if (parent === null) manager.resetLeaf();
		else manager.branch(parent);
		const selectedLabel = hook?.label ?? label;
		if (selectedLabel) manager.appendLabelChange(summaryEntry?.id ?? targetId, selectedLabel);

		session._refreshFinalizedContext();
		restoreTools();
		// The installed context is ready. A session_tree handler can prompt or navigate again.
		recovery.branchSummaryAbortController = undefined;
		await session._extensionRunner.emit({
			type: "session_tree",
			newLeafId: manager.getLeafId(),
			oldLeafId,
			summaryEntry,
			fromExtension: summaryEntry?.fromHook,
		});
		return { editorText, cancelled: false, summaryEntry };
	} finally {
		if (recovery.branchSummaryAbortController === controller) recovery.branchSummaryAbortController = undefined;
		session._resolveIdleWaitIfIdle();
	}
}

export function sessionGetUserMessagesForForking(manager: SessionManager): Array<{ entryId: string; text: string }> {
	hydrateSessionMessages(manager, "user");
	// Hydration replaces stubs. Read fresh entries in file order, including other branches.
	const result: Array<{ entryId: string; text: string }> = [];
	for (const entry of getResidentEntries(manager)) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const text = contentText(entry.message.content, "");
		if (text) result.push({ entryId: entry.id, text });
	}
	return result;
}

export function sessionGetSessionStats(manager: SessionManager, contextUsage: ContextUsage | undefined): SessionStats {
	const counts = getSessionMessageCounts(manager);
	const { input, output, cacheRead, cacheWrite, cost } = manager.getSessionFooterUsageStats().usageTotals;
	return {
		sessionFile: manager.getSessionFile(),
		sessionId: manager.getSessionId(),
		...counts,
		tokens: { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite },
		cost,
		contextUsage,
	};
}

export function sessionGetContextUsage(manager: SessionManager, contextWindow: number): ContextUsage | undefined {
	if (contextWindow <= 0) return undefined;
	const tokens = getProjectedContextTokens(manager, estimateDisplayedContextTokens);
	return { tokens, contextWindow, percent: tokens === null ? null : (tokens / contextWindow) * 100 };
}
