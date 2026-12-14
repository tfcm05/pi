import { componentParent } from "./component-tree.ts";
import type { Component } from "../tui.ts";

interface CacheEntry {
	width: number;
	lines: string[];
	generation: number;
}

interface Placement {
	component: Component;
	y: number;
	height: number;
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

function contextFor(component: Component): RenderContext | undefined {
	let current: Component | undefined = component;
	while (current) {
		const ctx = boundContexts.get(current);
		if (ctx) return ctx;
		current = componentParent(current);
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

/** Moving a viewport changes its ancestors' composites, not the content inside it. */
export function markViewportDirty(component: Component): void {
	contextFor(component)?.markDirty(component, false);
}

/**
 * Opt a component out of retained-line caching. Use for status bars that re-read live
 * session/provider state every paint (model, context %, git branch, extension statuses).
 * Manual invalidate on every mutation path is too easy to miss; bare requestRender then
 * keeps painting stale cached lines.
 */
export function markAlwaysDirty(component: Component): void {
	alwaysDirty.add(component);
}

/**
 * Frame-persistent render cache. Line storage is bounded to the components touched
 * in the latest frame, or to an explicit viewport window.
 */
export class RenderContext {
	generation = 0;
	hits = 0;
	misses = 0;
	/** When true, the caller already trimmed the cache for this frame. */
	ended = false;
	/** Set by expectFreshFrame: the next frame skips cache lookups. */
	freshFrame = false;
	private cache = new Map<Component, CacheEntry[]>();
	private touched = new Set<Component>();
	private dirty = new WeakSet<Component>();
	/** alwaysDirty components touched this frame; endFrame re-dirties them for the next paint. */
	private volatile = new Set<Component>();
	private placements: Placement[] = [];
	private placeY = 0;
	private origin = 0;
	/** Content-row window for this frame; main screen sets it so transcripts can skip offscreen work. */
	private window: { top: number; bottom: number } | undefined;
	/** Last main-screen render per transcript. Share its existing lines, not a copy of the entire screen. */
	readonly transcripts = new WeakMap<Component, CacheEntry & { children: Array<{ component: Component; height: number }> }>();

	beginFrame(): void {
		this.touched.clear();
		this.volatile.clear();
		this.placements = [];
		this.placeY = 0;
		this.origin = 0;
		this.hits = 0;
		this.misses = 0;
		this.ended = false;
		this.window = undefined;
	}

	setRenderWindow(top: number, bottom: number): void {
		this.window = { top: Math.max(0, Math.floor(top)), bottom: Math.max(0, Math.floor(bottom)) };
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
		if (!subtree) return;
		// Descendants keep their own entries, and a container re-render reuses them, so a
		// subtree invalidation has to drop them too. The cache only holds the last frame's
		// window, so this walks a few dozen entries instead of the whole transcript.
		for (const cached of this.cache.keys()) {
			let ancestor = componentParent(cached);
			while (ancestor && ancestor !== component) ancestor = componentParent(ancestor);
			if (ancestor === component) this.cache.delete(cached);
		}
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
		if (alwaysDirty.has(component)) {
			this.volatile.add(component);
			return undefined;
		}
		const found = this.cache
			.get(component)
			?.find((entry) => entry.width === width && entry.generation === this.generation);
		if (!found) return undefined;
		this.touched.add(component);
		this.hits++;
		return found.lines;
	}

	store(component: Component, width: number, lines: string[]): void {
		if (alwaysDirty.has(component)) {
			this.volatile.add(component);
			return;
		}
		this.touched.add(component);
		this.dirty.delete(component);
		this.misses++;
		const next = (this.cache.get(component) ?? []).filter((entry) => entry.width !== width);
		next.push({ width, lines, generation: this.generation });
		if (next.length > 2) next.shift();
		this.cache.set(component, next);
	}

	noteLeaf(component: Component, height: number): void {
		this.placements.push({ component, y: this.placeY, height });
		this.placeY += height;
	}

	placementOrigin(): number {
		return this.origin;
	}

	setPlacementOrigin(y: number): void {
		this.origin = y;
	}

	/** Record where a component landed in this frame so endFrame can keep the viewport window. */
	place(component: Component, y: number, height: number): void {
		if (height <= 0) return;
		this.placements.push({ component, y, height });
	}

	endFrame(window?: { top: number; bottom: number }): void {
		const keep = window
			? new Set(
					this.placements
						.filter((placement) => placement.y < window.bottom && placement.y + placement.height > window.top)
						.map((placement) => placement.component),
				)
			: this.touched;
		for (const component of this.cache.keys()) {
			if (!keep.has(component)) this.cache.delete(component);
		}
		this.ended = true;
		this.freshFrame = false;
		// Drop ancestor composites that embedded alwaysDirty leaves this frame.
		for (const component of this.volatile) this.markDirty(component);
		this.volatile.clear();
	}
}

function verifyCachedLines(component: Component, width: number, cached: string[]): void {
	if (!verifyRetained || Math.random() >= 0.01) return;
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
	// Orphan subtrees (no path to a bound TUI root) cannot markDirty into the retained
	// context. Extension ui.custom factories often wrap an unlinked Container+SelectList;
	// caching those leaves freezes selection after handleInput. Always re-render orphans.
	if (!contextFor(component)) {
		return component.render(safeWidth);
	}
	const hit = ctx.freshFrame ? undefined : ctx.lookup(component, safeWidth);
	if (hit) {
		verifyCachedLines(component, safeWidth, hit);
		return hit;
	}
	if (ctx.generationChanged(component)) component.invalidate();
	const lines = component.render(safeWidth);
	ctx.store(component, safeWidth, lines);
	return lines;
}
