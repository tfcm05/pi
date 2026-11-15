/**
 * Generic selector component for extensions.
 * Displays a list of string options with keyboard navigation.
 */

import { Container, type Focusable, getKeybindings, type SelectItem, SelectList, Spacer, Text, type TUI } from "pi-tui";
import { getSelectListTheme, theme } from "../../../../ui-kit/theme/theme.ts";
import { CountdownTimer } from "../chrome/countdown-timer.ts";
import { DynamicBorder } from "../chrome/dynamic-border.ts";
import { keyHint, rawKeyHint } from "../../../../ui-kit/keybinding-hints.ts";

export interface ExtensionSelectorOptions {
	tui?: TUI;
	timeout?: number;
	onToggleToolsExpanded?: () => void;
	description?: string;
}

export class ExtensionSelectorComponent extends Container implements Focusable {
	private readonly selectList: SelectList;
	private readonly onToggleToolsExpanded: (() => void) | undefined;
	private readonly titleText: Text;
	private readonly baseTitle: string;
	private readonly countdown: CountdownTimer | undefined;
	private readonly onCancelCallback: () => void;
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
	}

	constructor(
		title: string,
		options: string[],
		onSelect: (option: string) => void,
		onCancel: () => void,
		opts?: ExtensionSelectorOptions,
	) {
		super();

		this.onCancelCallback = onCancel;
		this.onToggleToolsExpanded = opts?.onToggleToolsExpanded;
		this.baseTitle = title;

		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		this.titleText = new Text(theme.fg("accent", theme.bold(title)), 1, 0);
		this.addChild(this.titleText);
		if (opts?.description) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("text", opts.description), 1, 0));
		}
		this.addChild(new Spacer(1));

		if (opts?.timeout && opts.timeout > 0 && opts.tui) {
			this.countdown = new CountdownTimer(
				opts.timeout,
				opts.tui,
				(s) => this.titleText.setText(theme.fg("accent", theme.bold(`${this.baseTitle} (${s}s)`))),
				() => this.onCancelCallback(),
			);
		}

		const items: SelectItem[] = options.map((option, index) => ({ value: String(index), label: option }));
		this.selectList = new SelectList(items, Math.max(1, items.length), getSelectListTheme());
		this.selectList.onSelect = (item) => {
			const selected = options[Number(item.value)];
			if (selected !== undefined) onSelect(selected);
		};
		this.selectList.onCancel = () => this.onCancelCallback();
		this.addChild(this.selectList);

		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				rawKeyHint("↑↓", "navigate") +
					"  " +
					keyHint("tui.select.confirm", "select") +
					"  " +
					keyHint("tui.select.cancel", "cancel"),
				1,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
	}

	handleInput(keyData: string): void {
		if (getKeybindings().matches(keyData, "app.tools.expand")) {
			this.onToggleToolsExpanded?.();
			return;
		}
		// Terminals that send LF for the enter key: the list listens for CR.
		this.selectList.handleInput(keyData === "\n" ? "\r" : keyData);
	}

	dispose(): void {
		this.countdown?.dispose();
	}
}
