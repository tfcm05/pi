import { linkComponentParent } from "../../render/component-tree.ts";
import { cachedComponentLines, getRenderingContext, markComponentDirty } from "../../render/render-context.ts";
import {
	type Component,
	dispatchMouseEvent,
	type TuiMouseDispatchResult,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "../../tui.ts";

export type MouseRegionHandler = (event: TuiMouseEvent) => TuiMouseEventResult | undefined;

/** Adds mouse handling to an existing component without changing its rendering. */
export class MouseRegion implements Component {
	private readonly child: Component;
	private readonly onMouse: MouseRegionHandler;

	constructor(child: Component, onMouse: MouseRegionHandler) {
		this.child = child;
		linkComponentParent(child, this);
		this.onMouse = onMouse;
	}

	render(width: number): string[] {
		const retained = getRenderingContext();
		const lines = cachedComponentLines(retained, this.child, width);
		retained?.place(this.child, retained.placementOrigin(), lines.length);
		return lines;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | TuiMouseEventResult | undefined {
		const childResult = dispatchMouseEvent(this.child, event);
		return childResult ?? this.onMouse(event);
	}

	invalidate(): void {
		markComponentDirty(this);
		this.child.invalidate();
	}
}
