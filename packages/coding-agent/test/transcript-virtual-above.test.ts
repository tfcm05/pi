import assert from "node:assert/strict";
import { test } from "node:test";
import {
	calibrateRowMeans,
	DEFAULT_TRANSCRIPT_ROW_MEANS,
	transcriptEntryKind,
	virtualAboveRows,
	type TranscriptKindSource,
	type TranscriptRowMeans,
} from "../src/modes/interactive/view/transcript-virtual-above.ts";

const TRUE_ROWS: TranscriptRowMeans = { user: 2, assistant: 10, tool: 4, notice: 1 };

function entry(index: number): TranscriptKindSource {
	return { type: "message", message: { role: index % 2 === 0 ? "user" : "assistant" } };
}

function rowsOf(entries: readonly TranscriptKindSource[]): number {
	return entries.reduce((sum, item) => sum + TRUE_ROWS[transcriptEntryKind(item)], 0);
}

/** Thumb position at the top of the mounted window, as a fraction of the virtual track. */
function topThumbFraction(mounted: number, above: number, track: number): number {
	const maxScroll = Math.max(0, mounted + above - track);
	if (maxScroll === 0) return 0;
	return above / maxScroll;
}

test("unmounted prefix estimate converges to 0 and the top thumb moves down monotonically", () => {
	const entries = Array.from({ length: 96 }, (_, index) => entry(index));
	const track = 20;
	let means = { ...DEFAULT_TRANSCRIPT_ROW_MEANS };
	let start = 48;
	means = calibrateRowMeans(means, entries.slice(start), rowsOf(entries.slice(start)));
	let above = virtualAboveRows(entries, start, means);
	assert.ok(above > 0);
	let fraction = topThumbFraction(rowsOf(entries.slice(start)), above, track);

	while (start > 0) {
		const next = Math.max(0, start - 24);
		const page = entries.slice(next, start);
		const before = fraction;
		means = calibrateRowMeans(means, page, rowsOf(page));
		start = next;
		above = virtualAboveRows(entries, start, means);
		fraction = topThumbFraction(rowsOf(entries.slice(start)), above, track);
		assert.ok(fraction < before, `thumb fraction rose from ${before} to ${fraction}`);
	}

	assert.equal(above, 0);
	assert.equal(fraction, 0);
	assert.equal(virtualAboveRows(entries, 0, means), 0);
});
