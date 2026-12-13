/**
 * Process-wide performance counters for convertToLlm and session projection rebuilds.
 * Shared across the CLI, SDK and extension module loaders.
 */

import { isTruthyEnvFlag } from "./env.ts";

export type PerfProbeState = {
	convertCalls: number;
	convertMessages: number;
	projectionRebuilds: number;
	projectionNoteAppends: number;
	convertCacheHits: number;
};

export const PERF_PROBE_GLOBAL_KEY = Symbol.for("@pi/coding-agent/perf-probe");

type GlobalWithProbe = typeof globalThis & {
	[PERF_PROBE_GLOBAL_KEY]?: PerfProbeState;
};

export function getOrCreatePerfProbe(): PerfProbeState {
	const g = globalThis as GlobalWithProbe;
	return (g[PERF_PROBE_GLOBAL_KEY] ??= {
		convertCalls: 0,
		convertMessages: 0,
		projectionRebuilds: 0,
		projectionNoteAppends: 0,
		convertCacheHits: 0,
	});
}

export const perfProbe = getOrCreatePerfProbe();

export function resetPerfProbe(): void {
	const state = getOrCreatePerfProbe();
	state.convertCalls = 0;
	state.convertMessages = 0;
	state.projectionRebuilds = 0;
	state.projectionNoteAppends = 0;
	state.convertCacheHits = 0;
}

let printerInstalled = false;

/** When PI_PERF_PROBE=1, print counters on process exit. No-op otherwise. */
export function installPerfProbePrinter(): void {
	if (printerInstalled || !isTruthyEnvFlag(process.env.PI_PERF_PROBE)) {
		return;
	}
	printerInstalled = true;
	process.on("beforeExit", () => {
		const { convertCalls, convertMessages, projectionRebuilds, projectionNoteAppends, convertCacheHits } =
			getOrCreatePerfProbe();
		process.stderr.write(
			`[perf-probe] convertToLlm calls=${convertCalls} messages=${convertMessages} projectionRebuilds=${projectionRebuilds} projectionNoteAppends=${projectionNoteAppends} convertCacheHits=${convertCacheHits}\n`,
		);
	});
}

