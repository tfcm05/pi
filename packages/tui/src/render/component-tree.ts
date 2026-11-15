import type { Component } from "../tui.ts";

const parents = new WeakMap<Component, Component>();

/** Record the parent used to bubble retained-mode dirty state. `undefined` detaches. */
export function linkComponentParent(child: Component, parent: Component | undefined): void {
	if (parent) parents.set(child, parent);
	else parents.delete(child);
}

export function componentParent(child: Component): Component | undefined {
	return parents.get(child);
}
