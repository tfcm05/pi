import hljs from "highlight.js/lib/core.js";
import bash from "highlight.js/lib/languages/bash.js";
import c from "highlight.js/lib/languages/c.js";
import cpp from "highlight.js/lib/languages/cpp.js";
import csharp from "highlight.js/lib/languages/csharp.js";
import dart from "highlight.js/lib/languages/dart.js";
import go from "highlight.js/lib/languages/go.js";
import groovy from "highlight.js/lib/languages/groovy.js";
import java from "highlight.js/lib/languages/java.js";
import javascript from "highlight.js/lib/languages/javascript.js";
import json from "highlight.js/lib/languages/json.js";
import kotlin from "highlight.js/lib/languages/kotlin.js";
import lua from "highlight.js/lib/languages/lua.js";
import nix from "highlight.js/lib/languages/nix.js";
import perl from "highlight.js/lib/languages/perl.js";
import php from "highlight.js/lib/languages/php.js";
import python from "highlight.js/lib/languages/python.js";
import ruby from "highlight.js/lib/languages/ruby.js";
import rust from "highlight.js/lib/languages/rust.js";
import scala from "highlight.js/lib/languages/scala.js";
import swift from "highlight.js/lib/languages/swift.js";
import typescript from "highlight.js/lib/languages/typescript.js";

const eagerLanguages = {
	python,
	java,
	go,
	javascript,
	json,
	cpp,
	typescript,
	php,
	ruby,
	c,
	csharp,
	nix,
	bash,
	rust,
	scala,
	kotlin,
	swift,
	dart,
	groovy,
	perl,
	lua,
};

for (const [name, language] of Object.entries(eagerLanguages)) {
	hljs.registerLanguage(name, language);
}

let allLanguagesPromise: Promise<void> | undefined;
let languageRequested = false;

/** Only repaint if a renderer consulted the partial registry, including for embedded languages. */
export async function loadAllHighlightLanguages(): Promise<boolean> {
	const before = getHighlightLanguageCount();
	if (!allLanguagesPromise) {
		allLanguagesPromise = new Promise((resolve) => {
			setImmediate(() => {
				void import("highlight.js/lib/index.js").then(
					() => resolve(),
					() => {
						// Eager languages and plaintext fallback remain available.
						resolve();
					},
				);
			});
		});
	}
	await allLanguagesPromise;
	return languageRequested && before !== getHighlightLanguageCount();
}

export type HighlightFormatter = (text: string) => string;
export type HighlightTheme = Partial<Record<string, HighlightFormatter>>;

export interface HighlightOptions {
	language?: string;
	ignoreIllegals?: boolean;
	languageSubset?: string[];
	theme?: HighlightTheme;
}

function getScopeFromSpanTag(tag: string): string | undefined {
	const match = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
	const classes = match?.[1] ?? match?.[2];
	return classes && /(?:^|\s)hljs-(\S*)/.exec(classes)?.[1];
}

function getScopeFormatter(scope: string, theme: HighlightTheme): HighlightFormatter | undefined {
	const exact = theme[scope];
	if (exact) return exact;
	const dot = scope.indexOf(".");
	const parent = dot < 0 ? undefined : theme[scope.slice(0, dot)];
	if (parent) return parent;
	const dash = scope.indexOf("-");
	return dash < 0 ? undefined : theme[scope.slice(0, dash)];
}

export function renderHighlightedHtml(html: string, theme: HighlightTheme = {}): string {
	// highlight.js emits escaped text and nested spans. Capture the common single-class
	// form directly, but keep support for multiple classes and embedded languages.
	const markup = /<\/span>|<span class="hljs-([^"\s>]+)">|<span(?:[ \t\n\r][^>]*)?>|&/g;
	const parents: (HighlightFormatter | undefined)[] = [];
	let formatter = theme.default;
	let output = "";
	let text = "";
	let start = 0;
	while (true) {
		const match = markup.exec(html);
		text += html.slice(start, match?.index ?? html.length);
		if (match?.[0] === "&") {
			const entity = decodeHtmlEntityAt(html, match.index);
			text += entity?.text ?? "&";
			start = match.index + (entity?.length ?? 1);
			markup.lastIndex = start;
			continue;
		}

		if (text) {
			// Never extend a color across line breaks or style empty fragments.
			const style = formatter;
			if (!style) output += text;
			else if (!text.includes("\n")) output += style(text);
			else output += text.replace(/[^\n]+/g, (line) => style(line));
			text = "";
		}
		if (!match) return output;
		if (match[0] === "</span>") {
			formatter = parents.pop() ?? theme.default;
		} else {
			parents.push(formatter);
			const scope = match[1] ?? getScopeFromSpanTag(match[0]);
			if (scope) formatter = getScopeFormatter(scope, theme) ?? formatter;
		}
		start = markup.lastIndex;
	}
}

export function highlight(code: string, options: HighlightOptions = {}): string {
	const html = options.language
		? hljs.highlight(code, {
				language: options.language,
				ignoreIllegals: options.ignoreIllegals,
			}).value
		: hljs.highlightAuto(code, options.languageSubset).value;
	return renderHighlightedHtml(html, options.theme);
}

export function supportsLanguage(name: string): boolean {
	languageRequested = true;
	return hljs.getLanguage(name) !== undefined;
}

/**
 * Number of registered grammars. It grows when the deferred grammars load, which can change the highlighting of
 * code that embeds another language, such as HTML in a JavaScript template literal.
 */
export function getHighlightLanguageCount(): number {
	return hljs.listLanguages().length;
}

export interface DecodedHtmlEntity {
	text: string;
	length: number;
}

function decodeCodePoint(codePoint: number): string | undefined {
	if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
		return undefined;
	}
	return String.fromCodePoint(codePoint);
}

export function decodeHtmlEntity(entity: string): string | undefined {
	switch (entity) {
		case "amp":
			return "&";
		case "lt":
			return "<";
		case "gt":
			return ">";
		case "quot":
			return '"';
		case "apos":
			return "'";
	}

	if (entity.startsWith("#x") || entity.startsWith("#X")) {
		return decodeCodePoint(Number.parseInt(entity.slice(2), 16));
	}

	if (entity.startsWith("#")) {
		return decodeCodePoint(Number.parseInt(entity.slice(1), 10));
	}

	return undefined;
}

export function decodeHtmlEntityAt(html: string, index: number): DecodedHtmlEntity | undefined {
	const semicolonIndex = html.indexOf(";", index + 1);
	if (semicolonIndex === -1 || semicolonIndex - index > 16) {
		return undefined;
	}

	const entity = html.slice(index + 1, semicolonIndex);
	const decoded = decodeHtmlEntity(entity);
	if (decoded === undefined) {
		return undefined;
	}

	return { text: decoded, length: semicolonIndex - index + 1 };
}
