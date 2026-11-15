/**
 * Optional AbortSignal wrapper around pi-ai sleep (call sites may omit signal).
 * Rejects with signal.reason when aborted — same semantics as pi-ai.
 */
import { sleep as sleepWithSignal } from "pi-ai/utils/sleep";

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return sleepWithSignal(ms, signal ?? new AbortController().signal);
}
