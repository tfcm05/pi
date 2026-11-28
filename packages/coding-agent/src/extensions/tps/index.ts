/**
 * `/tps` — TTFT and tokens/s for the last request, published on the footer status line.
 *
 * The timing boundaries only exist on the extension event bus (`before_provider_request` marks the
 * request, the first `message_update` delta marks the first token), so this cannot live inside the
 * footer component itself. It publishes through `ui.setStatus` rather than `ui.setFooter`: replacing
 * the footer to add two numbers would re-implement the built-in one (pwd, branch, session totals,
 * context %, model) and duplicate every host change to it.
 */

import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../../core/extensions/contract/types.ts";

const STATUS_KEY = "tps";
/** Sliding window for the live rate. */
const WINDOW_MS = 1000;
/** Ignore the first moments of a stream so the live rate is not a startup spike. */
const MIN_ELAPSED_MS = 300;
/** The live rate counts characters; the finalized usage carries the exact token count. */
const CHARS_PER_TOKEN = 4;
/** Only the recent turns are worth averaging in the panel. */
const MAX_TURNS = 50;

interface Sample {
	chars: number;
	at: number;
}

/** One finished request. */
export interface TurnRecord {
	ttftMs: number | undefined;
	tps: number | undefined;
	outputTokens: number;
	elapsedMs: number;
	cost: number;
}

export interface TpsTracker {
	/** A provider request was sent; TTFT starts here. */
	beginRequest(): void;
	/** The response began (headers or first message). Returns true when nothing was pending. */
	markFirstToken(): boolean;
	/** A stream delta arrived. Returns true when the footer text changed. */
	noteDelta(chars: number): boolean;
	/** The message finished. Returns true when the footer text changed. */
	endRequest(usage: { output: number; cost?: { total?: number } } | undefined): boolean;
	/** Footer text for the current state; empty when there is nothing to show. */
	statusText(): string;
	/** Finished requests, oldest first. */
	turns(): readonly TurnRecord[];
	last(): TurnRecord | undefined;
	reset(): void;
}

export function formatDuration(ms: number): string {
	if (ms < 1) return `${(ms * 1000).toFixed(0)}μs`;
	if (ms < 1000) return `${ms.toFixed(0)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
	const minutes = Math.floor(ms / 60_000);
	return `${minutes}m${((ms % 60_000) / 1000).toFixed(1)}s`;
}

export function formatTokens(n: number): string {
	if (n < 1000) return `${n}`;
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	return `${Math.round(n / 1_000_000)}M`;
}

type Phase = "idle" | "waiting" | "streaming";

export function createTpsTracker(now: () => number = () => performance.now()): TpsTracker {
	let phase: Phase = "idle";
	let requestAt: number | undefined;
	let firstTokenAt: number | undefined;
	let samples: Sample[] = [];
	let liveTps: number | undefined;
	/** Rate currently on screen, plus when it was put there: the footer updates at most once a second. */
	let shownTps: number | undefined;
	let shownAt = 0;
	let current: TurnRecord | undefined;
	const records: TurnRecord[] = [];

	/** Characters per second in the window, converted to tokens. Undefined until two samples exist. */
	const windowRate = (at: number): number | undefined => {
		while (samples.length > 1 && at - samples[0]!.at > WINDOW_MS) samples.shift();
		const first = samples[0];
		const last = samples[samples.length - 1];
		if (!first || !last || last === first) return undefined;
		const elapsed = last.at - first.at;
		if (elapsed < MIN_ELAPSED_MS) return undefined;
		const chars = last.chars - first.chars;
		if (chars <= 0) return undefined;
		return chars / CHARS_PER_TOKEN / (elapsed / 1000);
	};

	const rateText = (rate: number | undefined): string =>
		rate === undefined ? "..." : `${rate.toFixed(1)}`;

	return {
		beginRequest(): void {
			phase = "waiting";
			requestAt = now();
			firstTokenAt = undefined;
			samples = [];
			liveTps = undefined;
			shownTps = undefined;
			shownAt = requestAt;
		},

		markFirstToken(): boolean {
			if (phase !== "waiting") return false;
			phase = "streaming";
			firstTokenAt = now();
			return true;
		},

		noteDelta(chars: number): boolean {
			if (chars <= 0) return false;
			const at = now();
			// The first delta is the first token when no earlier boundary reported one, and it is
			// also the first time TTFT can be shown, so it always repaints.
			let changed = false;
			if (phase === "waiting") {
				phase = "streaming";
				firstTokenAt = at;
				changed = true;
			}
			if (phase !== "streaming") return changed;
			const previous = samples[samples.length - 1]?.chars ?? 0;
			samples.push({ chars: previous + chars, at });
			liveTps = windowRate(at);
			if (at - shownAt < WINDOW_MS) return changed;
			shownAt = at;
			shownTps = liveTps;
			return true;
		},

		endRequest(usage): boolean {
			if (phase === "idle" || requestAt === undefined) return false;
			const startedAt = requestAt;
			const at = now();
			const elapsedMs = Math.max(0, at - startedAt);
			const outputTokens = usage?.output ?? 0;
			current = {
				ttftMs: firstTokenAt === undefined ? undefined : firstTokenAt - startedAt,
				tps: outputTokens > 0 && elapsedMs > 0 ? outputTokens / (elapsedMs / 1000) : undefined,
				outputTokens,
				elapsedMs,
				cost: usage?.cost?.total ?? 0,
			};
			records.push(current);
			if (records.length > MAX_TURNS) records.shift();
			phase = "idle";
			requestAt = undefined;
			firstTokenAt = undefined;
			samples = [];
			liveTps = undefined;
			shownTps = undefined;
			return true;
		},

		statusText(): string {
			if (phase === "idle") {
				if (!current) return "";
				const ttft = current.ttftMs === undefined ? "--" : formatDuration(current.ttftMs);
				const tps = current.tps === undefined ? "--" : current.tps.toFixed(1);
				return `TTFT:${ttft} TPS:${tps}`;
			}
			const ttft =
				firstTokenAt === undefined || requestAt === undefined
					? "..."
					: formatDuration(firstTokenAt - requestAt);
			return `TTFT:${ttft} TPS:${rateText(shownTps ?? liveTps)}`;
		},

		turns(): readonly TurnRecord[] {
			return records;
		},

		last(): TurnRecord | undefined {
			return current;
		},

		reset(): void {
			phase = "idle";
			requestAt = undefined;
			firstTokenAt = undefined;
			samples = [];
			liveTps = undefined;
			shownTps = undefined;
			shownAt = 0;
			current = undefined;
			records.length = 0;
		},
	};
}

/** Panel text for `/tps`, mirroring the footer's numbers plus the averages. */
export function formatPanel(turns: readonly TurnRecord[], last: TurnRecord | undefined): string {
	const lines = ["TTFT & TPS", ""];
	if (last) {
		const ttft = last.ttftMs === undefined ? "--" : formatDuration(last.ttftMs);
		const tps = last.tps === undefined ? "--" : `${last.tps.toFixed(1)} tok/s`;
		lines.push(`  last   TTFT ${ttft}   TPS ${tps}`);
		lines.push(
			`  output ${formatTokens(last.outputTokens)} tok   elapsed ${formatDuration(last.elapsedMs)}${
				last.cost > 0 ? `   $${last.cost.toFixed(5)}` : ""
			}`,
		);
	} else {
		lines.push("  (no request yet)");
	}

	const ttfts = turns.map((t) => t.ttftMs).filter((v): v is number => v !== undefined && v > 0);
	const rates = turns.map((t) => t.tps).filter((v): v is number => v !== undefined && v > 0);
	if (ttfts.length > 0) {
		lines.push("");
		const avgTtft = ttfts.reduce((a, b) => a + b, 0) / ttfts.length;
		const avgTps = rates.length > 0 ? rates.reduce((a, b) => a + b, 0) / rates.length : undefined;
		lines.push(`  average over ${turns.length}`);
		lines.push(
			`  TTFT ${formatDuration(avgTtft)}${avgTps === undefined ? "" : `   TPS ${avgTps.toFixed(1)} tok/s`}`,
		);
	}
	lines.push("", "  /tps on|off|reset");
	return lines.join("\n");
}

/** Characters carried by one stream delta; 0 for events that carry no text. */
function deltaChars(event: { type: string; delta?: unknown }): number {
	if (event.type !== "text_delta" && event.type !== "thinking_delta" && event.type !== "toolcall_delta") return 0;
	return typeof event.delta === "string" ? event.delta.length : 0;
}

export function createTpsExtension(options: { now?: () => number } = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		const tracker = createTpsTracker(options.now);
		let enabled = true;

		const publish = (ctx: Pick<ExtensionContext, "ui">): void => {
			ctx.ui.setStatus(STATUS_KEY, enabled ? tracker.statusText() || undefined : undefined);
		};

		pi.on("before_provider_request", (_event, ctx) => {
			tracker.beginRequest();
			publish(ctx);
		});
		pi.on("after_provider_response", (_event, ctx) => {
			if (tracker.markFirstToken()) publish(ctx);
		});
		pi.on("message_start", (event, ctx) => {
			if (event.message.role !== "assistant") return;
			if (tracker.markFirstToken()) publish(ctx);
		});
		pi.on("message_update", (event, ctx) => {
			if (tracker.noteDelta(deltaChars(event.assistantMessageEvent))) publish(ctx);
		});
		pi.on("message_end", (event, ctx) => {
			if (event.message.role !== "assistant") return;
			tracker.endRequest(event.message.usage);
			publish(ctx);
		});

		pi.registerCommand("tps", {
			description: "TTFT/TPS readout: no argument shows the panel, or on|off|reset",
			handler: async (args, ctx) => {
				const arg = (args ?? "").trim().toLowerCase();
				if (arg === "on" || arg === "off") {
					enabled = arg === "on";
					publish(ctx);
					return;
				}
				if (arg === "reset") {
					tracker.reset();
					publish(ctx);
					return;
				}
				if (arg) {
					ctx.ui.notify("Usage: /tps [on|off|reset]", "warning");
					return;
				}
				ctx.ui.notify(formatPanel(tracker.turns(), tracker.last()), "info");
			},
		});
	};
}

export default createTpsExtension();
