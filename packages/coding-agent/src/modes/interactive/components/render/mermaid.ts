import { getCapabilities, type Token } from "pi-tui";
import { lexMarkdownBlocks } from "pi-tui/dist/markdown-parser.js";
import type { AnsiTheme, MermaidArt, render, toAnsi } from "lovely-mermaid";
import type { MarkdownTransformer } from "../../../../core/extensions/contract/types.ts";
import type { MermaidRenderingMode } from "../../../../settings/settings-manager.ts";
import type { Theme, ThemeColor } from "../../../../ui-kit/theme/theme.ts";

type LovelyMermaid = { render: typeof render; toAnsi: typeof toAnsi };
let lovelyMermaid: LovelyMermaid | undefined;
let lovelyMermaidLoading: Promise<LovelyMermaid> | undefined;

/** Awaitable warm-up for tests / first paint. */
export function ensureLovelyMermaidLoaded(): Promise<LovelyMermaid> {
	lovelyMermaidLoading ??= import("lovely-mermaid").then((mod) => {
		lovelyMermaid = { render: mod.render, toAnsi: mod.toAnsi };
		return lovelyMermaid;
	});
	return lovelyMermaidLoading;
}

type MermaidTheme = Pick<Theme, "fg" | "getFgAnsi">;

interface MermaidTransformerOptions {
	getMode: () => MermaidRenderingMode;
	theme?: MermaidTheme;
	/** Called when the mermaid chunk finishes loading so callers can re-render. */
	onReady?: () => void;
}

function isMermaid(token: Token): token is Token & { type: "code"; text: string; lang?: string } {
	return token.type === "code" && token.lang?.trim().split(/\s+/, 1)[0]?.toLowerCase() === "mermaid";
}

function codeSpan(line: string): string {
	// Encode each diagram row as inline code (` ... `) so Markdown preserves its spacing and
	// box-drawing characters. Use a non-breaking space for blank rows because an
	// empty code span has no visible height.
	const content = line || "\u00a0";
	// CommonMark code spans use matching backtick delimiters, so choose one
	// longer than any backtick run in the content (``hel`lo`` -> <code>hel`lo</code>).
	// If the content starts or ends with a backtick, separating it from the
	// delimiter with a space keeps that backtick as content; CommonMark removes
	// the padding when rendering (`` `edge` `` -> <code>`edge`</code>).
	// Mermaid labels can preserve backticks, for example:
	//   `┌──────────────┐    ┌──────────────┐`
	// ```│ plain ` tick ├───▶│ two `` ticks │```
	//   `└──────────────┘    └──────────────┘`
	const longestBacktickRun = Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length));
	const fence = "`".repeat(longestBacktickRun + 1);
	const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";
	return `${fence}${padding}${content}${padding}${fence}`;
}

/** SGR parameters of a theme color, without the escape wrapper `toAnsi()` expects them bare. */
function sgrParams(theme: MermaidTheme, color: ThemeColor): string {
	const match = /\x1b\[([0-9;]*)m/.exec(theme.getFgAnsi(color));
	return match?.[1] ?? "";
}

function themedLines(mermaid: LovelyMermaid, art: MermaidArt, theme: MermaidTheme): string[] {
	const ansiTheme: AnsiTheme = {
		border: sgrParams(theme, "borderMuted"),
		text: sgrParams(theme, "text"),
		edge: sgrParams(theme, "accent"),
		edgeLabel: sgrParams(theme, "text"),
		title: `1;${sgrParams(theme, "accent")}`,
	};
	// Terminals without OSC 8 would print the link escapes; keep them on the label only, not on
	// whole boxes, so a clickable label never swallows the frame around it.
	const linkLabels = getCapabilities().hyperlinks;
	const displayArt: MermaidArt = {
		...art,
		styled: art.styled.map((row) =>
			row.map((span) => {
				if (span.href === undefined || (linkLabels && span.role === "text")) return span;
				const unlinked = { ...span };
				delete unlinked.href;
				return unlinked;
			}),
		),
	};
	return mermaid.toAnsi(displayArt, ansiTheme);
}

/** Create a transformer that replaces top-level Mermaid code blocks with Unicode terminal diagrams. */
export function createMermaidMarkdownTransformer(options: MermaidTransformerOptions): MarkdownTransformer {
	let waiting = false;
	return (markdown, context) => {
		// Skip the second block lexer entirely for ordinary Markdown. Only a fenced
		// code block can carry a language; Marked still decides which blocks qualify.
		if (!/mermaid/i.test(markdown) || (!markdown.includes("```") && !markdown.includes("~~~"))) return markdown;
		const mode = options.getMode();
		// Diagrams render in user and assistant text and in model-written summaries, not in thinking or other surfaces.
		if (
			mode === "off" ||
			(context.messageType !== "user" &&
				context.messageType !== "assistant" &&
				context.messageType !== "summary") ||
			(context.isStreaming && mode !== "streaming")
		) {
			return markdown;
		}

		const blocks = lexMarkdownBlocks(markdown);
		if (!blocks.some(isMermaid)) return markdown;
		const mermaid = lovelyMermaid;
		if (!mermaid) {
			if (!waiting) {
				waiting = true;
				void ensureLovelyMermaidLoaded().then(() => options.onReady?.());
			}
			return markdown;
		}

		// The Markdown component parses inline styles after all extension transforms have run.
		return blocks
			.map((token) => {
				if (!isMermaid(token)) return token.raw;
				const art = mermaid.render(token.text);
				if (!art || art.width > context.availableWidth) return token.raw;
				if (!context.isStreaming && art.warnings.length > 0) {
					const suffix = art.warnings.length > 1 ? ` (+${art.warnings.length - 1} more)` : "";
					const warning = `Mermaid diagram not rendered: ${art.warnings[0]}${suffix}`;
					const styledWarning = options.theme ? options.theme.fg("warning", warning) : warning;
					return `${token.raw}\n${codeSpan(styledWarning)}  \n`;
				}
				const lines = options.theme ? themedLines(mermaid, art, options.theme) : art.plain;
				// Markdown hard breaks keep every diagram row on its own line.
				return `${lines.map(codeSpan).join("  \n")}\n`;
			})
			.join("");
	};
}
