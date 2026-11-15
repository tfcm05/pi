/**
 * Shared Kitty-image lifecycle helpers (§2.4 of the optimization plan): the helpers extracted
 * from TuiAltScreen / TuiMainScreen must parse, collect, and delete Kitty image placements the
 * way the two screens always did.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	MAX_CACHED_OFFSCREEN_KITTY_IMAGES,
	type CachedKittyImage,
	collectKittyImageIds,
	deleteKittyImagesByIds,
	deleteKittyImagesForProtocol,
	extractKittyImageIds,
	extractKittyImageRows,
	parseKittyImageHeader,
	prepareKittyScreen,
} from "../src/kitty-image-lifecycle.ts";

import { registerKittyImageMetadata } from "../src/terminal-image.ts";

/** A placement whose metadata is registered, like renderImage() does before emitting a line. */
function registeredPlacement(id: number, rows = 1): string {
	registerKittyImageMetadata({ imageId: id, columns: 10, rows, widthPx: 100, heightPx: 40 * rows });
	return `\x1b_Ga=T,f=100,i=${id},q=2;DATA\x1b\\`;
}

/** A raw sequence with no registered metadata (parse-only). */
const rawPlacement = (id: number, extra = "") => `\x1b_Ga=T,f=100,i=${id}${extra},q=2;DATA\x1b\\rest`;

test("parseKittyImageHeader extracts ids and rows", () => {
	assert.deepEqual(parseKittyImageHeader(`${rawPlacement(7)}rest`), { ids: [7], rows: 1 });
	assert.deepEqual(parseKittyImageHeader(`${rawPlacement(7, ",r=4")}`), { ids: [7], rows: 4 });
	assert.deepEqual(parseKittyImageHeader(`${rawPlacement(7, ",r=0")}`), { ids: [7], rows: 1 }, "rows<=0 ignored");
	assert.equal(parseKittyImageHeader("plain text"), undefined);
	assert.equal(parseKittyImageHeader("\x1b_Ga=T"), undefined, "no params terminator");
});

test("extractKittyImageIds / extractKittyImageRows / collectKittyImageIds", () => {
	assert.deepEqual(extractKittyImageIds(`${rawPlacement(1)}x`), [1]);
	assert.deepEqual(extractKittyImageIds("text"), []);
	assert.equal(extractKittyImageRows(`${rawPlacement(2, ",r=3")}`), 3);
	const ids = collectKittyImageIds(["text", `${rawPlacement(1)}${rawPlacement(2)}`, rawPlacement(3)]);
	assert.deepEqual([...ids].sort(), [1, 3], "dedup across lines; one line = first sequence only");
});

test("deleteKittyImagesByIds builds one deletion sequence per id", () => {
	const buffer = deleteKittyImagesByIds([3, 9]);
	assert.match(buffer, /i=3/);
	assert.match(buffer, /i=9/);
	assert.equal([...buffer.matchAll(/a=d/gd)].length, 2);
	assert.equal(deleteKittyImagesByIds([]), "");
});

test("deleteKittyImagesForProtocol gates on the kitty protocol", () => {
	assert.match(deleteKittyImagesForProtocol("kitty"), /a=d,d=A/);
	assert.equal(deleteKittyImagesForProtocol(null), "");
	assert.equal(deleteKittyImagesForProtocol("iterm"), "");
});

test("prepareKittyScreen caches uploads and reuses same-generation placements", () => {
	const uploaded = new Map<number, CachedKittyImage>();
	const first = prepareKittyScreen([`${registeredPlacement(5)}data`], uploaded);
	assert.equal(uploaded.size, 1);
	assert.ok(uploaded.has(5));
	// Fresh upload (no cache): the original line passes through.
	assert.equal(first.lines[0], `${registeredPlacement(5)}data`);
	assert.equal(first.evictedImageDeletion, "");

	// Same generation again: the cache refreshes (re-insert) and the line still passes through
	// (replacementLine comes from the placement metadata; here it keeps the placement).
	const second = prepareKittyScreen([`${registeredPlacement(5)}data`], uploaded);
	assert.equal(second.lines[0], `${registeredPlacement(5)}data`);
	assert.equal(uploaded.size, 1, "still one cached image");
});

test("prepareKittyScreen leaves non-image lines untouched", () => {
	const uploaded = new Map<number, CachedKittyImage>();
	const { lines } = prepareKittyScreen(["plain", "lines"], uploaded);
	assert.deepEqual(lines, ["plain", "lines"]);
	assert.equal(uploaded.size, 0);
});

test("prepareKittyScreen evicts off-screen images beyond the count budget", () => {
	const uploaded = new Map<number, CachedKittyImage>();
	// Fill the cache with more off-screen images than the budget allows.
	for (let id = 1; id <= MAX_CACHED_OFFSCREEN_KITTY_IMAGES + 4; id++) {
		uploaded.set(id, { transmissionGeneration: 1, transmissionBytes: 1, estimatedDecodedBytes: 1 });
	}
	const { lines, evictedImageDeletion } = prepareKittyScreen([`${rawPlacement(99, ",m=1")}`, "text"], uploaded);
	assert.ok(lines.length === 2);
	// Evictions target off-screen images until the budget holds again.
	const evictedIds = [...evictedImageDeletion.matchAll(/i=(\d+)/g)].map((m) => Number(m[1]));
	assert.ok(evictedIds.length >= 4, `expected >=4 evictions, got ${evictedIds.length}`);
	for (const id of evictedIds) {
		assert.ok(id !== 99, "visible images are never evicted");
		assert.equal(uploaded.has(id), false, "evicted images leave the cache");
	}
	assert.ok(uploaded.size <= MAX_CACHED_OFFSCREEN_KITTY_IMAGES);
});
