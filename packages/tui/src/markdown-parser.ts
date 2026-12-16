import * as marked from "marked";
import * as cjk from "marked-cjk-friendly";

declare const PI_BUNDLED_NODE: boolean;
const STRICT_STRIKETHROUGH_REGEX = /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/;
let runtime: typeof marked | undefined;
let cjkEmphasis: marked.TokenizerObject["emStrong"];

// In the Node bundle esbuild turns these literal requires into lazy initializers for the
// same modules as the public Marked export. Source and unbundled ESM use normal imports.
function loadMarked(): typeof marked {
	return runtime ??= typeof PI_BUNDLED_NODE !== "undefined" && PI_BUNDLED_NODE ? require("marked") : marked;
}

/** Top-level blocks only. Match Marked.lex's newline normalization, but skip its inline queue. */
export function lexMarkdownBlocks(source: string): marked.Token[] {
	const { Lexer } = loadMarked();
	const lexer = new Lexer({ gfm: true });
	return lexer.blockTokens(source.replace(/\r\n?/g, "\n"), lexer.tokens);
}

export function createMarkdownParser(extensions: readonly marked.TokenizerExtension[]): marked.Marked {
	const { Marked } = loadMarked();
	return new Marked({
		extensions: [...extensions],
		tokenizer: {
			emStrong(src, maskedSrc, prevChar) {
				// Marked probes emphasis at every inline token, even in links and ordinary text.
				if (src[0] !== "*" && src[0] !== "_") return undefined;
				if (!cjkEmphasis) {
					const { default: markedCjkFriendly }: typeof cjk =
						typeof PI_BUNDLED_NODE !== "undefined" && PI_BUNDLED_NODE ? require("marked-cjk-friendly") : cjk;
					cjkEmphasis = markedCjkFriendly().tokenizer?.emStrong;
				}
				return cjkEmphasis?.call(this, src, maskedSrc, prevChar);
			},
			del(src) {
				const match = STRICT_STRIKETHROUGH_REGEX.exec(src);
				// Only false delegates to Marked's single-tilde rule. Leave unmatched text literal.
				if (!match) return undefined;
				const text = match[2];
				return { type: "del", raw: match[0], text, tokens: this.lexer.inlineTokens(text) };
			},
		},
	});
}
