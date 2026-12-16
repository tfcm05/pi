import assert from "node:assert/strict";
import { test } from "node:test";
import { Marked, type Token } from "marked";
import { Markdown, type MarkdownTheme } from "../src/components/text/markdown.ts";
import { BlockTokenCache } from "../src/components/text/markdown-block-cache.ts";
import { createMarkdownParser, lexMarkdownBlocks } from "../src/markdown-parser.ts";
import { ensureLatexLoaded, getRenderLatex } from "../src/render/latex.lazy.ts";
import { bindRenderContext, cachedComponentLines, RenderContext, setRenderingContext } from "../src/render/render-context.ts";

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
	"loose task list": "- [ ] pending\n\n- [x] done",
	"fenced code": "```ts\nfirst\n\n**literal**\n\nlast\n```\n\nnext",
	"HTML comment": "<!-- hidden\n\nstill hidden\n\n-->\n\nvisible",
	"inline anchor": 'start <a href="/test">\n\nhttps://example.org\n\nend</a>',
	"inline raw HTML": "start <code>\n\nraw text\n\nend</code>",
	"display math": "$$\nx=1\n\ny=2\n$$\n\nafter",
	"partial surrogate pair": "a long first paragraph\n\nstreamed tail \ud83e",
};

test("the first rendered document uses CJK emphasis and only double tildes for strikethrough", () => {
	const doc = new Markdown("", 0, 0, theme, undefined, options);
	assert.deepEqual(doc.render(80), []);
	doc.setText("**重点。**接着 ~单~ 和 ~~双~~");
	assert.equal(doc.render(80)[0].trim(), "重点。接着 ~单~ 和 双");
	assert.ok(createMarkdownParser([]) instanceof Marked);
});

test("plain chat skips lexing after transforms but keeps styling and Markdown boundaries", (t) => {
	const lex = t.mock.method(BlockTokenCache.prototype, "lex");
	let value = "hello:\t世界。";
	const style = { color: (s: string) => `{${s}}` };
	const doc = new Markdown("**raw**", 1, 0, theme, style, { transform: () => value, renderLatex: false });
	assert.equal(doc.render(32)[0].trim(), "{hello:   世界。}");
	assert.equal(lex.mock.callCount(), 0);
	for (value of [
		"- item", "12) list", "# title", "    code", "a\nb", "a@b.io", "WWW.site.org", "https://x.io", "`x`", "$x$", "**重点。**尾",
	]) {
		const before = lex.mock.callCount();
		const lines = doc.render(32);
		assert.equal(lex.mock.callCount(), before + 1, value);
		assert.deepEqual(lines, new Markdown(value, 1, 0, theme, style, options).render(32));
	}
	value = "back to plain";
	assert.equal(doc.render(32)[0].trim(), "{back to plain}");
});

test("plain paragraphs and isolated fences preserve code, spacing and streaming boundaries without Marked", (t) => {
	const lex = t.mock.method(BlockTokenCache.prototype, "lex");
	const calls: [string | undefined, string][] = [];
	const doc = new Markdown("", 0, 0, {
		...theme,
		highlightCode(code, lang) {
			calls.push([lang, code]);
			return code.split("\n");
		},
	}, { color: (s) => `[${s}]` });
	const prefix = "示例\n\n~~~c++\n<x>\n\n**literal**\n~~~\n\n```js\n\tlet a;\n";
	for (const end of ["", "`", "``", "```", "```\n\nDone"]) {
		doc.setText(prefix + end);
		const lines = doc.render(40).map((line) => line.trimEnd());
		const expected = ["[示例]", "", "```c++", "  <x>", "", "  **literal**", "```", "", "```js", "     let a;", "```"];
		if (end.endsWith("Done")) expected.push("", "[Done]");
		assert.deepEqual(lines, expected);
	}
	assert.deepEqual(calls, [["c++", "<x>\n\n**literal**"], ["js", "   let a;"]]);
	assert.equal(lex.mock.callCount(), 0);
	for (const value of ["```ts\n'```'\n```", "````\na\n````", "~~~\r\nx\r\n~~~", "```\nx\n```\n\n**bold**"]) {
		const before = lex.mock.callCount();
		doc.setText(value);
		doc.render(40);
		assert.equal(lex.mock.callCount(), before + 1, value);
	}
});

test("block-only lexing preserves Marked's raw blocks and fence metadata without parsing inline styles", () => {
	const full = new Marked();
	const describe = (tokens: Token[]) => tokens.map((t) => t.type === "code" ? [t.raw, t.lang, t.text] : [t.type, t.raw]);
	for (const source of [
		...Object.values(CROSS_BLOCK_DOCS),
		"**bold**\r\n\r\n~~~Mermaid test\rgraph LR\rA-->B\r~~~",
		"> ```mermaid\n> a\n> ```\n\n```mermaid\nunfinished",
		"[a]: /one\n[a]: /two\n\n[a]",
	]) {
		assert.deepEqual(describe(lexMarkdownBlocks(source)), describe(full.lexer(source)), source);
	}
	const [paragraph] = lexMarkdownBlocks("**bold**");
	assert.ok(paragraph.type === "paragraph" && paragraph.tokens?.length === 0);
});

test("block cache: growth, edits and resizes match full lexing and fresh rendering", () => {
	const parser = createMarkdownParser([]);
	const cache = new BlockTokenCache();
	const doc = new Markdown("", 1, 0, theme, undefined, options);
	for (const [name, source] of Object.entries(CROSS_BLOCK_DOCS)) {
		for (const suffix of ["", "a", "ab", "\r\n\r\nnew", ""]) {
			const text = source + suffix;
			assert.deepEqual(cache.lex(text, parser), parser.lexer(text), name);
			doc.setText(text);
			for (const width of [8, 40, 80]) {
				assert.deepEqual(doc.render(width), render(text, width), `${name} @${width}`);
			}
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

test("blank lines inside code and comments never restart Markdown parsing", () => {
	const code = "```ts\nfirst\n\n**literal**\n\nlast\n";
	const doc = new Markdown(code, 1, 0, theme, undefined, options);
	const expected = ["```ts", "first", "", "**literal**", "", "last", "```"];
	for (const ending of ["`", "``", "``", "```"]) {
		doc.setText(code + ending);
		assert.deepEqual(doc.render(40).map((line) => line.trim()), expected);
	}
	for (const ending of ["", "\n\n-->"]) {
		doc.setText(`<!-- comment\n\nhidden\n\nstill hidden${ending}`);
		assert.ok(doc.render(40).every((line) => !line.trim()));
	}
});

test("only complete math loads the renderer and requests a single retained repaint", async () => {
	let renders = 0;
	let suffix = "";
	const doc = Object.assign(new Markdown("prose", 0, 0, theme, undefined, {
		transform: (text) => text + suffix,
	}), { requestRender: () => renders++ });
	const ctx = new RenderContext();
	bindRenderContext(doc, ctx);
	for (suffix of ["", " `$x^2$`", " $x^2"]) doc.render(80);
	new Markdown("$x^2$", 0, 0, theme, undefined, options).render(80);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(getRenderLatex(), undefined);
	suffix = " $x^2$ and $y^2$\n\n$$z^2$$";
	const raw = cachedComponentLines(ctx, doc, 80);
	assert.equal(raw[0].trim(), "prose $x^2$ and $y^2$");
	await ensureLatexLoaded();
	assert.equal(renders, 1);
	const lines = cachedComponentLines(ctx, doc, 80);
	assert.equal(lines[0].trim(), "prose x² and y²");
	assert.equal(lines.at(-1)?.trim(), "z²");
	bindRenderContext(doc, undefined);
});

test("display math can enter and leave a stream that already contains inline math", async () => {
	await ensureLatexLoaded();
	const prefix = "inline $x^2$\n\nnext paragraph\n\n";
	const doc = new Markdown(prefix, 0, 0, theme);
	for (const suffix of ["text", "$$\nx^2", "$$\nx^2\n$$", "\\[x^2\\]", "text"]) {
		doc.setText(prefix + suffix);
		const lines = doc.render(40);
		assert.deepEqual(lines, new Markdown(prefix + suffix, 0, 0, theme).render(40));
		assert.equal(lines[0].trim(), "inline x²");
		if (suffix.endsWith("$$") || suffix.endsWith("\\]")) assert.equal(lines.at(-1)?.trim(), "x²");
	}
});

test("a styled stream can enter and leave inline and display math after a transform", async () => {
	await ensureLatexLoaded();
	let suffix = "next";
	const doc = new Markdown("**start**", 0, 0, theme, undefined, { transform: (s) => `${s}\n\n${suffix}` });
	for (suffix of ["next", "\\(x^2\\)", "$x^2$", "$$x^2$$", "next"]) {
		const lines = doc.render(40);
		assert.equal(lines[0].trim(), "start");
		assert.equal(lines.at(-1)?.trim(), suffix === "next" ? "next" : "x²");
	}
});

test("the shared tokenizer does not retain the last document or its link targets", () => {
	const parser = createMarkdownParser([]);
	const cache = new BlockTokenCache();
	for (const source of ["**start**", "[link]\n\n[link]: /target", "**new**"]) {
		const tokens = cache.lex(source, parser);
		const lexer = parser.defaults.tokenizer!.lexer;
		assert.equal(lexer.tokens.length, 0);
		assert.equal(Object.keys(lexer.tokens.links).length, 0);
		assert.equal(lexer.inlineQueue.length, 0);
		assert.deepEqual(tokens, createMarkdownParser([]).lexer(source));
	}
});

test("only the changed inline tail is lexed, unless a link definition changes", () => {
	const parsed: string[] = [];
	const parser = createMarkdownParser([
		{
			name: "probe",
			level: "inline",
			tokenizer(source) {
				parsed.push(source);
				return undefined;
			},
		},
	]);
	const cache = new BlockTokenCache();
	const prefix = "first\n\nsecond\n\n";
	cache.lex(prefix, parser);
	cache.lex(`${prefix}new`, parser);
	parsed.length = 0;
	const tokens = cache.lex(`${prefix}newer`, parser);
	assert.equal(cache.lex(`${prefix}newer`, parser), tokens);
	assert.deepEqual(parsed, ["newer"]);

	for (const suffix of ["", "[a]: /one", "[a]: /two", "[a]: /two\n\nafter", "", "- [ ] x\n\n- [x] y"]) {
		const text = `[a]\n\n${prefix}${suffix}`;
		assert.deepEqual(cache.lex(text, parser), parser.lexer(text));
	}
});

test("wraps follow the transformed text, live styles, background and content width", () => {
	let color = 31;
	let heading = "title";
	const style = {
		color: (s: string) => `\x1b[${color}m${s}\x1b[39m`,
		bgColor: (s: string) => `\x1b[${color + 10}m${s}\x1b[49m`,
	};
	const transform = (s: string, width: number) => `## ${heading} ${width}\n\n${s}`;
	const source = "**中英文** and text\n\n- wrapped list item\n\n| A | B |\n|---|---|\n| 1 | long text |";
	const make = () => new Markdown(source, 1, 1, theme, style, { ...options, transform });
	const doc = make();
	for (const width of [20, 20, 9, 9, 40, 20]) {
		assert.deepEqual(doc.render(width), make().render(width));
		color++;
		heading += "x";
	}
});

test("growing lists keep source markers, task prefixes and themed bullet widths", () => {
	const bullets = { ...theme, listBullet: (marker: string) => `字${marker}` };
	const doc = new Markdown("3) **one** two", 0, 0, bullets, undefined, { preserveOrderedListMarkers: true });
	assert.deepEqual(doc.render(9).map((line) => line.trimEnd()), ["字3) one", "   two"]);
	doc.setText("3) **one** two\n6) six");
	assert.deepEqual(doc.render(9).map((line) => line.trimEnd()), ["字3) one", "   two", "字6) six"]);
	doc.setText("+ [x] one two");
	assert.deepEqual(doc.render(11).map((line) => line.trimEnd()), ["字+ [x] one", "      two"]);
});

test("highlighting is shared within a generation and drops blocks no longer in the message", () => {
	const ctx = new RenderContext();
	const calls: string[] = [];
	const highlightCode = (code: string, lang?: string) => {
		calls.push(`${lang}:${code}`);
		return code.split("\n");
	};
	const block = "```js\nconst x = 1;\n```";
	const doc = new Markdown(`${block}\n\n${block}`, 0, 0, { ...theme, highlightCode }, undefined, options);
	setRenderingContext(ctx);
	try {
		doc.render(80);
		doc.setText(`${block}\n\nmore`);
		doc.render(40);
		assert.deepEqual(calls, ["js:const x = 1;"]);
		ctx.bumpGeneration();
		doc.render(40);
		assert.equal(calls.length, 2);
		doc.setText("plain");
		doc.render(40);
		doc.setText(block);
		doc.render(40);
		assert.equal(calls.length, 3);
	} finally {
		setRenderingContext(undefined);
	}
});

test("block cache: a link reference definition resolves across blocks", () => {
	// A definition appearing late must retroactively turn an earlier "[a]" into a link.
	const lines = render("见 [a]\n\n中间段落\n\n[a]: http://x");
	assert.ok(
		lines.some((line) => line.includes("http://x")),
		"link reference definition must be resolved across blocks",
	);
});
