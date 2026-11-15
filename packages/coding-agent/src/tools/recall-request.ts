/**
 * Tool arguments to one action. Repairable mistakes are fixed before the schema
 * sees them (a number sent as text, `#12`, a range written `10-20`, a single
 * index where a range belongs, `all` where the scope belongs), and anything that
 * cannot be repaired is reported back instead of silently dropped.
 *
 * Precedence lives here and only here: file drill-down, then touched, then
 * expand, then range, then search, then the newest entries.
 */

import { parseDrillDown, type DrillTarget } from "./recall-drill.ts";

export type RecallScope = "lineage" | "all";
export type RecallMode = "hybrid" | "touched";

/** What one call does. Exactly one action runs per call. */
export type RecallAction =
	| { kind: "drill"; target: DrillTarget }
	| { kind: "touched"; page: number }
	| { kind: "expand"; indices: number[] }
	| { kind: "range"; from: number; to: number; page: number }
	| { kind: "search"; query: string; page: number }
	| { kind: "recent" };

export interface RecallRequest {
	scope: RecallScope;
	action: RecallAction;
	/** Arguments the action does not use. */
	ignored?: string[];
	/** Arguments that could not be repaired and were removed. */
	dropped?: string[];
}

interface RecallToolParams {
	query?: string;
	expand?: number[];
	range?: number[];
	page?: number;
	scope?: string;
	mode?: string;
}

/** Where repair records what it removed; the request reads it back. */
export const DROPPED_KEY = "_recallDropped";

const KNOWN_PARAMS = new Set(["query", "expand", "range", "page", "scope", "mode"]);

const normalizeRecallScope = (scope: unknown): RecallScope =>
	typeof scope === "string" && scope.toLowerCase() === "all" ? "all" : "lineage";

const VALID_MODES = new Set<string>(["hybrid", "touched"]);

const normalizeRecallMode = (mode: unknown): RecallMode =>
	typeof mode === "string" && VALID_MODES.has(mode.toLowerCase()) ? (mode.toLowerCase() as RecallMode) : "hybrid";

/** `12`, `"12"`, `"#12"`, `" 12 "` all read as 12. */
const toIndex = (value: unknown): number | undefined => {
	if (typeof value === "number") return Number.isInteger(value) ? value : undefined;
	if (typeof value === "string") {
		const match = value.trim().match(/^#?(\d+)$/);
		return match ? Number(match[1]) : undefined;
	}
	return undefined;
};

/** `"12"`, `"#12, #15"`, `"12 15"` read as a list; anything else does not. */
const indexList = (text: string): number[] | undefined => {
	const trimmed = text.trim().replace(/^\[|\]$/g, "");
	if (!/^\s*#?\d+(\s*[,\s]\s*#?\d+)*\s*$/.test(trimmed)) return undefined;
	return (trimmed.match(/\d+/g) ?? []).map(Number);
};

/**
 * Repair argument mistakes whose meaning is unambiguous, before schema
 * validation: numbers as text or with a leading `#`, one index where a list is
 * expected, a range written `10-20` or given backwards, enum values in the wrong
 * case, a scope value put in `mode`. Values that cannot be repaired are removed
 * and listed, so the caller learns about them instead of the whole call failing.
 */
export const normalizeToolParams = (raw: unknown): Record<string, unknown> => {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const params: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
	const dropped: string[] = [];
	const drop = (key: string, why: string) => {
		dropped.push(`${key} ${JSON.stringify(params[key])} (${why})`);
		delete params[key];
	};

	for (const key of Object.keys(params)) {
		if (!KNOWN_PARAMS.has(key) && key !== DROPPED_KEY) drop(key, "not a recall argument");
	}

	if (params.page !== undefined) {
		const page = toIndex(params.page);
		if (page !== undefined && page >= 1) params.page = page;
		else drop("page", "not a page number");
	}

	if (params.expand !== undefined) {
		const list = Array.isArray(params.expand)
			? params.expand.map(toIndex)
			: typeof params.expand === "string"
				? indexList(params.expand)
				: [toIndex(params.expand)];
		if (list && list.every((n) => n !== undefined)) params.expand = list;
		else drop("expand", "not entry positions");
	}

	if (params.range !== undefined) {
		let pair: (number | undefined)[] | undefined;
		if (Array.isArray(params.range)) pair = params.range.map(toIndex);
		else if (typeof params.range === "string") {
			const match = params.range.trim().match(/^\[?\s*#?(\d+)\s*(?:(?:-|\.\.|,|to)\s*#?(\d+)\s*)?\]?$/i);
			pair = match ? [Number(match[1]), Number(match[2] ?? match[1])] : undefined;
		} else pair = [toIndex(params.range)];

		if (pair?.length === 1) pair = [pair[0], pair[0]];
		if (pair && pair.length === 2 && pair.every((n) => n !== undefined)) {
			const [from, to] = pair as number[];
			params.range = from <= to ? [from, to] : [to, from];
		} else drop("range", "not [from, to]");
	}

	for (const key of ["scope", "mode"] as const) {
		if (typeof params[key] === "string") params[key] = (params[key] as string).trim().toLowerCase();
	}
	if ((params.mode === "all" || params.mode === "lineage") && params.scope === undefined) {
		params.scope = params.mode;
		delete params.mode;
	}
	if (params.scope !== undefined && params.scope !== "lineage" && params.scope !== "all") {
		drop("scope", "use 'lineage' or 'all'");
	}
	if (params.mode !== undefined && params.mode !== "hybrid" && params.mode !== "touched") {
		drop("mode", "use 'touched' or leave it out");
	}
	if (params.query !== undefined && typeof params.query !== "string") drop("query", "not text");

	if (dropped.length > 0) params[DROPPED_KEY] = dropped;
	return params;
};

const IGNORED_REASON: Record<RecallAction["kind"], string> = {
	drill: "a file read by entry runs alone",
	touched: "mode:'touched' runs alone",
	expand: "expand runs alone; send the rest in another call",
	range: "range runs alone; send the rest in another call",
	search: "",
	recent: "page applies to a query or a range",
};

/** One line naming arguments the action did not use, so nothing vanishes silently. */
export const ignoredNote = (request: RecallRequest): string => {
	const dropped = request.dropped?.length ? `Ignored: ${request.dropped.join(", ")}.\n\n` : "";
	const ignored = request.ignored?.length
		? `Ignored: ${request.ignored.join(", ")} (${IGNORED_REASON[request.action.kind]}).\n\n`
		: "";
	return dropped + ignored;
};

/** Tool arguments to one request. */
export const parseToolRequest = (params: RecallToolParams): RecallRequest => {
	const scope = normalizeRecallScope(params.scope);
	const query = params.query?.trim();
	const indices = [...new Set(params.expand ?? [])];
	const hasRange = Array.isArray(params.range) && params.range.length === 2;
	const set = {
		query: Boolean(query),
		expand: indices.length > 0,
		range: hasRange,
		page: (params.page ?? 1) > 1,
		touched: normalizeRecallMode(params.mode) === "touched",
	};
	const droppedRaw = (params as Record<string, unknown>)[DROPPED_KEY];
	const dropped = Array.isArray(droppedRaw) && droppedRaw.length > 0 ? droppedRaw.map(String) : undefined;
	const build = (action: RecallAction, uses: (keyof typeof set)[]): RecallRequest => {
		const ignored = (Object.keys(set) as (keyof typeof set)[])
			.filter((key) => set[key] && !uses.includes(key))
			.map((key) => (key === "touched" ? "mode" : key));
		const base: RecallRequest = dropped ? { scope, action, dropped } : { scope, action };
		return ignored.length > 0 ? { ...base, ignored } : base;
	};

	const target = query ? parseDrillDown(query) : null;
	if (target) return build({ kind: "drill", target }, ["query"]);
	if (set.touched) return build({ kind: "touched", page: Math.max(1, params.page ?? 1) }, ["touched", "page"]);
	if (set.expand) return build({ kind: "expand", indices }, ["expand"]);
	if (hasRange) {
		const [from, to] = params.range as [number, number];
		return build({ kind: "range", from, to, page: Math.max(1, params.page ?? 1) }, ["range", "page"]);
	}
	if (query) return build({ kind: "search", query, page: Math.max(1, params.page ?? 1) }, ["query", "page"]);
	return build({ kind: "recent" }, []);
};
