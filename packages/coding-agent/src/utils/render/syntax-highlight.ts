// Loaded only for an explicit language. The Node bundle resolves its grammar
// and embedded languages synchronously, before Markdown caches the result.
import hljs, { type HighlightNode } from "highlight.js/lib/index.js";

export type HighlightFormatter = (text: string) => string;
export type HighlightTheme = Partial<Record<string, HighlightFormatter>>;

function getScopeFormatter(scope: string, theme: HighlightTheme): HighlightFormatter | undefined {
	const exact = theme[scope];
	if (exact) return exact;
	const dot = scope.indexOf(".");
	const parent = dot < 0 ? undefined : theme[scope.slice(0, dot)];
	if (parent) return parent;
	const dash = scope.indexOf("-");
	return dash < 0 ? undefined : theme[scope.slice(0, dash)];
}

export function highlight(code: string, language: string, theme: HighlightTheme): string | undefined {
	if (!hljs.getLanguage(language)) return undefined;
	const result = hljs.highlight(code, { language, ignoreIllegals: true });
	let output = "";
	let text = "";

	function flush(style: HighlightFormatter | undefined): void {
		if (!text) return;
		// Never extend a color across line breaks or style empty fragments.
		if (!style) output += text;
		else if (!text.includes("\n")) output += style(text);
		else output += text.replace(/[^\n]+/g, (line) => style(line));
		text = "";
	}

	// Read original text from the token tree instead of parsing spans and decoding
	// entities. Embedded languages add a boundary but inherit the enclosing style.
	function visit(node: HighlightNode, style: HighlightFormatter | undefined): void {
		for (const child of node.children) {
			if (typeof child === "string") text += child;
			else if (!child.kind) visit(child, style);
			else {
				flush(style);
				const nested = child.sublanguage ? style : (getScopeFormatter(child.kind, theme) ?? style);
				visit(child, nested);
				flush(nested);
			}
		}
	}

	// In safe mode highlight.js can return a partially built tree after an error.
	if (result.illegal || result.errorRaised) text = code;
	else visit(result.emitter.root, theme.default);
	flush(theme.default);
	return output;
}
