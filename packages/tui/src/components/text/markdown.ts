import type { Marked, Token, TokenizerExtension, Tokens } from "marked";
import { createMarkdownParser } from "../../markdown-parser.ts";
import { ensureLatexLoaded, getRenderLatex } from "../../render/latex.lazy.ts";
import { getRenderingContext, markComponentDirty, requestComponentRender } from "../../render/render-context.ts";
import { getCapabilities, hyperlink, isImageLine } from "../../terminal/terminal-image.ts";
import { applyBackgroundToLine } from "../../text/truncate.ts";
import { detachText, visibleWidth } from "../../text/width.ts";
import { type CachedWrap, flattenLines, wrapCachedText } from "../../text/wrap.ts";
import type { Component } from "../../tui.ts";
import { BlockTokenCache } from "./markdown-block-cache.ts";

interface LatexToken extends Tokens.Generic {
	type: "latex" | "latexBlock";
	text: string;
	pending?: boolean;
}

function isEscaped(source: string, index: number): boolean {
	let backslashes = 0;
	for (let position = index - 1; position >= 0 && source[position] === "\\"; position--) {
		backslashes++;
	}
	return backslashes % 2 === 1;
}

function findClosingDelimiter(source: string, closing: string, start: number): number {
	let index = source.indexOf(closing, start);
	while (index >= 0 && isEscaped(source, index)) {
		index = source.indexOf(closing, index + closing.length);
	}
	return index;
}

function looksLikePendingDollarMath(source: string): boolean {
	return /\\[A-Za-z]+|[_^=+*/<>()[\]|±≤≥≠≈∈→⇒∞∫∑√-]/.test(source);
}

function tokenizeInlineLatex(source: string): LatexToken | undefined {
	let opening = "";
	let closing = "";
	if (source.startsWith("$$")) {
		opening = "$$";
		closing = "$$";
	} else if (source.startsWith("\\(")) {
		opening = "\\(";
		closing = "\\)";
	} else if (source.startsWith("\\[")) {
		opening = "\\[";
		closing = "\\]";
	} else if (source.startsWith("$") && !/^\$\s/.test(source)) {
		opening = "$";
		closing = "$";
	} else {
		return undefined;
	}

	const closingIndex = findClosingDelimiter(source, closing, opening.length);
	if (
		closingIndex >= 0 &&
		opening === "$" &&
		(/\s$/.test(source.slice(opening.length, closingIndex)) ||
			/^\d/.test(source.slice(closingIndex + 1)) ||
			(/^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(source.slice(opening.length, closingIndex)) &&
				/^[A-Za-z_][A-Za-z0-9_]*/.test(source.slice(closingIndex + 1))) ||
			source.slice(opening.length, closingIndex).includes("`"))
	) {
		return undefined;
	}

	if (closingIndex < 0) {
		const pendingSource = source.slice(opening.length);
		if (opening.startsWith("\\") || looksLikePendingDollarMath(pendingSource)) {
			return { type: "latex", raw: source, text: pendingSource, pending: true };
		}
		return undefined;
	}

	const text = source.slice(opening.length, closingIndex);
	if (!text || text.includes("\n")) {
		return undefined;
	}

	const raw = source.slice(0, closingIndex + closing.length);
	return { type: "latex", raw, text };
}

const TABLE_DELIMITER_ROW_REGEX = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

// A GFM table starts with a header row followed by a delimiter row such as "|---|---|" or "| --- |".
// The header needs a "|" only when the delimiter has none: a pipe-free delimiter without a pipe in the
// header is a thematic break, not a table.
function containsTableStart(source: string): boolean {
	const lines = source.split("\n");
	for (let index = 0; index < lines.length - 1; index++) {
		const delimiterRow = lines[index + 1];
		if ((delimiterRow.includes("|") || lines[index].includes("|")) && TABLE_DELIMITER_ROW_REGEX.test(delimiterRow)) {
			return true;
		}
	}
	return false;
}

function tokenizeBlockLatex(source: string): LatexToken | undefined {
	// Display math never spans a table. Without this check, an unclosed "$$" or "\[" pairs with a later
	// opener or stays pending, swallowing the table.
	const dollarMatch = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*?)\$\$[ \t]*(?:\n|$)/.exec(source);
	if (dollarMatch?.[1] && !containsTableStart(dollarMatch[1])) {
		return { type: "latexBlock", raw: dollarMatch[0], text: dollarMatch[1].trim() };
	}

	const bracketMatch = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*?)\\\][ \t]*(?:\n|$)/.exec(source);
	if (bracketMatch?.[1] && !containsTableStart(bracketMatch[1])) {
		return { type: "latexBlock", raw: bracketMatch[0], text: bracketMatch[1].trim() };
	}

	const pendingBracket = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
	if (pendingBracket?.[1] && !containsTableStart(pendingBracket[1])) {
		return { type: "latexBlock", raw: pendingBracket[0], text: pendingBracket[1], pending: true };
	}
	const pendingDollar = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
	if (pendingDollar?.[1] && looksLikePendingDollarMath(pendingDollar[1]) && !containsTableStart(pendingDollar[1])) {
		return { type: "latexBlock", raw: pendingDollar[0], text: pendingDollar[1], pending: true };
	}
	return undefined;
}

const BLOCK_LATEX: TokenizerExtension = {
	name: "latexBlock",
	level: "block",
	start(source) {
		const match = /(?:^|\n) {0,3}(?:\$\$|\\\[)/.exec(source);
		return match ? match.index + (match[0].startsWith("\n") ? 1 : 0) : undefined;
	},
	tokenizer: tokenizeBlockLatex,
};

const INLINE_LATEX: TokenizerExtension = {
	name: "latex",
	level: "inline",
	start(source) {
		return /\$|\\(?:\(|\[)/.exec(source)?.index;
	},
	tokenizer: tokenizeInlineLatex,
};

function trimPartialClosingFences(tokens: readonly Token[]): void {
	const token = tokens[tokens.length - 1];
	if (token?.type === "list") {
		trimPartialClosingFences(token.items[token.items.length - 1]?.tokens ?? []);
		return;
	}
	if (token?.type === "blockquote") {
		trimPartialClosingFences(token.tokens ?? []);
		return;
	}
	if (token?.type !== "code") {
		return;
	}

	// Trim streamed partial closing fences so code blocks do not shrink/flicker
	// when the final fence character arrives.
	const marker = /^(`{3,}|~{3,})/.exec(token.raw)?.[1];
	const lastLine = token.raw.slice(token.raw.lastIndexOf("\n") + 1);
	if (!marker || !lastLine || lastLine.length >= marker.length || lastLine !== marker[0]?.repeat(lastLine.length)) {
		return;
	}

	token.text = token.text.slice(0, -lastLine.length).replace(/\n$/, "");
}

// Only accept isolated plain lines and unindented triple fences. Search for the closing
// marker before looking for paragraph breaks: blank lines in code are literal. Anything
// ambiguous (including a marker inside a string) sends the entire document to Marked.
function lexSimpleBlocks(source: string): Token[] | undefined {
	const tokens: Token[] = [];
	while (source) {
		if (source.startsWith("```") || source.startsWith("~~~")) {
			const open = /^(```|~~~)([\w.+#-]*)(?:\n|$)/.exec(source);
			if (!open) return undefined;
			const end = source.indexOf(open[1], open[0].length);
			if (end >= 0 && source[end - 1] !== "\n") return undefined;
			const raw = end < 0 ? source : source.slice(0, end + 3);
			if (raw.includes("\r")) return undefined;
			const text = source.slice(open[0].length, end < 0 ? source.length : end).replace(/\n$/, "");
			tokens.push({ type: "code", raw, text, lang: open[2] });
			if (end < 0) trimPartialClosingFences(tokens);
			source = source.slice(raw.length);
		} else {
			const end = source.indexOf("\n\n");
			const text = end < 0 ? source : source.slice(0, end);
			if (!text || /^[\s#>+-]|^\d{1,9}[.)]|[\r\n\\`*_~$<\[&@]|:\/\/|www\./i.test(text)) return undefined;
			tokens.push({ type: "text", raw: text, text });
			source = source.slice(text.length);
		}
		if (!source) break;
		if (!source.startsWith("\n\n")) return undefined;
		tokens.push({ type: "space", raw: "\n\n" });
		source = source.slice(2);
	}
	return tokens;
}

// An unclosed comment runs past the end of an HTML block, as in CommonMark, so streaming comments stay hidden.
const HTML_COMMENT_REGEX = /<!--[\s\S]*?(?:-->|$)/g;

function stripHtmlComments(html: string): string {
	return html.replace(HTML_COMMENT_REGEX, "");
}

let markdownParser: Marked | undefined;
let inlineMathParser: Marked | undefined;
let displayMathParser: Marked | undefined;

/**
 * Default text styling for markdown content.
 * Applied to all text unless overridden by markdown formatting.
 */
export interface DefaultTextStyle {
	/** Foreground color function */
	color?: (text: string) => string;
	/** Background color function */
	bgColor?: (text: string) => string;
	/** Bold text */
	bold?: boolean;
	/** Italic text */
	italic?: boolean;
	/** Strikethrough text */
	strikethrough?: boolean;
	/** Underline text */
	underline?: boolean;
}

/**
 * Theme functions for markdown elements.
 * Each function takes text and returns styled text with ANSI codes.
 */
export interface MarkdownTheme {
	heading: (text: string) => string;
	link: (text: string) => string;
	linkUrl: (text: string) => string;
	code: (text: string) => string;
	codeBlock: (text: string) => string;
	codeBlockBorder: (text: string) => string;
	quote: (text: string) => string;
	quoteBorder: (text: string) => string;
	hr: (text: string) => string;
	listBullet: (text: string) => string;
	bold: (text: string) => string;
	italic: (text: string) => string;
	strikethrough: (text: string) => string;
	underline: (text: string) => string;
	/** Highlighted lines of a code block. A Markdown component reuses the result for the same code until the render generation changes. */
	highlightCode?: (code: string, lang?: string) => string[];
	/** Prefix applied to each rendered code block line (default: "  ") */
	codeBlockIndent?: string;
}

export interface MarkdownOptions {
	/** Preserve source list markers instead of normalizing them. */
	preserveOrderedListMarkers?: boolean;
	/** Preserve source backslash escapes instead of normalizing escaped punctuation. */
	preserveBackslashEscapes?: boolean;
	/** Transform source Markdown before parsing, with the exact width available for content. */
	transform?: (markdown: string, availableWidth: number) => string;
	/** Render supported LaTeX math expressions as Unicode text (default: true). */
	renderLatex?: boolean;
}

interface InlineStyleContext {
	applyText: (text: string) => string;
	stylePrefix: string;
}

interface MarkdownCache {
	blocks?: BlockTokenCache;
	wraps: CachedWrap[];
	nested: CachedWrap[];
}

interface RenderFrame {
	sourceLength: number;
	wrap: (line: string, width: number) => CachedWrap;
	highlights?: Map<string, string[]>;
}

export class Markdown implements Component {
	private text: string;
	private paddingX: number; // Left/right padding
	private paddingY: number; // Top/bottom padding
	private defaultTextStyle?: DefaultTextStyle;
	private theme: MarkdownTheme;
	private options: MarkdownOptions;
	private defaultStylePrefix?: string;
	// A transcript can keep thousands of Markdown instances. Only the highlighter promises
	// reuse across collections; parsed tokens and wrapped lines are disposable.
	private cache?: WeakRef<MarkdownCache>;
	private highlightedCode?: Map<string, string[]>;
	private highlightedGeneration = -1;
	private waitingForLatex = false;

	constructor(
		text: string,
		paddingX: number,
		paddingY: number,
		theme: MarkdownTheme,
		defaultTextStyle?: DefaultTextStyle,
		options?: MarkdownOptions,
	) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.theme = theme;
		this.defaultTextStyle = defaultTextStyle;
		this.options = options ? { ...options } : {};
	}

	setText(text: string): void {
		if (text === this.text) return;
		this.text = text;
		this.invalidate();
	}

	invalidate(): void {
		markComponentDirty(this);
	}

	private renderMath(token: LatexToken): string {
		const display = token.type === "latexBlock";
		const raw = display ? token.raw.trim() : token.raw;
		if (token.pending || this.options.renderLatex === false) return raw;
		const latex = getRenderLatex();
		if (latex) return latex(token.text, { display }) ?? raw;
		if (!this.waitingForLatex) {
			this.waitingForLatex = true;
			void ensureLatexLoaded(() => {
				this.invalidate();
				requestComponentRender(this);
			});
		}
		return raw;
	}

	render(width: number): string[] {
		const contentWidth = Math.max(1, width - this.paddingX * 2);
		const text = this.options.transform?.(this.text, contentWidth) ?? this.text;
		if (!text.trim()) {
			this.cache = undefined;
			this.highlightedCode = undefined;
			return [];
		}

		const generation = getRenderingContext()?.generation ?? this.highlightedGeneration;
		if (generation !== this.highlightedGeneration) {
			this.highlightedCode = undefined;
			this.highlightedGeneration = generation;
		}
		this.defaultStylePrefix = undefined;
		let cache = this.cache?.deref();
		if (!cache) {
			cache = { wraps: [], nested: [] };
			this.cache = new WeakRef(cache);
		}

		const source = text.replace(/\t/g, "   ");
		let tokens = lexSimpleBlocks(source);
		if (tokens) {
			cache.blocks = undefined;
		} else {
			// Marked asks each extension to scan the remaining input at every token.
			// Avoid quadratic lookahead in long paragraphs without math delimiters.
			let parser: Marked;
			if (source.includes("$$") || source.includes("\\[")) {
				parser = displayMathParser ??= createMarkdownParser([BLOCK_LATEX, INLINE_LATEX]);
			} else if (source.includes("$") || source.includes("\\(")) {
				parser = inlineMathParser ??= createMarkdownParser([INLINE_LATEX]);
			} else {
				parser = markdownParser ??= createMarkdownParser([]);
			}
			tokens = (cache.blocks ??= new BlockTokenCache()).lex(source, parser, trimPartialClosingFences);
		}

		// Adding a table cell or list item must not shift every outer row in the cache.
		const { wraps, nested } = cache;
		let cursor = 0;
		let nestedCursor = 0;
		const wrap = (entries: CachedWrap[], index: number, line: string, columns: number): CachedWrap => {
			// Compare the styled input: transforms and theme callbacks may change between frames.
			const previous = entries[index];
			if (previous?.width === columns && previous.text === line) return previous;
			const result = wrapCachedText(line, columns, source.length, previous);
			entries[index] = result;
			return result;
		};
		const frame: RenderFrame = {
			sourceLength: source.length,
			wrap: (line, columns) => wrap(nested, nestedCursor++, line, columns),
		};

		const margin = " ".repeat(this.paddingX);
		const bgFn = this.defaultTextStyle?.bgColor;
		const lines: string[] = [];
		for (let i = 0; i < tokens.length; i++) {
			const rendered = this.renderToken(tokens[i], contentWidth, frame, tokens[i + 1]?.type);
			for (const line of rendered) {
				if (isImageLine(line)) {
					lines.push(line);
					continue;
				}
				const wrapped = wrap(wraps, cursor++, line, contentWidth);
				for (let j = 0; j < wrapped.lines.length; j++) {
					const padded = margin + wrapped.lines[j] + margin;
					lines.push(
						bgFn
							? applyBackgroundToLine(padded, width, bgFn)
							: padded + " ".repeat(Math.max(0, width - 2 * this.paddingX - wrapped.widths[j])),
					);
				}
			}
		}
		wraps.length = cursor;
		nested.length = nestedCursor;
		this.highlightedCode = frame.highlights;

		const padding: string[] = [];
		for (let i = 0; i < this.paddingY; i++) {
			const empty = " ".repeat(width);
			padding.push(bgFn ? applyBackgroundToLine(empty, width, bgFn) : empty);
		}
		const result = padding.length ? padding.concat(lines, padding) : lines;
		flattenLines(result);
		return result.length > 0 ? result : [""];
	}

	/**
	 * Apply default text style to a string.
	 * This is the base styling applied to all text content.
	 * NOTE: Background color is NOT applied here - it's applied at the padding stage
	 * to ensure it extends to the full line width.
	 */
	private applyDefaultStyle(text: string): string {
		const style = this.defaultTextStyle;
		if (!style) return text;
		let styled = style.color ? style.color(text) : text;
		if (style.bold) styled = this.theme.bold(styled);
		if (style.italic) styled = this.theme.italic(styled);
		if (style.strikethrough) styled = this.theme.strikethrough(styled);
		if (style.underline) styled = this.theme.underline(styled);
		return styled;
	}

	private getStylePrefix(styleFn: (text: string) => string): string {
		const sentinel = "\u0000";
		const styled = styleFn(sentinel);
		const sentinelIndex = styled.indexOf(sentinel);
		return sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
	}

	private getDefaultInlineStyleContext(): InlineStyleContext {
		const applyText = (text: string) => this.applyDefaultStyle(text);
		this.defaultStylePrefix ??= this.defaultTextStyle ? this.getStylePrefix(applyText) : "";
		return { applyText, stylePrefix: this.defaultStylePrefix };
	}

	private renderToken(
		token: Token,
		width: number,
		frame: RenderFrame,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
	): string[] {
		const lines: string[] = [];

		switch (token.type) {
			case "heading": {
				const headingLevel = token.depth;
				const headingPrefix = `${"#".repeat(headingLevel)} `;

				// Build a heading-specific style context so inline tokens (codespan, bold, etc.)
				// restore heading styling after their own ANSI resets instead of falling back to
				// the default text style.
				let headingStyleFn: (text: string) => string;
				if (headingLevel === 1) {
					headingStyleFn = (text: string) => this.theme.heading(this.theme.bold(this.theme.underline(text)));
				} else {
					headingStyleFn = (text: string) => this.theme.heading(this.theme.bold(text));
				}

				const headingStyleContext: InlineStyleContext = {
					applyText: headingStyleFn,
					stylePrefix: this.getStylePrefix(headingStyleFn),
				};

				const headingText = this.renderInlineTokens(token.tokens || [], headingStyleContext);
				const styledHeading = headingLevel >= 3 ? headingStyleFn(headingPrefix) + headingText : headingText;
				lines.push(styledHeading);
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after headings (unless space token follows)
				}
				break;
			}

			case "paragraph": {
				const paragraphText = this.renderInlineTokens(token.tokens || [], styleContext);
				lines.push(paragraphText);
				// Don't add spacing if next token is space or list
				if (nextTokenType && nextTokenType !== "list" && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "text":
				lines.push(this.renderInlineTokens(token.tokens?.length ? token.tokens : [token], styleContext));
				break;

			case "latexBlock": {
				for (const line of this.renderMath(token as LatexToken).split("\n")) {
					lines.push(this.applyDefaultStyle(line));
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "code": {
				const indent = this.theme.codeBlockIndent ?? "  ";
				lines.push(this.theme.codeBlockBorder(`\`\`\`${token.lang || ""}`));
				if (this.theme.highlightCode) {
					const key = `${token.lang ?? ""}\0${token.text}`;
					const highlights = (frame.highlights ??= new Map<string, string[]>());
					const highlighted =
						highlights.get(key) ??
						this.highlightedCode?.get(key) ??
						this.theme.highlightCode(detachText(token.text, frame.sourceLength), token.lang);
					highlights.set(key, highlighted);
					for (const hlLine of highlighted) {
						lines.push(`${indent}${hlLine}`);
					}
				} else {
					// Split code by newlines and style each line
					const codeLines = token.text.split("\n");
					for (const codeLine of codeLines) {
						lines.push(`${indent}${this.theme.codeBlock(codeLine)}`);
					}
				}
				lines.push(this.theme.codeBlockBorder("```"));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after code blocks (unless space token follows)
				}
				break;
			}

			case "list":
				return this.renderList(token as Tokens.List, 0, width, frame, styleContext);

			case "table":
				return this.renderTable(token as Tokens.Table, width, frame, nextTokenType, styleContext);

			case "blockquote": {
				const quoteStyle = (text: string) => this.theme.quote(this.theme.italic(text));
				const quoteStylePrefix = this.getStylePrefix(quoteStyle);
				const applyQuoteStyle = (line: string): string => {
					if (!quoteStylePrefix) {
						return quoteStyle(line);
					}
					const lineWithReappliedStyle = line.replace(/\x1b\[0m/g, `\x1b[0m${quoteStylePrefix}`);
					return quoteStyle(lineWithReappliedStyle);
				};

				// Calculate available width for quote content (subtract border "│ " = 2 chars)
				const quoteContentWidth = Math.max(1, width - 2);

				// Blockquotes contain block-level tokens (paragraph, list, code, etc.), so render
				// children with renderToken() instead of renderInlineTokens().
				// Default message style should not apply inside blockquotes.
				const quoteInlineStyleContext: InlineStyleContext = {
					applyText: (text: string) => text,
					stylePrefix: quoteStylePrefix,
				};
				const quoteTokens = token.tokens || [];
				const renderedQuoteLines: string[] = [];
				for (let i = 0; i < quoteTokens.length; i++) {
					const quoteToken = quoteTokens[i];
					const nextQuoteToken = quoteTokens[i + 1];
					renderedQuoteLines.push(
						...this.renderToken(quoteToken, quoteContentWidth, frame, nextQuoteToken?.type, quoteInlineStyleContext),
					);
				}

				// Avoid rendering an extra empty quote line before the outer blockquote spacing.
				while (renderedQuoteLines.length > 0 && renderedQuoteLines[renderedQuoteLines.length - 1] === "") {
					renderedQuoteLines.pop();
				}

				for (const quoteLine of renderedQuoteLines) {
					const styledLine = applyQuoteStyle(quoteLine);
					const wrappedLines = frame.wrap(styledLine, quoteContentWidth).lines;
					for (const wrappedLine of wrappedLines) {
						lines.push(this.theme.quoteBorder("│ ") + wrappedLine);
					}
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after blockquotes (unless space token follows)
				}
				break;
			}

			case "hr":
				lines.push(this.theme.hr("─".repeat(Math.min(width, 80))));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after horizontal rules (unless space token follows)
				}
				break;

			case "html":
				// Keep an empty line for blocks that only contained a comment.
				if ("raw" in token && typeof token.raw === "string") {
					lines.push(this.applyDefaultStyle(stripHtmlComments(token.raw).trim()));
				}
				break;

			case "space":
				// Space tokens represent blank lines in markdown
				lines.push("");
				break;

			default:
				// Handle any other token types as plain text
				if ("text" in token && typeof token.text === "string") {
					lines.push(token.text);
				}
		}

		return lines;
	}

	private renderInlineTokens(tokens: Token[], styleContext?: InlineStyleContext): string {
		if (!styleContext && !this.defaultTextStyle && tokens.length === 1) {
			const [only] = tokens;
			if (only.type === "text" && !only.tokens?.length) return only.text;
		}
		let result = "";
		const resolvedStyleContext = styleContext ?? this.getDefaultInlineStyleContext();
		const { applyText, stylePrefix } = resolvedStyleContext;
		const applyTextWithNewlines = (text: string): string => {
			return text.includes("\n") ? text.split("\n").map((line) => applyText(line)).join("\n") : applyText(text);
		};

		for (const token of tokens) {
			switch (token.type) {
				case "latex":
					result += applyTextWithNewlines(this.renderMath(token as LatexToken));
					break;

				case "escape":
					result += applyTextWithNewlines(this.options.preserveBackslashEscapes ? token.raw : token.text);
					break;

				case "text":
					// Text tokens in list items can have nested tokens for inline formatting
					if (token.tokens && token.tokens.length > 0) {
						result += this.renderInlineTokens(token.tokens, resolvedStyleContext);
					} else {
						result += applyTextWithNewlines(token.text);
					}
					break;

				case "paragraph":
					// Paragraph tokens contain nested inline tokens
					result += this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					break;

				case "strong": {
					const boldContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.bold(boldContent) + stylePrefix;
					break;
				}

				case "em": {
					const italicContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.italic(italicContent) + stylePrefix;
					break;
				}

				case "codespan":
					result += this.theme.code(token.text) + stylePrefix;
					break;

				case "link": {
					const linkText = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					const styledLink = this.theme.link(this.theme.underline(linkText));
					if (getCapabilities().hyperlinks) {
						// OSC 8: render as a clickable hyperlink. The URL is not printed inline,
						// so we always show only the link text regardless of whether it matches href.
						result += hyperlink(styledLink, token.href) + stylePrefix;
					} else {
						// Fallback: print URL in parentheses when text differs from href.
						// Compare raw token.text (not styled) against href for the equality check.
						// For mailto: links strip the prefix (autolinked emails use text="foo@bar.com"
						// but href="mailto:foo@bar.com").
						const hrefForComparison = token.href.startsWith("mailto:") ? token.href.slice(7) : token.href;
						if (token.text === token.href || token.text === hrefForComparison) {
							result += styledLink + stylePrefix;
						} else {
							result += styledLink + this.theme.linkUrl(` (${token.href})`) + stylePrefix;
						}
					}
					break;
				}

				case "br":
					result += "\n";
					break;

				case "del": {
					const delContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.strikethrough(delContent) + stylePrefix;
					break;
				}

				case "html":
					// Render inline HTML as plain text
					if ("raw" in token && typeof token.raw === "string") {
						result += applyTextWithNewlines(token.raw);
					}
					break;

				default:
					// Handle any other inline token types as plain text
					if ("text" in token && typeof token.text === "string") {
						result += applyTextWithNewlines(token.text);
					}
			}
		}

		while (stylePrefix && result.endsWith(stylePrefix)) {
			result = result.slice(0, -stylePrefix.length);
		}

		return result;
	}

	/**
	 * Render a list with proper nesting support
	 */
	private renderList(
		token: Tokens.List,
		depth: number,
		width: number,
		frame: RenderFrame,
		styleContext?: InlineStyleContext,
	): string[] {
		const lines: string[] = [];
		const indent = "    ".repeat(depth);
		const markerPattern = token.ordered ? /^ {0,3}(\d{1,9}[.)])[ \t]+/ : /^ {0,3}([-+*])(?:[ \t]+|(?=\r?\n|$))/;
		const startNumber = typeof token.start === "number" ? token.start : 1;

		for (let i = 0; i < token.items.length; i++) {
			const item = token.items[i];
			const isLastItem = i === token.items.length - 1;
			const raw = this.options.preserveOrderedListMarkers ? markerPattern.exec(item.raw)?.[1] : undefined;
			const bullet = raw ?? (token.ordered ? `${startNumber + i}.` : "-");
			const marker = item.task ? `${bullet} [${item.checked ? "x" : " "}] ` : `${bullet} `;
			const firstPrefix = indent + this.theme.listBullet(marker);
			// Source markers are ASCII. Only the themed prefix needs a column measurement.
			const continuationPrefix = " ".repeat(indent.length + marker.length);
			const itemWidth = Math.max(1, width - visibleWidth(firstPrefix));
			let renderedAnyLine = false;

			for (const itemToken of item.tokens) {
				if (itemToken.type === "list") {
					for (const line of this.renderList(itemToken as Tokens.List, depth + 1, width, frame, styleContext))
						lines.push(line);
					renderedAnyLine = true;
					continue;
				}

				const itemLines = this.renderToken(itemToken, itemWidth, frame, undefined, styleContext);
				for (const line of itemLines) {
					for (const wrappedLine of frame.wrap(line, itemWidth).lines) {
						const linePrefix = renderedAnyLine ? continuationPrefix : firstPrefix;
						lines.push(linePrefix + wrappedLine);
						renderedAnyLine = true;
					}
				}
			}

			if (!renderedAnyLine) {
				lines.push(firstPrefix);
			}

			if (token.loose && !isLastItem) {
				lines.push("");
			}
		}

		return lines;
	}

	/**
	 * Render a table with width-aware cell wrapping.
	 * Cells that don't fit are wrapped to multiple lines.
	 */
	private renderTable(
		token: Tokens.Table,
		availableWidth: number,
		frame: RenderFrame,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
	): string[] {
		const lines: string[] = [];
		const numCols = token.header.length;

		if (numCols === 0) {
			return lines;
		}

		// Calculate border overhead: "│ " + (n-1) * " │ " + " │"
		// = 2 + (n-1) * 3 + 2 = 3n + 1
		const borderOverhead = 3 * numCols + 1;
		const availableForCells = availableWidth - borderOverhead;
		if (availableForCells < numCols) {
			// Too narrow to render a stable table. Fall back to raw markdown.
			const fallbackLines = token.raw ? frame.wrap(token.raw, availableWidth).lines.slice() : [];
			if (nextTokenType && nextTokenType !== "space") {
				fallbackLines.push("");
			}
			return fallbackLines;
		}

		// Measure and draw the same styled cells, including any extension-provided styles.
		const naturalWidths = new Array<number>(numCols).fill(0);
		const minWordWidths = new Array<number>(numCols).fill(1);
		const rows = [token.header, ...token.rows].map((row) =>
			row.map((cell, i) => {
				const text = this.renderInlineTokens(cell.tokens, styleContext);
				naturalWidths[i] = Math.max(naturalWidths[i], visibleWidth(text));
				for (const word of text.split(/\s+/)) {
					minWordWidths[i] = Math.max(minWordWidths[i], Math.min(30, visibleWidth(word)));
				}
				return text;
			}),
		);

		let minColumnWidths = minWordWidths;
		let minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);

		if (minCellsWidth > availableForCells) {
			minColumnWidths = new Array(numCols).fill(1);
			const remaining = availableForCells - numCols;

			if (remaining > 0) {
				const totalWeight = minWordWidths.reduce((total, width) => total + Math.max(0, width - 1), 0);
				const growth = minWordWidths.map((width) => {
					const weight = Math.max(0, width - 1);
					return totalWeight > 0 ? Math.floor((weight / totalWeight) * remaining) : 0;
				});

				for (let i = 0; i < numCols; i++) {
					minColumnWidths[i] += growth[i] ?? 0;
				}

				const allocated = growth.reduce((total, width) => total + width, 0);
				let leftover = remaining - allocated;
				for (let i = 0; leftover > 0 && i < numCols; i++) {
					minColumnWidths[i]++;
					leftover--;
				}
			}

			minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);
		}

		// Calculate column widths that fit within available width
		const totalNaturalWidth = naturalWidths.reduce((a, b) => a + b, 0) + borderOverhead;
		let columnWidths: number[];

		if (totalNaturalWidth <= availableWidth) {
			// Everything fits naturally
			columnWidths = naturalWidths.map((width, index) => Math.max(width, minColumnWidths[index]));
		} else {
			// Need to shrink columns to fit
			const totalGrowPotential = naturalWidths.reduce((total, width, index) => {
				return total + Math.max(0, width - minColumnWidths[index]);
			}, 0);
			const extraWidth = Math.max(0, availableForCells - minCellsWidth);
			columnWidths = minColumnWidths.map((minWidth, index) => {
				const naturalWidth = naturalWidths[index];
				const minWidthDelta = Math.max(0, naturalWidth - minWidth);
				let grow = 0;
				if (totalGrowPotential > 0) {
					grow = Math.floor((minWidthDelta / totalGrowPotential) * extraWidth);
				}
				return minWidth + grow;
			});

			// Adjust for rounding errors - distribute remaining space
			const allocated = columnWidths.reduce((a, b) => a + b, 0);
			let remaining = availableForCells - allocated;
			while (remaining > 0) {
				let grew = false;
				for (let i = 0; i < numCols && remaining > 0; i++) {
					if (columnWidths[i] < naturalWidths[i]) {
						columnWidths[i]++;
						remaining--;
						grew = true;
					}
				}
				if (!grew) {
					break;
				}
			}
		}

		const borders = columnWidths.map((w) => "─".repeat(w));
		const separator = `├─${borders.join("─┼─")}─┤`;
		lines.push(`┌─${borders.join("─┬─")}─┐`);
		for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
			const cells = rows[rowIndex].map((text, i) => frame.wrap(text, columnWidths[i]).lines);
			const height = Math.max(...cells.map((cell) => cell.length));
			for (let line = 0; line < height; line++) {
				const parts = cells.map((cell, i) => {
					// Reset wrapped styles before restoring the surrounding style for padding and borders.
					const reset = line < cell.length - 1 ? "\x1b[22;23;24;25;27;28;29;39m" : "";
					const text = line < cell.length ? cell[line] + reset + (styleContext?.stylePrefix ?? "") : "";
					const padded = text + " ".repeat(Math.max(0, columnWidths[i] - visibleWidth(text)));
					return rowIndex === 0 ? this.theme.bold(padded) : padded;
				});
				lines.push(`│ ${parts.join(" │ ")} │`);
			}
			if (rowIndex === 0 || rowIndex < rows.length - 1) lines.push(separator);
		}
		lines.push(`└─${borders.join("─┴─")}─┘`);

		if (nextTokenType && nextTokenType !== "space") {
			lines.push(""); // Add spacing after table
		}
		return lines;
	}
}
