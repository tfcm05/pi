/**
 * Search over a whole session: an entry matches if its text matches, ranked by
 * BM25 when the query reads as words and taken in order when it reads as a
 * pattern. Keep file positions through ranking; only the requested page needs snippets.
 *
 * Ported from pi-vcc (MIT), whose numbering this fork shares: a hit carries the
 * position of its entry, so a search result can be read back directly.
 */

import type { SessionEntry } from "../shared/schema/session-entry.ts";
import { escapeRegex } from "../utils/render/text.ts";
import { entryFiles, entryRole, searchText } from "./recall-entries.ts";

export interface SearchResult {
	indices: number[];
	totalBeforeCap: number;
	pattern: RegExp;
}

// Session entries are append-only. A hydrate, cut or reload replaces the object, even for the same id.
// Never cache a position, scope, query result or a flattened copy of the role + text + paths string.
interface SearchDocument {
	role: string;
	text: string;
	paths: string;
	words?: number;
}

const documents = new WeakMap<SessionEntry, SearchDocument>();

const searchDocument = (entry: SessionEntry): SearchDocument => {
	let doc = documents.get(entry);
	if (!doc) {
		doc = { role: entryRole(entry), text: searchText(entry), paths: entryFiles(entry).join(" ") };
		documents.set(entry, doc);
	}
	return doc;
};

const documentText = (doc: SearchDocument) => `${doc.role} ${doc.text} ${doc.paths}`;

/** Quantifier starting at `i`, if any. Only unbounded forms can backtrack forever. */
const quantifierAt = (pattern: string, i: number): { len: number; unbounded: boolean } => {
	const c = pattern[i];
	if (c === "+" || c === "*") return { len: 1, unbounded: true };
	if (c === "{") {
		const end = pattern.indexOf("}", i);
		const body = end === -1 ? "" : pattern.slice(i + 1, end);
		if (/^\d+(,\d*)?$/.test(body)) return { len: end - i + 1, unbounded: body.endsWith(",") };
	}
	return { len: 0, unbounded: false };
};

/**
 * Whether an unbounded quantifier is applied to a group that already contains
 * one, as in `(a+)+`: that shape makes the engine try exponentially many splits
 * on input that does not match.
 */
const hasNestedQuantifier = (pattern: string): boolean => {
	const groups: boolean[] = [];
	let inClass = false;
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === "\\") {
			i++;
			continue;
		}
		if (inClass) {
			if (c === "]") inClass = false;
			continue;
		}
		if (c === "[") {
			inClass = true;
			continue;
		}
		if (c === "(") {
			groups.push(false);
			continue;
		}
		if (c === ")") {
			const inner = groups.pop() ?? false;
			const q = quantifierAt(pattern, i + 1);
			if (inner && q.unbounded) return true;
			if (groups.length > 0) groups[groups.length - 1] ||= inner || q.unbounded;
			i += q.len;
			continue;
		}
		const q = quantifierAt(pattern, i);
		if (q.unbounded && groups.length > 0) {
			groups[groups.length - 1] = true;
			i += q.len - 1;
		}
	}
	return false;
};

/** Compile the pattern, or the literal text when it is not a usable regex. */
const safeRegex = (pattern: string, flags: "i" | "gi" = "i"): RegExp => {
	if (hasNestedQuantifier(pattern)) return new RegExp(escapeRegex(pattern), flags);
	try {
		return new RegExp(pattern, flags);
	} catch {
		return new RegExp(escapeRegex(pattern), flags);
	}
};

/**
 * Time one search may take. A normal query over 400 entries needs about 10ms, so
 * this only trips on a pattern that survived the nested-quantifier check. Failing
 * loudly beats a silently partial result. The check runs per entry because a
 * running `RegExp.test` cannot be interrupted, which bounds the overshoot to one
 * entry instead of the whole corpus.
 */
const SEARCH_BUDGET_MS = 3000;

const startBudget = (): (() => void) => {
	const deadline = Date.now() + SEARCH_BUDGET_MS;
	return () => {
		if (Date.now() > deadline) {
			throw new Error(
				`Search aborted: query exceeded ${SEARCH_BUDGET_MS}ms. Use fewer or more specific words; ` +
					"for a pattern, avoid nested repetition such as (a+)+.",
			);
		}
	};
};

/**
 * Whether the query reads as one pattern rather than as words. Trailing sentence
 * punctuation does not count: "why did it fail?" is a question, not a pattern,
 * and treating it as one made the whole sentence a literal that had to match.
 */
const looksLikeRegex = (query: string): boolean => /[|*+?{}()[\]\\^$.]/.test(query.replace(/[.!?]+$/, ""));

const STOPWORDS = new Set([
	"the", "a", "an", "is", "are", "was", "were", "be", "been", "being",
	"have", "has", "had", "do", "does", "did", "will", "would", "could",
	"should", "may", "might", "can", "shall", "of", "in", "to", "for",
	"with", "on", "at", "from", "by", "as", "into", "through", "during",
	"before", "after", "above", "below", "between", "out", "off", "over",
	"under", "again", "further", "then", "once", "here", "there", "when",
	"where", "why", "how", "all", "both", "each", "few", "more", "most",
	"other", "some", "such", "no", "nor", "not", "only", "own", "same",
	"so", "than", "too", "very", "just", "about", "it", "its", "that",
	"this", "what", "which", "who", "whom", "these", "those",
]);

/** Drop words that carry no signal; keep the query intact when they are all like that. */
const filterStopwords = (terms: string[]): string[] => {
	const meaningful = terms.filter((term) => !STOPWORDS.has(term.toLowerCase()) && term.length > 1);
	return meaningful.length > 0 ? meaningful : terms;
};

const BM25_K = 1.2;
const BM25_B = 0.75;

/** Equivalent to split(/\s+/).length, including the empty fields at the ends. */
const wordCount = (doc: string): number => {
	const spaces = /\s+/g;
	let count = 1;
	while (spaces.test(doc)) count++;
	return count;
};

interface ScoredEntry {
	index: number;
	doc: SearchDocument;
	matches: { term: string; tf: number }[];
	score: number;
}

/** Longest line kept whole in a snippet. */
const SNIPPET_LINE_CHARS = 300;

const clipLine = (line: string, at: number): string => {
	if (line.length <= SNIPPET_LINE_CHARS) return line;
	const start = Math.max(0, Math.min(at - SNIPPET_LINE_CHARS / 2, line.length - SNIPPET_LINE_CHARS));
	const end = start + SNIPPET_LINE_CHARS;
	return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
};

/** Lines around the first match, a couple of lines each side. */
export const lineSnippet = (entry: SessionEntry, regex: RegExp, contextLines = 2): string | undefined => {
	const lines = searchDocument(entry).text.split("\n");
	let matchIdx = -1;
	let matchAt = 0;
	for (let i = 0; i < lines.length; i++) {
		const at = lines[i].search(regex);
		if (at >= 0) {
			matchIdx = i;
			matchAt = at;
			break;
		}
	}
	if (matchIdx === -1) return undefined;

	const start = Math.max(0, matchIdx - contextLines);
	const end = Math.min(lines.length, matchIdx + contextLines + 1);
	const slice = lines.slice(start, end).map((line, i) => clipLine(line, start + i === matchIdx ? matchAt : 0));

	const parts: string[] = [];
	if (start > 0) parts.push(`...(${start} lines above)`);
	parts.push(...slice);
	if (end < lines.length) parts.push(`...(${lines.length - end} lines below)`);
	return parts.join("\n");
};

/**
 * Drop hits scoring below this fraction of the top score. Relative, because BM25
 * magnitudes depend on corpus size and document length. Applied to queries of two
 * or more distinct terms only: for a single term every hit already satisfies the
 * whole query, so the differences only reflect term frequency and length.
 */
const BM25_RELATIVE_FLOOR = 0.2;

/** Hard cap on reported matches, so paging stays bounded however broad the query. */
const SEARCH_RESULT_CAP = 50;

/** Search the lineage minus skipped entries. Previous misses count for BM25 but need no rematching. */
export const searchEntries = (
	entries: readonly SessionEntry[],
	query: string,
	lineage?: ReadonlySet<number>,
	skip?: ReadonlySet<number>,
	missed?: (index: number) => boolean,
): SearchResult => {
	const checkBudget = startBudget();
	const include = (index: number) => (!lineage || lineage.has(index)) && !skip?.has(index);
	const candidate = (index: number) => {
		if (!include(index) || missed?.(index)) return;
		checkBudget();
		return searchDocument(entries[index]);
	};

	if (looksLikeRegex(query)) {
		const pattern = safeRegex(query);
		const indices: number[] = [];
		let totalBeforeCap = 0;
		for (let index = 0; index < entries.length; index++) {
			const doc = candidate(index);
			if (!doc || !pattern.test(documentText(doc))) continue;
			totalBeforeCap++;
			if (indices.length < SEARCH_RESULT_CAP) indices.push(index);
		}
		// A single term would just retry the very same regex with the global flag.
		if (totalBeforeCap || !/\s/.test(query)) return { indices, totalBeforeCap, pattern };
	}

	const terms = filterStopwords(query.split(/\s+/)).map((term) => ({ term, re: safeRegex(term, "gi") }));
	const pattern = new RegExp(terms.map(({ re }) => re.source).join("|"), "i");
	const df = new Map<string, number>();
	const scored: ScoredEntry[] = [];
	let count = 0;
	let totalLength = 0;
	const countDocument = (doc: SearchDocument, text?: string) => {
		doc.words ??= wordCount(text ?? documentText(doc));
		totalLength += doc.words;
		count++;
	};
	for (let index = 0; index < entries.length; index++) {
		const doc = candidate(index);
		if (!doc) continue;
		const text = documentText(doc);
		// Once two hits need ranking, count the rest of this scope as we go.
		if (!missed && scored.length >= 2) countDocument(doc, text);
		// Keep frequencies only for hits, not another copy of every document or a term matrix.
		let hit: ScoredEntry | undefined;
		for (const { term, re } of terms) {
			const tf = text.match(re)?.length;
			if (!tf) continue;
			df.set(term, (df.get(term) ?? 0) + 1);
			hit ??= { index, doc, matches: [], score: 0 };
			hit.matches.push({ term, tf });
		}
		if (hit) scored.push(hit);
	}
	if (scored.length < 2) return { indices: scored.map((hit) => hit.index), totalBeforeCap: scored.length, pattern };

	// Backfill through the second hit. A widened search needs the full scope, including earlier misses.
	const end = missed ? entries.length : scored[1].index + 1;
	for (let i = 0; i < end; i++) {
		if (!include(i)) continue;
		checkBudget();
		countDocument(searchDocument(entries[i]));
	}
	const avgDl = totalLength / count;
	const idf = new Map<string, number>();
	for (const [term, freq] of df) idf.set(term, Math.log((count - freq + 0.5) / (freq + 0.5) + 1));
	for (const hit of scored) {
		checkBudget();
		const norm = BM25_K * (1 - BM25_B + BM25_B * hit.doc.words! / avgDl);
		for (const { term, tf } of hit.matches) {
			hit.score += idf.get(term)! * ((tf * (BM25_K + 1)) / (tf + norm));
		}
	}
	scored.sort((a, b) => b.score - a.score);
	// "auth auth" is one term repeated, not a multi-term query.
	const distinct = new Set(terms.map(({ term }) => term.toLowerCase())).size;
	const floor = distinct >= 2 && scored[0]?.score > 0 ? scored[0].score * BM25_RELATIVE_FLOOR : -Infinity;
	const indices: number[] = [];
	let totalBeforeCap = 0;
	for (const hit of scored) {
		if (hit.score < floor) break;
		totalBeforeCap++;
		if (indices.length < SEARCH_RESULT_CAP) indices.push(hit.index);
	}
	return { indices, totalBeforeCap, pattern };
};
