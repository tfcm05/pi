import type { ScrollView } from "../components/layout/scroll-view.ts";
import { allocateStackSizes, visibleStackEntries } from "../components/layout/stack.ts";
import { getLayoutNode } from "./layout-node.ts";
import { cachedComponentLines, getRenderingContext, RenderContext, setRenderingContext } from "./render-context.ts";
import { cropKittyImageLine, getKittyImageMetadata, isImageLine } from "../terminal/terminal-image.ts";
import { type TranscriptIndex, transcriptIndexFor } from "./transcript-index.ts";
import { type Component, Container, CURSOR_MARKER, compositeTuiLine, TranscriptContainer } from "../tui.ts";
import { extractAnsiCode } from "../text/ansi.ts";
import { getActiveBackgroundAnsi, getGraphemeCellRange, visibleWidth } from "../text/width.ts";
import { sliceByColumn } from "../text/truncate.ts";

const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

export interface LayoutRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface LayoutBox {
	component: Component;
	rect: LayoutRect;
	clip: LayoutRect;
	children: LayoutBox[];
	parent?: LayoutBox;
	lines?: readonly string[];
	lineOffset?: number;
	scrollView?: ScrollView;
	scrollContentLines?: readonly string[];
	layer: number;
}

export interface LayoutFrame {
	root: LayoutBox;
	width: number;
	height: number;
	lines: string[];
	primaryScrollView?: ScrollView;
}

/** Laid-out tree before paint; used to adjust scroll then paint once. */
export type LayoutTree = Pick<LayoutFrame, "root" | "width" | "height"> & {
	primaryScrollView?: ScrollView;
};

export interface ScrollbarGeometry {
	column: number;
	trackTop: number;
	trackHeight: number;
	thumbTop: number;
	thumbHeight: number;
	maxScrollTop: number;
}

interface LayoutContext {
	viewport: { width: number; height: number };
	retained: RenderContext;
	requestRender: () => void;
	primaryScrollView: ScrollView | undefined;
	fullScrollContent: boolean;
}

const FLOW_OVERSCAN_LINES = 64;
const UNMEASURED_FLOW_CHILD_HEIGHT = 6;
const MAX_UNMEASURED_PROBE = 256;

interface MeasuredSize {
	width: number;
	height: number;
}

const measuredSizes = new WeakMap<Component, MeasuredSize>();
const boxRenderContext = new WeakMap<LayoutBox, RenderContext>();

function isFlowContainer(component: Component): component is Container {
	// Only transparent Containers (no override of render, no layout node) are flow.
	// Box etc. override render for padding/bg and must stay on the leaf path.
	return (
		component instanceof Container &&
		getLayoutNode(component) === undefined &&
		(component.render === Container.prototype.render || component instanceof TranscriptContainer)
	);
}

function transcriptOf(component: Component): TranscriptIndex | undefined {
	if (!(component instanceof TranscriptContainer)) return undefined;
	const index = component.transcriptIndex;
	if (index.length !== component.children.length) index.resync(component.children);
	return index;
}

function rememberHeight(component: Component, width: number, height: number): void {
	measuredSizes.set(component, { width, height });
	transcriptIndexFor(component)?.setMeasuredComponent(component, width, height);
}

function rememberedHeight(component: Component, width: number): number | undefined {
	const entry = measuredSizes.get(component);
	return entry && entry.width === width ? entry.height : undefined;
}

function estimateHeight(component: Component, width: number): number {
	const indexed = transcriptOf(component);
	if (indexed) {
		indexed.beginLayout(Math.max(1, Math.floor(width)));
		return indexed.totalHeight();
	}
	if (isFlowContainer(component)) {
		let total = 0;
		for (const child of component.children) total += estimateHeight(child, width);
		return total;
	}
	return rememberedHeight(component, width) ?? UNMEASURED_FLOW_CHILD_HEIGHT;
}

function isMeasured(component: Component, width: number): boolean {
	const indexed = transcriptOf(component);
	if (indexed) {
		indexed.beginLayout(Math.max(1, Math.floor(width)));
		return indexed.allMeasured();
	}
	if (isFlowContainer(component)) {
		for (const child of component.children) {
			if (!isMeasured(child, width)) return false;
		}
		return true;
	}
	return rememberedHeight(component, width) !== undefined;
}

function overlapHeight(component: Component, width: number): number {
	const estimated = estimateHeight(component, width);
	return isMeasured(component, width) ? estimated : Math.max(estimated, MAX_UNMEASURED_PROBE);
}

function intersect(a: LayoutRect, b: LayoutRect): LayoutRect {
	const x = Math.max(a.x, b.x);
	const y = Math.max(a.y, b.y);
	const right = Math.min(a.x + a.width, b.x + b.width);
	const bottom = Math.min(a.y + a.height, b.y + b.height);
	return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

function safeHeight(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function renderCached(context: LayoutContext, component: Component, width: number): string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	const lines = cachedComponentLines(context.retained, component, safeWidth);
	rememberHeight(component, safeWidth, lines.length);
	return lines;
}

function layoutFlowContainer(
	context: LayoutContext,
	container: Container,
	x: number,
	y: number,
	width: number,
	clip: LayoutRect,
	windowTop: number,
	windowBottom: number,
): LayoutBox {
	const box: LayoutBox = {
		component: container,
		rect: { x, y, width, height: 0 },
		clip,
		children: [],
		layer: 0,
	};
	if (context.retained.generationChanged(container)) container.invalidate();
	const indexed = transcriptOf(container);
	if (indexed) indexed.beginLayout(Math.max(1, Math.floor(width)));
	const start = indexed ? indexed.rangeForWindow(windowTop, windowBottom)[0] : 0;
	let contentY = indexed ? indexed.prefix(start) : 0;
	const mouseChildren: Array<{ component: Component; height: number }> = [];
	for (let index = start; index < container.children.length; index++) {
		const child = container.children[index]!;
		const childTop = indexed ? indexed.prefix(index) : contentY;
		// Measured heights replace estimates as we walk, so the window grows in this same pass.
		if (indexed && childTop >= windowBottom) break;
		const overlap = indexed ? indexed.overlapAt(index) : overlapHeight(child, width);
		const overlaps = childTop < windowBottom && childTop + overlap > windowTop;
		let height = indexed ? indexed.heightAt(index) : estimateHeight(child, width);
		let childBox: LayoutBox | undefined;
		if (overlaps) {
			if (isFlowContainer(child)) {
				childBox = layoutFlowContainer(
					context,
					child,
					x,
					y + childTop,
					width,
					clip,
					windowTop - childTop,
					windowBottom - childTop,
				);
				height = childBox.rect.height;
			} else {
				childBox = layoutComponent(context, child, x, y + childTop, width, undefined, clip);
				height = childBox.rect.height;
			}
			indexed?.setHeight(index, height);
		}
		if (childBox && childTop < windowBottom && childTop + height > windowTop) {
			box.children.push(withParent(childBox, box));
		}
		if (!indexed) {
			contentY += height;
			mouseChildren.push({ component: child, height });
		}
	}
	container.setMouseLayout(Math.max(1, Math.floor(width)), mouseChildren);
	contentY = indexed ? indexed.totalHeight() : contentY;
	box.rect.height = safeHeight(contentY);
	box.clip = intersect(clip, box.rect);
	for (const child of box.children) updateClips(child, box.clip);
	return box;
}

function collectVisibleLines(box: LayoutBox, contentOriginY: number, length: number): string[] {
	const total = Number.isFinite(length) ? Math.max(0, Math.floor(length)) : 0;
	const lines: string[] = [];
	lines.length = total;
	const fill = (node: LayoutBox): void => {
		if (node.lines) {
			const start = node.rect.y - contentOriginY;
			for (let index = 0; index < node.lines.length; index++) {
				const row = start + index;
				if (row >= 0 && row < total) lines[row] = node.lines[index]!;
			}
			return;
		}
		for (const child of node.children) fill(child);
	};
	fill(box);
	return lines;
}

function readFlowLine(ctx: RenderContext | undefined, component: Component, width: number, row: number): string {
	if (row < 0) return "";
	const safeWidth = Math.max(1, Math.floor(width));
	const indexed = transcriptOf(component);
	if (indexed) {
		indexed.beginLayout(safeWidth);
		const childIndex = indexed.indexAt(row);
		const child = (component as TranscriptContainer).children[childIndex];
		if (!child) return "";
		const offset = indexed.prefix(childIndex);
		if (row >= offset + indexed.heightAt(childIndex)) return "";
		if (!isFlowContainer(child) && rememberedHeight(child, safeWidth) === undefined) {
			const lines = cachedComponentLines(ctx, child, safeWidth);
			rememberHeight(child, safeWidth, lines.length);
			return lines[row - offset] ?? "";
		}
		return readFlowLine(ctx, child, safeWidth, row - offset);
	}
	if (isFlowContainer(component)) {
		let offset = 0;
		for (const child of component.children) {
			const height = estimateHeight(child, safeWidth);
			if (row < offset + height) {
				if (!isFlowContainer(child) && rememberedHeight(child, safeWidth) === undefined) {
					const lines = cachedComponentLines(ctx, child, safeWidth);
					rememberHeight(child, safeWidth, lines.length);
					return lines[row - offset] ?? "";
				}
				return readFlowLine(ctx, child, safeWidth, row - offset);
			}
			offset += height;
		}
		return "";
	}
	const lines = cachedComponentLines(ctx, component, safeWidth);
	rememberHeight(component, safeWidth, lines.length);
	return lines[row] ?? "";
}

function measureHeight(context: LayoutContext, component: Component, width: number): number {
	return renderCached(context, component, width).length;
}

function measureWidth(context: LayoutContext, component: Component, width: number): number {
	return renderCached(context, component, width).reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
}

function withParent(box: LayoutBox, parent: LayoutBox): LayoutBox {
	box.parent = parent;
	return box;
}

function translateBox(box: LayoutBox, deltaY: number): void {
	box.rect.y += deltaY;
	for (const child of box.children) translateBox(child, deltaY);
}

function updateClips(box: LayoutBox, parentClip: LayoutRect): void {
	box.clip = intersect(parentClip, box.rect);
	for (const child of box.children) updateClips(child, box.clip);
}

function layoutComponent(
	context: LayoutContext,
	component: Component,
	x: number,
	y: number,
	width: number,
	height: number | undefined,
	clip: LayoutRect,
): LayoutBox {
	const safeWidth = Math.max(1, Math.floor(width));
	const node = getLayoutNode(component);
	if (!node) {
		const lines = renderCached(context, component, safeWidth);
		const allocatedHeight = height === undefined ? lines.length : Math.max(0, Math.floor(height));
		let lineOffset = 0;
		if (lines.length > allocatedHeight && allocatedHeight > 0) {
			const cursorLine = lines.findIndex((line) => line.includes(CURSOR_MARKER));
			if (cursorLine >= allocatedHeight) lineOffset = cursorLine - allocatedHeight + 1;
		}
		return {
			component,
			rect: { x, y, width: safeWidth, height: allocatedHeight },
			clip: intersect(clip, { x, y, width: safeWidth, height: allocatedHeight }),
			children: [],
			lines,
			lineOffset,
			layer: 0,
		};
	}

	if (node.type === "scroll") {
		const contentWidth = node.state.getContentWidth(safeWidth);
		const viewportHeight = height === undefined ? undefined : Math.max(0, Math.floor(height));
		const flowChild =
			isFlowContainer(node.component) && viewportHeight !== undefined && !context.fullScrollContent
				? node.component
				: undefined;
		let childBox: LayoutBox | undefined;
		let scrollTop = node.state.scrollTop;
		if (flowChild && viewportHeight !== undefined) {
			const viewHeight = viewportHeight;
			// One pass once scrollTop settles: the index height is the content height.
			// Unmeasured children can still move follow-end scrollTop, so those frames keep probing.
			for (let pass = 0; pass < 4; pass++) {
				const estimated = estimateHeight(flowChild, contentWidth);
				node.state.updateLayout(estimated, viewHeight, context.requestRender);
				scrollTop = node.state.scrollTop;
				const windowTop = Math.max(0, scrollTop - FLOW_OVERSCAN_LINES);
				const windowBottom = scrollTop + viewHeight + FLOW_OVERSCAN_LINES;
				childBox = layoutFlowContainer(
					context,
					flowChild,
					x,
					y - scrollTop,
					contentWidth,
					clip,
					windowTop,
					windowBottom,
				);
				node.state.updateLayout(childBox.rect.height, viewHeight, context.requestRender);
				if (node.state.scrollTop === scrollTop) break;
			}
			scrollTop = node.state.scrollTop;
		} else {
			const previousScrollTop = node.state.scrollTop;
			childBox = layoutComponent(context, node.component, x, y - previousScrollTop, contentWidth, undefined, clip);
			node.state.updateLayout(childBox.rect.height, viewportHeight ?? childBox.rect.height, context.requestRender);
			translateBox(childBox, previousScrollTop - node.state.scrollTop);
			scrollTop = node.state.scrollTop;
		}
		if (!childBox) throw new Error("ScrollView layout produced no content");
		const contentHeight = safeHeight(childBox.rect.height);
		const resolvedViewportHeight = viewportHeight ?? contentHeight;
		const scrollView = node.state as ScrollView;
		if (node.state.primary || !context.primaryScrollView) context.primaryScrollView = scrollView;
		const rect = { x, y, width: safeWidth, height: resolvedViewportHeight };
		const childClip = intersect(clip, rect);
		childBox.parent = undefined;
		const box: LayoutBox = {
			component,
			rect,
			clip: childClip,
			children: [childBox],
			scrollView,
			scrollContentLines: context.fullScrollContent
				? renderCached(context, node.component, contentWidth)
				: flowChild
					? collectVisibleLines(childBox, y - scrollTop, contentHeight)
					: (childBox.lines ??
						// Flow content is windowed; materializing it here would re-render the
						// whole transcript every frame. Row readers fall back to readFlowLine.
						[]),
			layer: 0,
		};
		childBox.parent = box;
		updateClips(childBox, childClip);
		return box;
	}

	const entries = visibleStackEntries(node.entries, context.viewport);
	const gapTotal = Math.max(0, entries.length - 1) * node.gap;
	if (node.type === "vstack") {
		const intrinsicHeights = entries.map((entry) =>
			typeof entry.basis === "number" ? entry.basis : measureHeight(context, entry.component, safeWidth),
		);
		const sizes = allocateStackSizes(entries, intrinsicHeights, height, node.gap);
		const naturalHeight = sizes.reduce((sum, size) => sum + size, 0) + gapTotal;
		const allocatedHeight = height === undefined ? naturalHeight : Math.max(0, Math.floor(height));
		const rect = { x, y, width: safeWidth, height: allocatedHeight };
		const box: LayoutBox = {
			component,
			rect,
			clip: intersect(clip, rect),
			children: [],
			layer: 0,
		};
		let childY = y;
		for (let index = 0; index < entries.length; index++) {
			box.children.push(
				withParent(
					layoutComponent(context, entries[index]!.component, x, childY, safeWidth, sizes[index]!, box.clip),
					box,
				),
			);
			childY += sizes[index]! + node.gap;
		}
		return box;
	}

	const intrinsicWidths = entries.map((entry) =>
		typeof entry.basis === "number" ? entry.basis : measureWidth(context, entry.component, safeWidth),
	);
	const widths = allocateStackSizes(entries, intrinsicWidths, safeWidth, node.gap);
	const intrinsicHeights = entries.map((entry, index) =>
		measureHeight(context, entry.component, Math.max(1, widths[index]!)),
	);
	const allocatedHeight =
		height === undefined
			? intrinsicHeights.reduce((max, childHeight) => Math.max(max, childHeight), 0)
			: Math.max(0, height);
	const rect = { x, y, width: safeWidth, height: allocatedHeight };
	const box: LayoutBox = {
		component,
		rect,
		clip: intersect(clip, rect),
		children: [],
		layer: 0,
	};
	let childX = x;
	for (let index = 0; index < entries.length; index++) {
		const naturalChildHeight = intrinsicHeights[index]!;
		const childHeight = node.align === "stretch" ? allocatedHeight : Math.min(allocatedHeight, naturalChildHeight);
		let childY = y;
		if (node.align === "center") childY += Math.floor((allocatedHeight - childHeight) / 2);
		else if (node.align === "end") childY += allocatedHeight - childHeight;
		const childWidth = widths[index]!;
		if (childWidth === 0) {
			box.children.push({
				component: entries[index]!.component,
				rect: { x: childX, y: childY, width: 0, height: childHeight },
				clip: { x: childX, y: childY, width: 0, height: 0 },
				children: [],
				parent: box,
				layer: 0,
			});
		} else {
			box.children.push(
				withParent(
					layoutComponent(context, entries[index]!.component, childX, childY, childWidth, childHeight, box.clip),
					box,
				),
			);
		}
		childX += childWidth + node.gap;
	}
	return box;
}

function replaceScrollbarCell(
	line: string,
	column: number,
	totalWidth: number,
	replacement: string,
	preserveTargetBackground: boolean,
): string {
	if (isImageLine(line)) return line;

	const graphemeRange = getGraphemeCellRange(line, column);
	const start = graphemeRange?.start ?? column;
	const end = graphemeRange?.end ?? column + 1;
	const before = sliceByColumn(line, 0, start, true);
	const target = sliceByColumn(line, start, end - start, true);
	const after = sliceByColumn(line, end, Math.max(0, totalWidth - end), true);

	let targetPrefix = "";
	let targetIndex = 0;
	while (targetIndex < target.length) {
		const ansi = extractAnsiCode(target, targetIndex);
		if (!ansi) break;
		targetPrefix += ansi.code;
		targetIndex += ansi.length;
	}
	const beforePadding = " ".repeat(Math.max(0, start - visibleWidth(before)));
	const cellPaddingBefore = " ".repeat(Math.max(0, column - start));
	const cellPaddingAfter = " ".repeat(Math.max(0, end - column - 1));
	const targetStyle = `\x1b[0m\x1b]8;;\x07${preserveTargetBackground ? getActiveBackgroundAnsi(targetPrefix) : ""}`;
	return `${before}${beforePadding}${targetStyle}${cellPaddingBefore}${replacement}${cellPaddingAfter}${after}`;
}

export function getScrollbarGeometry(box: LayoutBox, includeHiddenAuto = false): ScrollbarGeometry | undefined {
	if (!box.scrollView || box.rect.width <= 0 || box.rect.height <= 0) return undefined;

	const mountedHeight = box.children[0]?.rect.height ?? box.scrollContentLines?.length ?? 0;
	const above = box.scrollView.virtualAboveRows;
	const contentHeight = mountedHeight + above;
	const trackHeight = box.rect.height;
	const canRevealHiddenAuto = includeHiddenAuto && box.scrollView.scrollbar === "auto" && contentHeight > trackHeight;
	if (!box.scrollView.isScrollbarVisible && !canRevealHiddenAuto) return undefined;

	const minThumbHeight = Math.min(2, trackHeight);
	const thumbHeight = Math.max(
		minThumbHeight,
		Math.min(trackHeight, Math.round((trackHeight * trackHeight) / contentHeight)),
	);
	const maxScrollTop = Math.max(0, contentHeight - trackHeight);
	const maxThumbTop = trackHeight - thumbHeight;
	const virtualScrollTop = box.scrollView.scrollTop + above;
	const thumbOffset = maxScrollTop === 0 ? 0 : Math.round((virtualScrollTop / maxScrollTop) * maxThumbTop);
	const column = box.rect.x + box.rect.width - 1;
	if (column < box.clip.x || column >= box.clip.x + box.clip.width) return undefined;

	return {
		column,
		trackTop: box.rect.y,
		trackHeight,
		thumbTop: box.rect.y + thumbOffset,
		thumbHeight,
		maxScrollTop,
	};
}

function paintScrollbar(box: LayoutBox, screen: string[], totalWidth: number): void {
	const geometry = getScrollbarGeometry(box);
	if (!geometry || !box.scrollView) return;

	for (let offset = 0; offset < geometry.trackHeight; offset++) {
		const row = geometry.trackTop + offset;
		if (row < box.clip.y || row >= box.clip.y + box.clip.height || row < 0 || row >= screen.length) continue;
		const isThumb = row >= geometry.thumbTop && row < geometry.thumbTop + geometry.thumbHeight;
		const replacement = isThumb
			? box.scrollView.scrollbarThumbStyle(box.scrollView.isScrollbarActive ? "█" : "┃")
			: box.scrollView.scrollbarTrackStyle("│");
		screen[row] = replaceScrollbarCell(
			screen[row] ?? "",
			geometry.column,
			totalWidth,
			replacement,
			box.scrollView.scrollbar !== "always",
		);
	}
}

function paintBox(box: LayoutBox, screen: string[], totalWidth: number): void {
	if (box.lines) {
		const offset = box.lineOffset ?? 0;
		const firstRow = Math.max(box.rect.y, box.clip.y, 0);
		const lastRow = Math.min(box.rect.y + box.rect.height, box.clip.y + box.clip.height, screen.length);
		for (let row = firstRow; row < lastRow; row++) {
			const sourceLine = box.lines[offset + row - box.rect.y];
			if (sourceLine === undefined) continue;
			let line = sourceLine.replace(OSC133_ZONE_PREFIX, "");
			const imageMetadata = getKittyImageMetadata(line);
			if (imageMetadata) {
				const clipBottom = Math.min(screen.length, box.clip.y + box.clip.height);
				const visibleRows = Math.min(imageMetadata.rows, clipBottom - row);
				if (visibleRows < imageMetadata.rows) line = cropKittyImageLine(line, 0, visibleRows);
			}
			// Fast path: a full-width box painting onto an untouched row can use the
			// source line reference directly. Compositing here would rebuild the row
			// string through ANSI/grapheme segmentation every frame; padding is
			// unnecessary because rows are written with erase-line and the final
			// width clamp still truncates over-wide lines.
			if (box.rect.x === 0 && box.rect.width >= totalWidth && (isImageLine(line) || !screen[row])) {
				screen[row] = line;
			} else {
				screen[row] = compositeTuiLine(screen[row] ?? "", line, box.rect.x, box.rect.width, totalWidth);
			}
		}
	}
	for (const child of box.children) paintBox(child, screen, totalWidth);

	if (box.scrollView && box.scrollContentLines && box.scrollView.scrollTop > 0 && box.rect.height > 0) {
		const minImageRow = Math.max(0, box.scrollView.scrollTop - FLOW_OVERSCAN_LINES);
		for (let imageRow = box.scrollView.scrollTop - 1; imageRow >= minImageRow; imageRow--) {
			const imageLine =
				box.scrollContentLines[imageRow] ??
				(box.children[0]
					? readFlowLine(
							boxRenderContext.get(box),
							box.children[0].component,
							box.children[0].rect.width,
							imageRow,
						)
					: undefined);
			if (imageLine === undefined) continue;
			const metadata = getKittyImageMetadata(imageLine);
			if (metadata) {
				const hiddenRows = box.scrollView.scrollTop - imageRow;
				if (hiddenRows < metadata.rows) {
					const visibleRows = Math.min(box.rect.height, metadata.rows - hiddenRows);
					const cropped = cropKittyImageLine(imageLine, hiddenRows, visibleRows);
					if (box.rect.x === 0 && box.rect.width >= totalWidth) screen[box.rect.y] = cropped;
				}
				break;
			}
			if (imageLine !== "") break;
		}
	}

	paintScrollbar(box, screen, totalWidth);
}

export function renderLayoutFrame(
	root: Component,
	width: number,
	height: number,
	requestRender: () => void,
	options?: {
		fullScrollContent?: boolean;
		retained?: RenderContext;
		/** Mutate scroll / boxes after layout, before the single paint pass. */
		afterLayout?: (tree: LayoutTree) => void;
	},
): LayoutFrame {
	const safeWidth = Math.max(1, Math.floor(width));
	const safeHeight = Math.max(1, Math.floor(height));
	const retained = options?.retained ?? new RenderContext();
	retained.beginFrame();
	const previousRendering = getRenderingContext();
	setRenderingContext(retained);
	try {
		const context: LayoutContext = {
			viewport: { width: safeWidth, height: safeHeight },
			retained,
			requestRender,
			primaryScrollView: undefined,
			fullScrollContent: options?.fullScrollContent === true,
		};
		const rootBox = layoutComponent(context, root, 0, 0, safeWidth, safeHeight, {
			x: 0,
			y: 0,
			width: safeWidth,
			height: safeHeight,
		});
		const tag = (box: LayoutBox): void => {
			boxRenderContext.set(box, retained);
			for (const child of box.children) tag(child);
		};
		tag(rootBox);
		const tree: LayoutTree = {
			root: rootBox,
			width: safeWidth,
			height: safeHeight,
			...(context.primaryScrollView === undefined ? {} : { primaryScrollView: context.primaryScrollView }),
		};
		options?.afterLayout?.(tree);
		const lines = Array.from({ length: safeHeight }, () => "");
		paintBox(rootBox, lines, safeWidth);
		return { ...tree, lines };
	} finally {
		retained.endFrame();
		setRenderingContext(previousRendering);
	}
}

/** Read one transcript row, measuring off-screen flow children on demand. */
export function getScrollContentLine(box: LayoutBox, row: number): string {
	const lines = box.scrollContentLines;
	if (lines && Object.hasOwn(lines, row)) return lines[row] ?? "";
	const content = box.children[0];
	if (!content) return lines?.[row] ?? "";
	return readFlowLine(boxRenderContext.get(box), content.component, content.rect.width, row);
}

function containsPoint(rect: LayoutRect, x: number, y: number): boolean {
	return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

/** Return the visual hit path from the deepest component to the layout root. */
export function getLayoutBoxesAt(frame: LayoutFrame, x: number, y: number): LayoutBox[] {
	const result: Array<{ box: LayoutBox; depth: number }> = [];
	const visit = (box: LayoutBox, depth: number): void => {
		if (!containsPoint(box.clip, x, y)) return;
		result.push({ box, depth });
		for (const child of box.children) visit(child, depth + 1);
	};
	visit(frame.root, 0);
	result.sort((a, b) => b.box.layer - a.box.layer || b.depth - a.depth);
	return result.map(({ box }) => box);
}

export function getScrollViewBox(frame: LayoutTree, scrollView: ScrollView): LayoutBox | undefined {
	const visit = (box: LayoutBox): LayoutBox | undefined => {
		if (box.scrollView === scrollView) return box;
		for (const child of box.children) {
			const match = visit(child);
			if (match) return match;
		}
		return undefined;
	};
	return visit(frame.root);
}


/** After scrollTop changes post-layout, shift content boxes to match before paint. */
export function realignScrollViewContent(
	tree: LayoutTree,
	scrollView: ScrollView,
	previousScrollTop: number,
): void {
	const box = getScrollViewBox(tree, scrollView);
	const child = box?.children[0];
	if (!box || !child) return;
	const delta = previousScrollTop - scrollView.scrollTop;
	if (delta === 0) return;
	translateBox(child, delta);
	updateClips(child, box.clip);
}

export function getScrollViewsAt(frame: LayoutFrame, x: number, y: number): ScrollView[] {
	const result: Array<{ scrollView: ScrollView; depth: number }> = [];
	const visit = (box: LayoutBox, depth: number): void => {
		if (!containsPoint(box.clip, x, y)) return;
		if (box.scrollView && containsPoint(box.rect, x, y)) result.push({ scrollView: box.scrollView, depth });
		for (const child of box.children) visit(child, depth + 1);
	};
	visit(frame.root, 0);
	result.sort((a, b) => b.depth - a.depth);
	return result.map((entry) => entry.scrollView);
}

/** Flatten a layout-aware component (or plain leaf) to document lines at `width`. */
export function renderLayoutDocument(component: Component, width: number): string[] {
	const node = getLayoutNode(component);
	if (!node) {
		return cachedComponentLines(getRenderingContext(), component, Math.max(1, width));
	}
	if (node.type === "scroll") {
		const safeWidth = Math.max(1, width);
		const contentWidth = node.state.getContentWidth(safeWidth);
		const retained = getRenderingContext();
		const lines = cachedComponentLines(retained, node.component, contentWidth);
		retained?.place(node.component, retained.placementOrigin(), lines.length);
		return contentWidth === safeWidth ? lines : lines.map((line) => `${line} `);
	}

	const safeWidth = Math.max(1, width);
	const viewport = { width: safeWidth, height: Number.MAX_SAFE_INTEGER };
	const entries = visibleStackEntries(node.entries, viewport);
	if (entries.length === 0) return [];

	const retained = getRenderingContext();
	const base = retained?.placementOrigin() ?? 0;

	if (node.type === "hstack") {
		const intrinsicWidths = entries.map((entry) => {
			if (typeof entry.basis === "number") return entry.basis;
			retained?.setPlacementOrigin(base);
			const lines = cachedComponentLines(retained, entry.component, safeWidth);
			return lines.reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
		});
		const widths = allocateStackSizes(entries, intrinsicWidths, safeWidth, node.gap);
		const rendered = entries.map((entry, index) => {
			retained?.setPlacementOrigin(base);
			return widths[index] === 0 ? [] : cachedComponentLines(retained, entry.component, widths[index]!);
		});
		const height = rendered.reduce((max, lines) => Math.max(max, lines.length), 0);
		const result = Array.from({ length: height }, () => "");
		let x = 0;
		for (let index = 0; index < rendered.length; index++) {
			const lines = rendered[index]!;
			const childWidth = widths[index]!;
			let offset = 0;
			if (node.align === "center") offset = Math.floor((height - lines.length) / 2);
			else if (node.align === "end") offset = height - lines.length;
			retained?.place(entries[index]!.component, base + offset, lines.length);
			for (let row = 0; row < lines.length; row++) {
				const target = row + offset;
				if (target < 0 || target >= result.length) continue;
				result[target] = compositeTuiLine(result[target]!, lines[row]!, x, childWidth, safeWidth);
			}
			x += childWidth + node.gap;
		}
		return result;
	}

	// vstack
	let measuredY = 0;
	const rendered = entries.map((entry, index) => {
		if (index > 0) measuredY += node.gap;
		retained?.setPlacementOrigin(base + measuredY);
		const lines = cachedComponentLines(retained, entry.component, safeWidth);
		measuredY += lines.length;
		return lines;
	});
	const sizes = allocateStackSizes(
		entries,
		rendered.map((lines) => lines.length),
		undefined,
		node.gap,
	);
	const lines: string[] = [];
	let y = 0;
	for (let index = 0; index < entries.length; index++) {
		if (index > 0) {
			for (let gap = 0; gap < node.gap; gap++) {
				lines.push("");
				y++;
			}
		}
		const childLines = rendered[index]!.slice(0, sizes[index]);
		retained?.place(entries[index]!.component, base + y, childLines.length);
		for (const line of childLines) lines.push(line);
		y += childLines.length;
		for (let padding = childLines.length; padding < sizes[index]!; padding++) {
			lines.push("");
			y++;
		}
	}
	return lines;
}
