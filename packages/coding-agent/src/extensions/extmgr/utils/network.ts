import { open, rm } from "node:fs/promises";
import { createAbortError as abortError } from "./abort.ts";

const MAX_COMPRESSED_DOWNLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_DIRECT_EXTENSION_BYTES = 512 * 1024;
function assertSafeHttpsUrl(value: string | URL, label = "URL"): URL {
  let url: URL;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (url.protocol !== "https:") throw new Error(`${label} must use HTTPS`);
  if (url.username || url.password) throw new Error(`${label} must not contain credentials`);
  return url;
}

function validateFinalHttpsUrl(response: Response, requested: URL): URL {
  const finalUrl = response.url
    ? assertSafeHttpsUrl(response.url, "Final redirected URL")
    : requested;
  if (finalUrl.protocol !== "https:") throw new Error("Final redirected URL must use HTTPS");
  return finalUrl;
}

async function readWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>> {
  if (!signal) return reader.read();
  if (signal.aborted) {
    void reader.cancel().catch(() => undefined);
    throw abortError();
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      void reader.cancel().catch(() => undefined);
      reject(abortError());
    };

    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}


/** Stream a download to disk with timeout, cancellation, redirect, and size limits. */
export async function downloadToFile(
  url: string,
  destination: string,
  timeoutMs: number,
  maxBytes = MAX_COMPRESSED_DOWNLOAD_BYTES,
  signal?: AbortSignal
): Promise<void> {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new Error("Download byte limit must be a finite non-negative number");
  }
  const requested = assertSafeHttpsUrl(url);
  const controller = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let response: Response | undefined;
  let destinationCreated = false;
  let completed = false;

  try {
    if (signal?.aborted) throw abortError();
    response = await fetch(requested.href, { signal: combinedSignal, redirect: "follow" });
    validateFinalHttpsUrl(response, requested);
    if (!response.ok) throw new Error(`Download failed: ${response.status} ${response.statusText}`);
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes)
      throw new Error(`Download exceeds the ${maxBytes} byte limit`);
    if (!response.body) throw new Error("Download failed: response has no body");

    handle = await open(destination, "wx");
    destinationCreated = true;
    reader = response.body.getReader();
    let total = 0;
    while (true) {
      combinedSignal.throwIfAborted();
      const chunk = await readWithSignal(reader, combinedSignal);
      combinedSignal.throwIfAborted();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        controller.abort();
        throw new Error(`Download exceeds the ${maxBytes} byte limit`);
      }
      await handle.write(chunk.value);
    }
    completed = true;
  } catch (error) {
    if (signal?.aborted) throw abortError();
    if (timedOut) throw new Error(`Request timed out after ${Math.ceil(timeoutMs / 1000)}s`);
    throw error;
  } finally {
    clearTimeout(timer);
    await reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
    await response?.body?.cancel().catch(() => undefined);
    await handle?.close().catch(() => undefined);
    if (!completed && destinationCreated)
      await rm(destination, { force: true }).catch(() => undefined);
  }
}
