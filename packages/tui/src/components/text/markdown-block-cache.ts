import type { Token } from "marked";

/**
 * Block-level lexing cache for streaming markdown.
 *
 * A streaming assistant message is one `Markdown` whose source grows every frame, so a whole-document
 * token cache can never hit and the lexer ends up dominating the frame (measured at 78%-93% of
 * `Markdown.render` for long messages). Splitting the source at blank lines lets every settled block
 * reuse its tokens and leaves only the trailing block to be re-lexed.
 *
 * Splitting is only safe where no state can cross the boundary, so a block is cached only when it is a
 * self-contained plain paragraph — no line in it starts a construct that may legally span a blank line
 * (list, blockquote, fence, indented code, HTML block, table, setext underline, thematic break).
 *
 * Link reference definitions are the one remaining cross-block dependency: a `[x]: url` anywhere makes
 * earlier `[x]` render as a link. Caching is therefore disabled entirely for documents containing one.
 */

const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s/;
const LINK_DEF = /^\s{0,3}\[[^\]]+\]:/;
const FENCE = /^\s{0,3}(?:`{3,}|~{3,})/;
const SETEXT_UNDERLINE = /^\s{0,3}(?:=+|-+)\s*$/;
const HTML_BLOCK_START = /^\s{0,3}<(?:[a-zA-Z!/?]|$)/;
const THEMATIC_BREAK = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const TABLE_ROW = /^\s*\|/;
const BLOCKQUOTE = /^\s{0,3}>/;

/** Blank lines separate top-level blocks; the separator is kept so `space` tokens stay exact. */
const BLOCK_SPLIT = /(\n[ \t]*\n(?:[ \t]*\n)*)/;

export interface BlockCacheStats {
	/** Blocks served from the cache this frame. */
	hits: number;
	/** Blocks re-lexed this frame. */
	misses: number;
}

interface CachedBlock {
	source: string;
	tokens: Token[];
}

/**
 * Whether a blank-line separated block lexes identically on its own.
 *
 * Conservative by design: a false negative only costs a re-lex, a false positive would corrupt output.
 */
export function isSelfContainedParagraph(block: string): boolean {
	if (!block.trim()) return false;
	for (const line of block.split("\n")) {
		if (
			LIST_ITEM.test(line) ||
			LINK_DEF.test(line) ||
			FENCE.test(line) ||
			SETEXT_UNDERLINE.test(line) ||
			HTML_BLOCK_START.test(line) ||
			THEMATIC_BREAK.test(line) ||
			TABLE_ROW.test(line) ||
			BLOCKQUOTE.test(line)
		) {
			return false;
		}
		// Two or more leading spaces can continue a list item or open an indented code block.
		const trimmed = line.trimStart();
		if (trimmed !== line && line.length - trimmed.length >= 2) return false;
	}
	return true;
}

/** Link reference definitions make earlier blocks depend on later ones, so they disable caching. */
function hasLinkReferenceDefinition(source: string): boolean {
	for (const line of source.split("\n")) {
		if (LINK_DEF.test(line)) return true;
	}
	return false;
}

/**
 * Per-source block token cache, matched by source text so it survives arbitrary edits.
 *
 * The block list is rebuilt every call; only block *tokens* are reused. A settled block therefore
 * costs one string comparison, and the streaming tail (which changes every frame) is always re-lexed.
 */
export class BlockTokenCache {
	private entries = new Map<string, Token[]>();

	clear(): void {
		this.entries.clear();
	}

	get size(): number {
		return this.entries.size;
	}

	/**
	 * Lex `source` block by block, reusing cached tokens where safe.
	 *
	 * `lex` is invoked only for blocks that cannot be served from cache. `trimTail` is applied to the
	 * tokens of the final block, which is where a half-streamed code fence can appear.
	 */
	lex(
		source: string,
		lex: (block: string) => Token[],
		trimTail?: (tokens: Token[]) => void,
		stats?: BlockCacheStats,
	): Token[] {
		const parts = source.split(BLOCK_SPLIT);
		const result: Token[] = [];
		const live = new Set<string>();

		// Only even indices are blocks; odd indices are the blank-line separators between them.
		const lastBlockIndex = parts.length % 2 === 1 ? parts.length - 1 : parts.length - 2;
		const cachingEnabled = !hasLinkReferenceDefinition(source);

		// A non-paragraph block may legally continue across the following blank lines (a loose list, an
		// indented code block), so it cannot be lexed on its own. Such blocks are accumulated with their
		// separators and only flushed when a blank line is followed by a self-contained paragraph, or at
		// the end of the document. `pendingStart` is the `parts` index where the run begins.
		let pendingStart = -1;
		let pendingIsTail = false;

		const flushPending = (endIndex: number): void => {
			if (pendingStart < 0) return;
			const runSource = parts.slice(pendingStart, endIndex + 1).join("");
			const tokens = lex(runSource);
			if (pendingIsTail && trimTail) trimTail(tokens);
			for (const token of tokens) result.push(token);
			if (stats) stats.misses++;
			pendingStart = -1;
			pendingIsTail = false;
		};

		for (let index = 0; index < parts.length; index++) {
			const part = parts[index]!;
			if (index % 2 === 1) {
				// Separator. Emitted verbatim unless a pending run needs to absorb it.
				if (pendingStart < 0) result.push({ type: "space", raw: part } as Token);
				continue;
			}
			if (!part) continue;

			const isTail = index === lastBlockIndex;
			// The streaming tail is never cached: it changes on every frame.
			const reusable = cachingEnabled && !isTail && isSelfContainedParagraph(part);

			if (reusable) {
				// A self-contained paragraph ends any pending run, and only it is cacheable.
				flushPending(index - 2 >= 0 ? index - 1 : -1);
				const cached = this.entries.get(part);
				if (cached) {
					live.add(part);
					for (const token of cached) result.push(token);
					if (stats) stats.hits++;
					continue;
				}
				const tokens = lex(part);
				live.add(part);
				this.entries.set(part, tokens);
				for (const token of tokens) result.push(token);
				if (stats) stats.misses++;
				continue;
			}

			// Non-cacheable block: extend (or open) the pending run. Everything from `pendingStart` through
			// the end of the document must be lexed together if it never reaches a self-contained paragraph.
			if (pendingStart < 0) pendingStart = index;
			if (isTail) pendingIsTail = true;
		}

		flushPending(parts.length - 1);

		// Drop blocks that are no longer part of the document so the map cannot grow unbounded.
		if (this.entries.size > live.size) {
			for (const key of this.entries.keys()) {
				if (!live.has(key)) this.entries.delete(key);
			}
		}

		return result;
	}
}
