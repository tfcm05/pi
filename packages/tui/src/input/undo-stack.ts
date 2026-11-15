/**
 * Generic undo stack with clone-on-push semantics.
 *
 * Stores clones of state snapshots. The clone function defaults to
 * structuredClone. Popped snapshots are returned directly (no re-cloning)
 * since they are already detached.
 */
export class UndoStack<S> {
	private stack: S[] = [];
	private readonly clone: (state: S) => S;

	constructor(clone: (state: S) => S = (state) => structuredClone(state)) {
		this.clone = clone;
	}

	/** Push a clone of the given state onto the stack. */
	push(state: S): void {
		this.stack.push(this.clone(state));
	}

	/** Pop and return the most recent snapshot, or undefined if empty. */
	pop(): S | undefined {
		return this.stack.pop();
	}

	/** Remove all snapshots. */
	clear(): void {
		this.stack.length = 0;
	}

	get length(): number {
		return this.stack.length;
	}
}
