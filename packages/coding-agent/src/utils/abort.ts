/**
 * Optional AbortSignal wrapper around pi-ai helpers (call sites may pass undefined).
 */
import {
	operationSignal,
	raceWithAbortSignal as raceWithRequiredAbortSignal,
} from "pi-ai/utils/abort";

export { operationSignal };

/** Stop waiting on abort while observing the abandoned operation through settlement. */
export function raceWithAbortSignal<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return operation;
	return raceWithRequiredAbortSignal(operation, signal);
}
