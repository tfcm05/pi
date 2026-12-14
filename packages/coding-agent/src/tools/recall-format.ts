/**
 * Text one recall call prints: a page of hits, a run of entries, one entry in
 * full, or the files a session touched. Every form says what to ask for next.
 */

import type { SessionEntry } from "../shared/schema/session-entry.ts";
import { isContentBearing } from "../shared/text-content.ts";
import { entryBody, entryFiles, entryRole, entrySummary, getTouchedFiles } from "./recall-entries.ts";
import { lineSnippet } from "./recall-search.ts";

/** Files listed per page of the touched view. */
const TOUCHED_PAGE_SIZE = 5;

/** Path shown relative to the working directory when it sits inside it. */
export const shortPath = (fullPath: string, cwd: string): string => {
	const path = fullPath.replace(/\\/g, "/");
	const root = cwd.replace(/\\/g, "/");
	if (path.startsWith(`${root}/`)) return `.${path.slice(root.length)}`;
	const parts = path.split("/");
	return parts.length > 3 ? `.../${parts.slice(-3).join("/")}` : path;
};

/** One page of hits, with the query that produced them. */
export const formatHits = (
	entries: readonly SessionEntry[],
	indices: readonly number[],
	header?: string,
	search?: { query: string; pattern: RegExp },
): string => {
	const query = search?.query;
	if (indices.length === 0) {
		return query ? `No entry matches "${query}".` : "This session has no entries yet.";
	}

	const title = header
		? `${header}${query ? ` for "${query}"` : ""}:`
		: query
			? `Found ${indices.length} ${indices.length === 1 ? "match" : "matches"} for "${query}":`
			: `Newest ${indices.length} entries:`;

	const lines = indices.map((index) => {
		const entry = entries[index];
		const paths = entryFiles(entry);
		const files = paths.length ? ` files:[${paths.join(", ")}]` : "";
		const body = (search && lineSnippet(entry, search.pattern)) || entrySummary(entry);
		return `#${index} [${entryRole(entry)}]${files} ${body}`;
	});

	return `${title}\n\n${lines.join("\n\n")}`;
};

/** Paired tool results use the same excerpt for the headline and body. */
export const formatEntry = (entry: SessionEntry, index: number, excerpt?: string): string => {
	const body = excerpt ?? entryBody(entry);
	return `#${index} [${entryRole(entry)}] ${excerpt ?? entrySummary(entry)}\n${body || "(no text)"}`;
};

/** One page of the files a session touched. */
export const formatTouched = (entries: readonly SessionEntry[], page: number, cwd: string): string => {
	const files = getTouchedFiles(entries);
	if (files.length === 0) return "No tool call in this session named a file yet.";

	const totalPages = Math.ceil(files.length / TOUCHED_PAGE_SIZE);
	const current = Math.min(Math.max(1, page), totalPages);
	const slice = files.slice((current - 1) * TOUCHED_PAGE_SIZE, current * TOUCHED_PAGE_SIZE);
	const header =
		totalPages > 1
			? `Page ${current}/${totalPages} (${files.length} files touched):`
			: `${files.length} files touched:`;

	const lines = slice.map(([path, calls]) => {
		const positions = calls.map(({ index, call }) => `#${index} (${call.name ?? "call"})`).join(", ");
		return `  ${shortPath(path, cwd)}    ${positions}`;
	});
	const more = current < totalPages ? `\n\n--- Next page: page:${current + 1} ---` : "";
	const text = `${header}\n\n${lines.join("\n")}${more}`;

	// Show the last page on overflow, but only suggest a write from the requested page.
	const start = (page - 1) * TOUCHED_PAGE_SIZE;
	for (const [, calls] of files.slice(start, start + TOUCHED_PAGE_SIZE)) {
		const written = calls.findLast(({ call }) => /write|edit|patch/i.test(call.name) && isContentBearing(call.arguments));
		if (!written) continue;
		// One entry can name several files. Keep the first file in session order for its hint.
		const file = files.find(([, refs]) => refs.some(({ index }) => index === written.index));
		const name = file?.[0].replace(/\\/g, "/").split("/").pop();
		return name ? `${text}\n\n--- Read that file at its entry: query:'#${written.index}:${name}' ---` : text;
	}
	return text;
};
