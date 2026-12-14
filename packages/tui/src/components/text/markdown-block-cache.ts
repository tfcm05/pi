import type { Lexer, Marked, Token } from "marked";

interface InlineRun {
	src: string;
	tokens: Token[];
	state: Lexer["state"];
}

/**
 * Let Marked find block boundaries across the whole document. Even a blank line can be
 * inside a fence, HTML comment, list or display equation. The expensive inline pass runs
 * after block parsing, when both the inline sources and all link definitions are known.
 */
export class BlockTokenCache {
	private source?: string;
	private parser?: Marked;
	private tokens: Token[] = [];
	private links?: string;
	private runs: InlineRun[] = [];

	lex(source: string, parser: Marked, trimTail?: (tokens: Token[]) => void): Token[] {
		if (this.source === source && this.parser === parser) return this.tokens;

		let tokens: Token[];
		// Static messages and single growing lines don't need inline checkpoints.
		if (this.source === undefined || !/[\r\n]/.test(source)) {
			tokens = parser.lexer(source);
			this.links = undefined;
			this.runs = [];
		} else {
			const lexer = new parser.Lexer(parser.defaults);
			// Marked's shared tokenizer retains the last lexer. Keep the document tree off it.
			const blocks = Object.assign([], { links: lexer.tokens.links });
			tokens = lexer.blockTokens(source.replace(/\r\n?/g, "\n"), blocks);
			const links = JSON.stringify(lexer.tokens.links);
			const runs: InlineRun[] = [];
			if (this.parser === parser && this.links === links) {
				for (const item of lexer.inlineQueue) {
					const cached = this.runs[runs.length];
					if (!cached || cached.src !== item.src || item.tokens.length) break;
					for (const token of cached.tokens) item.tokens.push(token);
					runs.push(cached);
				}
				// An open inline HTML tag can affect how later URLs and raw text are lexed.
				if (runs.length) lexer.state = { ...runs.at(-1)!.state };
			}
			for (let i = runs.length; i < lexer.inlineQueue.length; i++) {
				const item = lexer.inlineQueue[i];
				// Marked can pre-seed loose task list items with a checkbox.
				const cacheable = i === runs.length && item.tokens.length === 0;
				// V8 substrings can pin an entire earlier frame per paragraph. Detach small
				// runs before lexing, including lone surrogates at a streaming boundary.
				const src =
					cacheable && item.src.length * 2 < source.length
						? Buffer.from(item.src, "utf16le").toString("utf16le")
						: item.src;
				lexer.inlineTokens(src, item.tokens);
				if (cacheable) runs.push({ src, tokens: item.tokens, state: { ...lexer.state } });
			}
			lexer.inlineQueue = [];
			this.links = links;
			this.runs = runs;
		}
		trimTail?.(tokens);
		this.source = source;
		this.parser = parser;
		this.tokens = tokens;
		return tokens;
	}
}
