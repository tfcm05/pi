/**
 * Collapsible message block: `[tag] headline` collapsed to one line, `[tag]` + bold headline + markdown
 * body when expanded, toggled by a left click.
 *
 * Branch/compaction summaries and skill invocations are the same block with different text, so the
 * chrome lives here once and the two named components below only supply their wording.
 */
import { Box, Container, Markdown, type MarkdownTheme, MouseRegion, Text } from "pi-tui";
import type { MarkdownTransformer, MarkdownTransformContext } from "../../../../core/extensions/contract/types.ts";
import { getMarkdownTheme, theme } from "../../../../ui-kit/theme/theme.ts";
import { keyText } from "../../../../ui-kit/keybinding-hints.ts";
import { createMarkdownTransform } from "../render/markdown-transform.ts";
import { ThemedText } from "../render/themed-text.ts";

export interface CollapsibleMessageParts {
	/** Square-bracket tag, for example "branch" or "skill". */
	tag: string;
	/** Bold heading when expanded; shown after the tag when collapsed. */
	headline: string;
	/** Markdown body, shown when expanded. */
	body: string;
	/** Which transformer surface the body goes through. */
	messageType: MarkdownTransformContext["messageType"];
}

export class CollapsibleMessageComponent extends Box {
	private expanded = false;
	private readonly parts: CollapsibleMessageParts;
	private readonly markdownTheme: MarkdownTheme;
	private readonly markdownTransformers: readonly MarkdownTransformer[];
	private readonly messageId?: string;
	private readonly timestamp?: string;

	constructor(
		parts: CollapsibleMessageParts,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super(outputPad, 1, (t) => theme.bg("customMessageBg", t));
		this.parts = parts;
		this.markdownTheme = markdownTheme;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.updateDisplay();
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		this.setPaddingX(outputPad);
	}

	override invalidate(): void {
		super.invalidate();
		// Explicit invalidation also refreshes extension highlighters outside a TUI generation.
		if (this.expanded) this.updateDisplay();
	}

	private label(): string {
		return theme.fg("customMessageLabel", `\x1b[1m[${this.parts.tag}]\x1b[22m`);
	}

	private updateDisplay(): void {
		this.clear();
		const { body, messageType } = this.parts;
		const content = new Container();

		if (this.expanded) {
			content.addChild(new Text(this.label(), 0, 0));
			const transform = createMarkdownTransform(
				messageType,
				() => false,
				this.markdownTransformers,
				this.messageId,
				this.timestamp,
			);
			content.addChild(
				new Markdown(
					body,
					0,
					0,
					this.markdownTheme,
					{ color: (text: string) => theme.fg("customMessageText", text) },
					// Transformers see only the body, not the header.
					{ transform: (markdown, width) => `**${this.parts.headline}**\n\n` + transform(markdown, width) },
				),
			);
		} else {
			content.addChild(
				new ThemedText(
					() =>
						`${this.label()} ${theme.fg("customMessageText", this.parts.headline)}` +
						theme.fg("dim", ` (${keyText("app.tools.expand")} to expand)`),
					0,
					0,
				),
			);
		}

		this.addChild(
			new MouseRegion(content, (event) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				this.setExpanded(!this.expanded);
				return { handled: true };
			}),
		);
	}
}
