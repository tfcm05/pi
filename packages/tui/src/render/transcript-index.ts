import type { Component } from "../tui.ts";

/** Default height for a transcript child that has not been measured at the current width. */
export const UNMEASURED_FLOW_CHILD_HEIGHT = 6;
/** Extra overlap used to measure children that still have only an estimate. */
export const MAX_UNMEASURED_PROBE = 256;

interface Slot {
	component: Component;
	height: number;
	measured: boolean;
}

function sanitizeHeight(height: number): number {
	return Number.isFinite(height) ? Math.max(0, Math.floor(height)) : 0;
}

const owners = new WeakMap<Component, TranscriptIndex>();

export function transcriptIndexFor(component: Component): TranscriptIndex | undefined {
	return owners.get(component);
}

/** A previous width is a useful estimate for reflow, but never an exact measurement. */
export const measuredSizes = new WeakMap<Component, { width: number; height: number }>();

export function rememberHeight(component: Component, width: number, height: number): void {
	const previous = measuredSizes.get(component);
	if (previous?.width !== width || previous.height !== height) measuredSizes.set(component, { width, height });
}

/** Fold already-built left siblings into the next Fenwick cell. */
function writeCell(tree: number[], i: number, height: number): void {
	const start = i - (i & -i);
	for (let j = i - 1; j > start; j -= j & -j) height += tree[j]!;
	tree[i] = height;
}

/**
 * Prefix sums over a transcript's direct children.
 * Appends are amortized O(1); height updates and row lookups are O(log N). Other edits rebuild in O(N).
 */
export class TranscriptIndex {
	private slots: Slot[] = [];
	private fenwick: number[] = [0];
	private byComponent = new Map<Component, number>();
	private layoutWidth = 0;
	private measuredCount = 0;

	get length(): number {
		return this.slots.length;
	}

	beginLayout(width: number): void {
		if (width === this.layoutWidth) return;
		this.layoutWidth = width;
		this.measuredCount = 0;
		// Keep the visible message at its old offset until the window can remeasure it.
		for (let i = 1; i <= this.slots.length; i++) {
			const slot = this.slots[i - 1]!;
			slot.measured = false;
			slot.height = measuredSizes.get(slot.component)?.height ?? UNMEASURED_FLOW_CHILD_HEIGHT;
			writeCell(this.fenwick, i, slot.height);
		}
	}

	append(component: Component, height = UNMEASURED_FLOW_CHILD_HEIGHT): number {
		const slot = { component, height: sanitizeHeight(height), measured: false };
		this.slots.push(slot);
		this.bind(slot);
		return this.slots.length - 1;
	}

	insertAt(index: number, component: Component, height = UNMEASURED_FLOW_CHILD_HEIGHT): void {
		const at = Math.max(0, Math.min(index, this.slots.length));
		this.slots.splice(at, 0, { component, height: sanitizeHeight(height), measured: false });
		this.rebuild();
	}

	replaceAt(index: number, component: Component, height = UNMEASURED_FLOW_CHILD_HEIGHT): void {
		const slot = this.slots[index];
		if (!slot) return;
		this.unbind(slot.component);
		this.slots[index] = { component, height: sanitizeHeight(height), measured: false };
		this.rebuild();
	}

	removeRange(index: number, count: number): void {
		if (count <= 0 || index < 0 || index >= this.slots.length) return;
		const removed = this.slots.splice(index, count);
		for (const slot of removed) this.unbind(slot.component);
		this.rebuild();
	}

	clear(): void {
		for (const slot of this.slots) this.unbind(slot.component);
		this.slots = [];
		this.rebuild();
	}

	/** Rebuild slots from the live child list when a direct mutation bypassed the container API. */
	resync(children: readonly Component[]): void {
		for (const slot of this.slots) this.unbind(slot.component);
		this.slots = children.map((component) => ({
			component,
			height: UNMEASURED_FLOW_CHILD_HEIGHT,
			measured: false,
		}));
		this.rebuild();
	}

	setHeight(index: number, height: number): void {
		const slot = this.slots[index];
		if (!slot) return;
		const next = sanitizeHeight(height);
		const delta = next - slot.height;
		slot.height = next;
		if (!slot.measured) this.measuredCount++;
		slot.measured = true;
		if (delta === 0) return;
		for (let i = index + 1; i < this.fenwick.length; i += i & -i) this.fenwick[i]! += delta;
	}

	setMeasuredComponent(component: Component, width: number, height: number): void {
		if (this.layoutWidth !== 0 && width !== this.layoutWidth) return;
		const index = this.byComponent.get(component);
		if (index === undefined) return;
		this.setHeight(index, height);
	}

	heightAt(index: number): number {
		return this.slots[index]?.height ?? 0;
	}

	overlapAt(index: number): number {
		const slot = this.slots[index];
		if (!slot) return 0;
		return slot.measured ? slot.height : Math.max(slot.height, MAX_UNMEASURED_PROBE);
	}

	allMeasured(): boolean {
		return this.measuredCount === this.slots.length;
	}

	isMeasuredAt(index: number): boolean {
		return this.slots[index]?.measured === true;
	}

	totalHeight(): number {
		return this.prefix(this.slots.length);
	}

	/** Sum of heights in `[0, index)`. */
	prefix(index: number): number {
		let sum = 0;
		let i = Math.max(0, Math.min(index, this.slots.length));
		while (i > 0) {
			sum += this.fenwick[i] ?? 0;
			i -= i & -i;
		}
		return sum;
	}

	rangeForWindow(top: number, bottom: number): [number, number] {
		const clampedTop = Math.max(0, top);
		let start = this.indexAt(clampedTop);
		let y = this.prefix(start);
		while (start > 0) {
			const previousTop = y - this.heightAt(start - 1);
			if (previousTop + this.overlapAt(start - 1) <= clampedTop) break;
			y = previousTop;
			start--;
		}
		if (bottom === Infinity) return [start, this.slots.length];
		let end = start;
		while (end < this.slots.length && y < bottom) y += this.heightAt(end++);
		return [start, end];
	}

	/** Child that contains content row `y`, or `length` when `y` is past the end. */
	indexAt(y: number): number {
		const n = this.slots.length;
		if (n === 0) return 0;
		// Descend the Fenwick tree to find the longest prefix ending at or before y.
		let remaining = Math.max(0, y);
		let index = 0;
		for (let step = 1 << (31 - Math.clz32(n)); step > 0; step >>>= 1) {
			const next = index + step;
			if (next <= n && this.fenwick[next]! <= remaining) {
				remaining -= this.fenwick[next]!;
				index = next;
			}
		}
		return index;
	}

	private unbind(component: Component): void {
		if (owners.get(component) === this) owners.delete(component);
	}

	private rebuild(): void {
		this.byComponent.clear();
		this.fenwick = [0];
		this.measuredCount = 0;
		for (const slot of this.slots) this.bind(slot);
	}

	private bind(slot: Slot): void {
		const i = this.fenwick.length;
		owners.set(slot.component, this);
		this.byComponent.set(slot.component, i - 1);
		if (slot.measured) this.measuredCount++;
		writeCell(this.fenwick, i, slot.height);
	}
}
