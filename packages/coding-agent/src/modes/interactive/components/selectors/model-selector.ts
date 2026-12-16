import { type Api, type Model, modelsAreEqual } from "pi-ai";
import { clampIndex, fuzzyFilter, getKeybindings, type Input, Spacer, Text, type TUI, wrapStep } from "pi-tui";
import type { ModelRuntime } from "../../../../models/routing/model-runtime.ts";
import { refreshModelCatalogs } from "../../view/model-catalog-refresh.ts";
import { getDistinctModelName, getModelSelectorSearchText } from "../../view/model-search.ts";
import { theme } from "../../../../ui-kit/theme/theme.ts";
import { DynamicBorder } from "../chrome/dynamic-border.ts";
import { keyDisplayText, keyHint } from "../../../../ui-kit/keybinding-hints.ts";
import { handleSearchInput, SearchSelector } from "./search-input.ts";
import { SelectorRows } from "./selector-rows.ts";

interface ScopedModelItem {
	model: Model<any>;
	thinkingLevel?: string;
}

interface DefaultModelReference {
	provider: string;
	id: string;
}

type ModelScope = "all" | "scoped";

/**
 * Component that renders a model selector with search
 */
export class ModelSelectorComponent extends SearchSelector {
	private readonly rows = new SelectorRows(10);
	private allModels: Model<Api>[] = [];
	private scopedModels: Model<Api>[];
	private filteredModels: Model<Api>[] = [];
	private filteredQuery = "";
	private readonly searchTexts = new Map<Model<Api>, { provider: string; id: string; name: string; text: string }>();
	private selectedIndex = 0;
	private currentModel?: Model<any>;
	private modelRuntime: ModelRuntime;
	private onSelectCallback: (model: Model<any>) => void;
	private onSelectAsDefaultCallback?: (model: Model<any>) => void;
	private onCancelCallback: () => void;
	private errorMessage?: string;
	private refreshStatusMessage = "Refreshing model catalogs…";
	private refreshStatusSuccess = false;
	private tui: TUI;
	private defaultModel?: DefaultModelReference;
	private scope: ModelScope = "all";
	private scopeText?: Text;
	private scopeHintText?: Text;
	private readonly refreshAbortController = new AbortController();
	private refreshTimeout?: ReturnType<typeof setTimeout>;
	private closed = false;

	constructor(
		tui: TUI,
		currentModel: Model<any> | undefined,
		modelRuntime: ModelRuntime,
		scopedModels: ReadonlyArray<ScopedModelItem>,
		onSelect: (model: Model<any>) => void,
		onCancel: () => void,
		initialSearchInput?: string,
		onSelectAsDefault?: (model: Model<any>) => void,
		defaultModel?: DefaultModelReference,
	) {
		super(initialSearchInput);

		this.tui = tui;
		this.currentModel = currentModel;
		this.modelRuntime = modelRuntime;
		this.scopedModels = scopedModels.map(({ model }) => model);
		this.defaultModel = defaultModel;
		this.scope = scopedModels.length > 0 ? "scoped" : "all";
		this.onSelectCallback = onSelect;
		this.onSelectAsDefaultCallback = onSelectAsDefault;
		this.onCancelCallback = onCancel;

		// Add top border
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		// Add hint about model filtering
		if (scopedModels.length > 0) {
			this.scopeText = new Text(this.getScopeText(), 0, 0);
			this.addChild(this.scopeText);
			this.scopeHintText = new Text(this.getScopeHintText(), 0, 0);
			this.addChild(this.scopeHintText);
		} else {
			const hintText = "Only showing models from configured providers. Use /login to add providers.";
			this.addChild(new Text(theme.fg("warning", hintText), 0, 0));
		}
		this.addChild(new Spacer(1));

		this.searchInput.onSubmit = () => this.handleSelect();
		this.addChild(this.searchInput);

		this.addChild(new Spacer(1));

		this.addChild(this.rows);

		this.addChild(new Spacer(1));

		// Hint
		if (this.onSelectAsDefaultCallback) {
			this.addChild(
				new Text(
					theme.fg(
						"dim",
						`  ${keyDisplayText("tui.select.confirm")} to select · ${keyDisplayText("app.models.save")} to set as default · ${keyDisplayText("tui.select.cancel")} to cancel`,
					),
					0,
					0,
				),
			);
		}

		// Add bottom border
		this.addChild(new DynamicBorder());

		// Render the current snapshot immediately, then refresh in the background.
		this.loadModelsFromSnapshot();
		this.tui.requestRender();
		void this.refreshModels();
	}

	private loadModelsFromSnapshot(): void {
		this.searchTexts.clear();
		const current: Model<Api>[] = [];
		const defaults: Model<Api>[] = [];
		const others: Model<Api>[] = [];
		for (const model of this.modelRuntime.getAvailableSnapshot()) {
			if (modelsAreEqual(this.currentModel, model)) current.push(model);
			else if (this.isDefaultModel(model)) defaults.push(model);
			else others.push(model);
		}

		// Collate providers once. Distinct names can compare equal; in that case a stable
		// model sort keeps their rows interleaved in the original snapshot order.
		const groups = Map.groupBy(others, (model) => model.provider);
		const providers = [...groups.keys()].sort((a, b) => a.localeCompare(b));
		const tied = providers.some((provider, i) => i > 0 && provider.localeCompare(providers[i - 1]) === 0);
		const sorted = tied
			? others.sort((a, b) => a.provider.localeCompare(b.provider))
			: providers.flatMap((provider) => groups.get(provider)!);
		this.allModels = current.concat(defaults, sorted);
		this.scopedModels = this.scopedModels.map((model) => this.modelRuntime.getModel(model.provider, model.id) ?? model);
		this.filterModels(true);
	}

	private async refreshModels(): Promise<void> {
		const timeoutMs = 15_000;
		let timedOut = false;
		this.refreshTimeout = setTimeout(() => {
			timedOut = true;
			this.refreshAbortController.abort();
		}, timeoutMs);
		try {
			const result = await refreshModelCatalogs(this.modelRuntime, this.refreshAbortController.signal);
			if (this.closed) return;
			this.refreshStatusMessage = "";
			if (result.aborted && timedOut) {
				this.errorMessage = "Model refresh timed out; showing cached models.";
			} else if (result.errors.size === 1) {
				this.errorMessage = `Could not refresh ${result.errors.keys().next().value}; showing cached models.`;
			} else if (result.errors.size > 1) {
				this.errorMessage = `Could not refresh ${result.errors.size} model catalogs (${[...result.errors.keys()].join(", ")}); showing cached models.`;
			} else {
				this.errorMessage = this.modelRuntime.getError();
				if (!this.errorMessage) {
					this.refreshStatusMessage = "Model catalogs refreshed.";
					this.refreshStatusSuccess = true;
				}
			}
			this.loadModelsFromSnapshot();
			this.tui.requestRender();
		} catch (error) {
			if (this.closed) return;
			this.refreshStatusMessage = "";
			this.errorMessage = timedOut
				? "Model refresh timed out; showing cached models."
				: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`;
			this.updateList();
			this.tui.requestRender();
		} finally {
			if (this.refreshTimeout) clearTimeout(this.refreshTimeout);
		}
	}

	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.refreshTimeout) clearTimeout(this.refreshTimeout);
		this.refreshAbortController.abort();
	}

	private getScopeText(): string {
		const allText = this.scope === "all" ? theme.fg("accent", "all") : theme.fg("muted", "all");
		const scopedText = this.scope === "scoped" ? theme.fg("accent", "scoped") : theme.fg("muted", "scoped");
		return `${theme.fg("muted", "Scope: ")}${allText}${theme.fg("muted", " | ")}${scopedText}`;
	}

	private getScopeHintText(): string {
		return keyHint("tui.input.tab", "scope") + theme.fg("muted", " (all/scoped)");
	}

	private isDefaultModel(model: Model<Api>): boolean {
		return this.defaultModel?.provider === model.provider && this.defaultModel.id === model.id;
	}

	private isDefaultSearch(query: string): boolean {
		const normalized = query.trim().toLowerCase();
		return normalized.length > 0 && "default".startsWith(normalized);
	}

	private filterModels(preselectCurrent = false): void {
		const models = this.scope === "scoped" ? this.scopedModels : this.allModels;
		const query = this.searchInput.getValue();
		this.filteredQuery = query;
		if (query) {
			const filtered = fuzzyFilter(models, query, (model) => {
				const { provider, id, name } = model;
				let cached = this.searchTexts.get(model);
				if (!cached || cached.provider !== provider || cached.id !== id || cached.name !== name) {
					cached = { provider, id, name, text: getModelSelectorSearchText(model).toLowerCase() };
					this.searchTexts.set(model, cached);
				}
				return this.isDefaultModel(model) ? `${cached.text} default` : cached.text;
			});
			if (this.defaultModel && this.isDefaultSearch(query)) {
				this.filteredModels = [
					...models.filter((model) => this.isDefaultModel(model)),
					...filtered.filter((model) => !this.isDefaultModel(model)),
				];
			} else {
				this.filteredModels = filtered;
			}
			this.selectedIndex = 0;
		} else {
			this.filteredModels = models;
			// A catalog or scope change preselects the current model; clearing a query keeps the row.
			const current = preselectCurrent ? models.findIndex((model) => modelsAreEqual(this.currentModel, model)) : -1;
			this.selectedIndex = current >= 0 ? current : clampIndex(this.selectedIndex, models.length);
		}
		this.updateList();
	}

	private updateList(): void {
		const footer: (string | null)[] = [];
		if (this.errorMessage) {
			for (const line of this.errorMessage.split("\n")) footer.push(theme.fg("error", line));
		} else if (this.filteredModels.length === 0) {
			footer.push(theme.fg("muted", "  No matching models"));
		} else {
			footer.push(null, theme.fg("muted", `  Model Name: ${this.filteredModels[this.selectedIndex].name}`));
		}
		if (this.refreshStatusMessage) {
			footer.push(null, theme.fg(this.refreshStatusSuccess ? "success" : "muted", `  ${this.refreshStatusMessage}`));
		}

		this.rows.update(this.filteredModels, this.selectedIndex, footer, (item, isSelected) => {
			const isCurrent = modelsAreEqual(this.currentModel, item);
			const defaultBadge = this.isDefaultModel(item) ? theme.fg("muted", " · default") : "";

			const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
			const currentMarker = isCurrent ? theme.fg("accent", "✓ ") : "  ";
			const modelText = isSelected ? theme.fg("accent", item.id) : item.id;
			const name = getDistinctModelName(item);
			const nameText = name ? theme.fg("muted", ` (${name})`) : "";
			const providerBadge = theme.fg("muted", `[${item.provider}]`);
			return `${cursor}${currentMarker}${modelText}${nameText} ${providerBadge}${defaultBadge}`;
		});
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.input.tab")) {
			if (this.scopedModels.length > 0) {
				this.scope = this.scope === "all" ? "scoped" : "all";
				this.selectedIndex = 0;
				this.filterModels(true);
				this.scopeText?.setText(this.getScopeText());
				this.scopeHintText?.setText(this.getScopeHintText());
			}
			return;
		}

		const up = kb.matches(keyData, "tui.select.up");
		if (up || kb.matches(keyData, "tui.select.down")) {
			if (this.filteredModels.length < 2) return;
			this.selectedIndex = wrapStep(this.selectedIndex, this.filteredModels.length, up ? -1 : 1);
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.confirm")) {
			this.handleSelect();
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.dispose();
			this.onCancelCallback();
		} else if (kb.matches(keyData, "app.models.save") && this.onSelectAsDefaultCallback) {
			this.handleSelect(true);
		} else if (handleSearchInput(this.searchInput, keyData, this.filteredQuery)) {
			this.filterModels();
		}
	}

	private handleSelect(asDefault = false): void {
		const model = this.filteredModels[this.selectedIndex];
		if (!model) return;
		this.dispose();
		if (asDefault) this.onSelectAsDefaultCallback?.(model);
		else this.onSelectCallback(model);
	}

	getSearchInput(): Input {
		return this.searchInput;
	}
}
