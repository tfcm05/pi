/**
 * Resolve after `ms`. With a signal, rejects with `signal.reason` when it aborts first, so callers
 * decide how an abort surfaces: an aborted turn, an AbortError, or their own message.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (!signal) return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const onAbort = (): void => {
			clearTimeout(timeout);
			reject(signal.reason);
		};
		const timeout = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, Math.max(0, ms));
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
