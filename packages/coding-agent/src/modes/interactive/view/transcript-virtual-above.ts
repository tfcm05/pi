/**
 * Estimate the unmounted prefix of a resume transcript so the scrollbar
 * represents the whole session. Rows only — callers must not insert spacer
 * components for this height.
 */

export const TRANSCRIPT_KINDS = ["user", "assistant", "tool", "notice"] as const;
export type TranscriptKind = (typeof TRANSCRIPT_KINDS)[number];
export type TranscriptRowMeans = Record<TranscriptKind, number>;

/** Priors until a mounted window or a prepended page is measured. */
export const DEFAULT_TRANSCRIPT_ROW_MEANS: TranscriptRowMeans = {
	user: 3,
	assistant: 8,
	tool: 4,
	notice: 2,
};

export interface TranscriptKindSource {
	type: string;
	message?: { role?: string };
}

export function transcriptEntryKind(entry: TranscriptKindSource): TranscriptKind {
	if (entry.type === "message") {
		switch (entry.message?.role) {
			case "user":
				return "user";
			case "assistant":
				return "assistant";
			case "toolResult":
				return "tool";
			default:
				return "notice";
		}
	}
	if (entry.type === "custom_message") return "user";
	return "notice";
}

/** Estimated rows above the mounted window. Zero once every entry is mounted. */
export function virtualAboveRows(
	entries: readonly TranscriptKindSource[],
	start: number,
	means: TranscriptRowMeans,
): number {
	if (start <= 0) return 0;
	let rows = 0;
	const end = Math.min(start, entries.length);
	for (let i = 0; i < end; i++) rows += means[transcriptEntryKind(entries[i]!)];
	return rows;
}

/**
 * Scale means of kinds present in `entries` so their predicted height matches
 * `measuredRows`. Kinds absent from the sample keep their previous mean.
 */
export function calibrateRowMeans(
	means: TranscriptRowMeans,
	entries: readonly TranscriptKindSource[],
	measuredRows: number,
): TranscriptRowMeans {
	if (entries.length === 0 || !(measuredRows > 0)) return means;
	const counts: TranscriptRowMeans = { user: 0, assistant: 0, tool: 0, notice: 0 };
	let predicted = 0;
	for (const entry of entries) {
		const kind = transcriptEntryKind(entry);
		counts[kind] += 1;
		predicted += means[kind];
	}
	const next: TranscriptRowMeans = { ...means };
	if (predicted <= 0) {
		const each = measuredRows / entries.length;
		for (const kind of TRANSCRIPT_KINDS) if (counts[kind] > 0) next[kind] = each;
		return next;
	}
	const scale = measuredRows / predicted;
	for (const kind of TRANSCRIPT_KINDS) if (counts[kind] > 0) next[kind] = means[kind] * scale;
	return next;
}
