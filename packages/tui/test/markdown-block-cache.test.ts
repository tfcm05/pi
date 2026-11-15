import assert from "node:assert/strict";
import { test } from "node:test";
import { Markdown, type MarkdownTheme } from "../src/components/text/markdown.ts";
import { BlockTokenCache, isSelfContainedParagraph } from "../src/components/text/markdown-block-cache.ts";

/** Identity theme: assertions are about layout and structure, never color. */
const identity = (text: string): string => text;
const theme: MarkdownTheme = {
	heading: identity,
	link: identity,
	linkUrl: identity,
	code: identity,
	codeBlock: identity,
	codeBlockBorder: identity,
	quote: identity,
	quoteBorder: identity,
	hr: () => "---",
	listBullet: () => "-",
	bold: identity,
	italic: identity,
	strikethrough: identity,
	underline: identity,
};
const options = { renderLatex: false };

function render(text: string, width = 80): string[] {
	return new Markdown(text, 1, 0, theme, undefined, options).render(width);
}

/**
 * Documents where a naive "split on blank lines and lex each block" approach is WRONG.
 *
 * Loose lists, blockquotes, indented code and HTML blocks all legally contain blank lines, and a
 * link reference definition makes an earlier block depend on a later one. If block caching ever
 * regresses to naive splitting, these are the cases that break.
 */
const CROSS_BLOCK_DOCS: Record<string, string> = {
	"loose list": "- a\n\n- b\n\n- c",
	"blockquote split by blank line": "> line1\n>\n> line2\n\n正文",
	"indented code with blank line": "text\n\n    code\n\n    more\n\nafter",
	"html block with blank line": "<div>\n\nhi\n\n</div>",
	"link reference definition": "见 [a]\n\n[a]: http://x\n\n尾",
	"nested list": "1. a\n\n   - b\n\n   - c\n\n2. d",
	"setext heading": "标题\n===\n\n正文",
	table: "| a | b |\n|---|---|\n| 1 | 2 |\n\n尾",
	"thematic break": "a\n\n---\n\nb",
	"multi-blank-line separator": "a\n\n\n\nb",
	"blank line with spaces": "a\n \n\nb",
};

test("block cache: cross-block documents render identically to a fresh render", () => {
	for (const [name, source] of Object.entries(CROSS_BLOCK_DOCS)) {
		for (const width of [40, 80, 120]) {
			// A fresh instance renders through the whole-document path.
			const fresh = render(source, width);
			// Re-rendering the same source on one instance serves the second pass from cache, so any
			// cache-induced divergence shows up as a differing second render.
			const reused = new Markdown(source, 1, 0, theme, undefined, options);
			const first = reused.render(width);
			reused.setText(source);
			const second = reused.render(width);
			assert.deepEqual(first, fresh, `${name} @${width}: first render diverged`);
			assert.deepEqual(second, fresh, `${name} @${width}: cached render diverged`);
		}
	}
});

test("block cache: streaming growth matches a single-shot render at every step", () => {
	// Shaped like real assistant output: paragraphs interleaved with fences, lists, quotes, tables.
	const chunks = [
		"好的，我先看一下代码。\n\n",
		"这个函数的作用是解析。\n\n",
		"```ts\nconst a = 1;\n```\n\n",
		"然后我们要注意：\n\n",
		"1. 第一点\n2. 第二点\n\n",
		"> 引用一段话\n\n",
		"最后总结一下。\n\n",
		"| a | b |\n|---|---|\n| 1 | 2 |\n\n",
		"结束。",
	];

	const streamed = new Markdown("", 1, 0, theme, undefined, options);
	let accumulated = "";
	for (let index = 0; index < chunks.length; index++) {
		accumulated += chunks[index];
		streamed.setText(accumulated);
		assert.deepEqual(
			streamed.render(80),
			render(accumulated, 80),
			`streaming frame ${index} diverged from a fresh render`,
		);
	}
});

test("block cache: an unterminated fence still renders its content while streaming", () => {
	// The final block is re-lexed every frame, which is exactly where a half-streamed fence lives.
	const lines = render("说明\n\n```ts\nconst a = 1;\n");
	assert.ok(
		lines.some((line) => line.includes("const a = 1")),
		"content inside an unterminated fence must be visible mid-stream",
	);
	assert.ok(
		lines.some((line) => line.trim() === "```"),
		"an unterminated fence is visually closed so the message does not look truncated",
	);
});

test("isSelfContainedParagraph: rejects every construct that can span a blank line", () => {
	const rejected = [
		"- list item",
		"1. ordered",
		"* star",
		"> quote",
		"```\nfence",
		"~~~\nfence",
		"[ref]: http://x",
		"<div>",
		"| table |",
		"===",
		"---",
		"  indented code",
		"",
		"   ",
	];
	for (const block of rejected) {
		assert.equal(isSelfContainedParagraph(block), false, `should reject: ${JSON.stringify(block)}`);
	}

	const accepted = ["plain paragraph", "中文段落内容。", "line one\nline two", "含 `inline` 和 **粗体**"];
	for (const block of accepted) {
		assert.equal(isSelfContainedParagraph(block), true, `should accept: ${JSON.stringify(block)}`);
	}
});

test("BlockTokenCache: settled blocks are reused and only the streaming tail is re-lexed", () => {
	let lexed = 0;
	const cache = new BlockTokenCache();
	const lex = (block: string) => {
		lexed++;
		return [{ type: "paragraph", raw: block, text: block }] as never;
	};

	const settled = ["第一段内容。", "第二段内容。", "第三段内容。"];
	const base = settled.join("\n\n");

	cache.lex(base, lex);
	assert.equal(lexed, settled.length, "the first pass must lex every block");
	assert.equal(cache.size, settled.length - 1, "the trailing block is not cached while it is the tail");

	// The first frame after the base is the warm-up: the previously-tail block settles into cache.
	lexed = 0;
	const warmUp = { hits: 0, misses: 0 };
	cache.lex(`${base}\n\n追加。`, lex, undefined, warmUp);
	assert.equal(warmUp.misses, 2, "warm-up re-lexes the newly settled block plus the new tail");

	// Every later frame must be served entirely from cache apart from the single growing tail.
	lexed = 0;
	const steady = { hits: 0, misses: 0 };
	for (let frame = 0; frame < 5; frame++) {
		cache.lex(`${base}\n\n追加第 ${frame} 帧。`, lex, undefined, steady);
	}
	assert.equal(steady.hits, settled.length * 5, "all settled blocks must hit the cache every frame");
	assert.equal(steady.misses, 5, "exactly one block (the growing tail) is re-lexed per frame");
	assert.equal(lexed, 5, "the lexer must be invoked once per frame, not per block");
	assert.equal(cache.size, settled.length, "cache must not accumulate the discarded tails");
});

test("BlockTokenCache: blocks dropped from the document leave the cache", () => {
	const cache = new BlockTokenCache();
	const lex = (block: string) => [{ type: "paragraph", raw: block, text: block }] as never;

	cache.lex("甲。\n\n乙。\n\n丙。", lex);
	const before = cache.size;
	assert.ok(before > 0, "some blocks should be cached");

	cache.lex("只剩一段。", lex);
	assert.equal(cache.size, 0, "every previously cached block is gone, and the new tail is not cached");
});

test("BlockTokenCache: trimTail is applied to the final block only", () => {
	const cache = new BlockTokenCache();
	const trimmed: string[] = [];
	const lex = (block: string) => [{ type: "paragraph", raw: block, text: block }] as never;
	const trimTail = (tokens: Array<{ raw?: string }>) => {
		trimmed.push(tokens.map((token) => token.raw).join(""));
	};

	cache.lex("甲。\n\n乙。\n\n```\n未闭合", lex, trimTail);
	assert.equal(trimmed.length, 1, "trimTail must run once");
	assert.ok(trimmed[0]?.includes("未闭合"), "trimTail must receive the trailing block");
	assert.ok(!trimmed[0]?.includes("甲。"), "trimTail must not receive settled blocks");
});

test("block cache: a link reference definition resolves across blocks", () => {
	// A definition appearing late must retroactively turn an earlier "[a]" into a link.
	const lines = render("见 [a]\n\n中间段落\n\n[a]: http://x");
	assert.ok(
		lines.some((line) => line.includes("http://x")),
		"link reference definition must be resolved across blocks",
	);
});
