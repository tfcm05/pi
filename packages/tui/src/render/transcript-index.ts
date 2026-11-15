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

/**
 * Prefix sums over a transcript's direct children.
 * Structural edits rebuild the Fenwick tree (N is a few thousand). Height updates are O(log N).
 */
export class TranscriptIndex {
	private slots: Slot[] = [];
	private fenwick: number[] = [0];
	private byComponent = new Map<Component, number>();
	private layoutWidth = 0;

	get length(): number {
		return this.slots.length;
	}

	beginLayout(width: number): void {
		if (width === this.layoutWidth) return;
		this.layoutWidth = width;
		for (const slot of this.slots) {
			slot.measured = false;
			slot.height = UNMEASURED_FLOW_CHILD_HEIGHT;
		}
		this.rebuild();
	}

	append(component: Component, height = UNMEASURED_FLOW_CHILD_HEIGHT): number {
		const value = sanitizeHeight(height);
		const index = this.slots.length;
		this.slots.push({ component, height: value, measured: false });
		// Growing the Fenwick array is not enough on its own: leaves appended while the
		// array was short ended their add() walk at the old length, so ancestor cells
		// beyond it never received their mass and every prefix sum under-reports.
		// When the array grows, rebuild so every slot's add() runs against the grown
		// tree. Doubling keeps these rebuilds amortized O(1) per append.
		const needed = index + 1;
		let size = 1;
		while (size < needed) size <<= 1;
		this.bind(component);
		this.byComponent.set(component, index);
		if (this.fenwick.length < size + 1) {
			while (this.fenwick.length < size + 1) this.fenwick.push(0);
			this.fenwick.fill(0);
			for (let i = 0; i < this.slots.length; i++) this.add(i, this.slots[i]!.height);
			return index;
		}
		this.add(index, value);
		return index;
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
		slot.measured = true;
		if (delta !== 0) this.add(index, delta);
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
		return this.slots.every((slot) => slot.measured);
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
		const n = this.slots.length;
		if (n === 0) return [0, 0];
		const clampedTop = Math.max(0, top);
		let lo = 0;
		let hi = n;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (this.prefix(mid + 1) <= clampedTop) lo = mid + 1;
			else hi = mid;
		}
		let start = lo;
		while (start > 0 && this.prefix(start - 1) + this.overlapAt(start - 1) > clampedTop) start--;
		let end = start;
		while (end < n && this.prefix(end) < bottom) end++;
		return [start, end];
	}

	/** Child that contains content row `y`, or `length` when `y` is past the end. */
	indexAt(y: number): number {
		const n = this.slots.length;
		if (n === 0) return 0;
		const clamped = Math.max(0, y);
		let lo = 0;
		let hi = n;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (this.prefix(mid + 1) <= clamped) lo = mid + 1;
			else hi = mid;
		}
		return lo;
	}

	private bind(component: Component): void {
		owners.set(component, this);
	}

	private unbind(component: Component): void {
		if (owners.get(component) === this) owners.delete(component);
	}

	private rebuild(): void {
		this.byComponent.clear();
		this.fenwick = new Array(this.slots.length + 1).fill(0);
		for (let index = 0; index < this.slots.length; index++) {
			const slot = this.slots[index]!;
			this.bind(slot.component);
			this.byComponent.set(slot.component, index);
			this.add(index, slot.height);
		}
	}

	private add(index: number, delta: number): void {
		let i = index + 1;
		while (i < this.fenwick.length) {
			this.fenwick[i] = (this.fenwick[i] ?? 0) + delta;
			i += i & -i;
		}
	}
}
