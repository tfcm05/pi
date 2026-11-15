/**
 * Skill invocation block. Only the skill block itself renders here; the user message that came with it
 * is a separate component. The block chrome lives in collapsible-message.ts.
 */
import type { MarkdownTheme } from "pi-tui";
import type { MarkdownTransformer } from "../../../../core/extensions/contract/types.ts";
import { getMarkdownTheme } from "../../../../ui-kit/theme/theme.ts";
import type { ParsedSkillBlock } from "../../../../session/agent/agent-session.ts";
import { CollapsibleMessageComponent } from "./collapsible-message.ts";

export class SkillInvocationMessageComponent extends CollapsibleMessageComponent {
	constructor(
		skillBlock: ParsedSkillBlock,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super(
			{ tag: "skill", headline: skillBlock.name, body: skillBlock.content, messageType: "custom" },
			markdownTheme,
			outputPad,
			markdownTransformers,
			messageId,
			timestamp,
		);
	}
}
