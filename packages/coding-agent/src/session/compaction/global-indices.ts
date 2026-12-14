/**
 * The entry numbering shared by compaction summaries and the recall tool.
 *
 * A summary prints the position of each entry it indexed; recall reads an entry
 * back by that same position. Both sides count the array returned by
 * `SessionManager.getEntries()`, which is in session-file order, so the two agree
 * by construction. Entries are only appended, so a position stays valid for the
 * life of the session, across compactions and abandoned branches.
 *
 * Ported from pi-vcc's `core/global-indices.ts` (MIT), which numbers message
 * entries only and rebuilds the map from the JSONL file when the in-memory
 * array is unavailable. Core always holds the entries, so the file path and
 * its counting rule are gone.
 */

/** Map session entry ids to their position in the entry array. */
export const buildEntryIndexById = (entries: readonly { id: string }[]): Map<string, number> => {
	const positions = new Map<string, number>();
	for (let i = 0; i < entries.length; i++) positions.set(entries[i].id, i);
	return positions;
};
