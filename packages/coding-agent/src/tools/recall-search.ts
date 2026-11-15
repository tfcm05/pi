/**
 * Search over a whole session: an entry matches if its text matches, ranked by
 * BM25 when the query reads as words and taken in order when it reads as a
 * pattern. Also aggregates the files a session touched.
 *
 * Ported from pi-vcc (MIT), whose numbering this fork shares: a hit carries the
 * position of its entry, so a search result can be read back directly.
 */

import type { RecallCorpus, RecallEntry } from "./recall-entries.ts";
import { namedFiles } from "./recall-entries.ts";

/** A search hit: the entry plus why it matched. */
export interface SearchHit extends RecallEntry {
	/** Lines around the first match. */
	snippet?: string;
	/** How many query terms matched. */
	matchCount?: number;
}

/** A search result, with what it takes to report truncation honestly. */
export interface SearchResult {
	hits: SearchHit[];
	/** Matches found before the cap; may exceed `hits.length`. */
	totalBeforeCap: number;
	truncated: boolean;
}

/** One file named by one entry. */
interface FileTouch {
	index: number;
	toolName: string;
	/** False when the call names the file but carries no content to read. */
	drillable?: false;
}

/** One path across a session, with every entry that named it. */
export interface TouchedFile {
	path: string;
	entries: FileTouch[];
}

const escapeRegex = (pattern: string): string => pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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
const safeRegex = (pattern: string): RegExp => {
	if (hasNestedQuantifier(pattern)) return new RegExp(escapeRegex(pattern), "i");
	try {
		return new RegExp(pattern, "i");
	} catch {
		return new RegExp(escapeRegex(pattern), "i");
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

const snippetRegex = (terms: string[]): RegExp => new RegExp(terms.map((t) => safeRegex(t).source).join("|"), "i");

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

/** One query term, compiled once per search. */
interface Term {
	term: string;
	re: RegExp;
	global: RegExp;
}

const compileTerms = (terms: string[]): Term[] =>
	terms.map((term) => {
		const re = safeRegex(term);
		return { term, re, global: new RegExp(re.source, "gi") };
	});

const termFreq = (text: string, term: Term): number => text.match(term.global)?.length ?? 0;

const wordCount = (doc: string): number => doc.split(/\s+/).length;

interface BM25Context {
	n: number;
	avgDl: number;
	df: Map<string, number>;
	matched: Term[][];
}

const buildBM25Context = (docs: string[], docLens: number[], terms: Term[], checkBudget: () => void): BM25Context => {
	const df = new Map<string, number>();
	const matched: Term[][] = [];
	let totalLen = 0;

	for (let i = 0; i < docs.length; i++) {
		checkBudget();
		totalLen += docLens[i];
		const here: Term[] = [];
		for (const term of terms) {
			if (term.re.test(docs[i])) {
				df.set(term.term, (df.get(term.term) ?? 0) + 1);
				here.push(term);
			}
		}
		matched.push(here);
	}

	return { n: docs.length, avgDl: totalLen / Math.max(docs.length, 1), df, matched };
};

const bm25Score = (doc: string, dl: number, terms: Term[], ctx: BM25Context): number => {
	let score = 0;
	for (const term of terms) {
		const tf = termFreq(doc, term);
		if (tf === 0) continue;
		const docFreq = ctx.df.get(term.term) ?? 0;
		const idf = Math.log((ctx.n - docFreq + 0.5) / (docFreq + 0.5) + 1);
		const tfNorm = (tf * (BM25_K + 1)) / (tf + BM25_K * (1 - BM25_B + BM25_B * dl / ctx.avgDl));
		score += idf * tfNorm;
	}
	return score;
};

/** Longest line kept whole in a snippet. */
const SNIPPET_LINE_CHARS = 300;

const clipLine = (line: string, at: number): string => {
	if (line.length <= SNIPPET_LINE_CHARS) return line;
	const start = Math.max(0, Math.min(at - SNIPPET_LINE_CHARS / 2, line.length - SNIPPET_LINE_CHARS));
	const end = start + SNIPPET_LINE_CHARS;
	return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
};

/** Lines around the first match, a couple of lines each side. */
const lineSnippet = (text: string, regex: RegExp, contextLines = 2): string | undefined => {
	const lines = text.split("\n");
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

const applyRelativeFloor = <T extends { score: number }>(scored: T[], floor: number): T[] => {
	if (scored.length === 0) return scored;
	const topScore = scored[0].score;
	if (topScore <= 0) return scored;
	return scored.filter((s) => s.score >= topScore * floor);
};

const capHits = (hits: SearchHit[], cap: number): SearchResult => {
	const totalBeforeCap = hits.length;
	const capped = totalBeforeCap > cap ? hits.slice(0, cap) : hits;
	return { hits: capped, totalBeforeCap, truncated: capped.length < totalBeforeCap };
};

/**
 * Search the corpus. A query with pattern characters is tried as one pattern
 * first; when that matches nothing it falls back to words, so a stray `?` in a
 * sentence cannot silently lose the answer.
 */
export const searchEntries = (corpus: RecallCorpus, query: string | undefined): SearchResult => {
	if (!query?.trim()) {
		return { hits: corpus.rendered, totalBeforeCap: corpus.rendered.length, truncated: false };
	}

	const rawQuery = query.trim();
	const checkBudget = startBudget();
	const docs = corpus.rendered.map((entry) => {
		const files = entry.files?.join(" ") ?? "";
		return `${entry.role} ${entry.text} ${files}`;
	});

	if (looksLikeRegex(rawQuery)) {
		const regex = safeRegex(rawQuery);
		const hits: SearchHit[] = [];
		for (let i = 0; i < docs.length; i++) {
			checkBudget();
			if (!regex.test(docs[i])) continue;
			hits.push({ ...corpus.rendered[i], snippet: lineSnippet(corpus.rendered[i].text, regex), matchCount: 1 });
		}
		if (hits.length > 0) return capHits(hits, SEARCH_RESULT_CAP);
	}

	const terms = filterStopwords(rawQuery.split(/\s+/));
	const snipRe = snippetRegex(terms);
	const compiled = compileTerms(terms);
	const docLens = docs.map(wordCount);
	const ctx = buildBM25Context(docs, docLens, compiled, checkBudget);

	const scored: { hit: SearchHit; score: number }[] = [];
	for (let i = 0; i < docs.length; i++) {
		checkBudget();
		const here = ctx.matched[i];
		if (here.length === 0) continue;
		// Terms the entry does not contain add nothing, so scoring the matched ones gives the same sum.
		scored.push({
			hit: {
				...corpus.rendered[i],
				snippet: lineSnippet(corpus.rendered[i].text, snipRe),
				matchCount: here.length,
			},
			score: bm25Score(docs[i], docLens[i], here, ctx),
		});
	}

	scored.sort((a, b) => b.score - a.score);
	// Gate on distinct terms: "auth auth" is one term repeated, not a multi-term query.
	const effectiveTermCount = new Set(terms.map((term) => term.toLowerCase())).size;
	const floored = effectiveTermCount >= 2 ? applyRelativeFloor(scored, BM25_RELATIVE_FLOOR) : scored;
	return capHits(
		floored.map((s) => s.hit),
		SEARCH_RESULT_CAP,
	);
};

/** Aggregate the files a session named, in the order the entries are stored. */
export const getTouchedFiles = (corpus: RecallCorpus): TouchedFile[] => {
	const map = new Map<string, TouchedFile>();
	for (let index = 0; index < corpus.entries.length; index++) {
		for (const file of namedFiles(corpus.entries[index])) {
			let touched = map.get(file.path);
			if (!touched) {
				touched = { path: file.path, entries: [] };
				map.set(file.path, touched);
			}
			touched.entries.push({
				index,
				toolName: file.toolName,
				...(!file.drillable && { drillable: false as const }),
			});
		}
	}
	return [...map.values()];
};
