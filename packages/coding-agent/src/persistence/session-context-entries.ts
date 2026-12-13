/**
 * Compaction-aware session context selection.
 *
 * Leaf module: pure in-memory transforms over already-loaded entries. No disk IO and no
 * imports from session-projection / session-store / session-discovery, so session-store can
 * depend on this without closing the persistence triangle.
 */

import type { SessionEntry } from "../shared/schema/session-entry.ts";

/**
 * Walk parent links from the leaf to the root.
 *
 * `leafId === null` selects no leaf at all (empty path). Corrupt idx / bad parentId can introduce
 * cycles, so the walk is seen-guarded.
 */
export function resolveSessionPath(leafId: string | null, byId: Map<string, SessionEntry>): SessionEntry[] {
	if (leafId === null) return [];
	const path: SessionEntry[] = [];
	const seen = new Set<string>();
	let current = byId.get(leafId);
	while (current) {
		if (seen.has(current.id)) break;
		seen.add(current.id);
		path.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	path.reverse();
	return path;
}

/**
 * Compaction-aware selection over an already-resolved leaf path.
 *
 * Split out from buildContextEntries() so a single path walk can serve both the
 * context entries and the projection settings (thinkingLevel/model).
 */
export function selectContextEntries(path: SessionEntry[]): SessionEntry[] {
	for (let i = path.length - 1; i >= 0; i--) {
		const compaction = path[i];
		if (compaction.type !== "compaction") continue;

		const entries: SessionEntry[] = [compaction];
		let first = i - 1;
		while (first >= 0 && path[first].id !== compaction.firstKeptEntryId) first--;
		if (first >= 0) {
			for (let j = first; j < i; j++) {
				const entry = path[j];
				if (entry.type !== "message" || entry.message.role !== "system") entries.push(entry);
			}
		}
		// A restored tail can exceed the engine's function argument limit.
		for (let j = i + 1; j < path.length; j++) entries.push(path[j]);
		return entries;
	}
	return path;
}

/**
 * Build the active, compaction-aware session entry list.
 *
 * This follows the current leaf path. If the path contains compaction entries,
 * the latest compaction is represented by the compaction entry itself, followed
 * by the kept entries starting at firstKeptEntryId and all entries after the
 * compaction entry. Older summarized entries are omitted.
 */
export function buildContextEntries(leafId: string | null, byId: Map<string, SessionEntry>): SessionEntry[] {
	return selectContextEntries(resolveSessionPath(leafId, byId));
}

/** The last explicit setting or assistant reply determines the model, even across compaction. */
export function findModelSource(path: SessionEntry[]): SessionEntry | undefined {
	return path.findLast((entry) => entry.type === "model_change" || (entry.type === "message" && entry.message.role === "assistant"));
}

/** The index stores roles, not model IDs. Read at most one extra row for the setting, never for the prompt. */
export function entriesForHydration(leafId: string, byId: Map<string, SessionEntry>): SessionEntry[] {
	const path = resolveSessionPath(leafId, byId);
	const entries = selectContextEntries(path);
	if (entries !== path) {
		const source = findModelSource(path);
		if (source?.type === "message" && !("model" in source.message) && !entries.includes(source)) entries.push(source);
	}
	return entries;
}
