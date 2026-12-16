import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { after, before, test } from "node:test";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = dirname(here);
const stubPath = join(pkgDir, "dist", "pi-stub");
const fixtureCli = join(here, "fixtures", "stub-daemon-cli.ts");
const nodeStrip = join(here, "fixtures", "node-strip.sh");
const frameTestPath = join(pkgDir, "dist", "pi-protocol-frame-test");
const lifecycleTestPath = join(pkgDir, "dist", "pi-supervisor-lifecycle-test");
const confStubPath = join(pkgDir, "dist", "pi-stub-noconf");
/** The version baked into the stub at compile time; build:offline passes package.json's value. */
const pkgVersion = (JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { version: string }).version;
// Tests drive dist/pi-stub with test/fixtures/stub-daemon-cli.ts via PI_REAL_BIN
// and PI_NODE (test/fixtures/node-strip.sh), not dist/cli.js or the official bundle.

type RunResult = {
	code: number;
	stdout: string;
	stderr: string;
};

function isolateEnv(dir: string): NodeJS.ProcessEnv {
	return {
		...process.env,
		PI_REAL_BIN: fixtureCli,
		PI_NODE: nodeStrip,
		PI_DAEMON: "0",
		PI_DAEMON_SOCK: join(dir, "daemon.sock"),
		PI_DAEMON_TIMEOUT_MS: "8000",
		HOME: dir,
		XDG_RUNTIME_DIR: join(dir, "runtime"),
	};
}

type RunOptions = { env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number };

async function runBinary(binary: string, dir: string, args: string[], opts?: RunOptions): Promise<RunResult> {
	const merged: NodeJS.ProcessEnv = { ...isolateEnv(dir), ...(opts?.env ?? {}) };
	return new Promise((resolve, reject) => {
		const child = spawn(binary, args, {
			env: merged,
			cwd: opts && "cwd" in (opts as object) ? undefined : dir,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		if (opts?.input !== undefined) {
			child.stdin.end(opts.input);
		} else {
			child.stdin.end();
		}
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`timed out running pi ${args.join(" ")}\nstdout=${stdout}\nstderr=${stderr}`));
		}, opts?.timeoutMs ?? 12000);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? 1, stdout, stderr });
		});
	});
}
function runStub(dir: string, args: string[], opts?: RunOptions): Promise<RunResult> {
	return runBinary(stubPath, dir, args, opts);
}


async function waitForDaemon(dir: string, timeoutMs = 8000): Promise<RunResult> {
	const started = Date.now();
	let last: RunResult = { code: 1, stdout: "", stderr: "" };
	while (Date.now() - started < timeoutMs) {
		last = await runStub(dir, ["daemon", "status"]);
		if (last.code === 0) return last;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error(`daemon did not become ready\nstdout=${last.stdout}\nstderr=${last.stderr}`);
}

async function stopDaemon(dir: string, env?: Record<string, string>): Promise<void> {
	try {
		await runStub(dir, ["daemon", "stop"], { env, timeoutMs: 8000 });
	} catch {
		/* ignore */
	}
}

let workRoot: string;

before(async () => {
	await execFileAsync("node", [join(pkgDir, "scripts", "build-stub.mjs"), "--required"], { cwd: pkgDir });
	assert.equal(existsSync(stubPath), true, "pi-stub should exist");
	chmodSync(nodeStrip, 0o755);
	await execFileAsync("cc", [
		"-std=c11",
		"-D_GNU_SOURCE",
		"-Wall",
		"-Wextra",
		"-Werror",
		"-O2",
		"-I",
		join(pkgDir, "native"),
		"-o",
		frameTestPath,
		join(here, "fixtures", "pi-protocol-frame-test.c"),
		join(pkgDir, "native", "pi-protocol.c"),
	]);
	await execFileAsync("cc", [
		"-std=c11",
		"-D_GNU_SOURCE",
		"-Wall",
		"-Wextra",
		"-Werror",
		"-O2",
		"-I",
		join(pkgDir, "native"),
		"-o",
		lifecycleTestPath,
		join(here, "fixtures", "pi-supervisor-lifecycle-test.c"),
		join(pkgDir, "native", "pi-protocol.c"),
	]);
	workRoot = mkdtempSync(join(tmpdir(), "pi-stub-daemon-test-"));
	/* Same stub with no usable baked-in paths, so the sidecar and the PATH
	 * fallback are the only way it can find Node or the JS entry. */
	await execFileAsync("cc", [
		"-std=c11",
		"-D_GNU_SOURCE",
		"-Wall",
		"-Wextra",
		"-Werror",
		"-O2",
		`-DPI_VERSION=${JSON.stringify(pkgVersion)}`,
		`-DPI_REAL_BIN_DEFAULT=${JSON.stringify("")}`,
		`-DPI_NODE_DEFAULT=${JSON.stringify("")}`,
		"-o",
		confStubPath,
		join(pkgDir, "native", "pi-stub.c"),
		join(pkgDir, "native", "pi-protocol.c"),
		join(pkgDir, "native", "pi-supervisor.c"),
	]);
	chmodSync(confStubPath, 0o755);
});

after(() => {
	if (workRoot) rmSync(workRoot, { recursive: true, force: true });
});

function testDir(name: string): string {
	const dir = join(workRoot, name);
	mkdirSync(join(dir, "runtime"), { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	return dir;
}

test("supervisor retirement preserves successors across handoff and orphan cleanup, and rejects invalid caps", async () => {
	const dir = testDir("lifecycle-handoff");
	const result = await execFileAsync(lifecycleTestPath, [dir], { timeout: 20000 });
	assert.match(result.stdout, /lifecycle and capacity checks passed/);
});

test("stub answers --version and -v without execing the JS CLI", async () => {
	const dir = testDir("version");
	const marker = join(dir, "marker.txt");
	const version = await runStub(dir, ["--version"], { env: { PI_TEST_MARKER: marker } });
	assert.equal(version.code, 0);
	assert.equal(version.stdout, `${pkgVersion}\n`);
	assert.equal(version.stderr, "");
	assert.equal(existsSync(marker), false);

	const short = await runStub(dir, ["-v"], { env: { PI_TEST_MARKER: marker } });
	assert.equal(short.code, 0);
	assert.equal(short.stdout, `${pkgVersion}\n`);
	assert.equal(existsSync(marker), false);

	const both = await runStub(dir, ["--version", "-v"], { env: { PI_TEST_MARKER: marker } });
	assert.equal(both.code, 0);
	assert.equal(both.stdout, `${pkgVersion}\n`);
	assert.equal(existsSync(marker), false);
});

test("stub forwards non-meta commands with argv, cwd, env, stdio, and exit code", async () => {
	const dir = testDir("forward");
	const marker = join(dir, "marker.txt");
	const result = await runStub(dir, ["--help", "extra"], {
		env: { PI_TEST_MARKER: marker, PI_TEST_FOO: "bar", PI_TEST_EXIT: "7", PI_TEST_STDERR: "err-out" },
	});
	assert.equal(result.code, 7);
	assert.equal(result.stderr, "err-out");
	assert.equal(existsSync(marker), true);
	const payload = JSON.parse(result.stdout.trim()) as { argv: string[]; cwd: string; foo: string };
	assert.deepEqual(payload.argv, ["--help", "extra"]);
	assert.equal(payload.cwd, dir);
	assert.equal(payload.foo, "bar");
});

test("stub forwards --version when other arguments are present", async () => {
	const dir = testDir("version-forward");
	const marker = join(dir, "marker.txt");
	const result = await runStub(dir, ["--version", "--offline"], { env: { PI_TEST_MARKER: marker } });
	assert.equal(result.code, 0);
	assert.equal(existsSync(marker), true);
	const payload = JSON.parse(result.stdout.trim()) as { argv: string[] };
	assert.deepEqual(payload.argv, ["--version", "--offline"]);
});

test("daemon off path matches a direct exec of the JS CLI", async () => {
	const dir = testDir("off");
	const execEnv = { PI_TEST_FOO: "off-path", PI_TEST_EXIT: "3", PI_TEST_STDERR: "e" };
	const viaStubUnset = await runStub(dir, ["hello"], { env: execEnv });
	const viaStubZero = await runStub(dir, ["hello"], { env: { ...execEnv, PI_DAEMON: "0" } });
	assert.equal(viaStubUnset.code, 3);
	assert.equal(viaStubZero.code, 3);
	assert.equal(viaStubUnset.stderr, viaStubZero.stderr);
	const unsetPayload = JSON.parse(viaStubUnset.stdout.trim()) as { argv: string[]; cwd: string; foo: string };
	const zeroPayload = JSON.parse(viaStubZero.stdout.trim()) as { argv: string[]; cwd: string; foo: string };
	assert.deepEqual(unsetPayload.argv, ["hello"]);
	assert.deepEqual(zeroPayload.argv, unsetPayload.argv);
	assert.equal(unsetPayload.cwd, dir);
	assert.equal(zeroPayload.cwd, dir);
	assert.equal(unsetPayload.foo, "off-path");
	assert.equal(zeroPayload.foo, "off-path");
	assert.equal(viaStubUnset.stderr, "e");
});

test("first opted-in command execs immediately and a later call uses the daemon", async () => {
	const dir = testDir("on");
	const marker = join(dir, "marker.txt");
	try {
		const started = Date.now();
		const first = await runStub(dir, ["one"], {
			env: { PI_DAEMON: "1", PI_TEST_FOO: "warm", PI_TEST_MARKER: marker },
			timeoutMs: 8000,
		});
		const firstElapsed = Date.now() - started;
		assert.equal(first.code, 0, first.stderr);
		assert.ok(firstElapsed < 1200, `first call should not wait for the daemon, took ${firstElapsed}ms`);
		assert.equal(existsSync(marker), true);
		const firstPayload = JSON.parse(first.stdout.trim()) as { argv: string[]; pid: number; foo: string };
		assert.deepEqual(firstPayload.argv, ["one"]);
		assert.equal(firstPayload.foo, "warm");

		const status = await waitForDaemon(dir, 8000);
		assert.match(status.stdout, /运行中 pid=/);
		const daemonPid = Number(status.stdout.match(/pid=(\d+)/)?.[1]);
		assert.ok(daemonPid > 0);
		assert.notEqual(firstPayload.pid, daemonPid);

		const second = await runStub(dir, ["two"], { env: { PI_DAEMON: "1", PI_TEST_FOO: "warm" } });
		assert.equal(second.code, 0, second.stderr);
		const secondPayload = JSON.parse(second.stdout.trim()) as { argv: string[]; pid: number; foo: string };
		assert.deepEqual(secondPayload.argv, ["two"]);
		assert.notEqual(secondPayload.pid, daemonPid, "the later call must run in a worker, not the supervisor");
		const third = await runStub(dir, ["three"], { env: { PI_DAEMON: "1", PI_TEST_FOO: "warm" } });
		assert.equal(third.code, 0, third.stderr);
		const thirdPayload = JSON.parse(third.stdout.trim()) as { argv: string[]; pid: number };
		assert.equal(thirdPayload.pid, secondPayload.pid, "successive calls should reuse the warm worker");
	} finally {
		await stopDaemon(dir);
	}
});

test("a command issued while the daemon is still starting execs and does not hang", async () => {
	const dir = testDir("starting");
	const firstMarker = join(dir, "first-marker.txt");
	const secondMarker = join(dir, "second-marker.txt");
	try {
		const firstPromise = runStub(dir, ["first-while-starting"], {
			env: { PI_DAEMON: "1", PI_TEST_MARKER: firstMarker },
			timeoutMs: 8000,
		});
		// Give the first stub a moment to spawn the background waiter.
		await new Promise((resolve) => setTimeout(resolve, 50));
		const secondStarted = Date.now();
		const second = await runStub(dir, ["second-while-starting"], {
			env: { PI_DAEMON: "1", PI_TEST_MARKER: secondMarker },
			timeoutMs: 8000,
		});
		const secondElapsed = Date.now() - secondStarted;
		const first = await firstPromise;
		assert.equal(first.code, 0, first.stderr);
		assert.equal(second.code, 0, second.stderr);
		assert.ok(secondElapsed < 1200, `second call should not wait for the daemon, took ${secondElapsed}ms`);
		assert.equal(existsSync(firstMarker), true);
		assert.equal(existsSync(secondMarker), true);
		const firstPayload = JSON.parse(first.stdout.trim()) as { argv: string[]; pid: number };
		const secondPayload = JSON.parse(second.stdout.trim()) as { argv: string[]; pid: number };
		assert.deepEqual(firstPayload.argv, ["first-while-starting"]);
		assert.deepEqual(secondPayload.argv, ["second-while-starting"]);

		const status = await waitForDaemon(dir, 8000);
		const daemonPid = Number(status.stdout.match(/pid=(\d+)/)?.[1]);
		assert.ok(daemonPid > 0);
		assert.notEqual(firstPayload.pid, daemonPid);
		assert.notEqual(secondPayload.pid, daemonPid);
	} finally {
		await stopDaemon(dir);
	}
});

test("explicit pi daemon start waits until ready", async () => {
	const dir = testDir("start-waits");
	try {
		const marker = join(dir, "worker-ready");
		const started = await runStub(dir, ["daemon", "start"], { env: { PI_TEST_START_MARKER: marker } });
		assert.equal(started.code, 0, started.stderr);
		assert.match(started.stdout, /已启动 pid=/);
		assert.ok(existsSync(marker), "start returned before the worker finished booting");
		const pid = Number(readFileSync(marker, "utf8"));
		for (const args of [["one", "two words"], ["three"]]) {
			const run = await runStub(dir, args, { env: { PI_DAEMON: "1", AI_AGENT: "parent", PI_CODING_AGENT: "0" } });
			assert.equal(run.code, 0, run.stderr);
			const result = JSON.parse(run.stdout);
			assert.equal(result.pid, pid);
			assert.deepEqual(result.processArgs, args);
			assert.equal(result.agent, "pi");
			assert.equal(result.codingAgent, "true");
		}
		const status = await runStub(dir, ["daemon", "status"]);
		assert.equal(status.code, 0, status.stderr);
		assert.match(status.stdout, /运行中 pid=/);
	} finally {
		await stopDaemon(dir);
	}
});

test("removing the launch directory does not retire the worker or break a relative CLI entry", async () => {
	const dir = testDir("removed-launch-dir");
	const launch = join(dir, "launch");
	mkdirSync(launch);
	const env = { PI_DAEMON: "1", PI_DAEMON_SOCK: join(dir, "daemon.sock") };
	try {
		const start = await runStub(launch, ["daemon", "start"], {
			env: { ...env, PI_REAL_BIN: relative(launch, fixtureCli) },
		});
		assert.equal(start.code, 0, start.stderr);
		const before = await runStub(dir, ["probe"], { env });
		assert.equal(before.code, 0, before.stderr);
		const pid = JSON.parse(before.stdout).pid;
		rmSync(launch, { recursive: true });
		for (let i = 0; i < 2; i++) {
			const after = await runStub(dir, ["probe"], { env });
			assert.equal(after.code, 0, after.stderr);
			assert.equal(JSON.parse(after.stdout).cwd, realpathSync(dir));
			assert.equal(JSON.parse(after.stdout).pid, pid);
		}
	} finally {
		await stopDaemon(dir);
	}
});

test("terminal cleanup allows settled timers but retires a worker with a late unref'ed timer", async () => {
	for (const mode of ["clean", "leak"]) {
		const dir = testDir(`terminal-cleanup-${mode}`);
		const env = { PI_DAEMON: "1", PI_DAEMON_MAX: "1" };
		try {
			const start = await runStub(dir, ["daemon", "start"], { env });
			assert.equal(start.code, 0, start.stderr);
			const probe = async () => {
				await waitForDaemon(dir);
				const result = await runStub(dir, ["terminal-cleanup", mode], { env });
				assert.equal(result.code, 0, result.stderr);
				assert.match(result.stdout, /^\d+\n$/);
				return result.stdout;
			};
			const first = await probe();
			if (mode === "clean") assert.equal(await probe(), first, "settled timers must not retire the worker");
			else assert.notEqual(await probe(), first, "a late timer must not reach the next client");
		} finally {
			await stopDaemon(dir);
		}
	}
});

test("file extensions reuse only a matching worker without leaked listeners or timers", async () => {
	const dir = testDir("extension-isolation");
	const project = join(dir, "other");
	mkdirSync(project);
	const entry = join(dir, "probe.ts");
	const marker = join(dir, "state");
	const helper = join(dir, "revision.ts");
	let revision = 1;
	writeFileSync(helper, `export const revision = ${revision};`);
	const env = {
		PI_DAEMON: "1",
		PI_REAL_BIN: join(pkgDir, "src/cli.ts"),
		PI_CODING_AGENT_DIR: join(dir, "agent"),
		PI_DAEMON_SOCK: join(dir, "daemon.sock"),
		HOME: dir,
		XDG_RUNTIME_DIR: join(dir, "runtime"),
		PI_OFFLINE: "1",
		NODE_OPTIONS: `--import=${pathToFileURL(join(pkgDir, "src/experimental/source-resolver.ts")).href}`,
	};
	writeFileSync(entry, `
		import { writeFileSync } from "node:fs";
		import { revision } from "./revision.js";
		const previous = process.listenerCount("pi-test-listener");
		if (process.env.PI_TEST_FOO === "dirty") process.on("pi-test-listener", () => {});
		if (process.env.PI_TEST_FOO === "timer") setInterval(() => {}, 60000);
		if (process.env.PI_TEST_FOO === "unref") setTimeout(() => process.stdout.write("late"), 60000).unref();
		clearTimeout(setTimeout(() => {}, 60000).unref());
		const snapshot = { cwd: process.cwd(), value: process.env.PI_TEST_FOO, pid: process.pid, previous, revision };
		export default () => writeFileSync(${JSON.stringify(marker)}, JSON.stringify(snapshot));
	`);
	try {
		const start = await runStub(dir, ["daemon", "start"], { env });
		assert.equal(start.code, 0, start.stderr);
		const probe = async (cwd: string, value: string, ...args: string[]): Promise<number> => {
			await waitForDaemon(dir);
			rmSync(marker, { force: true });
			const result = await runStub(cwd, ["--help", "-e", entry, ...args], { env: { ...env, PI_TEST_FOO: value } });
			assert.equal(result.code, 0, result.stderr);
			const state = JSON.parse(readFileSync(marker, "utf8"));
			assert.equal(state.cwd, realpathSync(cwd));
			assert.equal(state.value, value);
			assert.equal(state.previous, 0, "a process listener escaped its request");
			assert.equal(state.revision, revision, "worker reused an outdated dependency");
			return state.pid;
		};
		const first = await probe(dir, "one");
		assert.equal(await probe(dir, "one"), first, "a clean, matching worker should stay warm");
		revision++;
		writeFileSync(helper, `export const revision = ${revision};`);
		assert.equal(await probe(dir, "one"), first, "the current request should see the new revision");
		const refreshed = await probe(dir, "one");
		assert.notEqual(refreshed, first, "the previous ESM graph should retire after the request");
		assert.notEqual(await probe(dir, "two"), refreshed);
		assert.notEqual(await probe(dir, "clean"), await probe(project, "clean"));
		assert.notEqual(await probe(dir, "args"), await probe(dir, "args", "--no-session"));
		assert.notEqual(await probe(dir, "dirty"), await probe(dir, "dirty"));
		assert.notEqual(await probe(dir, "timer"), await probe(dir, "timer"));
		assert.notEqual(await probe(dir, "unref"), await probe(dir, "unref"));
	} finally {
		await stopDaemon(dir);
	}
});

test("daemon start reports a worker that fails before readiness", async () => {
	const dir = testDir("start-worker-fails");
	try {
		const result = await runStub(dir, ["daemon", "start"], { env: { PI_NODE: "/bin/false" }, timeoutMs: 3000 });
		assert.notEqual(result.code, 0, result.stdout);
		assert.equal((await runStub(dir, ["daemon", "status"])).code, 1);
	} finally {
		await stopDaemon(dir);
	}
});

test("a daemon that retires during start fails the starter fast instead of waiting out the spawn timeout", async () => {
	const dir = testDir("start-idle-handoff");
	const startedAt = Date.now();
	const started = await runStub(dir, ["daemon", "start"], {
		env: { PI_DAEMON_IDLE_MS: "1", PI_DAEMON_TIMEOUT_MS: "8000" },
		timeoutMs: 4000,
	});
	const elapsed = Date.now() - startedAt;
	assert.ok(
		elapsed < 3000,
		`startup retirement must not wait out the spawn timeout, took ${elapsed}ms\nstdout=${started.stdout}\nstderr=${started.stderr}`,
	);
	assert.doesNotMatch(started.stderr, /等待守护进程就绪超时/);
	if (started.code === 0) {
		assert.match(started.stdout, /已启动 pid=/);
		await stopDaemon(dir);
	}
});

test("daemon start, status, and stop work without PI_DAEMON=1", async () => {
	const dir = testDir("ctl");
	try {
		const started = await runStub(dir, ["daemon", "start"], { timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		assert.match(started.stdout, /已启动 pid=/);
		const status = await runStub(dir, ["daemon", "status"]);
		assert.equal(status.code, 0);
		assert.match(status.stdout, /运行中 pid=/);
		const again = await runStub(dir, ["daemon", "start"]);
		assert.equal(again.code, 0, again.stderr);
		assert.match(again.stdout, /已在运行/);
		const stopped = await runStub(dir, ["daemon", "stop"]);
		assert.equal(stopped.code, 0, stopped.stderr);
		assert.match(stopped.stdout, /已停止/);
		const missing = await runStub(dir, ["daemon", "status"]);
		assert.equal(missing.code, 1);
		assert.equal(missing.stdout, "未运行\n");
	} finally {
		await stopDaemon(dir);
	}
});


test("the supervisor is the C stub, not a Node process", async () => {
	const dir = testDir("c-supervisor");
	try {
		const started = await runStub(dir, ["daemon", "start"], { timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const supervisorPid = Number(started.stdout.match(/pid=(\d+)/)?.[1]);
		assert.ok(supervisorPid > 0);
		const exe = realpathSync(`/proc/${supervisorPid}/exe`);
		assert.equal(exe, realpathSync(stubPath), `supervisor exe should be the C stub, got ${exe}`);
		const cmdline = readFileSync(`/proc/${supervisorPid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
		assert.doesNotMatch(cmdline, /(^|\/)node( |$)/, `supervisor cmdline must not be Node: ${cmdline}`);
		const comm = readFileSync(`/proc/${supervisorPid}/comm`, "utf8").trim();
		assert.doesNotMatch(comm, /^node/, `supervisor comm must not be node: ${comm}`);
	} finally {
		await stopDaemon(dir);
	}
});

test("a dead socket is replaced on the next opted-in call", async () => {
	const dir = testDir("dead");
	try {
		const started = await runStub(dir, ["daemon", "start"], { timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const match = started.stdout.match(/pid=(\d+)/);
		assert.ok(match);
		const pid = Number(match[1]);
		process.kill(pid, "SIGKILL");
		await new Promise((resolve) => setTimeout(resolve, 100));
		const again = await runStub(dir, ["after-crash"], { env: { PI_DAEMON: "1" }, timeoutMs: 8000 });
		assert.equal(again.code, 0, again.stderr);
		const againPayload = JSON.parse(again.stdout.trim()) as { argv: string[]; pid: number };
		assert.deepEqual(againPayload.argv, ["after-crash"]);
		assert.notEqual(againPayload.pid, pid);

		const status = await waitForDaemon(dir, 8000);
		const daemonPid = Number(status.stdout.match(/pid=(\d+)/)?.[1]);
		assert.ok(daemonPid > 0);
		assert.notEqual(daemonPid, pid);
		assert.notEqual(daemonPid, againPayload.pid);
		const later = await runStub(dir, ["after-replace"], { env: { PI_DAEMON: "1" } });
		assert.equal(later.code, 0, later.stderr);
		const laterPayload = JSON.parse(later.stdout.trim()) as { argv: string[]; pid: number };
		assert.deepEqual(laterPayload.argv, ["after-replace"]);
		assert.notEqual(laterPayload.pid, daemonPid, "the replacement daemon serves runs in a worker");
		assert.notEqual(laterPayload.pid, againPayload.pid);
	} finally {
		await stopDaemon(dir);
	}
});

test("background spawn failure does not fail the exec'd command", async () => {
	const dir = testDir("spawn-fail");
	const marker = join(dir, "marker.txt");
	const notDir = join(dir, "not-a-dir");
	writeFileSync(notDir, "x");
	const started = Date.now();
	const result = await runStub(dir, ["hello"], {
		env: {
			PI_DAEMON: "1",
			PI_DAEMON_SOCK: join(notDir, "daemon.sock"),
			PI_TEST_MARKER: marker,
			PI_TEST_FOO: "still-ran",
			PI_DAEMON_TIMEOUT_MS: "2000",
		},
		timeoutMs: 6000,
	});
	const elapsed = Date.now() - started;
	assert.equal(result.code, 0, result.stderr);
	assert.equal(existsSync(marker), true);
	const payload = JSON.parse(result.stdout.trim()) as { argv: string[]; foo: string };
	assert.deepEqual(payload.argv, ["hello"]);
	assert.equal(payload.foo, "still-ran");
	assert.ok(elapsed < 5000, `should exec quickly after a failed background start, took ${elapsed}ms`);
	const status = await runStub(dir, ["daemon", "status"], {
		env: { PI_DAEMON_SOCK: join(notDir, "daemon.sock") },
	});
	assert.equal(status.code, 1, status.stdout + status.stderr);
	assert.equal(status.stdout, "未运行\n");
});

test("the daemon is used without opting in, and PI_DAEMON=0 opts out", async () => {
	const dir = testDir("default-on");
	try {
		const first = await runStub(dir, ["one"], { env: { PI_DAEMON: "" }, timeoutMs: 8000 });
		assert.equal(first.code, 0, first.stderr);
		const status = await waitForDaemon(dir);
		const daemonPid = Number(status.stdout.match(/pid=(\d+)/)?.[1]);
		const second = await runStub(dir, ["two"], { env: { PI_DAEMON: "" } });
		assert.equal(second.code, 0, second.stderr);
		const secondPid = JSON.parse(second.stdout.trim()).pid as number;
		assert.notEqual(secondPid, daemonPid, "default runs must use a worker, not the supervisor");
		const again = await runStub(dir, ["two-again"], { env: { PI_DAEMON: "" } });
		assert.equal(again.code, 0, again.stderr);
		assert.equal(JSON.parse(again.stdout.trim()).pid, secondPid, "default runs must reuse the warm worker");
		const optedOut = await runStub(dir, ["three"], { env: { PI_DAEMON: "0" } });
		assert.equal(optedOut.code, 0, optedOut.stderr);
		assert.notEqual(JSON.parse(optedOut.stdout.trim()).pid, secondPid, "PI_DAEMON=0 must exec the CLI");
	} finally {
		await stopDaemon(dir);
	}
});

test("an idle daemon exits on its own", async () => {
	const dir = testDir("idle-exit");
	try {
		const started = await runStub(dir, ["daemon", "start"], {
			env: { PI_DAEMON_IDLE_MS: "300" },
			timeoutMs: 15000,
		});
		assert.equal(started.code, 0, started.stderr);
		const deadline = Date.now() + 8000;
		let status: RunResult = { code: 0, stdout: "", stderr: "" };
		while (Date.now() < deadline) {
			status = await runStub(dir, ["daemon", "status"]);
			if (status.stdout === "未运行\n") break;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		assert.equal(status.stdout, "未运行\n", "an unused daemon must stop itself");
	} finally {
		await stopDaemon(dir);
	}
});

test("concurrent invocations are served by separate workers on one daemon", async () => {
	const dir = testDir("concurrent");
	const env = { PI_DAEMON: "1", PI_DAEMON_MAX: "3", PI_DAEMON_IDLE_MS: "0" };
	const two = async (): Promise<Array<{ pid: number }>> => {
		const runs = await Promise.all(
			["a", "b"].map((arg) =>
				runStub(dir, [arg], { env: { ...env, PI_TEST_SLEEP_MS: "400" }, timeoutMs: 15000 }),
			),
		);
		return runs.map((run) => {
			assert.equal(run.code, 0, run.stderr);
			assert.match(run.stdout, /done/);
			const pid = Number(run.stdout.match(/runner (\d+)/)?.[1]);
			assert.ok(pid > 0, `missing runner pid in ${run.stdout}`);
			return { pid };
		});
	};
	try {
		const started = await runStub(dir, ["daemon", "start"], { env, timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const supervisorPid = Number(started.stdout.match(/pid=(\d+)/)?.[1]);
		assert.ok(supervisorPid > 0);
		const first = await two();
		assert.notEqual(first[0].pid, first[1].pid, "concurrent requests must run in different workers");
		assert.notEqual(first[0].pid, supervisorPid);
		assert.notEqual(first[1].pid, supervisorPid);
		const second = await two();
		const firstPids = new Set(first.map((result) => result.pid));
		assert.ok(
			second.every((result) => firstPids.has(result.pid)),
			`later requests should reuse warm workers, got ${second.map((result) => result.pid).join(",")} after ${[...firstPids].join(",")}`,
		);
		// When both are idle, a serial call should not always land on slot zero.
		for (const [index, arg] of ["a", "b"].entries()) {
			const run = await runStub(dir, [arg], { env: { ...env, PI_TEST_SLEEP_MS: "400" } });
			assert.equal(run.code, 0, run.stderr);
			assert.equal(Number(run.stdout.match(/runner (\d+)/)?.[1]), second[index].pid);
		}
		const status = await runStub(dir, ["daemon", "status"], { env });
		assert.equal(status.code, 0, status.stderr);
		assert.match(status.stdout, new RegExp(`运行中 pid=${supervisorPid}`));
		assert.doesNotMatch(status.stdout, /共 \d+ 个实例/);
	} finally {
		await stopDaemon(dir, env);
	}
});

test("daemon refuses to change the mode of a directory it did not create", async () => {
	const dir = join(workRoot, "perm");
	mkdirSync(join(dir, "runtime"), { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o755);
	const started = await runStub(dir, ["daemon", "start"], { timeoutMs: 6000 });
	assert.notEqual(started.code, 0, "start must fail instead of tightening the directory");
	assert.match(`${started.stdout}${started.stderr}`, /0700/);
	assert.equal(statSync(dir).mode & 0o777, 0o755, "the directory mode must be untouched");
});

test("a client that connects and sends nothing does not stall the daemon", async () => {
	const dir = testDir("idle-clients");
	const sockets: Socket[] = [];
	try {
		await runStub(dir, ["one"], { env: { PI_DAEMON: "1" } });
		await waitForDaemon(dir);
		for (let i = 0; i < 4; i++) sockets.push(connect({ path: join(dir, "daemon.sock") }));
		await new Promise((resolve) => setTimeout(resolve, 100));
		const started = Date.now();
		const result = await runStub(dir, ["two"], { env: { PI_DAEMON: "1" }, timeoutMs: 15000 });
		assert.equal(result.code, 0, result.stderr);
		assert.ok(Date.now() - started < 650, "idle peers must not serialize their read timeouts");
	} finally {
		for (const socket of sockets) socket.destroy();
		await stopDaemon(dir);
	}
});

test("an incomplete client header expires without holding up a healthy request", async () => {
	const dir = testDir("partial-header");
	const start = await runStub(dir, ["daemon", "start"]);
	assert.equal(start.code, 0, start.stderr);
	const socket = connect({ path: join(dir, "daemon.sock") });
	try {
		const closed = new Promise<void>((resolve, reject) => {
			socket.once("close", () => resolve());
			socket.once("error", reject);
		});
		socket.write(Buffer.alloc(1));
		const status = await runStub(dir, ["daemon", "status"], { timeoutMs: 1500 });
		assert.equal(status.code, 0, status.stderr);
		const timeout = setTimeout(() => socket.destroy(new Error("incomplete frame did not expire")), 1500);
		try {
			await closed;
		} finally {
			clearTimeout(timeout);
		}
	} finally {
		socket.destroy();
		await stopDaemon(dir);
	}
});

test("a daemon running an outdated build lets the client exec the new CLI", async () => {
	const dir = testDir("stale-build");
	try {
		await runStub(dir, ["one"], { env: { PI_DAEMON: "1" } });
		await waitForDaemon(dir);
		const future = new Date(Date.now() + 5000);
		utimesSync(fixtureCli, future, future);
		await new Promise((resolve) => setTimeout(resolve, 600));
		const result = await runStub(dir, ["two"], { env: { PI_DAEMON: "1" }, timeoutMs: 8000 });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(JSON.parse(result.stdout.trim()).argv[0], "two");
		const status = await runStub(dir, ["daemon", "status"]);
		assert.match(status.stdout, /未运行/);
	} finally {
		await stopDaemon(dir);
	}
});

test("replacing the supervisor binary retires the daemon so the next call runs the new build", async () => {
	const dir = testDir("stale-binary");
	const binDir = join(dir, "bin");
	mkdirSync(binDir);
	const installed = join(binDir, "pi");
	copyFileSync(stubPath, installed);
	chmodSync(installed, 0o755);
	try {
		await runBinary(installed, dir, ["one"], { env: { PI_DAEMON: "1" } });
		await waitForDaemon(dir);
		// Install a new binary the way a rebuild does: a new file renamed over the old path.
		const staged = join(binDir, "pi.new");
		copyFileSync(stubPath, staged);
		chmodSync(staged, 0o755);
		renameSync(staged, installed);
		await new Promise((resolve) => setTimeout(resolve, 600));
		const result = await runBinary(installed, dir, ["two"], { env: { PI_DAEMON: "1" }, timeoutMs: 8000 });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(JSON.parse(result.stdout.trim()).argv[0], "two");
		const status = await runStub(dir, ["daemon", "status"]);
		assert.match(status.stdout, /未运行/, "the supervisor must retire once its binary is replaced");
	} finally {
		await stopDaemon(dir);
	}
});

test("a build file the daemon tracks by path disappearing retires the daemon", async () => {
	const dir = testDir("stale-removed-addon");
	const binDir = join(dir, "bin");
	mkdirSync(binDir);
	const installed = join(binDir, "pi");
	copyFileSync(stubPath, installed);
	chmodSync(installed, 0o755);
	const addon = join(binDir, "pi-daemon-sock.node");
	copyFileSync(join(pkgDir, "dist", "native", "pi-daemon-sock.node"), addon);
	writeFileSync(join(binDir, "pi-stub.conf"), `addon=${addon}\n`, { mode: 0o644 });
	try {
		await runBinary(installed, dir, ["one"], { env: { PI_DAEMON: "1" } });
		await waitForDaemon(dir);
		rmSync(addon);
		await new Promise((resolve) => setTimeout(resolve, 600));
		const result = await runBinary(installed, dir, ["two"], { env: { PI_DAEMON: "1" }, timeoutMs: 8000 });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(JSON.parse(result.stdout.trim()).argv[0], "two");
		const status = await runStub(dir, ["daemon", "status"]);
		assert.match(status.stdout, /未运行/, "a missing build file must count as a build change");
	} finally {
		await stopDaemon(dir);
	}
});

test("a caller's PI_DAEMON_ADDON does not reach the workers", async () => {
	const dir = testDir("caller-addon-env");
	const binDir = join(dir, "bin");
	mkdirSync(binDir);
	const installed = join(binDir, "pi");
	copyFileSync(stubPath, installed);
	chmodSync(installed, 0o755);
	const junk = join(dir, "junk.node");
	writeFileSync(junk, "not an addon\n");
	const env = { PI_DAEMON: "1", PI_DAEMON_ADDON: junk };
	try {
		await runBinary(installed, dir, ["one"], { env });
		await waitForDaemon(dir);
		const first = await runBinary(installed, dir, ["two"], { env });
		assert.equal(first.code, 0, first.stderr);
		const second = await runBinary(installed, dir, ["three"], { env });
		assert.equal(second.code, 0, second.stderr);
		assert.equal(
			JSON.parse(second.stdout.trim()).pid,
			JSON.parse(first.stdout.trim()).pid,
			"both runs must be served by the same warm worker",
		);
	} finally {
		await stopDaemon(dir);
	}
});

test("surplus workers expire after the grace window so only one stays warm", async () => {
	const dir = testDir("shrink-surplus");
	try {
		const surplus = { PI_DAEMON: "1", PI_DAEMON_SURPLUS_MS: "300" };
		await runStub(dir, ["warm"], { env: surplus });
		await waitForDaemon(dir);
		const burst = await Promise.all(
			[0, 1, 2].map(() =>
				runStub(dir, ["sleep"], {
					env: { ...surplus, PI_TEST_SLEEP_MS: "250" },
					timeoutMs: 30000,
				}),
			),
		);
		for (const result of burst) assert.equal(result.code, 0, result.stderr);
		const status = await runStub(dir, ["daemon", "status"]);
		const pid = Number(/pid=(\d+)/.exec(status.stdout)?.[1] ?? 0);
		assert.ok(pid > 0, status.stdout);
		const warm = () =>
			readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
				.trim()
				.split(/\s+/)
				.filter(Boolean).length;
		assert.ok(warm() > 1, `expected several warm workers, got ${warm()}`);
		await new Promise((resolve) => setTimeout(resolve, 2000));
		assert.equal(warm(), 1, "surplus workers must expire and leave one warm");
	} finally {
		await stopDaemon(dir);
	}
});

test("a build change retires the listener while the in-flight run keeps going", async () => {
	const dir = testDir("stale-build-busy");
	try {
		await runStub(dir, ["one"], { env: { PI_DAEMON: "1" } });
		await waitForDaemon(dir);
		const inFlight = runStub(dir, ["sleep"], {
			env: { PI_DAEMON: "1", PI_TEST_SLEEP_MS: "5000" },
			timeoutMs: 30000,
		});
		await new Promise((resolve) => setTimeout(resolve, 1000));
		const future = new Date(Date.now() + 5000);
		utimesSync(fixtureCli, future, future);
		await new Promise((resolve) => setTimeout(resolve, 600));
		const rejected = await runStub(dir, ["two"], { env: { PI_DAEMON: "1" }, timeoutMs: 15000 });
		assert.equal(rejected.code, 0, rejected.stderr);
		assert.equal(JSON.parse(rejected.stdout.trim()).argv[0], "two", "the caller must run locally");
		assert.equal(
			existsSync(join(dir, "daemon.sock")),
			false,
			"the retired supervisor must stop listening instead of answering every call with busy",
		);
		const started = await runStub(dir, ["daemon", "start"], { timeoutMs: 20000 });
		assert.equal(started.code, 0, started.stderr);
		const done = await inFlight;
		assert.equal(done.code, 0, done.stderr);
		assert.match(done.stdout, /done/, "the in-flight run must not be cut off");
	} finally {
		await stopDaemon(dir);
	}
});
test("a live socket with open permissions is rejected", async () => {
	const dir = testDir("perms");
	const sock = join(dir, "daemon.sock");
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.listen(sock, () => resolve());
		server.on("error", reject);
	});
	chmodSync(sock, 0o666);
	try {
		const result = await runStub(dir, ["hello"], { env: { PI_DAEMON: "1" }, timeoutMs: 8000 });
		assert.notEqual(result.code, 0);
		assert.match(result.stderr, /权限|属主|accessible by group or other|无法连接|无法启动|无法/);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("stub forwards stdin through the daemon", async () => {
	const dir = testDir("stdin");
	try {
		const started = await runStub(dir, ["daemon", "start"], { timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const result = await runStub(dir, ["echo"], {
			env: { PI_DAEMON: "1", PI_TEST_ECHO_STDIN: "1" },
			input: "hello-stdin\n",
			timeoutMs: 15000,
		});
		assert.equal(result.code, 0, result.stderr);
		assert.equal(result.stdout, "hello-stdin\n");
	} finally {
		await stopDaemon(dir);
	}
});

test("a large but under-cap environment survives the run payload codec", async () => {
	const { stdout, stderr } = await execFileAsync(frameTestPath, [], { timeout: 15000 });
});

test("a relative PI_DAEMON_SOCK does not change cwd mode", async () => {
	const dir = testDir("rel-sock");
	const before = statSync(dir).mode;
	const result = await runStub(dir, ["hello"], {
		env: { PI_DAEMON: "1", PI_DAEMON_SOCK: "daemon.sock" },
		timeoutMs: 8000,
	});
	assert.notEqual(result.code, 0);
	assert.match(result.stderr, /PI_DAEMON_SOCK|绝对路径|无法解析|无法连接|无法启动/);
	assert.equal(statSync(dir).mode, before);
	assert.equal(existsSync(join(dir, "daemon.sock")), false);
});

test("nested pi with PI_DAEMON=1 in the client env returns and does not deadlock", async () => {
	const dir = testDir("nested");
	try {
		const started = await runStub(dir, ["daemon", "start"], { timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const result = await runStub(dir, ["nested-parent"], {
			env: { PI_DAEMON: "1", PI_TEST_SPAWN_NESTED: stubPath },
			timeoutMs: 15000,
		});
		assert.equal(result.code, 0, result.stderr);
		const payload = JSON.parse(result.stdout.trim()) as {
			piDaemon: string | null;
			pid: number;
			nestedCode: number | null;
			nestedStdout: string;
			nestedStderr: string;
			nestedError: string | null;
			nestedSignal: string | null;
		};
		assert.equal(payload.piDaemon, "1");
		assert.equal(payload.nestedError, null);
		assert.equal(payload.nestedSignal, null);
		assert.equal(payload.nestedCode, 0, payload.nestedStderr);
		const nested = JSON.parse(payload.nestedStdout.trim()) as { argv: string[]; pid: number };
		assert.deepEqual(nested.argv, ["nested-child"]);
		assert.notEqual(nested.pid, payload.pid);
		const status = await runStub(dir, ["daemon", "status"]);
		assert.equal(status.code, 0, status.stderr);
		assert.match(status.stdout, /运行中 pid=/);
	} finally {
		await stopDaemon(dir);
	}
});

test("Ctrl+C interrupts the in-flight daemon run and leaves the daemon running", async () => {
	const dir = testDir("sigint");
	try {
		const started = await runStub(dir, ["daemon", "start"], { timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const match = started.stdout.match(/pid=(\d+)/);
		assert.ok(match);
		const daemonPid = Number(match[1]);

		const result = await new Promise<RunResult>((resolve, reject) => {
			const child = spawn(stubPath, ["wait-sig"], {
				env: { ...isolateEnv(dir), PI_DAEMON: "1", PI_TEST_WAIT_SIGNAL: "1" },
				cwd: dir,
				stdio: ["pipe", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
				if (stdout.includes("ready\n") || stdout.trim() === "ready") {
					child.kill("SIGINT");
				}
			});
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.stdin.end();
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error(`timed out waiting for SIGINT\nstdout=${stdout}\nstderr=${stderr}`));
			}, 12000);
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				resolve({ code: code ?? 1, stdout, stderr });
			});
		});
		assert.equal(result.code, 130, result.stderr);
		const status = await runStub(dir, ["daemon", "status"]);
		assert.equal(status.code, 0, status.stderr);
		assert.match(status.stdout, new RegExp(`运行中 pid=${daemonPid}`));
		const again = await runStub(dir, ["after-int"], { env: { PI_DAEMON: "1" } });
		assert.equal(again.code, 0, again.stderr);
		const payload = JSON.parse(again.stdout.trim()) as { argv: string[]; pid: number };
		assert.deepEqual(payload.argv, ["after-int"]);
		assert.notEqual(payload.pid, daemonPid, "the follow-up call must run in a worker");
	} finally {
		await stopDaemon(dir);
	}
});

test("a second Ctrl+C detaches the client and leaves the daemon running", async () => {
	const dir = testDir("sigint-again");
	try {
		const started = await runStub(dir, ["daemon", "start"], { timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const match = started.stdout.match(/pid=(\d+)/);
		assert.ok(match);
		const daemonPid = Number(match[1]);

		let stillRunningAfterFirst = false;
		const result = await new Promise<RunResult>((resolve, reject) => {
			const child = spawn(stubPath, ["wait-second-int"], {
				env: { ...isolateEnv(dir), PI_DAEMON: "1", PI_TEST_IGNORE_FIRST_SIGINT: "1" },
				cwd: dir,
				stdio: ["pipe", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			let sentFirst = false;
			let timer: ReturnType<typeof setTimeout>;
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
				if (!sentFirst && (stdout.includes("ready\n") || stdout.trim() === "ready")) {
					sentFirst = true;
					child.kill("SIGINT");
					setTimeout(() => {
						stillRunningAfterFirst = child.exitCode === null;
						child.kill("SIGINT");
					}, 300);
				}
			});
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.stdin.end();
			timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error(`timed out waiting for second SIGINT\nstdout=${stdout}\nstderr=${stderr}`));
			}, 12000);
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				resolve({ code: code ?? 1, stdout, stderr });
			});
		});
		assert.equal(stillRunningAfterFirst, true, "first SIGINT should not detach the client");
		assert.equal(result.code, 130, result.stderr);
		const status = await runStub(dir, ["daemon", "status"]);
		assert.equal(status.code, 0, status.stderr);
		assert.match(status.stdout, new RegExp(`运行中 pid=${daemonPid}`));
		const again = await runStub(dir, ["after-int"], { env: { PI_DAEMON: "1" } });
		assert.equal(again.code, 0, again.stderr);
		const payload = JSON.parse(again.stdout.trim()) as { argv: string[]; pid: number };
		assert.deepEqual(payload.argv, ["after-int"]);
		assert.notEqual(payload.pid, daemonPid, "the follow-up call must run in a worker");
	} finally {
		await stopDaemon(dir);
	}
});

test("SIGTERM during a run stops the daemon after the request finishes", async () => {
	const dir = testDir("pending-stop");
	try {
		const started = await runStub(dir, ["daemon", "start"], { timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const match = started.stdout.match(/pid=(\d+)/);
		assert.ok(match);
		const daemonPid = Number(match[1]);

		const result = await new Promise<RunResult>((resolve, reject) => {
			const child = spawn(stubPath, ["sleep-run"], {
				env: { ...isolateEnv(dir), PI_DAEMON: "1", PI_TEST_SLEEP_MS: "1500" },
				cwd: dir,
				stdio: ["pipe", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			let sentTerm = false;
			let timer: ReturnType<typeof setTimeout>;
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
				if (!sentTerm && (stdout.includes("ready\n") || stdout.trim() === "ready")) {
					sentTerm = true;
					try {
						process.kill(daemonPid, "SIGTERM");
					} catch (error) {
						clearTimeout(timer);
						reject(error);
					}
				}
			});
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.stdin.end();
			timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error(`timed out waiting for sleep-run after SIGTERM\nstdout=${stdout}\nstderr=${stderr}`));
			}, 12000);
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				resolve({ code: code ?? 1, stdout, stderr });
			});
		});
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /ready/);
		assert.match(result.stdout, /done/);
		for (let i = 0; i < 25; i++) {
			try {
				process.kill(daemonPid, 0);
				await new Promise((resolve) => setTimeout(resolve, 100));
			} catch {
				break;
			}
		}
		const status = await runStub(dir, ["daemon", "status"]);
		assert.equal(status.code, 1, status.stdout + status.stderr);
		assert.equal(status.stdout, "未运行\n", `code=${status.code} stderr=${status.stderr}`);
	} finally {
		await stopDaemon(dir);
	}
});

test("stub forwards --version when cwd is deleted", async () => {
	const dir = testDir("deleted-cwd");
	const marker = join(dir, "marker.txt");
	const gone = join(dir, "gone");
	mkdirSync(gone);
	const script = [
		`cd ${JSON.stringify(gone)}`,
		`rmdir ${JSON.stringify(gone)}`,
		`exec ${JSON.stringify(stubPath)} --version`,
	].join(" && ");
	const result = await new Promise<RunResult>((resolve, reject) => {
		const child = spawn("bash", ["-lc", script], {
			env: { ...isolateEnv(dir), PI_TEST_MARKER: marker },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.stdin.end();
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`timed out\nstdout=${stdout}\nstderr=${stderr}`));
		}, 8000);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? 1, stdout, stderr });
		});
	});
	assert.equal(result.code, 0, result.stderr);
	assert.equal(existsSync(marker), true);
	assert.notEqual(result.stdout, `${pkgVersion}\n`);
	const payload = JSON.parse(result.stdout.trim()) as { argv: string[] };
	assert.deepEqual(payload.argv, ["--version"]);
});

test("a command sent while the worker pool is full execs locally instead of waiting", async () => {
	const dir = testDir("busy-fallback");
	const env = { PI_DAEMON: "1", PI_DAEMON_MAX: "1" };
	try {
		const started = await runStub(dir, ["daemon", "start"], { env, timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const daemonPid = Number(started.stdout.match(/pid=(\d+)/)?.[1]);
		assert.ok(daemonPid > 0);

		const slow = runStub(dir, ["slow"], {
			env: { ...env, PI_TEST_SLEEP_MS: "3000" },
			timeoutMs: 15000,
		});
		await new Promise((resolve) => setTimeout(resolve, 700));

		const busyStart = Date.now();
		const fast = await runStub(dir, ["fast"], { env, timeoutMs: 8000 });
		const fastElapsed = Date.now() - busyStart;
		assert.equal(fast.code, 0, fast.stderr);
		assert.ok(fastElapsed < 2000, `the second command waited ${fastElapsed}ms for the daemon`);
		const payload = JSON.parse(fast.stdout.trim()) as { argv: string[]; pid: number };
		assert.deepEqual(payload.argv, ["fast"]);
		assert.notEqual(payload.pid, daemonPid, "overflow must not have run in the supervisor");

		const finished = await slow;
		assert.equal(finished.code, 0, finished.stderr);
		assert.match(finished.stdout, /done/);
		const slowPid = Number(finished.stdout.match(/runner (\d+)/)?.[1]);
		assert.ok(slowPid > 0);
		assert.notEqual(payload.pid, slowPid, "a full pool must not have served the overflow request");

		const status = await runStub(dir, ["daemon", "status"], { env });
		assert.equal(status.code, 0, status.stderr);
		assert.match(status.stdout, new RegExp(`运行中 pid=${daemonPid}`));
	} finally {
		await stopDaemon(dir, env);
	}
});

test("daemon stop during a run returns at once and stops after the request", async () => {
	const dir = testDir("stop-deferred");
	try {
		const started = await runStub(dir, ["daemon", "start"], { timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		assert.ok(Number(started.stdout.match(/pid=(\d+)/)?.[1]) > 0);

		const slow = runStub(dir, ["slow-stop"], {
			env: { PI_DAEMON: "1", PI_TEST_SLEEP_MS: "3000" },
			timeoutMs: 15000,
		});
		await new Promise((resolve) => setTimeout(resolve, 700));

		const stopStart = Date.now();
		const stopped = await runStub(dir, ["daemon", "stop"], { timeoutMs: 8000 });
		const stopElapsed = Date.now() - stopStart;
		assert.equal(stopped.code, 0, stopped.stderr);
		assert.ok(stopElapsed < 2000, `daemon stop waited ${stopElapsed}ms for the in-flight request`);
		assert.match(stopped.stdout, /已请求停止/);

		const finished = await slow;
		assert.equal(finished.code, 0, finished.stderr);
		assert.match(finished.stdout, /done/);

		const deadline = Date.now() + 8000;
		let status: RunResult = { code: 0, stdout: "", stderr: "" };
		while (Date.now() < deadline) {
			status = await runStub(dir, ["daemon", "status"]);
			if (status.code === 1) break;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.equal(status.code, 1, status.stdout + status.stderr);
		assert.equal(status.stdout, "未运行\n");
	} finally {
		await stopDaemon(dir);
	}
});

test("PING and status do not extend the idle lifetime", async () => {
	const dir = testDir("idle-ping");
	try {
		const started = await runStub(dir, ["daemon", "start"], {
			env: { PI_DAEMON_IDLE_MS: "800" },
			timeoutMs: 15000,
		});
		assert.equal(started.code, 0, started.stderr);
		const deadline = Date.now() + 4000;
		let status: RunResult = { code: 0, stdout: "", stderr: "" };
		while (Date.now() < deadline) {
			status = await runStub(dir, ["daemon", "status"]);
			if (status.stdout === "未运行\n") break;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		assert.equal(status.stdout, "未运行\n", "status probes must not keep an idle daemon alive");
		assert.ok(Date.now() < deadline, "daemon should have exited shortly after the idle window");
	} finally {
		await stopDaemon(dir);
	}
});

test("a run during the idle grace period keeps the daemon alive", async () => {
	const dir = testDir("idle-rearm");
	try {
		const started = await runStub(dir, ["daemon", "start"], {
			env: { PI_DAEMON_IDLE_MS: "800" },
			timeoutMs: 15000,
		});
		assert.equal(started.code, 0, started.stderr);
		const daemonPid = Number(started.stdout.match(/pid=(\d+)/)?.[1]);
		assert.ok(daemonPid > 0);
		await new Promise((resolve) => setTimeout(resolve, 500));
		const mid = await runStub(dir, ["keep-alive"], { env: { PI_DAEMON: "1" }, timeoutMs: 8000 });
		assert.equal(mid.code, 0, mid.stderr);
		await new Promise((resolve) => setTimeout(resolve, 500));
		const status = await runStub(dir, ["daemon", "status"]);
		assert.equal(status.code, 0, status.stderr);
		assert.match(status.stdout, new RegExp(`运行中 pid=${daemonPid}`));
	} finally {
		await stopDaemon(dir);
	}
});

test("a worker process.exit does not kill the supervisor or a sibling worker", async () => {
	const dir = testDir("worker-exit");
	const env = { PI_DAEMON: "1", PI_DAEMON_MAX: "2", PI_DAEMON_IDLE_MS: "0" };
	try {
		const started = await runStub(dir, ["daemon", "start"], { env, timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const daemonPid = Number(started.stdout.match(/pid=(\d+)/)?.[1]);
		assert.ok(daemonPid > 0);

		const sibling = runStub(dir, ["sibling"], {
			env: { ...env, PI_TEST_SLEEP_MS: "800" },
			timeoutMs: 15000,
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		const finished = await runStub(dir, ["exiting"], {
			env: { ...env, PI_TEST_EXIT: "7" },
			timeoutMs: 8000,
		});
		assert.equal(finished.code, 7, finished.stderr);
		const siblingResult = await sibling;
		assert.equal(siblingResult.code, 0, siblingResult.stderr);
		assert.match(siblingResult.stdout, /done/);

		const status = await runStub(dir, ["daemon", "status"], { env });
		assert.equal(status.code, 0, status.stderr);
		assert.match(status.stdout, new RegExp(`运行中 pid=${daemonPid}`));
		const after = await runStub(dir, ["after"], { env, timeoutMs: 8000 });
		assert.equal(after.code, 0, after.stderr);
	} finally {
		await stopDaemon(dir, env);
	}
});

test("a fatal worker error does not kill the supervisor or a sibling worker", async () => {
	const dir = testDir("worker-fatal");
	const env = { PI_DAEMON: "1", PI_DAEMON_MAX: "2", PI_DAEMON_IDLE_MS: "0" };
	try {
		const started = await runStub(dir, ["daemon", "start"], { env, timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const daemonPid = Number(started.stdout.match(/pid=(\d+)/)?.[1]);
		assert.ok(daemonPid > 0);

		const sibling = runStub(dir, ["sibling"], {
			env: { ...env, PI_TEST_SLEEP_MS: "1500" },
			timeoutMs: 15000,
		});
		await new Promise((resolve) => setTimeout(resolve, 300));
		const finished = await runStub(dir, ["fatal"], { env: { ...env, PI_TEST_FATAL: "1" }, timeoutMs: 15000 });
		assert.notEqual(finished.code, 0);
		const siblingResult = await sibling;
		assert.equal(siblingResult.code, 0, siblingResult.stderr);
		assert.match(siblingResult.stdout, /done/);

		const status = await runStub(dir, ["daemon", "status"], { env });
		assert.equal(status.code, 0, status.stderr);
		assert.match(status.stdout, new RegExp(`运行中 pid=${daemonPid}`));
		const after = await runStub(dir, ["after-fatal"], { env, timeoutMs: 8000 });
		assert.equal(after.code, 0, after.stderr);
	} finally {
		await stopDaemon(dir, env);
	}
});

test("an interrupt cancels only the targeted run", async () => {
	const dir = testDir("signal-target");
	const env = { PI_DAEMON: "1", PI_DAEMON_MAX: "2", PI_DAEMON_IDLE_MS: "0" };
	try {
		const started = await runStub(dir, ["daemon", "start"], { env, timeoutMs: 15000 });
		assert.equal(started.code, 0, started.stderr);
		const daemonPid = Number(started.stdout.match(/pid=(\d+)/)?.[1]);
		assert.ok(daemonPid > 0);

		const slow = runStub(dir, ["slow-keep"], {
			env: { ...env, PI_TEST_SLEEP_MS: "2500" },
			timeoutMs: 15000,
		});
		const interrupted = await new Promise<RunResult>((resolve, reject) => {
			const child = spawn(stubPath, ["wait-sig"], {
				env: { ...isolateEnv(dir), ...env, PI_TEST_WAIT_SIGNAL: "1" },
				cwd: dir,
				stdio: ["pipe", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			let sent = false;
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
				if (!sent && stdout.includes("ready\n")) {
					sent = true;
					child.kill("SIGINT");
				}
			});
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.stdin.end();
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error(`timed out interrupting one of two runs\nstdout=${stdout}\nstderr=${stderr}`));
			}, 10000);
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				resolve({ code: code ?? 1, stdout, stderr });
			});
		});
		assert.equal(interrupted.code, 130, interrupted.stderr);
		const finished = await slow;
		assert.equal(finished.code, 0, finished.stderr);
		assert.match(finished.stdout, /done/);
		const status = await runStub(dir, ["daemon", "status"], { env });
		assert.equal(status.code, 0, status.stderr);
		assert.match(status.stdout, new RegExp(`运行中 pid=${daemonPid}`));
	} finally {
		await stopDaemon(dir, env);
	}
});

/** Copy the path-less stub beside a sidecar so /proc/self/exe lookup finds it. */
function installConfStub(dir: string, config: string): string {
	const binary = join(dir, "pi-stub");
	copyFileSync(confStubPath, binary);
	chmodSync(binary, 0o755);
	writeFileSync(join(dir, "pi-stub.conf"), config, { mode: 0o644 });
	return binary;
}

test("the sidecar config supplies node and the JS entry when the env overrides are empty", async () => {
	const dir = testDir("conf-ok");
	const binary = installConfStub(dir, `# install-time paths\nnode=${nodeStrip}\nreal_bin=${fixtureCli}\n`);
	const result = await runBinary(binary, dir, ["--help"], { env: { PI_NODE: "", PI_REAL_BIN: "" } });
	assert.equal(result.code, 0, result.stderr);
	assert.match(result.stdout, /"argv":\["--help"\]/);
});

test("an unusable sidecar value falls through to a node found on PATH", async () => {
	const dir = testDir("conf-path");
	const binary = installConfStub(dir, `node=${join(dir, "missing-node")}\nreal_bin=${fixtureCli}\n`);
	const shimDir = join(dir, "path");
	mkdirSync(shimDir, { recursive: true });
	const shim = join(shimDir, "node");
	writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
	const result = await runBinary(binary, dir, ["--help"], {
		env: { PI_NODE: "", PI_REAL_BIN: "", PATH: `${shimDir}:/usr/bin:/bin` },
	});
	assert.equal(result.code, 0, result.stderr);
	assert.match(result.stdout, /"argv":\["--help"\]/);
});

test("a missing node runtime reports every candidate it tried", async () => {
	const dir = testDir("conf-missing");
	const binary = installConfStub(dir, `node=${join(dir, "missing-node")}\nreal_bin=${fixtureCli}\n`);
	const emptyPath = join(dir, "empty-path");
	mkdirSync(emptyPath, { recursive: true });
	const result = await runBinary(binary, dir, ["--help"], {
		env: { PI_NODE: "", PI_REAL_BIN: "", PATH: emptyPath },
	});
	assert.equal(result.code, 127);
	assert.match(result.stderr, /找不到 Node 运行时/);
	assert.match(result.stderr, /missing-node/);
	assert.match(result.stderr, /PATH 中的 node/);
	assert.match(result.stderr, /PI_NODE/);
	assert.match(result.stderr, /install-global\.sh/);
});
