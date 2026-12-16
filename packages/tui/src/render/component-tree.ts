import type { Component } from "../tui.ts";

const parents = new WeakMap<Component, Component | undefined>();

// Only stamps on the path to a component's own render root invalidate its rows.
export let treeRevision = 0;
export const invalidatedAt = new WeakMap<Component, number>();

export function invalidateSubtree(component: Component): void {
	invalidatedAt.set(component, ++treeRevision);
}

/** Record the parent used to bubble retained-mode dirty state. `undefined` detaches. */
export function linkComponentParent(child: Component, parent: Component | undefined): void {
	if (parents.get(child) === parent) return;
	// Keep a weak key on detach. Stamp only a moved or remounted subtree, not every
	// fresh message or every discarded child when clearing a long transcript.
	if (parent && parents.has(child)) invalidateSubtree(child);
	parents.set(child, parent);
}

export function componentParent(child: Component): Component | undefined {
	return parents.get(child);
}
