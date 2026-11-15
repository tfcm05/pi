/**
 * Shared Kitty-image lifecycle helpers for both TUI screens (§2.4 of the coding-agent
 * optimization plan).
 *
 * `TuiAltScreen` (upload cache + eviction policy) and `TuiMainScreen` (scrollback-aware ID
 * diffing) each grew their own copy of the Kitty image bookkeeping. This module holds the
 * line-parsing, ID collection, deletion-sequence building, and the alt-screen upload cache with
 * its eviction policy, so both screens share one implementation.
 */

import {
	type KittyImagePlacement,
	deleteAllKittyImages,
	deleteKittyImage,
	getKittyImagePlacement,
} from "./terminal-image.ts";

const KITTY_SEQUENCE_PREFIX = "\x1b_G";

/** Eviction budget for the alt-screen upload cache. */
export const MAX_CACHED_OFFSCREEN_KITTY_IMAGES = 16;
export const MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES = 32 * 1024 * 1024;
export const MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES = 64 * 1024 * 1024;

export interface KittyImageHeader {
	ids: number[];
	rows: number;
}

/** Parse the first Kitty graphics control of `line` for its image IDs and row count. */
export function parseKittyImageHeader(line: string): KittyImageHeader | undefined {
	const sequenceStart = line.indexOf(KITTY_SEQUENCE_PREFIX);
	if (sequenceStart === -1) return undefined;
	const paramsStart = sequenceStart + KITTY_SEQUENCE_PREFIX.length;
	const paramsEnd = line.indexOf(";", paramsStart);
	if (paramsEnd === -1) return undefined;

	const ids: number[] = [];
	let rows = 1;
	for (const param of line.slice(paramsStart, paramsEnd).split(",")) {
		const [key, value] = param.split("=", 2);
		if (value === undefined) continue;
		const numberValue = Number(value);
		if (!Number.isInteger(numberValue) || numberValue <= 0 || numberValue > 0xffffffff) continue;
		if (key === "i") ids.push(numberValue);
		else if (key === "r") rows = numberValue;
	}
	return { ids, rows };
}

export function extractKittyImageIds(line: string): number[] {
	return parseKittyImageHeader(line)?.ids ?? [];
}

export function extractKittyImageRows(line: string): number {
	return parseKittyImageHeader(line)?.rows ?? 1;
}

/** Every Kitty image ID referenced by `lines`, deduplicated. */
export function collectKittyImageIds(lines: string[]): Set<number> {
	const ids = new Set<number>();
	for (const line of lines) {
		for (const id of extractKittyImageIds(line)) {
			ids.add(id);
		}
	}
	return ids;
}

/** Concatenated deletion sequences for `ids`. */
export function deleteKittyImagesByIds(ids: Iterable<number>): string {
	let buffer = "";
	for (const id of ids) {
		buffer += deleteKittyImage(id);
	}
	return buffer;
}

/** Deletion sequence for every visible image, or "" when the protocol is not kitty. */
export function deleteKittyImagesForProtocol(imageProtocol: string | null): string {
	return imageProtocol === "kitty" ? deleteAllKittyImages() : "";
}

export interface CachedKittyImage {
	transmissionGeneration: number;
	transmissionBytes: number;
	estimatedDecodedBytes: number;
}

/**
 * Alt-screen upload cache: tracks which images the terminal still holds, refreshes entries for
 * lines that stay visible, and evicts off-screen images when the byte budgets are exceeded.
 * Mutates `uploadedImages` in place, exactly as the previous per-class implementation did.
 */
export function prepareKittyScreen(
	screen: string[],
	uploadedImages: Map<number, CachedKittyImage>,
): { lines: string[]; evictedImageDeletion: string } {
	const visibleImageIds = new Set<number>();
	const lines = screen.map((line) => {
		const placement = getKittyImagePlacement(line);
		if (!placement) return line;
		visibleImageIds.add(placement.imageId);

		const cachedImage = uploadedImages.get(placement.imageId);
		const nextCachedImage = {
			transmissionGeneration: placement.transmissionGeneration,
			transmissionBytes: placement.transmissionBytes,
			estimatedDecodedBytes: placement.estimatedDecodedBytes,
		};
		if (cachedImage) uploadedImages.delete(placement.imageId);
		uploadedImages.set(placement.imageId, nextCachedImage);

		return cachedImage?.transmissionGeneration === placement.transmissionGeneration
			? placement.replacementLine
			: line;
	});

	let cachedOffscreenImageCount = 0;
	let cachedOffscreenTransmissionBytes = 0;
	let cachedOffscreenDecodedBytes = 0;
	for (const [imageId, cachedImage] of uploadedImages) {
		if (visibleImageIds.has(imageId)) continue;
		cachedOffscreenImageCount += 1;
		cachedOffscreenTransmissionBytes += cachedImage.transmissionBytes;
		cachedOffscreenDecodedBytes += cachedImage.estimatedDecodedBytes;
	}

	let evictedImageDeletion = "";
	for (const [imageId, cachedImage] of uploadedImages) {
		if (
			cachedOffscreenImageCount <= MAX_CACHED_OFFSCREEN_KITTY_IMAGES &&
			cachedOffscreenTransmissionBytes <= MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES &&
			cachedOffscreenDecodedBytes <= MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES
		) {
			break;
		}
		if (visibleImageIds.has(imageId)) continue;
		evictedImageDeletion += deleteKittyImage(imageId);
		uploadedImages.delete(imageId);
		cachedOffscreenImageCount -= 1;
		cachedOffscreenTransmissionBytes -= cachedImage.transmissionBytes;
		cachedOffscreenDecodedBytes -= cachedImage.estimatedDecodedBytes;
	}
	return { lines, evictedImageDeletion };
}

export type { KittyImagePlacement };
