/**
 * Node worker side of the optional same-user Unix-socket daemon. The C
 * supervisor sends one request at a time over the control socket; this module
 * adopts the client's cwd/env/stdio, runs the CLI, and captures process.exit
 * so a request can finish without ending the worker. Loaded only when
 * PI_DAEMON_WORKER is truthy; the addon is opened here, not at import time.
 */
import { createHook, executionAsyncId } from "node:async_hooks";
import { Console } from "node:console";
import { hash } from "node:crypto";
import { createRequire } from "node:module";
import net from "node:net";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import tty from "node:tty";
import { isDeepStrictEqual } from "node:util";
import { extensionHostState } from "../core/extensions/host/registrations.ts";
import { setCliAgentEnv } from "../utils/process/env.ts";
import { flushCliStdio } from "../utils/storage/output-guard.ts";

export interface DaemonAddon {
	closeFd(fd: number): void;
	reply(clientFd: number, exitCode: number): void;
	/** Control-channel event: this worker finished a run. */
	notify(controlFd: number): void;
	dup(fd: number): number;
	dup2(fd: number, fd2: number): void;
	/** 0 timeout, 1 interrupt, 2 peer closed, 3 window change. */
	recvWork(fd: number, timeoutMs: number): Promise<DaemonRequest | null>;
	OP_RUN: number;
	OP_STOP: number;
	OP_PING: number;
	OP_INTERRUPT: number;
	OP_WINCH: number;
	REPLY_BUSY: number;
}

export interface DaemonRequest {
	op: number;
	cwd: string;
	argv: string[];
	env: string[];
	clientFd: number;
	stdinFd: number;
	stdoutFd: number;
	stderrFd: number;
}

export type DaemonRun = (args: string[]) => Promise<number>;

class RequestExit extends Error {
	readonly exitCode: number;
	constructor(exitCode: number) {
		super(`request exit ${exitCode}`);
		this.name = "RequestExit";
		this.exitCode = exitCode;
	}
}

export function loadDaemonAddon(): DaemonAddon {
	const require = createRequire(import.meta.url);
	const here = dirname(fileURLToPath(import.meta.url));
	/* The supervisor sets PI_DAEMON_ADDON to the sidecar's addon path, and only
	 * that; without one, the relative candidates cover an in-repo build and the
	 * installed bundle. */
	const explicit = process.env.PI_DAEMON_ADDON;
	const candidates = [
		explicit && explicit.trim() ? explicit.trim() : "",
		join(here, "pi-daemon-sock.node"),
		join(here, "../native/pi-daemon-sock.node"),
		join(here, "../../dist/native/pi-daemon-sock.node"),
		join(here, "../../dist/bundle/pi-daemon-sock.node"),
		join(here, "../../../dist/native/pi-daemon-sock.node"),
	].filter((path) => path.length > 0);
	for (const path of candidates) {
		if (existsSync(path)) return require(path) as DaemonAddon;
	}
	throw new Error(
		`pi-daemon-sock.node not found; run the coding-agent stub build. searched: ${candidates.join(", ")}`,
	);
}

function numericExitCode(code: string | number | null | undefined): number {
	if (typeof code === "number" && Number.isFinite(code)) return code;
	if (typeof code === "string" && code.length > 0) {
		const parsed = Number(code);
		if (Number.isFinite(parsed)) return parsed;
	}
	return 0;
}

const nativeExit = process.exit.bind(process);
let capturingExit = false;

function captureProcessExit(): void {
	if (capturingExit) return;
	capturingExit = true;
	process.exit = ((code?: number) => {
		throw new RequestExit(typeof code === "number" ? code : numericExitCode(process.exitCode));
	}) as typeof process.exit;
}

function restoreProcessExit(): void {
	if (!capturingExit) return;
	capturingExit = false;
	process.exit = nativeExit as typeof process.exit;
}

/** Resolves the current request when process.exit is called from a detached callback. */
let finishDetachedRequest: ((exitCode: number) => void) | undefined;
let detachedExitCode: number | undefined;

async function settleRun(completed: Promise<number>): Promise<number> {
	try {
		return await completed;
	} catch (error) {
		if (error instanceof RequestExit) return error.exitCode;
		throw error;
	}
}

export async function runWithCapturedExit(fn: () => Promise<void>): Promise<number> {
	const ownCapture = !capturingExit;
	if (ownCapture) captureProcessExit();
	const previousCode = process.exitCode;
	process.exitCode = undefined;
	detachedExitCode = undefined;
	const detachedExit = new Promise<number>((resolve) => {
		finishDetachedRequest = (exitCode) => {
			detachedExitCode = exitCode;
			resolve(exitCode);
		};
	});
	const completed = (async () => {
		await fn();
		return numericExitCode(process.exitCode);
	})();
	/* settleRun awaits this promise; this handler prevents an unhandled rejection in the meantime. */
	completed.catch((error: unknown) => {
		if (error instanceof RequestExit) return;
		const message = error instanceof Error ? error.message : String(error);
		try {
			process.stderr.write(`pi: run ended after an exit request: ${message}\n`);
		} catch {
			/* stderr may be gone */
		}
	});
	try {
		try {
			await Promise.race([completed, detachedExit]);
			const settled = await settleRun(completed);
			return detachedExitCode ?? settled;
		} catch (error) {
			if (error instanceof RequestExit) {
				await settleRun(completed);
				return error.exitCode;
			}
			throw error;
		}
	} finally {
		finishDetachedRequest = undefined;
		detachedExitCode = undefined;
		if (ownCapture) restoreProcessExit();
		process.exitCode = previousCode;
	}
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
	for (const key of Object.keys(process.env)) {
		if (!Object.hasOwn(snapshot, key)) delete process.env[key];
	}
	for (const [key, value] of Object.entries(snapshot)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function applyClientEnv(pairs: string[]): void {
	for (const key of Object.keys(process.env)) delete process.env[key];
	for (const pair of pairs) {
		const eq = pair.indexOf("=");
		if (eq <= 0) continue;
		const key = pair.slice(0, eq);
		if (key === "PI_DAEMON_WORKER" || key === "PI_DAEMON_WORKER_FD") continue;
		process.env[key] = pair.slice(eq + 1);
	}
	setCliAgentEnv();
}

type StdioProperty = "stdin" | "stdout" | "stderr";

function stdioDescriptor(name: StdioProperty): PropertyDescriptor | undefined {
	return (
		Object.getOwnPropertyDescriptor(process, name) ??
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(process), name)
	);
}

function installStdioProperty(name: StdioProperty, value: unknown): void {
	Object.defineProperty(process, name, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

function restoreStdioProperty(name: StdioProperty, descriptor: PropertyDescriptor | undefined): void {
	if (descriptor) Object.defineProperty(process, name, descriptor);
}

type AdoptedStdio = {
	origFds: [number, number, number];
	savedDescriptors: {
		stdin: PropertyDescriptor | undefined;
		stdout: PropertyDescriptor | undefined;
		stderr: PropertyDescriptor | undefined;
	};
	savedConsole: typeof globalThis.console;
	stdin: NodeJS.ReadStream;
	stdout: NodeJS.WriteStream;
	stderr: NodeJS.WriteStream;
};

function openReader(fd: number): NodeJS.ReadStream {
	if (tty.isatty(fd)) return new tty.ReadStream(fd);
	return createReadStream("", { fd, autoClose: false }) as unknown as NodeJS.ReadStream;
}

function openWriter(fd: number): NodeJS.WriteStream {
	if (tty.isatty(fd)) return new tty.WriteStream(fd);
	return createWriteStream("", { fd, autoClose: false }) as unknown as NodeJS.WriteStream;
}

function adoptStdio(addon: DaemonAddon, stdinFd: number, stdoutFd: number, stderrFd: number): AdoptedStdio {
	const streamIn = addon.dup(stdinFd);
	const streamOut = addon.dup(stdoutFd);
	const streamErr = addon.dup(stderrFd);
	const origFds: [number, number, number] = [addon.dup(0), addon.dup(1), addon.dup(2)];
	addon.dup2(stdinFd, 0);
	addon.dup2(stdoutFd, 1);
	addon.dup2(stderrFd, 2);
	addon.closeFd(stdinFd);
	addon.closeFd(stdoutFd);
	addon.closeFd(stderrFd);

	const stdin = openReader(streamIn);
	const stdout = openWriter(streamOut);
	const stderr = openWriter(streamErr);
	const savedDescriptors = {
		stdin: stdioDescriptor("stdin"),
		stdout: stdioDescriptor("stdout"),
		stderr: stdioDescriptor("stderr"),
	};
	const savedConsole = globalThis.console;
	installStdioProperty("stdin", stdin);
	installStdioProperty("stdout", stdout);
	installStdioProperty("stderr", stderr);
	globalThis.console = new Console({ stdout, stderr });
	return { origFds, savedDescriptors, savedConsole, stdin, stdout, stderr };
}

function restoreStdio(addon: DaemonAddon, adopted: AdoptedStdio): void {
	try {
		if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
			process.stdin.setRawMode(false);
		}
	} catch {
		/* terminal may already be closed */
	}
	addon.dup2(adopted.origFds[0], 0);
	addon.dup2(adopted.origFds[1], 1);
	addon.dup2(adopted.origFds[2], 2);
	addon.closeFd(adopted.origFds[0]);
	addon.closeFd(adopted.origFds[1]);
	addon.closeFd(adopted.origFds[2]);
	restoreStdioProperty("stdin", adopted.savedDescriptors.stdin);
	restoreStdioProperty("stdout", adopted.savedDescriptors.stdout);
	restoreStdioProperty("stderr", adopted.savedDescriptors.stderr);
	globalThis.console = adopted.savedConsole;
	adopted.stdin.destroy();
	adopted.stdout.destroy();
	adopted.stderr.destroy();
}

export interface RunDaemonWorkerOptions {
	run: DaemonRun;
	addon?: DaemonAddon;
	preloadInteractive?: boolean;
	controlFd?: number;
}

/**
 * The client sends fixed 16-byte control frames ([len][magic][proto][op]) on
 * the same socket it uses for its request: len is always 0, so only the op
 * matters here. Reading this socket through libuv keeps the interrupt path
 * event-driven instead of polling the threadpool.
 */
const CONTROL_FRAME_BYTES = 16;
const CONTROL_OP_OFFSET = 12;

/**
 * Watch the client socket for control frames. libuv drives this fd so an idle
 * run costs no threadpool time, and the C side never reads it.
 */
function watchControl(
	clientFd: number,
	onFrame: (op: number) => void,
	onClosed: () => void,
): { close(): void } {
	const socket = new net.Socket({ fd: clientFd, readable: true, writable: false });
	let pending: Buffer = Buffer.alloc(0);
	let closed = false;
	let destroyed = false;
	const reportClosed = () => {
		if (closed) return;
		closed = true;
		onClosed();
	};
	socket.on("data", (chunk: Buffer) => {
		pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
		while (pending.length >= CONTROL_FRAME_BYTES) {
			const op = pending.readUInt32LE(CONTROL_OP_OFFSET);
			pending = pending.subarray(CONTROL_FRAME_BYTES);
			onFrame(op);
		}
	});
	socket.on("end", reportClosed);
	socket.on("error", reportClosed);
	return {
		close(): void {
			if (destroyed) return;
			destroyed = true;
			socket.destroy();
		},
	};
}

/**
 * process.exit throws RequestExit instead of ending the process.
 * A RequestExit for the in-flight request records its exit code.
 * A leftover RequestExit with no request in flight is ignored.
 * Any other uncaught error is rethrown and ends this process.
 */
function ignoreDetachedExit(error: unknown): void {
	if (error instanceof RequestExit) {
		finishDetachedRequest?.(error.exitCode);
		return;
	}
	process.off("unhandledRejection", ignoreDetachedExit);
	process.off("uncaughtException", ignoreDetachedExit);
	throw error;
}

let detachedExitGuardInstalled = false;

/** Installs the process.exit capture and uncaught-exception filter for a worker process. */
export function installDetachedExitGuard(): void {
	captureProcessExit();
	if (detachedExitGuardInstalled) return;
	detachedExitGuardInstalled = true;
	process.on("unhandledRejection", ignoreDetachedExit);
	process.on("uncaughtException", ignoreDetachedExit);
}

function workerControlFd(explicit?: number): number {
	if (typeof explicit === "number" && explicit >= 0) return explicit;
	const raw = process.env.PI_DAEMON_WORKER_FD;
	const fd = raw && raw.length > 0 ? Number(raw) : 3;
	if (!Number.isInteger(fd) || fd < 0) throw new Error("PI_DAEMON_WORKER_FD must be a file descriptor");
	return fd;
}

/** Worker: receive one request at a time, run the CLI, stay warm for the next. */
export async function runDaemonWorker(options: RunDaemonWorkerOptions): Promise<void> {
	if (!options.run) throw new Error("runDaemonWorker requires a run function");
	installDetachedExitGuard();
	const run = options.run;
	const addon = options.addon ?? loadDaemonAddon();
	const controlFd = workerControlFd(options.controlFd);
	const supervisorPid = process.ppid;
	if (options.preloadInteractive !== false) {
		await import("../modes/interactive/mode/interactive-mode.ts");
	}

	let stopping = false;
	let abortingRequest = false;
	const abortRequest = () => {
		abortingRequest = true;
		try {
			process.emit("SIGINT");
		} finally {
			abortingRequest = false;
		}
	};

	const stop = () => {
		if (abortingRequest) return;
		stopping = true;
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	process.on("SIGHUP", stop);

	// ESM caches module-level snapshots. Retain a digest, not another copy of client secrets.
	let extensionContext: string | undefined;
	const listeners = () => process.eventNames().map((name) => [name, ...process.rawListeners(name)]);
	const hostListeners = listeners();

	try {
		addon.notify(controlFd);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`daemon worker could not signal readiness: ${message}`);
	}

	// getActiveResourcesInfo() omits unref'ed timers. They still run while the
	// worker waits for input, and could otherwise write to a later client's stdio.
	// Start afresh at the first file import in each request, after the CLI's
	// own startup deadlines, without instrumenting built-in-only workers.
	let fileModuleLoaded = false;
	const timers = new Set<number>();
	// A destroy hook also makes Node track promise lifetimes. Only pay that
	// cost while a timer actually needs tracking.
	function forgetTimer(id: number): void {
		if (timers.delete(id) && !timers.size) destroyHook.disable();
	}
	const destroyHook = createHook({ destroy: forgetTimer });
	const timerHook = createHook({
		init(id, type) {
			if (type !== "Timeout" && type !== "Immediate") return;
			if (!timers.size) destroyHook.enable();
			timers.add(id);
		},
	});
	extensionHostState.onFileLoad = () => {
		fileModuleLoaded = true;
		timerHook.enable();
	};
	try {
		while (!stopping) {
			/* A worker whose supervisor died has nobody left to serve. Keep serving the
			 * run that is in flight (a session outlives the daemon), then exit instead of
			 * waiting for a control channel that will never speak again. */
			if (process.ppid !== supervisorPid) break;
			let req: DaemonRequest | null = null;
			try {
				req = await addon.recvWork(controlFd, 1000);
			} catch (error) {
				if (stopping) break;
				const message = error instanceof Error ? error.message : String(error);
				if (message.includes("closed") || message.includes("recvWork failed")) break;
				console.error(`pi-daemon: worker recv failed: ${message}`);
				break;
			}
			if (!req) continue;
			if (req.op === addon.OP_STOP) {
				stopping = true;
				break;
			}
			if (req.op !== addon.OP_RUN) {
				try {
					addon.notify(controlFd);
				} catch {
					stopping = true;
				}
				continue;
			}

			const context = hash("sha256", JSON.stringify([req.cwd, req.argv, req.env]));
			if (
				extensionContext &&
				(extensionContext !== context ||
					process.getActiveResourcesInfo().length > 0 ||
					!isDeepStrictEqual(hostListeners, listeners()))
			) {
				// Decline before adopting any client state or consuming stdin. The stub can
				// safely exec locally, and closing the worker channel triggers replacement.
				try {
					addon.reply(req.clientFd, addon.REPLY_BUSY);
				} catch {
					/* client already gone */
				} finally {
					for (const fd of [req.stdinFd, req.stdoutFd, req.stderrFd, req.clientFd]) addon.closeFd(fd);
				}
				break;
			}

			const envSnapshot = { ...process.env };
			const argvSnapshot = process.argv;
			const cwdSnapshot = process.cwd();
			const adopted = adoptStdio(addon, req.stdinFd, req.stdoutFd, req.stderrFd);
			let exitCode = 1;
			let watching = true;
			const control = watchControl(
				req.clientFd,
				(op) => {
					if (!watching) return;
					if (op === addon.OP_WINCH) {
						process.emit("SIGWINCH");
						return;
					}
					/* Abort only this run. Keep watching after an interrupt so a later
					 * peer close can abort a run that ignored SIGINT. */
					abortRequest();
				},
				() => {
					if (!watching) return;
					watching = false;
					abortRequest();
				},
			);
			try {
				applyClientEnv(req.env);
				process.argv = [...argvSnapshot.slice(0, 2), ...req.argv];
				if (req.cwd) process.chdir(req.cwd);
				exitCode = await run(req.argv);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				try {
					process.stderr.write(`pi-daemon: request failed: ${message}\n`);
				} catch {
					/* stderr may be gone */
				}
				exitCode = 1;
			} finally {
				watching = false;
				try {
					// A TTY flush can finish before Node reports fired or cancelled timers
					// destroyed. Yield once, excluding only our own immediate from tracking.
					if (timers.size) {
						const barrierId = await new Promise<number>((resolve) => {
							setImmediate(() => resolve(executionAsyncId()));
						});
						forgetTimer(barrierId);
					}
					await flushCliStdio();
				} catch {
					stopping = true;
				}
				try {
					restoreStdio(addon, adopted);
				} catch {
					stopping = true;
				}
				try {
					process.argv = argvSnapshot;
					restoreEnv(envSnapshot);
					process.chdir(cwdSnapshot);
				} catch {
					// A damaged process must not be advertised as ready for another client.
					stopping = true;
				}
				// Finish the reuse checks before replying. Otherwise an immediate next
				// command can arrive while this worker still looks busy to the pool.
				if (fileModuleLoaded) {
					timerHook.disable();
					extensionContext = context;
					// Stdio callbacks are still closing here. Check for other referenced
					// handles at the next dispatch, after libuv has drained them.
					stopping ||= extensionHostState.retireAfterRequest || exitCode !== 0 || timers.size > 0 ||
						!isDeepStrictEqual(hostListeners, listeners()) || process.getActiveResourcesInfo().includes("Timeout");
				}
				try {
					addon.reply(req.clientFd, exitCode);
				} catch {
					/* client already gone */
				}
				try {
					if (!stopping) addon.notify(controlFd);
				} catch {
					stopping = true;
				}
				control.close();
			}
		}
	} finally {
		delete extensionHostState.onFileLoad;
		timerHook.disable();
		destroyHook.disable();
		try {
			addon.closeFd(controlFd);
		} catch {
			/* already closed */
		}
	}
	// An extension may have left referenced handles that would keep a retired worker alive.
	if (fileModuleLoaded) nativeExit(0);
}
