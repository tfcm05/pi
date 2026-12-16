import { componentParent, invalidatedAt, invalidateSubtree, treeRevision } from "./component-tree.ts";
import type { Component } from "../tui.ts";

interface CacheEntry {
	width: number;
	lines: string[];
	generation: number;
	revision: number;
}

const seenGeneration = new WeakMap<Component, number>();
/** Status-bar style components that must re-read live state every paint. */
const alwaysDirty = new WeakSet<Component>();

let rendering: RenderContext | undefined;

/** Root component → its RenderContext. No process-global attached singleton. */
const boundContexts = new WeakMap<Component, RenderContext>();

const verifyRetained = process.env.PI_TUI_VERIFY === "1";

/** Bind a TUI root to its retained context. `undefined` clears the binding. */
export function bindRenderContext(root: Component, context: RenderContext | undefined): void {
	if (context) boundContexts.set(root, context);
	else boundContexts.delete(root);
}

function contextFor(component: Component, since = Infinity): RenderContext | undefined {
	for (let node: Component | undefined = component; node; node = componentParent(node)) {
		if (since < treeRevision && (invalidatedAt.get(node) ?? 0) > since) return undefined;
		const ctx = boundContexts.get(node);
		if (ctx) return ctx;
	}
	return undefined;
}

/** Active only while a TUI frame is rendering, so ad-hoc `render()` calls stay immediate-mode. */
export function setRenderingContext(context: RenderContext | undefined): void {
	rendering = context;
}

export function getRenderingContext(): RenderContext | undefined {
	return rendering;
}

/** Drop the retained subtree and any ancestor composites containing it. */
export function markComponentDirty(component: Component): void {
	contextFor(component)?.markDirty(component);
}

/** Async content can finish between frames. Only wake the root if it is still attached. */
export function requestComponentRender(component: Component): void {
	for (let node: Component | undefined = component; node; node = componentParent(node)) {
		if (!boundContexts.has(node)) continue;
		if ("requestRender" in node && typeof node.requestRender === "function") node.requestRender();
		return;
	}
}

/** Scroll and structural edits change composites, not the content of surviving children. */
export function markCompositeDirty(component: Component): void {
	contextFor(component)?.markDirty(component, false);
}

/**
 * Opt a component out of cross-frame caching. Use for status bars that re-read live
 * session/provider state every paint (model, context %, git branch, extension statuses).
 * Manual invalidate on every mutation path is too easy to miss; bare requestRender then
 * keeps painting stale cached lines.
 */
export function markAlwaysDirty(component: Component): void {
	alwaysDirty.add(component);
	markComponentDirty(component);
}

/**
 * Frame-persistent render cache. Line storage is bounded to the components touched
 * in the latest frame, or to an explicit viewport window.
 */
export class RenderContext {
	generation = 0;
	hits = 0;
	misses = 0;
	/** Discard previous frames, but share measurements within the fresh paint. */
	freshFrame = false;
	private cache = new Map<Component, CacheEntry[]>();
	private touched = new Set<Component>();
	private dirty = new WeakSet<Component>();
	/** alwaysDirty components touched this frame; endFrame re-dirties them for the next paint. */
	private volatile = new Set<Component>();
	private origin = 0;
	/** Content-row window for this frame; main screen sets it so transcripts can skip offscreen work. */
	private window: { top: number; bottom: number } | undefined;
	/** Last main-screen render per transcript. Share its existing lines, not a copy of the entire screen. */
	readonly transcripts = new WeakMap<Component, CacheEntry & { children: Array<{ component: Component; height: number }> }>();

	beginFrame(window?: { top: number; bottom: number }): void {
		if (this.freshFrame) this.cache.clear();
		this.window = window;
		this.touched.clear();
		this.origin = 0;
		this.hits = 0;
		this.misses = 0;
	}

	getRenderWindow(): { top: number; bottom: number } | undefined {
		return this.window;
	}

	isDirty(component: Component): boolean {
		return this.dirty.has(component);
	}

	/**
	 * Explicit full-frame cache skip for the next paint. Only requestFullRender uses this;
	 * bare requestRender must not. Cleared at endFrame.
	 */
	expectFreshFrame(): void {
		this.freshFrame = true;
	}

	bumpGeneration(): void {
		this.generation++;
	}

	markDirty(component: Component, subtree = true): void {
		for (let node: Component | undefined = component; node; node = componentParent(node)) {
			this.dirty.add(node);
			this.cache.delete(node);
		}
		// Checking ancestors on reuse keeps a batch of invalidations linear in tree depth.
		// Scanning the growing cache for every child made full reflows quadratic.
		if (subtree) invalidateSubtree(component);
	}

	isCurrent(component: Component, entry: CacheEntry): boolean {
		return entry.generation === this.generation && contextFor(component, entry.revision) === this;
	}

	/** True when a global generation bump happened since this component was last prepared. */
	generationChanged(component: Component): boolean {
		const seen = seenGeneration.get(component);
		if (seen === this.generation) return false;
		seenGeneration.set(component, this.generation);
		// Unseen components still refresh once a global bump has happened, so a
		// message that scrolls into view after a theme change rebuilds once.
		return seen !== undefined || this.generation !== 0;
	}

	lookup(component: Component, width: number): string[] | undefined {
		const found = this.cache.get(component)?.find((entry) => entry.width === width);
		if (!found || !this.isCurrent(component, found)) return undefined;
		if (!this.window) this.touched.add(component);
		this.hits++;
		return found.lines;
	}

	store(component: Component, width: number, lines: string[]): void {
		if (alwaysDirty.has(component)) {
			// Offscreen reads outside a frame have no endFrame to evict live state.
			if (rendering !== this) return;
			this.volatile.add(component);
		}
		if (!this.window) this.touched.add(component);
		this.dirty.delete(component);
		this.misses++;
		// Keep at most one other width, never a stale subtree or generation.
		const previous = this.cache.get(component)?.find(
			(entry) => entry.width !== width && this.isCurrent(component, entry),
		);
		const next = { width, lines, generation: this.generation, revision: treeRevision };
		this.cache.set(component, previous ? [next, previous] : [next]);
	}

	placementOrigin(): number {
		return this.origin;
	}

	setPlacementOrigin(y: number): void {
		this.origin = y;
	}

	/** Only the main screen needs to trim by row. Don't retain a placement per message. */
	place(component: Component, y: number, height: number): void {
		const window = this.window;
		if (window && height > 0 && y < window.bottom && y + height > window.top) this.touched.add(component);
	}

	endFrame(): void {
		for (const component of this.cache.keys()) {
			if (!this.touched.has(component)) this.cache.delete(component);
		}
		this.touched.clear();
		this.freshFrame = false;
		// Drop ancestor composites that embedded alwaysDirty leaves this frame.
		for (const component of this.volatile) this.markDirty(component);
		this.volatile.clear();
	}
}

function verifyCachedLines(component: Component, width: number, cached: string[]): void {
	if (!verifyRetained || Math.random() >= 0.01 || alwaysDirty.has(component)) return;
	const fresh = component.render(width);
	if (fresh.length !== cached.length || fresh.some((line, index) => line !== cached[index])) {
		const name = component.constructor?.name || "Component";
		throw new Error(`PI_TUI_VERIFY stale render: ${name}`);
	}
}

/** Render through the retained cache when a context is supplied. Without one, this is `component.render`. */
export function cachedComponentLines(ctx: RenderContext | undefined, component: Component, width: number): string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	if (!ctx) return component.render(safeWidth);
	const hit = ctx.lookup(component, safeWidth);
	if (hit) {
		verifyCachedLines(component, safeWidth, hit);
		return hit;
	}
	// An orphan (e.g. an unlinked extension menu) or a component mounted in another
	// TUI cannot invalidate this cache. A hit has already verified the path to this root.
	if (contextFor(component) !== ctx) return component.render(safeWidth);
	if (ctx.generationChanged(component)) component.invalidate();
	const lines = component.render(safeWidth);
	ctx.store(component, safeWidth, lines);
	return lines;
}
