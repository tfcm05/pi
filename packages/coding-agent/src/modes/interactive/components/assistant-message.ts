import type { AssistantMessage } from "pi-ai";
import {
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	MouseRegion,
	Spacer,
	Text,
} from "pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, theme } from "../../../ui-kit/theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

interface ContentSlot {
	key: string;
	text: string;
	component: Component;
	setText?: (text: string) => void;
}

interface ContentSpec {
	key: string;
	text: string;
	create: () => Pick<ContentSlot, "component" | "setText">;
}

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	private contentContainer: Container;
	private hideThinkingBlock: boolean;
	private markdownTheme: MarkdownTheme;
	private hiddenThinkingLabel: string;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private lastMessage?: AssistantMessage;
	private hasToolCalls = false;
	private isStreaming = false;
	private thinkingVisibilityOverrides = new Map<number, boolean>();
	private contentSlots: ContentSlot[] = [];
	private contentDirty = false;

	constructor(
		message?: AssistantMessage,
		hideThinkingBlock = false,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		hiddenThinkingLabel = "Thinking...",
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
	) {
		super();

		this.hideThinkingBlock = hideThinkingBlock;
		this.markdownTheme = markdownTheme;
		this.hiddenThinkingLabel = hiddenThinkingLabel;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	override invalidate(): void {
		super.invalidate();
		this.contentDirty = true;
	}

	setHideThinkingBlock(hide: boolean): void {
		this.hideThinkingBlock = hide;
		this.thinkingVisibilityOverrides.clear();
		if (this.lastMessage) this.updateContent(this.lastMessage);
	}

	setHiddenThinkingLabel(label: string): void {
		this.hiddenThinkingLabel = label;
		if (this.lastMessage) this.updateContent(this.lastMessage);
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		this.contentSlots = [];
		if (this.lastMessage) this.updateContent(this.lastMessage);
	}

	override render(width: number): string[] {
		if (this.contentDirty && this.lastMessage) this.updateContent(this.lastMessage);
		const lines = super.render(width);
		if (this.hasToolCalls || lines.length === 0) {
			return lines;
		}

		lines[0] = OSC133_ZONE_START + lines[0];
		lines[lines.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + lines[lines.length - 1];
		return lines;
	}

	updateContent(message: AssistantMessage, isStreaming = this.isStreaming): void {
		this.lastMessage = message;
		this.isStreaming = isStreaming;
		this.contentDirty = false;
		this.adoptSpecs(this.contentSpecs(message));
		super.invalidate();
	}

	private toggleThinking(runIndex: number): void {
		const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
		this.thinkingVisibilityOverrides.set(runIndex, !hidden);
		if (this.lastMessage) this.updateContent(this.lastMessage);
	}

	private adoptSpecs(specs: ContentSpec[]): void {
		const previous = this.contentSlots;
		const used = new Array<boolean>(previous.length).fill(false);
		const adopted: ContentSlot[] = [];
		for (const spec of specs) {
			let match = -1;
			const preferred = adopted.length;
			if (preferred < previous.length && !used[preferred] && previous[preferred]?.key === spec.key) {
				match = preferred;
			} else {
				for (let index = 0; index < previous.length; index++) {
					if (!used[index] && previous[index]?.key === spec.key) {
						match = index;
						break;
					}
				}
			}
			if (match === -1) {
				adopted.push({ key: spec.key, text: spec.text, ...spec.create() });
				continue;
			}
			used[match] = true;
			const existing = previous[match]!;
			if (spec.text !== existing.text && existing.setText) {
				existing.setText(spec.text);
				existing.text = spec.text;
			}
			adopted.push(existing);
		}
		const children = this.contentContainer.children;
		const same =
			adopted.length === children.length && adopted.every((slot, index) => slot.component === children[index]);
		if (!same) {
			this.contentContainer.clear();
			for (const slot of adopted) this.contentContainer.addChild(slot.component);
		}
		this.contentSlots = adopted;
		this.contentContainer.invalidate();
	}

	private contentSpecs(message: AssistantMessage): ContentSpec[] {
		const specs: ContentSpec[] = [];
		const hasVisibleContent = message.content.some(
			(block) =>
				(block.type === "text" && block.text.trim()) || (block.type === "thinking" && block.thinking.trim()),
		);
		if (hasVisibleContent) {
			specs.push({
				key: "spacer:lead",
				text: "",
				create: () => ({ component: new Spacer(1) }),
			});
		}

		let thinkingRunIndex = 0;
		for (let index = 0; index < message.content.length; index++) {
			const content = message.content[index];
			if (content?.type === "text" && content.text.trim()) {
				const text = content.text.trim();
				const streaming = this.isStreaming;
				specs.push({
					key: `text:${index}:${streaming}`,
					text,
					create: () => {
						const markdown = new Markdown(text, this.outputPad, 0, this.markdownTheme, undefined, {
							transform: createMarkdownTransform("assistant", streaming, this.markdownTransformers),
						});
						return { component: markdown, setText: (value) => markdown.setText(value) };
					},
				});
			} else if (content?.type === "thinking") {
				const thinkingBlocks: string[] = [];
				for (; index < message.content.length; index++) {
					const thinkingContent = message.content[index];
					if (thinkingContent?.type !== "thinking") break;
					const thinking = thinkingContent.thinking.trim();
					if (thinking) thinkingBlocks.push(thinking);
				}
				index--;
				if (thinkingBlocks.length === 0) continue;

				const hasVisibleContentAfter = message.content
					.slice(index + 1)
					.some(
						(block) =>
							(block.type === "text" && block.text.trim()) ||
							(block.type === "thinking" && block.thinking.trim()),
					);
				const runIndex = thinkingRunIndex++;
				const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
				const body = thinkingBlocks.join("\n\n");
				const streaming = this.isStreaming;
				const visibleText = hidden ? this.hiddenThinkingLabel : body;
				specs.push({
					key: `think:${runIndex}:${hidden}:${streaming}`,
					text: visibleText,
					create: () => {
						const inner = hidden
							? new Text(theme.italic(theme.fg("thinkingText", visibleText)), this.outputPad, 0)
							: new Markdown(
									body,
									this.outputPad,
									0,
									this.markdownTheme,
									{
										color: (value: string) => theme.fg("thinkingText", value),
										italic: true,
									},
									{
										transform: createMarkdownTransform(
											"assistant-thinking",
											streaming,
											this.markdownTransformers,
										),
									},
								);
						const region = new MouseRegion(inner, (event) => {
							if (event.type !== "click" || event.button !== "left") return undefined;
							this.toggleThinking(runIndex);
							return { handled: true };
						});
						return {
							component: region,
							setText: hidden
								? (value) => inner.setText(theme.italic(theme.fg("thinkingText", value)))
								: (value) => inner.setText(value),
						};
					},
				});
				if (hasVisibleContentAfter) {
					specs.push({
						key: `spacer:after:${runIndex}`,
						text: "",
						create: () => ({ component: new Spacer(1) }),
					});
				}
			}
		}

		const hasToolCalls = message.content.some((block) => block.type === "toolCall");
		this.hasToolCalls = hasToolCalls;
		if (message.stopReason === "length") {
			this.pushStop(specs, "length", "Response was truncated before completion.");
		} else if (!hasToolCalls && message.stopReason === "aborted") {
			const abortMessage =
				message.errorMessage && message.errorMessage !== "Request was aborted"
					? message.errorMessage
					: "Operation aborted";
			this.pushStop(specs, "aborted", abortMessage);
		} else if (!hasToolCalls && message.stopReason === "error") {
			this.pushStop(specs, "error", `Error: ${message.errorMessage || "Unknown error"}`);
		}
		return specs;
	}

	private pushStop(specs: ContentSpec[], reason: string, message: string): void {
		const text = theme.fg("error", message);
		specs.push({
			key: `spacer:stop:${reason}`,
			text: "",
			create: () => ({ component: new Spacer(1) }),
		});
		specs.push({
			key: `stop:${reason}`,
			text,
			create: () => {
				const label = new Text(text, this.outputPad, 0);
				return { component: label, setText: (value) => label.setText(value) };
			},
		});
	}
}
