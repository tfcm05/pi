import { Container, SelectList, Spacer, Text } from "pi-tui";
import { APP_NAME } from "../../../../utils/storage/config.ts";
import { SYSTEM_THEME_NAME } from "../../../../ui-kit/theme/system-theme.ts";
import { getSelectListTheme, theme } from "../../../../ui-kit/theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, rawKeyHint } from "../../../../ui-kit/keybinding-hints.ts";

export interface FirstTimeSetupResult {
	theme: string;
}

export interface FirstTimeSetupOptions {
	onThemePreview: (themeName: string) => void;
	onSubmit: (result: FirstTimeSetupResult) => void;
	onCancel: () => void;
}

const THEME_OPTIONS: Array<{ value: string; label: string }> = [
	{ value: SYSTEM_THEME_NAME, label: "System (matches your terminal colors)" },
	{ value: "dark", label: "Dark" },
	{ value: "light", label: "Light" },
];

const SETUP_LOGO_LINES = ["██████", "██  ██", "████  ██", "██    ██"];

/** First-time setup dialog: theme choice. */
export class FirstTimeSetupComponent extends Container {
	private selectList: SelectList | undefined;
	private themeIndex = 0;
	private readonly options: FirstTimeSetupOptions;

	constructor(options: FirstTimeSetupOptions) {
		super();
		this.options = options;
		this.update();
	}

	/** Rebuild on theme changes: every line bakes its colors, so a preview needs fresh children. */
	override invalidate(): void {
		this.update();
		super.invalidate();
	}

	private update(): void {
		this.clear();
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("accent", SETUP_LOGO_LINES.join("\n")), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(
			new Text(theme.fg("accent", theme.bold(`Welcome to ${APP_NAME}, the minimal coding agent.`)), 1, 0),
		);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("text", "Pick a theme."), 1, 0));
		this.addChild(new Spacer(1));

		const list = new SelectList(
			THEME_OPTIONS.map((option) => ({ value: option.value, label: option.label })),
			THEME_OPTIONS.length,
			getSelectListTheme(),
			{ minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 48 },
		);
		list.setSelectedIndex(this.themeIndex);
		list.onSelectionChange = (item) => {
			this.themeIndex = THEME_OPTIONS.findIndex((option) => option.value === item.value);
			this.options.onThemePreview(item.value);
		};
		list.onSelect = (item) => this.options.onSubmit({ theme: item.value });
		list.onCancel = () => this.options.onCancel();
		this.selectList = list;
		this.addChild(list);

		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				rawKeyHint("↑↓", "navigate") +
					"  " +
					keyHint("tui.select.confirm", "finish") +
					"  " +
					keyHint("tui.select.cancel", "skip setup"),
				1,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
	}

	handleInput(keyData: string): void {
		// Terminals that send LF for the enter key: the list listens for CR.
		this.selectList?.handleInput(keyData === "\n" ? "\r" : keyData);
	}
}
