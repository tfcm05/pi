/**
 * Fuzzy matching utilities.
 * Matches if all query characters appear in order (not necessarily consecutive).
 * Lower score = better match.
 */

export interface FuzzyMatch {
	matches: boolean;
	score: number;
}

const WORD_BOUNDARY = /[\s\-_./:]/;
const WORD_BONUS = 10;
const POSITION_COST = 0.1;

// A negative start chooses each character greedily. Otherwise the caller
// found a contiguous occurrence. Keep the scoring order identical for ties.
function scorePositions(query: string, text: string, start: number): number {
	let score = 0;
	let previous = -1;
	let consecutive = 0;
	for (let k = 0; k < query.length; k++) {
		const i = start < 0 ? text.indexOf(query[k]!, previous + 1) : start + k;
		if (i < 0) return Infinity;
		if (i === previous + 1) {
			score -= ++consecutive * 5;
		} else {
			consecutive = 0;
			if (previous >= 0) score += (i - previous - 1) * 2;
		}
		if (i === 0 || WORD_BOUNDARY.test(text[i - 1]!)) score -= WORD_BONUS;
		score += i * POSITION_COST;
		previous = i;
	}
	return score;
}

function matchQuery(query: string, text: string): number {
	if (!query) return 0;
	// Reject an impossible final character before scoring a long matching prefix.
	const last = query.length - 1;
	if (last >= text.length || (last > 0 && !text.includes(query[last]!, last))) return Infinity;
	let best = scorePositions(query, text, -1);
	if (best === Infinity) return best;
	if (query.length === text.length) return best - 100;

	// Greedy can scatter "opus" over "openrouter ... claude-opus". Contiguous
	// matches have identical internal boundaries and later starts cost more,
	// so only the first occurrence and the first word start can improve the score.
	const first = text.indexOf(query);
	if (first <= 0) return best; // No contiguous match, or greedy already matched the prefix.
	for (let i = first; i !== -1; i = text.indexOf(query, i + 1)) {
		// A later word start can only recover one boundary bonus.
		if ((i - first) * query.length * POSITION_COST > WORD_BONUS) break;
		const boundary = WORD_BOUNDARY.test(text[i - 1]!);
		if (i === first || boundary) best = Math.min(best, scorePositions(query, text, i));
		if (boundary) break;
	}
	return best;
}

function swappedQuery(query: string): string {
	const parts = /^([a-z]+)(\d+)$/.exec(query) ?? /^(\d+)([a-z]+)$/.exec(query);
	return parts ? parts[2]! + parts[1]! : "";
}

function scoreToken(query: string, text: string, swapped?: string): number {
	const score = matchQuery(query, text);
	if (score !== Infinity) return score;
	const alternate = swapped ?? swappedQuery(query);
	return alternate ? matchQuery(alternate, text) + 5 : Infinity;
}

export function fuzzyMatch(query: string, text: string): FuzzyMatch {
	const score = scoreToken(query.toLowerCase(), text.toLowerCase());
	return score === Infinity ? { matches: false, score: 0 } : { matches: true, score };
}

/**
 * Filter and sort items by fuzzy match quality (best matches first).
 * Supports whitespace- and slash-separated tokens: all tokens must match.
 */
export function fuzzyFilter<T>(items: T[], query: string, getText: (item: T) => string): T[] {
	const words = query.match(/[^\s/]+/g);
	if (!words) return items;
	const tokens = words.map((word) => {
		const value = word.toLowerCase();
		return { value, swapped: swappedQuery(value) };
	});
	const results: { item: T; score: number }[] = [];
	for (const item of items) {
		const text = getText(item).toLowerCase();
		let score = 0;
		for (const token of tokens) {
			score += scoreToken(token.value, text, token.swapped);
			if (score === Infinity) break;
		}
		if (score !== Infinity) results.push({ item, score });
	}
	results.sort((a, b) => a.score - b.score);
	return results.map((r) => r.item);
}
