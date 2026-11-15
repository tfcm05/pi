import { Container, type SelectItem, SelectList, Spacer, Text } from "pi-tui";
import {
	getProjectTrustOptions,
	type ProjectTrustOption,
	type ProjectTrustStoreEntry,
} from "../../../../settings/trust-manager.ts";
import { getSelectListTheme, theme } from "../../../../ui-kit/theme/theme.ts";
import { DynamicBorder } from "../chrome/dynamic-border.ts";
import { keyHint, rawKeyHint } from "../../../../ui-kit/keybinding-hints.ts";

export type TrustSelection = Pick<ProjectTrustOption, "trusted" | "updates">;

export interface TrustSelectorOptions {
	cwd: string;
	savedDecision: ProjectTrustStoreEntry | null;
	projectTrusted: boolean;
	onSelect: (selection: TrustSelection) => void;
	onCancel: () => void;
}

function formatDecision(trustPath: string | undefined, decision: ProjectTrustStoreEntry | null): string {
	if (decision === null) {
		return "none";
	}
	const label = decision.decision ? "trusted" : "untrusted";
	if (trustPath !== undefined && decision.path !== trustPath) {
		return `${label} (inherited from ${decision.path})`;
	}
	return `${label} (${decision.path})`;
}

export class TrustSelectorComponent extends Container {
	private readonly selectList: SelectList;

	constructor(options: TrustSelectorOptions) {
		super();

		const trustOptions = getProjectTrustOptions(options.cwd);
		const isSaved = (option: ProjectTrustOption): boolean =>
			option.savedPath !== undefined &&
			options.savedDecision?.decision === option.trusted &&
			options.savedDecision.path === option.savedPath;
		const items: SelectItem[] = trustOptions.map((option, index) => ({
			value: String(index),
			label: `${isSaved(option) ? "✓ " : "  "}${option.label}`,
		}));

		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("accent", theme.bold("Project trust")), 1, 0));
		this.addChild(new Text(theme.fg("muted", options.cwd), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				theme.fg("muted", `Saved decision: ${formatDecision(trustOptions[0]?.savedPath, options.savedDecision)}`),
				1,
				0,
			),
		);
		this.addChild(
			new Text(theme.fg("muted", `Current session: ${options.projectTrusted ? "trusted" : "untrusted"}`), 1, 0),
		);
		this.addChild(new Spacer(1));

		this.selectList = new SelectList(
			items,
			Math.max(1, items.length),
			getSelectListTheme(),
			{ minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 60 },
		);
		const savedIndex = trustOptions.findIndex((option) => isSaved(option));
		if (savedIndex > 0) {
			this.selectList.setSelectedIndex(savedIndex);
		}
		this.selectList.onSelect = (item) => {
			const option = trustOptions[Number(item.value)];
			if (option) {
				options.onSelect({ trusted: option.trusted, updates: option.updates });
			}
		};
		this.selectList.onCancel = () => options.onCancel();
		this.addChild(this.selectList);

		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				rawKeyHint("↑↓", "navigate") +
					"  " +
					keyHint("tui.select.confirm", "save") +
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
		// Terminals that send LF for the enter key: the list listens for CR.
		this.selectList.handleInput(keyData === "\n" ? "\r" : keyData);
	}
}
