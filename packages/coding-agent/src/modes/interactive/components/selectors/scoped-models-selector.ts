import type { Model } from "pi-ai";
import {
	centeredVisibleRange,
	clampIndex,
	Container,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	Input,
	Key,
	matchesKey,
	Spacer,
	Text,
	wrapStep,
} from "pi-tui";
import { getDistinctModelName, getModelSearchText } from "../../view/model-search.ts";
import { theme } from "../../../../ui-kit/theme/theme.ts";
import { DynamicBorder } from "../chrome/dynamic-border.ts";
import { keyDisplayText } from "../../../../ui-kit/keybinding-hints.ts";

interface ModelItem {
	fullId: string;
	model: Model<any> | undefined;
	enabled: boolean;
}

export interface ModelsConfig {
	allModels: Model<any>[];
	enabledModelIds: string[] | null;
	refreshStatus?: string;
}

export interface ModelsCallbacks {
	/** Called whenever the enabled model set or order changes (session-only, no persist) */
	onChange: (enabledModelIds: string[] | null) => void | Promise<void>;
	/** Called when user wants to persist current selection to settings */
	onPersist: (enabledModelIds: string[] | null) => void | Promise<void>;
	onCancel: () => void;
}

/**
 * Component for enabling/disabling models for Ctrl+P cycling.
 * Changes are session-only until explicitly persisted with Ctrl+S.
 */
export class ScopedModelsSelectorComponent extends Container implements Focusable {
	private modelsById: Map<string, Model<any>> = new Map();
	private allIds: string[] = [];
	// null enables everything. Explicit lists are owned here and copied at the callback boundary.
	private enabledIds: string[] | null = null;
	private items: ModelItem[] = [];
	private filteredItems: ModelItem[] = [];
	private selectedIndex = 0;
	private searchInput: Input;

	// Focusable implementation - propagate to searchInput for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}
	private listContainer: Container;
	private footerText: Text;
	private callbacks: ModelsCallbacks;
	private maxVisible = 8;
	private isDirty = false;
	private refreshStatusText?: Text;

	constructor(config: ModelsConfig, callbacks: ModelsCallbacks) {
		super();
		this.callbacks = callbacks;

		// Header
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("accent", theme.bold("Model Configuration")), 0, 0));
		this.addChild(
			new Text(theme.fg("muted", `Session-only. ${keyDisplayText("app.models.save")} to save to settings.`), 0, 0),
		);
		this.addChild(new Spacer(1));

		// Search input
		this.searchInput = new Input();
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		// List container
		this.listContainer = new Container();
		this.addChild(this.listContainer);

		// Footer hint
		this.addChild(new Spacer(1));
		if (config.refreshStatus) {
			this.refreshStatusText = new Text(theme.fg("muted", `  ${config.refreshStatus}`), 0, 0);
			this.addChild(this.refreshStatusText);
		}
		this.footerText = new Text("", 0, 0);
		this.addChild(this.footerText);

		this.addChild(new DynamicBorder());
		this.updateModels(config.allModels, config.enabledModelIds);
	}

	updateModels(models: readonly Model<any>[], enabledModelIds?: string[] | null): void {
		const selectedId = this.filteredItems[this.selectedIndex]?.fullId;
		if (enabledModelIds !== undefined) this.enabledIds = enabledModelIds?.slice() ?? null;
		this.modelsById.clear();
		this.allIds = [];
		for (const model of models) {
			const fullId = `${model.provider}/${model.id}`;
			this.modelsById.set(fullId, model);
			this.allIds.push(fullId);
		}
		this.refresh(selectedId);
	}

	setRefreshStatus(message: string, kind: "muted" | "success" | "warning"): void {
		this.refreshStatusText?.setText(theme.fg(kind, `  ${message}`));
	}

	private getFooterText(): string {
		let unavailableCount = 0;
		if (this.enabledIds) {
			for (const id of this.enabledIds) {
				if (!this.modelsById.has(id)) unavailableCount++;
			}
		}
		const enabledCount = (this.enabledIds?.length ?? this.allIds.length) - unavailableCount;
		const allEnabled = this.enabledIds === null;
		const countText = allEnabled
			? "all enabled"
			: `${enabledCount}/${this.allIds.length} enabled${unavailableCount ? ` · ${unavailableCount} unavailable` : ""}`;
		const parts = [
			`${keyDisplayText("tui.select.confirm")} toggle`,
			`${keyDisplayText("app.models.enableAll")} all`,
			`${keyDisplayText("app.models.clearAll")} clear`,
			`${keyDisplayText("app.models.toggleProvider")} provider`,
			`${keyDisplayText("app.models.reorderUp")}/${keyDisplayText("app.models.reorderDown")} reorder`,
			`${keyDisplayText("app.models.save")} save`,
			countText,
		];
		return this.isDirty
			? theme.fg("dim", `  ${parts.join(" · ")} `) + theme.fg("warning", "(unsaved)")
			: theme.fg("dim", `  ${parts.join(" · ")}`);
	}

	/** Keep explicit order (including unavailable IDs) ahead of the remaining catalog. */
	private refresh(selectedId?: string): void {
		this.items = (this.enabledIds ?? this.allIds).map((fullId) => ({
			fullId,
			model: this.modelsById.get(fullId),
			enabled: true,
		}));
		if (this.enabledIds) {
			const enabled = new Set(this.enabledIds);
			for (const fullId of this.allIds) {
				if (!enabled.has(fullId)) this.items.push({ fullId, model: this.modelsById.get(fullId), enabled: false });
			}
		}
		this.filterItems(selectedId);
		this.footerText.setText(this.getFooterText());
	}

	private filterItems(selectedId?: string): void {
		const query = this.searchInput.getValue();
		this.filteredItems = query
			? fuzzyFilter(this.items, query, (item) => (item.model ? getModelSearchText(item.model) : item.fullId))
			: this.items;
		const index = selectedId ? this.filteredItems.findIndex((item) => item.fullId === selectedId) : -1;
		this.selectedIndex = index >= 0 ? index : clampIndex(this.selectedIndex, this.filteredItems.length);
		this.updateList();
	}

	private enableAll(targetIds: string[], enabled = new Set(this.enabledIds)): void {
		if (!this.enabledIds) return;
		for (const id of targetIds) {
			if (enabled.has(id)) continue;
			enabled.add(id);
			this.enabledIds.push(id);
		}
		if (this.enabledIds.length === this.allIds.length && this.enabledIds.every((id) => this.modelsById.has(id))) {
			this.enabledIds = null;
		}
	}

	private clearAll(targetIds?: string[]): void {
		const targets = new Set(targetIds);
		this.enabledIds = targetIds ? (this.enabledIds ?? this.allIds).filter((id) => !targets.has(id)) : [];
	}

	private notifyChange(): void {
		this.isDirty = true;
		this.refresh();
		this.callbacks.onChange(this.enabledIds?.slice() ?? null);
	}

	private updateList(): void {
		this.listContainer.clear();

		if (this.filteredItems.length === 0) {
			this.listContainer.addChild(new Text(theme.fg("muted", "  No matching models"), 0, 0));
			return;
		}

		const { startIndex, endIndex } = centeredVisibleRange(this.selectedIndex, this.filteredItems.length, this.maxVisible);
		for (let i = startIndex; i < endIndex; i++) {
			const item = this.filteredItems[i]!;
			const isSelected = i === this.selectedIndex;
			const prefix = isSelected ? theme.fg("accent", "→ ") : "  ";
			const id = item.model?.id ?? item.fullId;
			const styledId = item.model ? id : theme.strikethrough(id);
			const modelText = isSelected ? theme.fg("accent", styledId) : styledId;
			const name = item.model ? getDistinctModelName(item.model) : undefined;
			const nameText = name ? theme.fg("muted", ` (${name})`) : "";
			const providerBadge = theme.fg("muted", item.model ? ` [${item.model.provider}]` : " [unavailable]");
			const status = item.model && item.enabled ? theme.fg("accent", "✓ ") : "  ";
			this.listContainer.addChild(new Text(`${prefix}${status}${modelText}${nameText}${providerBadge}`, 0, 0));
		}

		// Add scroll indicator if needed
		if (startIndex > 0 || endIndex < this.filteredItems.length) {
			this.listContainer.addChild(
				new Text(theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filteredItems.length})`), 0, 0),
			);
		}

		const selected = this.filteredItems[this.selectedIndex];
		this.listContainer.addChild(new Spacer(1));
		this.listContainer.addChild(
			new Text(theme.fg("muted", `  ${selected.model ? `Model Name: ${selected.model.name}` : "Model unavailable"}`), 0, 0),
		);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();

		// Navigation
		const up = kb.matches(data, "tui.select.up");
		if (up || kb.matches(data, "tui.select.down")) {
			if (this.filteredItems.length === 0) return;
			this.selectedIndex = wrapStep(this.selectedIndex, this.filteredItems.length, up ? -1 : 1);
			this.updateList();
			return;
		}

		const item = this.filteredItems[this.selectedIndex];
		const ids = this.enabledIds;
		const reorderUp = kb.matches(data, "app.models.reorderUp");
		if (reorderUp || kb.matches(data, "app.models.reorderDown")) {
			if (!ids || !item?.enabled) return;
			const delta = reorderUp ? -1 : 1;
			const index = ids.indexOf(item.fullId);
			const next = index + delta;
			if (next < 0 || next >= ids.length) return;
			[ids[index], ids[next]] = [ids[next], ids[index]];
			this.selectedIndex += delta;
			this.notifyChange();
			return;
		}

		if (kb.matches(data, "tui.select.confirm")) {
			if (!item) return;
			if (ids && item.enabled) ids.splice(ids.indexOf(item.fullId), 1);
			else if (item.enabled) this.clearAll([item.fullId]);
			else this.enableAll([item.fullId]);
			this.notifyChange();
			return;
		}

		const enable = kb.matches(data, "app.models.enableAll");
		if (enable || kb.matches(data, "app.models.clearAll")) {
			const targets = this.searchInput.getValue() ? this.filteredItems.map((row) => row.fullId) : undefined;
			if (enable) this.enableAll(targets ?? this.allIds);
			else this.clearAll(targets);
			this.notifyChange();
			return;
		}

		if (kb.matches(data, "app.models.toggleProvider")) {
			if (!item?.model) return;
			const provider = item.model.provider;
			const targets = this.allIds.filter((id) => this.modelsById.get(id)?.provider === provider);
			const enabled = new Set(ids);
			if (ids && targets.some((id) => !enabled.has(id))) this.enableAll(targets, enabled);
			else this.clearAll(targets);
			this.notifyChange();
			return;
		}

		// Save/persist to settings
		if (kb.matches(data, "app.models.save")) {
			this.callbacks.onPersist(ids?.slice() ?? null);
			this.isDirty = false;
			this.footerText.setText(this.getFooterText());
			return;
		}

		// Ctrl+C - clear search or cancel if empty
		if (matchesKey(data, Key.ctrl("c"))) {
			if (this.searchInput.getValue()) {
				this.searchInput.setValue("");
				this.filterItems();
			} else {
				this.callbacks.onCancel();
			}
			return;
		}

		// Escape - cancel
		if (matchesKey(data, Key.escape)) {
			this.callbacks.onCancel();
			return;
		}

		// Pass everything else to search input
		this.searchInput.handleInput(data);
		this.filterItems();
	}

	getSearchInput(): Input {
		return this.searchInput;
	}
}
