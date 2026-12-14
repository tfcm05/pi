import type { AssistantMessage } from "pi-ai";
import {
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	markComponentDirty,
	MouseRegion,
	Spacer,
	Text,
} from "pi-tui";
import type { MarkdownTransformer } from "../../../../core/extensions/contract/types.ts";
import { getMarkdownTheme, theme } from "../../../../ui-kit/theme/theme.ts";
import { createMarkdownTransform } from "../render/markdown-transform.ts";
import { wrapInOsc133Zone } from "./osc133-zone.ts";

type SlotKind = "spacer" | "text" | "thinking" | "hidden" | "stop";

interface ContentSlot {
	key: string;
	component: Component;
	body?: Markdown | Text;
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

		return wrapInOsc133Zone(lines);
	}

	updateContent(message: AssistantMessage, isStreaming = this.isStreaming): void {
		this.lastMessage = message;
		this.isStreaming = isStreaming;
		this.contentDirty = false;

		// The streaming prefix normally stays in place. Only index the old suffix when
		// a block is inserted, removed or toggled, so later Markdown instances survive.
		const slots = this.contentSlots;
		let displaced: Map<string, ContentSlot> | undefined;
		let cursor = 0;
		const append = (kind: SlotKind, index: number, text = "") => {
			const key = `${kind}:${index}`;
			let slot = slots[cursor];
			if (slot?.key !== key) {
				if (slot) displaced ??= new Map(slots.slice(cursor).map((item) => [item.key, item]));
				slot = displaced?.get(key) ?? this.createSlot(key, kind, index);
				slots[cursor] = slot;
			}
			slot.body?.setText(text);
			cursor++;
		};

		let thinkingRun = 0;
		let needsSpace = true;
		this.hasToolCalls = false;
		for (let i = 0; i < message.content.length; i++) {
			const block = message.content[i];
			if (block.type === "toolCall") {
				this.hasToolCalls = true;
				continue;
			}
			if (block.type === "text") {
				const text = block.text.trim();
				if (!text) continue;
				if (needsSpace) append("spacer", thinkingRun);
				append("text", i, text);
				needsSpace = false;
			} else if (block.type === "thinking") {
				const hidden = this.thinkingVisibilityOverrides.get(thinkingRun) ?? this.hideThinkingBlock;
				let body = "";
				for (; i < message.content.length; i++) {
					const part = message.content[i];
					if (part.type !== "thinking") break;
					if (hidden && body) continue;
					const text = part.thinking.trim();
					if (text) body = body ? `${body}\n\n${text}` : text;
				}
				i--;
				if (!body) continue;
				if (needsSpace) append("spacer", thinkingRun);
				if (hidden) append("hidden", thinkingRun, theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel)));
				else append("thinking", thinkingRun, body);
				thinkingRun++;
				needsSpace = true;
			}
		}

		let stop: string | undefined;
		if (message.stopReason === "length") {
			stop = "Response was truncated before completion.";
		} else if (!this.hasToolCalls && message.stopReason === "aborted") {
			stop =
				message.errorMessage && message.errorMessage !== "Request was aborted"
					? message.errorMessage
					: "Operation aborted";
		} else if (!this.hasToolCalls && message.stopReason === "error") {
			stop = `Error: ${message.errorMessage || "Unknown error"}`;
		}
		if (stop) {
			append("spacer", -1);
			append("stop", 0, theme.fg("error", stop));
		}

		slots.length = cursor;
		const container = this.contentContainer;
		if (container.children.some((child, i) => child !== slots[i]?.component)) container.clear();
		for (let i = container.children.length; i < cursor; i++) container.addChild(slots[i].component);
		// Transforms can change even with identical text (notably on stream end).
		// One subtree eviction suffices; don't recursively invalidate every child twice.
		markComponentDirty(this);
	}

	private toggleThinking(runIndex: number): void {
		const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
		this.thinkingVisibilityOverrides.set(runIndex, !hidden);
		if (this.lastMessage) this.updateContent(this.lastMessage);
	}

	private createSlot(key: string, kind: SlotKind, index: number): ContentSlot {
		if (kind === "spacer") return { key, component: new Spacer(1) };
		const thinking = kind === "thinking";
		let body: Markdown | Text;
		if (thinking || kind === "text") {
			const transform = createMarkdownTransform(
				thinking ? "assistant-thinking" : "assistant",
				() => this.isStreaming,
				this.markdownTransformers,
			);
			body = new Markdown(
				"",
				this.outputPad,
				0,
				this.markdownTheme,
				thinking ? { color: (value) => theme.fg("thinkingText", value), italic: true } : undefined,
				{ transform },
			);
		} else {
			body = new Text("", this.outputPad, 0);
		}
		if (!thinking && kind !== "hidden") return { key, component: body, body };
		const component = new MouseRegion(body, (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			this.toggleThinking(index);
			return { handled: true };
		});
		return { key, component, body };
	}
}
