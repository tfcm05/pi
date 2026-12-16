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

/** Keep locale initialization off the startup path for summaries outside the viewport. */
export class CompactionSummaryContent implements SummaryMessageContent {
	readonly tag = "compaction";
	readonly messageType = "summary";
	readonly summary: string;
	private readonly tokensBefore: number;
	private formatted?: string;

	constructor(tokensBefore: number, summary: string) {
		this.tokensBefore = tokensBefore;
		this.summary = summary;
	}

	get body(): string {
		return this.summary;
	}

	get headline(): string {
		return this.formatted ??= `Compacted from ${this.tokensBefore.toLocaleString()} tokens`;
	}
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
			content instanceof CompactionSummaryContent
				? content
				: { tag: content.tag, headline: content.headline, body: content.summary, messageType: "summary" },
			markdownTheme,
			outputPad,
			markdownTransformers,
			messageId,
			timestamp,
		);
	}
}
