/** Shared by Markdown and tool renderers without importing the theme implementation. */
import { loadSyntaxHighlight } from "../../utils/lazy.ts";
import { readGlobalTheme } from "./theme-global.ts";
import type { ThemeColor } from "./theme-tokens.ts";

interface CodeTheme {
	fg(color: ThemeColor, text: string): string;
	italic(text: string): string;
	bold(text: string): string;
	underline(text: string): string;
}

type CliHighlightTheme = Record<string, (s: string) => string>;

let cachedHighlightThemeFor: CodeTheme | undefined;
let cachedCliHighlightTheme: CliHighlightTheme | undefined;

function buildCliHighlightTheme(t: CodeTheme): CliHighlightTheme {
	return {
		keyword: (s: string) => t.fg("syntaxKeyword", s),
		built_in: (s: string) => t.fg("syntaxType", s),
		literal: (s: string) => t.fg("syntaxNumber", s),
		number: (s: string) => t.fg("syntaxNumber", s),
		regexp: (s: string) => t.fg("syntaxString", s),
		string: (s: string) => t.fg("syntaxString", s),
		subst: (s: string) => t.fg("text", s),
		comment: (s: string) => t.fg("syntaxComment", s),
		doctag: (s: string) => t.fg("syntaxComment", s),
		meta: (s: string) => t.fg("muted", s),
		function: (s: string) => t.fg("syntaxFunction", s),
		title: (s: string) => t.fg("syntaxFunction", s),
		class: (s: string) => t.fg("syntaxType", s),
		type: (s: string) => t.fg("syntaxType", s),
		tag: (s: string) => t.fg("syntaxPunctuation", s),
		name: (s: string) => t.fg("syntaxKeyword", s),
		attr: (s: string) => t.fg("syntaxVariable", s),
		variable: (s: string) => t.fg("syntaxVariable", s),
		params: (s: string) => t.fg("syntaxVariable", s),
		operator: (s: string) => t.fg("syntaxOperator", s),
		punctuation: (s: string) => t.fg("syntaxPunctuation", s),
		emphasis: (s: string) => t.italic(s),
		strong: (s: string) => t.bold(s),
		link: (s: string) => t.underline(s),
		addition: (s: string) => t.fg("toolDiffAdded", s),
		deletion: (s: string) => t.fg("toolDiffRemoved", s),
	};
}

function getCliHighlightTheme(t: CodeTheme): CliHighlightTheme {
	if (cachedHighlightThemeFor !== t || !cachedCliHighlightTheme) {
		cachedHighlightThemeFor = t;
		cachedCliHighlightTheme = buildCliHighlightTheme(t);
	}
	return cachedCliHighlightTheme;
}

/**
 * Highlight code with syntax coloring based on file extension or language.
 * Returns array of highlighted lines.
 */
export function highlightCode(code: string, lang?: string): string[] {
	const theme = readGlobalTheme<CodeTheme>();
	if (!theme) throw new Error("Theme not initialized. Call initTheme() first.");
	// Avoid auto-detecting prose as code or asking highlight.js to log unknown languages.
	const syntax = lang ? loadSyntaxHighlight() : undefined;
	if (lang && syntax?.supportsLanguage(lang)) {
		try {
			const options = { language: lang, ignoreIllegals: true, theme: getCliHighlightTheme(theme) };
			return syntax.highlight(code, options).split("\n");
		} catch {
			// Invalid snippets fall back to the same style as plaintext.
		}
	}
	return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
}

/**
 * Get language identifier from file path extension.
 */
export function getLanguageFromPath(filePath: string): string | undefined {
	const ext = filePath.split(".").pop()?.toLowerCase();
	if (!ext) return undefined;

	const extToLang: Record<string, string> = {
		ts: "typescript",
		tsx: "typescript",
		js: "javascript",
		jsx: "javascript",
		mjs: "javascript",
		cjs: "javascript",
		py: "python",
		rb: "ruby",
		rs: "rust",
		go: "go",
		java: "java",
		kt: "kotlin",
		swift: "swift",
		dart: "dart",
		groovy: "groovy",
		gradle: "groovy",
		nix: "nix",
		c: "c",
		h: "c",
		cpp: "cpp",
		cc: "cpp",
		cxx: "cpp",
		hpp: "cpp",
		cs: "csharp",
		php: "php",
		sh: "bash",
		bash: "bash",
		zsh: "bash",
		fish: "fish",
		ps1: "powershell",
		sql: "sql",
		html: "html",
		htm: "html",
		css: "css",
		scss: "scss",
		sass: "sass",
		less: "less",
		json: "json",
		yaml: "yaml",
		yml: "yaml",
		toml: "toml",
		xml: "xml",
		md: "markdown",
		markdown: "markdown",
		dockerfile: "dockerfile",
		makefile: "makefile",
		cmake: "cmake",
		lua: "lua",
		perl: "perl",
		r: "r",
		scala: "scala",
		clj: "clojure",
		ex: "elixir",
		exs: "elixir",
		erl: "erlang",
		hs: "haskell",
		ml: "ocaml",
		vim: "vim",
		graphql: "graphql",
		proto: "protobuf",
		tf: "hcl",
		hcl: "hcl",
	};

	return extToLang[ext];
}

/**
 * Highlights code for one owner, such as a tool row, and reuses the last result while the code, the language, the
 * theme and the registered grammars stay the same. Each owner keeps its own highlighter, so cached results live as long
 * as the code they show instead of in a process-wide cache.
 */
export class CodeHighlighter {
	private last?:
		| {
				code: string;
				lang: string | undefined;
				theme: CodeTheme | undefined;
				languageCount: number;
				lines: readonly string[];
		  }
		| undefined;

	/** Like {@link highlightCode}. The result is shared with later calls, so callers must not modify it. */
	highlight(code: string, lang: string | undefined): readonly string[] {
		// Renderers cannot tell a theme change from any other redraw, so the highlighter checks what its result depends on.
		const currentTheme = readGlobalTheme<CodeTheme>();
		const languageCount = lang ? loadSyntaxHighlight().getHighlightLanguageCount() : 0;
		const last = this.last;
		if (
			last?.code === code &&
			last.lang === lang &&
			last.theme === currentTheme &&
			last.languageCount === languageCount
		) {
			return last.lines;
		}
		const lines = highlightCode(code, lang);
		this.last = { code, lang, theme: currentTheme, languageCount, lines };
		return lines;
	}
}
