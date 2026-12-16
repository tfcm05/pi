/**
 * Presentation for the write tool.
 *
 * Renderers live apart from the implementation so a process that only displays tool output does not
 * load the execution path or its typebox parameter schema. `write.ts` spreads these into its
 * definition, so the tool's public shape is unchanged.
 */

import { Container, Text } from "pi-tui/dist/runtime.js";
import { detachText } from "pi-tui/dist/text/width.js";
import { CodeHighlighter, getLanguageFromPath, highlightCode } from "../../ui-kit/theme/theme-highlight.ts";
import type { ToolRenderers } from "../tool-protocol.ts";
import { moreLinesHint, normalizeDisplayText, renderToolPath, replaceTabs, str } from "./render-utils.ts";

const WRITE_PARTIAL_FULL_HIGHLIGHT_LINES = 50;
const WRITE_PREVIEW_LINES = 10;

type WriteHighlightCache = {
	rawPath: string | null;
	rawContent: string;
	normalizedLines: string[];
	highlightedLines: string[];
};

class WriteCallRenderComponent extends Text {
	cache?: WriteHighlightCache;
	readonly highlighter = new CodeHighlighter();

	constructor() {
		super("", 0, 0);
	}

	updatePartial(rawPath: string | null, lang: string, content: string): void {
		const cache = this.cache;
		if (!cache || cache.rawPath !== rawPath || !content.startsWith(cache.rawContent)) {
			const source = replaceTabs(normalizeDisplayText(content));
			this.cache = {
				rawPath,
				rawContent: content,
				normalizedLines: source.split("\n"),
				highlightedLines: highlightCode(source, lang),
			};
			return;
		}
		if (content.length === cache.rawContent.length) return;

		const { normalizedLines, highlightedLines } = cache;
		// A retained delta must not keep its entire streaming frame alive.
		const delta = detachText(content.slice(cache.rawContent.length), content.length);
		cache.rawContent = content;
		const segments = replaceTabs(normalizeDisplayText(delta)).split("\n");
		const last = normalizedLines.length - 1;
		normalizedLines[last] += segments[0];
		for (let i = 1; i < segments.length; i++) normalizedLines.push(segments[i]);

		// Refresh the multiline prefix once. Beyond it, only the old last line
		// can change; defer new individual lines until the user expands the call.
		highlightedLines.length = Math.min(highlightedLines.length, last);
		const count = Math.min(WRITE_PARTIAL_FULL_HIGHLIGHT_LINES, normalizedLines.length);
		const prefix = this.highlighter.highlight(normalizedLines.slice(0, count).join("\n"), lang);
		for (let i = 0; i < count; i++) {
			highlightedLines[i] = prefix[i] ?? highlightCode(normalizedLines[i], lang)[0] ?? "";
		}
	}
}

export const writeRenderers: Pick<ToolRenderers, "renderCall" | "renderResult"> = {
	renderCall(args, theme, context) {
		const renderArgs = args as { path?: string; file_path?: string; content?: string } | undefined;
		const rawPath = str(renderArgs?.file_path ?? renderArgs?.path);
		const fileContent = str(renderArgs?.content);
		const component =
			(context.lastComponent as WriteCallRenderComponent | undefined) ?? new WriteCallRenderComponent();
		const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
		if (lang && fileContent !== null && !context.argsComplete) component.updatePartial(rawPath, lang, fileContent);
		else component.cache = undefined;

		let text = `${theme.fg("toolTitle", theme.bold("write"))} ${renderToolPath(rawPath, theme, context.cwd)}`;
		if (fileContent === null) {
			text += `\n\n${theme.fg("error", "[invalid content arg - expected string]")}`;
		} else if (fileContent) {
			const cache = component.cache;
			const lines =
				cache?.normalizedLines ??
				(lang
					? component.highlighter.highlight(replaceTabs(normalizeDisplayText(fileContent)), lang)
					: normalizeDisplayText(fileContent).split("\n"));
			const lineAt = (i: number) =>
				cache ? (cache.highlightedLines[i] ??= highlightCode(lines[i], lang)[0] ?? "") : lines[i];
			// An unrecognized grammar can still style an empty line as plaintext.
			let total = lines.length;
			while (total > 0 && lines[total - 1] === "" && lineAt(total - 1) === "") total--;
			const visible = context.expanded ? total : Math.min(total, WRITE_PREVIEW_LINES);
			text += "\n\n";
			for (let i = 0; i < visible; i++) {
				if (i) text += "\n";
				text += lang ? lineAt(i) : theme.fg("toolOutput", replaceTabs(lines[i]));
			}
			if (visible < total) text += `\n${moreLinesHint(total - visible, theme, total)}`;
		}
		component.setText(text);
		return component;
	},
	renderResult(result, _options, theme, context) {
		const output = context.isError
			? result.content.filter((c) => c.type === "text").map((c) => c.text || "").join("\n")
			: "";
		if (!output) {
			const component = context.lastComponent instanceof Container ? context.lastComponent : new Container();
			component.clear();
			return component;
		}
		const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
		text.setText(`\n${theme.fg("error", output)}`);
		return text;
	},
};
