/**
 * Compaction-aware session context selection.
 *
 * Leaf module: pure in-memory transforms over already-loaded entries. No disk IO and no
 * imports from session-projection / session-store / session-discovery, so session-store can
 * depend on this without closing the persistence triangle.
 */

import type { SessionEntry } from "../shared/schema/session-entry.ts";

function buildEntryIndex(entries: SessionEntry[], byId?: Map<string, SessionEntry>): Map<string, SessionEntry> {
	if (byId) return byId;
	const index = new Map<string, SessionEntry>();
	for (const entry of entries) {
		index.set(entry.id, entry);
	}
	return index;
}

/**
 * Walk parent links from the leaf to the root.
 *
 * `leafId === null` selects no leaf at all (empty path); an unknown leafId falls back to the
 * last entry. Corrupt idx / bad parentId can introduce cycles, so the walk is seen-guarded.
 */
function buildSessionPath(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	const index = buildEntryIndex(entries, byId);
	let leaf: SessionEntry | undefined;
	if (leafId === null) {
		return [];
	}
	if (leafId) {
		leaf = index.get(leafId);
	}
	leaf ??= entries[entries.length - 1];
	if (!leaf) {
		return [];
	}

	const path: SessionEntry[] = [];
	const seen = new Set<string>();
	let current: SessionEntry | undefined = leaf;
	while (current) {
		// Corrupt idx / bad parentId can introduce cycles; never hang the open path.
		if (seen.has(current.id)) break;
		seen.add(current.id);
		path.push(current);
		current = current.parentId ? index.get(current.parentId) : undefined;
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
	let compaction: SessionEntry | null = null;

	for (const entry of path) {
		if (entry.type === "compaction") {
			compaction = entry;
		}
	}

	if (!compaction) {
		return path;
	}

	const compactionIdx = path.findIndex((entry) => entry.id === compaction.id);
	if (compactionIdx < 0) {
		return path;
	}

	const contextEntries: SessionEntry[] = [compaction];
	let foundFirstKept = false;
	for (let i = 0; i < compactionIdx; i++) {
		const entry = path[i];
		if (entry.id === (compaction as { firstKeptEntryId?: string }).firstKeptEntryId) {
			foundFirstKept = true;
		}
		if (foundFirstKept && !(entry.type === "message" && entry.message.role === "system")) {
			contextEntries.push(entry);
		}
	}
	contextEntries.push(...path.slice(compactionIdx + 1));
	return contextEntries;
}

/**
 * Build the active, compaction-aware session entry list.
 *
 * This follows the current leaf path. If the path contains compaction entries,
 * the latest compaction is represented by the compaction entry itself, followed
 * by the kept entries starting at firstKeptEntryId and all entries after the
 * compaction entry. Older summarized entries are omitted.
 */
export function buildContextEntries(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	return selectContextEntries(buildSessionPath(entries, leafId, byId));
}

/** Resolve the raw leaf path without applying compaction selection. */
export function resolveSessionPath(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	return buildSessionPath(entries, leafId, byId);
}
