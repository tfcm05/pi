import { realpath } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

const fileMutationQueues = new Map<string, Promise<void>>();
let registrationQueue = Promise.resolve();

async function getMutationQueueKey(filePath: string): Promise<string> {
	const path = resolve(filePath);
	// Even before creation, a path through a symlinked directory must share the real directory's queue.
	let existing = path;
	while (true) {
		try {
			const real = await realpath(existing);
			return existing === path ? real : resolve(real, relative(existing, path));
		} catch (error) {
			if (!(error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))) {
				throw error;
			}
			const parent = dirname(existing);
			if (parent === existing) return path;
			existing = parent;
		}
	}
}

/** Check between operations, never race an in-flight write against cancellation and release its queue early. */
export function checkMutationAbort(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new Error("Operation aborted");
}

/**
 * Serialize file mutation operations targeting the same file.
 * Operations for different files still run in parallel.
 */
export async function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
	// Resolve paths concurrently but register in invocation order, even when a lookup fails.
	const registration = Promise.allSettled([getMutationQueueKey(filePath), registrationQueue]);
	registrationQueue = registration.then(() => {});
	const [result] = await registration;
	if (result.status === "rejected") throw result.reason;

	const key = result.value;
	const previous = fileMutationQueues.get(key);
	const { promise, resolve: release } = Promise.withResolvers<void>();
	fileMutationQueues.set(key, promise);
	try {
		if (previous) await previous;
		return await fn();
	} finally {
		release();
		if (fileMutationQueues.get(key) === promise) fileMutationQueues.delete(key);
	}
}
