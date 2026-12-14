import { EventEmitter } from "node:events";
import type * as undici from "undici";
import { lazyModule } from "../../utils/lazy.ts";

export const DEFAULT_HTTP_IDLE_TIMEOUT_MS = 300_000;
// Node's 250ms default can terminate valid connection attempts on high-latency routes.
const DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2_000;

export const HTTP_IDLE_TIMEOUT_CHOICES = [
	{ label: "30 sec", timeoutMs: 30_000 },
	{ label: "1 min", timeoutMs: 60_000 },
	{ label: "2 min", timeoutMs: 120_000 },
	{ label: "5 min", timeoutMs: 300_000 },
	{ label: "disabled", timeoutMs: 0 },
] as const;

// The Node bundle supplies just this subset via scripts/undici-fetch.cjs.
type HttpRuntime = Pick<
	typeof undici,
	"Client" | "Pool" | "EnvHttpProxyAgent" | "getGlobalDispatcher" | "setGlobalDispatcher" | "install"
>;
const loadUndici = lazyModule<HttpRuntime>("undici", () => require("undici"));
const originalGlobalFetch = globalThis.fetch;
let globalsInstalled = false;
let pending: { timeoutMs: number; descriptor: PropertyDescriptor } | undefined;
let active: {
	// EnvHttpProxyAgent inherits both flags from DispatcherBase, but omits them in its declarations.
	dispatcher: undici.EnvHttpProxyAgent & { readonly closed?: boolean; readonly destroyed?: boolean };
	timeoutMs: number;
	httpProxy: string | undefined;
	httpsProxy: string | undefined;
} | undefined;

export function parseHttpIdleTimeoutMs(value: unknown): number | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.toLowerCase() === "disabled") {
			return 0;
		}
		if (trimmed.length === 0) {
			return undefined;
		}
		return parseHttpIdleTimeoutMs(Number(trimmed));
	}

	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return undefined;
	}
	return Math.floor(value);
}

export function formatHttpIdleTimeoutMs(timeoutMs: number): string {
	const choice = HTTP_IDLE_TIMEOUT_CHOICES.find((item) => item.timeoutMs === timeoutMs);
	if (choice) {
		return choice.label;
	}
	return `${timeoutMs / 1000} sec`;
}

export function applyHttpProxySettings(httpProxy: string | undefined): void {
	const proxy = httpProxy?.trim();
	if (!proxy) return;
	process.env.HTTP_PROXY ??= proxy;
	process.env.HTTPS_PROXY ??= proxy;
}

const ignoreUndiciDispatcherError = (_error: unknown): void => {};

// Undici can emit an internal Client "error" while terminating a mid-stream
// fetch body. The body stream still rejects through reader.read(); this listener
// only prevents EventEmitter's unhandled "error" special case from crashing pi.
function withUndiciErrorListener<T extends undici.Dispatcher>(dispatcher: T): T {
	if (dispatcher instanceof EventEmitter) {
		EventEmitter.prototype.on.call(dispatcher, "error", ignoreUndiciDispatcherError);
	}
	return dispatcher;
}

function createUndiciClient(origin: string | URL, options: object): undici.Dispatcher {
	const { Client } = loadUndici();
	return withUndiciErrorListener(new Client(origin, options as undici.Client.Options));
}

function createUndiciOriginDispatcher(origin: string | URL, options: object): undici.Dispatcher {
	const dispatcherOptions = options as undici.Pool.Options;
	if (dispatcherOptions.connections === 1) {
		return createUndiciClient(origin, dispatcherOptions);
	}
	const { Pool } = loadUndici();
	return withUndiciErrorListener(
		new Pool(origin, {
			...dispatcherOptions,
			factory: createUndiciClient,
		}),
	);
}

function activate(): void {
	if (pending) installHttpDispatcher(pending.timeoutMs);
}

function getFetch(): typeof fetch {
	activate();
	return globalThis.fetch;
}

/** Standalone CLI only. Resolve on first read, before a provider can capture fetch. */
export function setupCliHttpDispatcher(): (() => void) | undefined {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
	if (!active && !pending && descriptor?.configurable && descriptor.writable && descriptor.value === originalGlobalFetch) {
		pending = { timeoutMs: DEFAULT_HTTP_IDLE_TIMEOUT_MS, descriptor };
		Object.defineProperty(globalThis, "fetch", {
			configurable: true,
			enumerable: descriptor.enumerable,
			get: getFetch,
			set(value: typeof fetch) {
				activate();
				globalThis.fetch = value;
			},
		});
	}
	configureHttpDispatcher();
	return pending ? activate : undefined;
}

export function configureHttpDispatcher(timeoutMs: number = DEFAULT_HTTP_IDLE_TIMEOUT_MS): void {
	const normalizedTimeoutMs = parseHttpIdleTimeoutMs(timeoutMs);
	if (normalizedTimeoutMs === undefined) {
		throw new Error(`Invalid HTTP idle timeout: ${String(timeoutMs)}`);
	}

	// EnvHttpProxyAgent reads these once, lowercase first. NO_PROXY is re-read on every dispatch.
	const httpProxy = process.env.http_proxy ?? process.env.HTTP_PROXY;
	const httpsProxy = process.env.https_proxy ?? process.env.HTTPS_PROXY;
	// Explicit proxies must be validated and captured when configured, not on first use.
	if (pending && httpProxy === undefined && httpsProxy === undefined) {
		pending.timeoutMs = normalizedTimeoutMs;
		return;
	}
	installHttpDispatcher(normalizedTimeoutMs, httpProxy, httpsProxy);
}

function installHttpDispatcher(normalizedTimeoutMs: number, httpProxy?: string, httpsProxy?: string): void {
	const undici = loadUndici();
	if (pending) {
		// Undo only our accessor, before install() assigns fetch and its companion classes.
		if (Object.getOwnPropertyDescriptor(globalThis, "fetch")?.get === getFetch) {
			Object.defineProperty(globalThis, "fetch", pending.descriptor);
		}
		pending = undefined;
	}
	if (
		!active ||
		active.timeoutMs !== normalizedTimeoutMs ||
		active.httpProxy !== httpProxy ||
		active.httpsProxy !== httpsProxy ||
		active.dispatcher !== undici.getGlobalDispatcher() ||
		active.dispatcher.closed ||
		active.dispatcher.destroyed
	) {
		const dispatcher = withUndiciErrorListener(
			new undici.EnvHttpProxyAgent({
				// An absent proxy at configuration time must stay absent until reconfiguration.
				httpProxy: httpProxy ?? "",
				httpsProxy: httpsProxy ?? "",
				allowH2: false,
				// Keep HTTP origins on CONNECT tunnels as they were before Undici 8.7.
				proxyTunnel: true,
				bodyTimeout: normalizedTimeoutMs,
				connect: {
					autoSelectFamilyAttemptTimeout: DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
				},
				headersTimeout: normalizedTimeoutMs,
				clientFactory: createUndiciClient,
				factory: createUndiciOriginDispatcher,
			}),
		);
		undici.setGlobalDispatcher(dispatcher);
		active = { dispatcher, timeoutMs: normalizedTimeoutMs, httpProxy, httpsProxy };
	}
	// Keep fetch and the dispatcher on the same undici implementation. Node 26.0's
	// bundled fetch can otherwise consume compressed responses through npm undici's
	// dispatcher without decompressing them, causing response.json() failures.
	// If a caller replaced fetch after module load, preserve that deliberate override.
	if (!globalsInstalled && globalThis.fetch === originalGlobalFetch) {
		undici.install?.();
		globalsInstalled = true;
	}
}
