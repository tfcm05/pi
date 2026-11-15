/**
 * Branch / compaction summary message. The block chrome lives in collapsible-message.ts.
 */
import type { MarkdownTheme } from "pi-tui";
import type { MarkdownTransformer } from "../../../../core/extensions/contract/types.ts";
import { getMarkdownTheme } from "../../../../ui-kit/theme/theme.ts";
import { CollapsibleMessageComponent } from "./collapsible-message.ts";

export interface SummaryMessageContent {
	/** Square-bracket tag shown above the summary, e.g. "branch". */
	tag: string;
	/** Bold heading when expanded; also prefixes the collapsed hint. */
	headline: string;
	summary: string;
}

export class SummaryMessageComponent extends CollapsibleMessageComponent {
	constructor(
		content: SummaryMessageContent,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super(
			{ tag: content.tag, headline: content.headline, body: content.summary, messageType: "summary" },
			markdownTheme,
			outputPad,
			markdownTransformers,
			messageId,
			timestamp,
		);
	}
}
