import { fuzzyMatch } from "pi-tui";
import type { SessionInfo } from "../../../../persistence/session-discovery.ts";

export type SortMode = "threaded" | "recent" | "relevance";

export type NameFilter = "all" | "named";

export interface ParsedSearchQuery {
	mode: "tokens" | "regex";
	tokens: { kind: "fuzzy" | "phrase"; value: string }[];
	regex: RegExp | null;
	/** If set, parsing failed and we should treat query as non-matching. */
	error?: string;
}

export interface MatchResult {
	matches: boolean;
	/** Lower is better; only meaningful when matches === true */
	score: number;
}

// An exact hit in any field outranks a scattered match in a short field.
const TIER_NAME = 0;
const TIER_TEXT = 1_000_000;
const TIER_FUZZY = 2_000_000;

interface LowercaseCache {
	source: string;
	lower: string;
	normalized?: string;
	prefix: string;
	offset: number;
}

/**
 * Lowercased message text per session. allMessagesText holds every user/assistant message and
 * can be megabytes, so lowercase it once instead of on every keystroke.
 */
const messageTextCache = new WeakMap<SessionInfo, LowercaseCache>();

function messageIncludes(
	session: SessionInfo,
	cached: LowercaseCache | undefined,
	value: string,
	normalizeSpaces: boolean,
): boolean {
	const source = session.allMessagesText;
	if (!cached || cached.source !== source) {
		cached = { source, lower: source.toLowerCase(), prefix: "", offset: 0 };
		messageTextCache.set(session, cached);
	}
	if (normalizeSpaces) {
		cached.normalized ??= cached.lower.replace(/\s+/g, " ").trim();
		return cached.normalized.includes(value);
	}

	// Progress snapshots repeat a token. Extending it cannot match before the
	// first prefix hit, or anywhere in a message that lacked the prefix.
	const start = value.startsWith(cached.prefix) ? cached.offset : 0;
	if (start < 0) return false;
	cached.prefix = value;
	cached.offset = cached.lower.indexOf(value, start);
	return cached.offset >= 0;
}

export function hasSessionName(session: SessionInfo): boolean {
	return Boolean(session.name?.trim());
}

export function parseSearchQuery(query: string): ParsedSearchQuery {
	const trimmed = query.trim();
	if (!trimmed) {
		return { mode: "tokens", tokens: [], regex: null };
	}

	// Regex mode: re:<pattern>
	if (trimmed.startsWith("re:")) {
		const pattern = trimmed.slice(3).trim();
		if (!pattern) {
			return { mode: "regex", tokens: [], regex: null, error: "Empty regex" };
		}
		try {
			return { mode: "regex", tokens: [], regex: new RegExp(pattern, "i") };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return { mode: "regex", tokens: [], regex: null, error: msg };
		}
	}

	// Unbalanced quotes are literal characters in plain whitespace tokens.
	const parts = trimmed.split('"');
	const fields = parts.length % 2 === 0 ? [trimmed] : parts;
	const tokens: ParsedSearchQuery["tokens"] = [];
	for (let i = 0; i < fields.length; i++) {
		if (i % 2) {
			const value = fields[i].trim();
			if (value) tokens.push({ kind: "phrase", value });
		} else {
			for (const value of fields[i].match(/\S+/g) ?? []) tokens.push({ kind: "fuzzy", value });
		}
	}
	return { mode: "tokens", tokens, regex: null };
}

function fuzzyScore(value: string, text: string): number {
	// Even a swapped letters/digits match needs the first character somewhere.
	if (!text.includes(value[0]!)) return Infinity;
	const match = fuzzyMatch(value, text);
	return match.matches ? match.score : Infinity;
}

/** Prepare once per search. Tokens can match different fields but never span fields. */
function createMatcher(parsed: ParsedSearchQuery, ranked: boolean): (session: SessionInfo) => number | undefined {
	if (parsed.mode === "regex") {
		const { regex } = parsed;
		return (session) => {
			if (!regex) return undefined;
			if (session.name && regex.test(session.name)) return TIER_NAME;
			return regex.test(session.id) || regex.test(session.allMessagesText) || regex.test(session.cwd)
				? TIER_TEXT
				: undefined;
		};
	}

	const tokens = parsed.tokens.map((token) => {
		const phrase = token.kind === "phrase";
		const lower = token.value.toLowerCase();
		const value = phrase ? lower.replace(/\s+/g, " ").trim() : lower;
		const directories = new Map<string, number | "exact">();
		return { value, phrase, normalizeSpaces: phrase && value.includes(" "), directories };
	});
	return (session) => {
		let score = 0;
		const name = session.name?.toLowerCase() ?? "";
		for (const { value, phrase, normalizeSpaces, directories } of tokens) {
			if (phrase && !value) continue;
			// A single-word phrase needs normalized name positions for scoring, but
			// collapsing whitespace cannot change its presence in the other fields.
			const title = normalizeSpaces || (phrase && ranked) ? name.replace(/\s+/g, " ").trim() : name;
			if (title.includes(value)) {
				if (ranked) score += fuzzyMatch(value, title).score;
				continue;
			}
			// A previous hit often still matches as the user types. Check just that
			// position before looking at the other fields or scanning the transcript.
			const cached = messageTextCache.get(session);
			const stillMatches =
				!normalizeSpaces && cached && cached.offset >= 0 &&
				cached.lower.startsWith(value, cached.offset) && cached.source === session.allMessagesText;
			if (stillMatches || session.id.toLowerCase().includes(value)) {
				score += TIER_TEXT;
				continue;
			}

			// Most sessions share the same directory. Cache just this token's result
			// for the duration of the query, including misses.
			let directory = directories.get(session.cwd);
			if (directory === undefined) {
				const cwd = session.cwd.toLowerCase();
				const text = normalizeSpaces ? cwd.replace(/\s+/g, " ") : cwd;
				directory = text.includes(value) ? "exact" : phrase ? Infinity : fuzzyScore(value, cwd);
				directories.set(session.cwd, directory);
			}
			// Only ranked searches need to check for an exact hit in a long message
			// when a scattered match in a short field already qualifies.
			if (!ranked && (directory !== Infinity || (!phrase && fuzzyScore(value, name) !== Infinity))) continue;
			if (directory === "exact" || messageIncludes(session, cached, value, normalizeSpaces)) {
				score += TIER_TEXT;
				continue;
			}
			if (phrase || !ranked) return undefined;
			const best = Math.min(directory, fuzzyScore(value, name));
			if (best === Infinity) return undefined;
			score += TIER_FUZZY + best;
		}
		return score;
	};
}

export function matchSession(session: SessionInfo, parsed: ParsedSearchQuery): MatchResult {
	const score = createMatcher(parsed, true)(session);
	return score === undefined ? { matches: false, score: 0 } : { matches: true, score };
}

export function filterAndSortSessions(
	sessions: SessionInfo[],
	query: string,
	sortMode: SortMode,
	nameFilter: NameFilter = "all",
): SessionInfo[] {
	if (!query.trim()) return nameFilter === "all" ? sessions : sessions.filter(hasSessionName);
	const parsed = parseSearchQuery(query);
	if (parsed.error) return [];
	const match = createMatcher(parsed, sortMode !== "recent");
	if (sortMode === "recent") {
		return sessions.filter((session) => (nameFilter === "all" || hasSessionName(session)) && match(session) !== undefined);
	}

	const scored: { session: SessionInfo; score: number }[] = [];
	for (const session of sessions) {
		if (nameFilter === "named" && !hasSessionName(session)) continue;
		const score = match(session);
		if (score !== undefined) scored.push({ session, score });
	}
	scored.sort((a, b) => a.score - b.score || b.session.modified.getTime() - a.session.modified.getTime());
	return scored.map((item) => item.session);
}
