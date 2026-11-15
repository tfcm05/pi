/**
 * Text one recall call prints: a page of hits, a run of entries, one entry in
 * full, or the files a session touched. Every form says what to ask for next.
 */

import type { RecallEntry } from "./recall-entries.ts";
import type { SearchHit, TouchedFile } from "./recall-search.ts";

/** Files listed per page of the touched view. */
export const TOUCHED_PAGE_SIZE = 5;

/** Path shown relative to the working directory when it sits inside it. */
export const shortPath = (fullPath: string, cwd: string): string => {
	const path = fullPath.replace(/\\/g, "/");
	const root = cwd.replace(/\\/g, "/");
	if (path.startsWith(`${root}/`)) return `.${path.slice(root.length)}`;
	const parts = path.split("/");
	return parts.length > 3 ? `.../${parts.slice(-3).join("/")}` : path;
};

/** One page of hits, with the query that produced them. */
export const formatHits = (hits: readonly SearchHit[], query: string | undefined, header?: string): string => {
	if (hits.length === 0) {
		return query ? `No entry matches "${query}".` : "This session has no entries yet.";
	}

	const title = header
		? `${header}${query ? ` for "${query}"` : ""}:`
		: query
			? `Found ${hits.length} ${hits.length === 1 ? "match" : "matches"} for "${query}":`
			: `Newest ${hits.length} entries:`;

	const lines = hits.map((hit) => {
		const files = hit.files?.length ? ` files:[${hit.files.join(", ")}]` : "";
		const body = query && hit.snippet ? hit.snippet : hit.summary;
		return `#${hit.index} [${hit.role}]${files} ${body}`;
	});

	return `${title}\n\n${lines.join("\n\n")}`;
};

/** One entry in full, named by its position and role. */
export const formatEntry = (entry: RecallEntry, body: string): string =>
	`#${entry.index} [${entry.role}] ${entry.summary}\n${body || "(no text)"}`;

/** One page of the files a session touched. */
export const formatTouched = (files: readonly TouchedFile[], page: number, cwd: string): string => {
	if (files.length === 0) return "No tool call in this session named a file yet.";

	const totalPages = Math.ceil(files.length / TOUCHED_PAGE_SIZE);
	const current = Math.min(Math.max(1, page), totalPages);
	const slice = files.slice((current - 1) * TOUCHED_PAGE_SIZE, current * TOUCHED_PAGE_SIZE);
	const header =
		totalPages > 1
			? `Page ${current}/${totalPages} (${files.length} files touched):`
			: `${files.length} files touched:`;

	const lines = slice.map((file) => {
		const positions = file.entries.map((entry) => `#${entry.index} (${entry.toolName})`).join(", ");
		return `  ${shortPath(file.path, cwd)}    ${positions}`;
	});

	const more = current < totalPages ? `\n\n--- Next page: page:${current + 1} ---` : "";
	return `${header}\n\n${lines.join("\n")}${more}`;
};
