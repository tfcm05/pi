import { Container, type Focusable, Input } from "pi-tui";

/** Keep IME focus on the input that renders the cursor, not on the result list. */
export abstract class SearchSelector extends Container implements Focusable {
	protected readonly searchInput = new Input();

	constructor(initialQuery?: string) {
		super();
		if (initialQuery) this.searchInput.setValue(initialQuery);
	}

	get focused(): boolean {
		return this.searchInput.focused;
	}

	set focused(value: boolean) {
		this.searchInput.focused = value;
	}
}

/**
 * Forward cursor movement and partial pastes, but only refilter when the query changes.
 * Selectors exposing getSearchInput() compare against the last filter to catch external setValue().
 */
export function handleSearchInput(input: Input, data: string, previous = input.getValue()): boolean {
	input.handleInput(data);
	return input.getValue() !== previous;
}
