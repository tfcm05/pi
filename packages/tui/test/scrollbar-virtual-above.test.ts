import assert from "node:assert/strict";
import { test } from "node:test";
import { ScrollView, Text } from "../src/index.ts";
import { getScrollbarGeometry, type LayoutBox, type LayoutRect } from "../src/render/layout.ts";

function geometry(mounted: number, track: number, scrollTop: number, above?: number) {
	const scrollView = new ScrollView(new Text(""), { scrollbar: "always" });
	if (above !== undefined) scrollView.virtualAbove = () => above;
	scrollView.updateLayout(mounted, track, () => {});
	scrollView.scrollTo(scrollTop);
	const rect: LayoutRect = { x: 0, y: 1, width: 20, height: track };
	const box: LayoutBox = {
		component: scrollView,
		rect,
		clip: { x: 0, y: 0, width: 40, height: track + 2 },
		children: [
			{
				component: scrollView,
				rect: { x: 0, y: 1, width: 19, height: mounted },
				clip: rect,
				children: [],
				layer: 1,
			},
		],
		scrollView,
		layer: 0,
	};
	const result = getScrollbarGeometry(box);
	assert.ok(result);
	return result;
}

test("above = 0 matches mounted-only scrollbar geometry", () => {
	const omitted = geometry(80, 20, 30);
	const zero = geometry(80, 20, 30, 0);
	assert.deepEqual(zero, omitted);

	const track = 20;
	const content = 80;
	const thumb = Math.max(Math.min(2, track), Math.min(track, Math.round((track * track) / content)));
	const maxScroll = content - track;
	const maxThumb = track - thumb;
	assert.equal(omitted.thumbHeight, thumb);
	assert.equal(omitted.maxScrollTop, maxScroll);
	assert.equal(omitted.thumbTop, 1 + Math.round((30 / maxScroll) * maxThumb));
});

test("above > 0 shrinks the thumb and hangs it below the track top", () => {
	const track = 20;
	const mounted = 40;
	const above = 80;
	const atTop = geometry(mounted, track, 0, above);
	const content = mounted + above;
	const thumb = Math.max(Math.min(2, track), Math.min(track, Math.round((track * track) / content)));
	const maxScroll = content - track;
	const maxThumb = track - thumb;
	assert.equal(atTop.thumbHeight, thumb);
	assert.equal(atTop.maxScrollTop, maxScroll);
	assert.equal(atTop.thumbTop, 1 + Math.round((above / maxScroll) * maxThumb));
	assert.ok(atTop.thumbTop > 1);

	const atBottom = geometry(mounted, track, mounted - track, above);
	assert.equal(atBottom.thumbTop, 1 + maxThumb);
});

test("a drag coordinate inside the unmounted prefix clamps into the mounted range", () => {
	const scrollView = new ScrollView(new Text(""), { scrollbar: "always" });
	scrollView.virtualAbove = () => 80;
	scrollView.updateLayout(40, 20, () => {});
	const virtualMax = 40 + 80 - 20;
	scrollView.scrollTo(0 - scrollView.virtualAboveRows);
	assert.equal(scrollView.scrollTop, 0);
	scrollView.scrollTo(virtualMax - scrollView.virtualAboveRows);
	assert.equal(scrollView.scrollTop, 20);
});
