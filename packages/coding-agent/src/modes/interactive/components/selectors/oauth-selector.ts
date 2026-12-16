import type { ApiKeyAuth, AuthCheck, OAuthAuth } from "pi-ai";
import { clampIndex, fuzzyFilter, getKeybindings, Spacer, Text } from "pi-tui";
import { theme } from "../../../../ui-kit/theme/theme.ts";
import { DynamicBorder } from "../chrome/dynamic-border.ts";
import { handleSearchInput, SearchSelector } from "./search-input.ts";
import { SelectorRows } from "./selector-rows.ts";

export type AuthSelectorProvider = {
	id: string;
	name: string;
	authType: "oauth" | "api_key";
	method?: ApiKeyAuth | OAuthAuth;
	status?: AuthCheck;
	/**
	 * Whether the provider's OAuth sign-in is backed by a subscription. `false` labels it as an account;
	 * unset keeps the "subscription" label.
	 */
	subscription?: boolean;
};

export function formatAuthSelectorProviderType(
	authType: AuthSelectorProvider["authType"],
	subscription?: boolean,
): string {
	if (authType === "api_key") return "API key";
	return subscription === false ? "account" : "subscription";
}

/** Themed suffix describing whether and how a login option is configured, for example " ✓ configured". */
export function formatAuthSelectorProviderStatus(provider: AuthSelectorProvider): string {
	if (!provider.status) return theme.fg("muted", " • not configured");
	if (provider.status.type !== provider.authType) {
		const label = `${formatAuthSelectorProviderType(provider.status.type, provider.subscription)} configured`;
		return theme.fg("muted", " • ") + theme.fg("warning", label);
	}
	if (
		!provider.status.source ||
		provider.status.source === "OAuth" ||
		provider.status.source === "stored credential"
	) {
		return theme.fg("success", " ✓ configured");
	}
	const source = /^[A-Z][A-Z0-9_]*(?:, [A-Z][A-Z0-9_]*)*$/.test(provider.status.source)
		? `env: ${provider.status.source}`
		: provider.status.source;
	return theme.fg("success", ` ✓ ${source}`);
}

/**
 * Component that renders an auth provider selector
 */
export class OAuthSelectorComponent extends SearchSelector {
	private readonly rows = new SelectorRows(8, "clip");
	private allProviders: AuthSelectorProvider[];
	private filteredProviders: AuthSelectorProvider[];
	private selectedIndex: number = 0;
	private mode: "login" | "logout";
	private onSelectCallback: (providerId: string, authType: AuthSelectorProvider["authType"]) => void;
	private onCancelCallback: () => void;
	private showAuthTypeLabels: boolean;

	constructor(
		mode: "login" | "logout",
		providers: AuthSelectorProvider[],
		onSelect: (providerId: string, authType: AuthSelectorProvider["authType"]) => void,
		onCancel: () => void,
		initialSearchInput?: string,
	) {
		super(initialSearchInput);

		this.mode = mode;
		this.allProviders = providers;
		this.filteredProviders = providers;
		this.showAuthTypeLabels = providers.some((provider) => provider.authType !== providers[0].authType);
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;

		// Add top border
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		// Add title
		const title = mode === "login" ? "Select provider to configure:" : "Select provider to logout:";
		this.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0, { overflow: "clip" }));
		this.addChild(new Spacer(1));

		this.searchInput.onSubmit = () => this.selectProvider();
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		this.addChild(this.rows);

		this.addChild(new Spacer(1));

		// Add bottom border
		this.addChild(new DynamicBorder());

		// Initial render
		this.filterProviders(initialSearchInput ?? "");
	}

	private filterProviders(query: string): void {
		this.filteredProviders = query
			? fuzzyFilter(
					this.allProviders,
					query,
					(provider) => `${provider.name} ${provider.id} ${provider.authType} ${provider.method?.name ?? ""}`,
				)
			: this.allProviders;
		this.selectedIndex = clampIndex(this.selectedIndex, this.filteredProviders.length);
		this.updateList();
	}

	private updateList(): void {
		const footer: string[] = [];
		if (this.filteredProviders.length === 0) {
			const message = this.allProviders.length
				? "No matching providers"
				: this.mode === "login"
					? "No providers available"
					: "No providers logged in. Use /login first.";
			footer.push(theme.fg("muted", `  ${message}`));
		}
		this.rows.update(this.filteredProviders, this.selectedIndex, footer, (provider, isSelected) => {
			const statusIndicator = formatAuthSelectorProviderStatus(provider);
			const authTypeLabel = this.showAuthTypeLabels
				? theme.fg("muted", ` [${formatAuthSelectorProviderType(provider.authType, provider.subscription)}]`)
				: "";
			const name = isSelected
				? theme.fg("accent", "→ ") + theme.fg("accent", provider.name)
				: `  ${theme.fg("text", provider.name)}`;
			return name + authTypeLabel + statusIndicator;
		});
	}

	private selectProvider(): void {
		const provider = this.filteredProviders[this.selectedIndex];
		if (provider) this.onSelectCallback(provider.id, provider.authType);
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		const up = kb.matches(keyData, "tui.select.up");
		if (up || kb.matches(keyData, "tui.select.down")) {
			const index = clampIndex(this.selectedIndex + (up ? -1 : 1), this.filteredProviders.length);
			if (index === this.selectedIndex) return;
			this.selectedIndex = index;
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.confirm")) {
			this.selectProvider();
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		} else if (handleSearchInput(this.searchInput, keyData)) {
			this.filterProviders(this.searchInput.getValue());
		}
	}
}
