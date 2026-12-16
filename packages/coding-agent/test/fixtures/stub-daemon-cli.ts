#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { extensionHostState } from "../../src/core/extensions/host/registrations.ts";
import { isTruthyEnvFlag } from "../../src/utils/process/env.ts";
import { runDaemonWorker, runWithCapturedExit } from "../../src/cli/daemon-server.ts";

function currentCwd(): string | null {
	try {
		return process.cwd();
	} catch {
		return null;
	}
}

async function runCli(args: string[]): Promise<void> {
	const marker = process.env.PI_TEST_MARKER;
	if (marker) {
		appendFileSync(marker, "ran\n");
	}
	if (args[0] === "terminal-cleanup") {
		extensionHostState.onFileLoad?.();
		await new Promise<void>((resolve) => process.stdout.write(`${process.pid}\n`, () => resolve()));
		// Like a TTY, flushing these streams need not wait for a filesystem callback.
		for (const name of ["stdout", "stderr"]) {
			Object.defineProperty(process, name, { configurable: true, value: new PassThrough() });
		}
		const guard = setTimeout(() => {}, 60_000).unref();
		await new Promise<void>((resolve) => setTimeout(resolve, 1));
		clearTimeout(guard);
		if (args[1] === "leak") setImmediate(() => setTimeout(() => {}, 60_000).unref());
		return;
	}
	if (process.env.PI_TEST_WAIT_SIGNAL === "1") {
		process.stdout.write("ready\n");
		await new Promise<void>((resolve) => {
			const done = () => {
				process.exitCode = 130;
				resolve();
			};
			process.on("SIGINT", done);
			process.on("SIGTERM", done);
		});
		return;
	}
	if (process.env.PI_TEST_IGNORE_FIRST_SIGINT === "1") {
		process.stdout.write("ready\n");
		await new Promise<void>((resolve) => {
			let count = 0;
			const done = () => {
				count += 1;
				if (count >= 2) {
					process.exitCode = 130;
					resolve();
				}
			};
			process.on("SIGINT", done);
			setTimeout(() => {
				process.exitCode = 1;
				resolve();
			}, 10000);
		});
		return;
	}
	if (process.env.PI_TEST_SLEEP_MS) {
		process.stdout.write(`runner ${process.pid}\n`);
		process.stdout.write("ready\n");
		const ms = Number(process.env.PI_TEST_SLEEP_MS);
		await new Promise<void>((resolve) => setTimeout(resolve, Number.isFinite(ms) ? ms : 1500));
		process.stdout.write("done\n");
		return;
	}
	if (process.env.PI_TEST_FATAL === "1") {
		process.stdout.write("ready\n");
		setTimeout(() => {
			throw new Error("fatal-boom");
		}, 0);
		await new Promise<void>((resolve) => setTimeout(resolve, 2000));
		return;
	}
	if (process.env.PI_TEST_SPAWN_NESTED) {
		const { spawnSync } = await import("node:child_process");
		const stub = process.env.PI_TEST_SPAWN_NESTED;
		const env = { ...process.env };
		delete env.PI_TEST_SPAWN_NESTED;
		delete env.PI_TEST_MARKER;
		const result = spawnSync(stub, ["nested-child"], {
			env,
			encoding: "utf8",
			timeout: 8000,
		});
		process.stdout.write(
			`${JSON.stringify({
				argv: args,
				cwd: currentCwd(),
				pid: process.pid,
				piDaemon: process.env.PI_DAEMON ?? null,
				nestedCode: result.status,
				nestedStdout: result.stdout,
				nestedStderr: result.stderr,
				nestedError: result.error ? String(result.error) : null,
				nestedSignal: result.signal ?? null,
			})}\n`,
		);
		return;
	}
	if (process.env.PI_TEST_ECHO_STDIN === "1") {
		const chunks: Buffer[] = [];
		for await (const chunk of process.stdin) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		process.stdout.write(Buffer.concat(chunks));
	} else {
		const payload = {
			argv: args,
			processArgs: process.argv.slice(2),
			agent: process.env.AI_AGENT,
			codingAgent: process.env.PI_CODING_AGENT,
			cwd: currentCwd(),
			foo: process.env.PI_TEST_FOO ?? null,
			pid: process.pid,
			stdinTTY: Boolean(process.stdin.isTTY),
			stdoutTTY: Boolean(process.stdout.isTTY),
		};
		process.stdout.write(`${JSON.stringify(payload)}\n`);
	}
	if (process.env.PI_TEST_STDERR) {
		process.stderr.write(process.env.PI_TEST_STDERR);
	}
	const raw = process.env.PI_TEST_EXIT;
	const code = raw && raw.length > 0 ? Number(raw) : 0;
	if (code !== 0) process.exit(code);
}

const daemonRun = (args: string[]) =>
	runWithCapturedExit(async () => {
		await runCli(args);
	});

if (isTruthyEnvFlag(process.env.PI_DAEMON_WORKER)) {
	if (process.env.PI_TEST_START_MARKER) {
		await new Promise((resolve) => setTimeout(resolve, 180));
		appendFileSync(process.env.PI_TEST_START_MARKER, `${process.pid}\n`);
	}
	void runDaemonWorker({
		preloadInteractive: false,
		run: daemonRun,
	});
} else {
	void runCli(process.argv.slice(2));
}
