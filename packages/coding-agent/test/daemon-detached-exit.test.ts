import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { runWithCapturedExit } from "../src/cli/daemon-server.ts";
import { getUserInput, releaseUserInput } from "../src/modes/interactive/mode/interactive-render.ts";

const daemonModule = pathToFileURL(new URL("../src/cli/daemon-server.ts", import.meta.url).pathname).href;
const renderModule = pathToFileURL(new URL("../src/modes/interactive/mode/interactive-render.ts", import.meta.url).pathname).href;

function runChild(script: string): { status: number | null; stdout: string; stderr: string } {
	const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
		encoding: "utf8",
		timeout: 20_000,
	});
	return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

/**
 * The daemon turns process.exit into a throw so a request can be answered with
 * its exit code. Ctrl+D, /quit and timers call it from callbacks the run never
 * awaits.
 */
test("a detached process.exit does not kill the daemon", () => {
	const script = `
import { installDetachedExitGuard, runWithCapturedExit } from ${JSON.stringify(daemonModule)};
installDetachedExitGuard();
const code = await runWithCapturedExit(async () => {
	setTimeout(() => process.exit(0), 0);
	await new Promise((resolve) => setTimeout(resolve, 20));
	console.log("survived");
});
console.log("code", code);
`;
	const child = runChild(script);

	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stdout, /survived/);
	assert.match(child.stdout, /code 0/);
});

test("a detached exit reports its code to the daemon", () => {
	const script = `
import { installDetachedExitGuard, runWithCapturedExit } from ${JSON.stringify(daemonModule)};
installDetachedExitGuard();
const code = await runWithCapturedExit(async () => {
	setTimeout(() => process.exit(129), 0);
	await new Promise((resolve) => setTimeout(resolve, 20));
});
console.log("code", code);
`;
	const child = runChild(script);

	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stdout, /code 129/);
});

test("a later process.exit after the request is answered does not kill the daemon", () => {
	const script = `
import { installDetachedExitGuard, runWithCapturedExit } from ${JSON.stringify(daemonModule)};
installDetachedExitGuard();
const code = await runWithCapturedExit(async () => {});
setTimeout(() => process.exit(7), 0);
await new Promise((resolve) => setTimeout(resolve, 20));
console.log("alive", code);
`;
	const child = runChild(script);

	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stdout, /alive 0/);
});

test("the next request does not start until the previous run has settled", () => {
	const script = `
import { installDetachedExitGuard, runWithCapturedExit } from ${JSON.stringify(daemonModule)};
installDetachedExitGuard();
let concurrent = 0;
let overlap = false;
const run = async (ms) => {
	concurrent += 1;
	if (concurrent > 1) overlap = true;
	setTimeout(() => process.exit(0), 0);
	await new Promise((resolve) => setTimeout(resolve, ms));
	concurrent -= 1;
};
await runWithCapturedExit(() => run(40));
await runWithCapturedExit(() => run(10));
console.log(overlap ? "overlap" : "serial");
`;
	const child = runChild(script);

	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stdout, /serial/);
});

test("RPC returns to the daemon after EOF, extension shutdown or a signal without leaking handlers", () => {
	const rpc = new URL("../src/modes/rpc/rpc-mode.ts", import.meta.url).href;
	const guard = new URL("../src/utils/storage/output-guard.ts", import.meta.url).href;
	const child = runChild(`
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { installDetachedExitGuard, runWithCapturedExit } from ${JSON.stringify(daemonModule)};
import { runRpcMode } from ${JSON.stringify(rpc)};
import { flushCliStdio } from ${JSON.stringify(guard)};
installDetachedExitGuard();
const signals = () => ["SIGTERM", "SIGHUP", "SIGINT"].map((name) => process.listeners(name));
const before = signals();
for (const [action, expected] of Object.entries({ eof: 0, shutdown: 0, SIGHUP: 129, SIGINT: 130, SIGTERM: 143 })) {
	const input = new PassThrough();
	Object.defineProperty(process, "stdin", { configurable: true, value: input });
	let disposed = 0;
	const code = await runWithCapturedExit(() => runRpcMode({
		session: {
			isIdle: true, messages: [], subscribe() {}, agent: { subscribe() {} },
			bindExtensions({ shutdownHandler }) {
				if (action === "eof") input.end(JSON.stringify({ type: "get_messages", id: action }));
				else if (action === "shutdown") shutdownHandler();
				else setImmediate(() => process.emit(action));
			},
		},
		setRebindSession() {},
		async dispose() {
			if (action === "eof") process.emit("SIGTERM");
			await new Promise((resolve) => setImmediate(resolve));
			disposed++;
		},
	}));
	await flushCliStdio();
	assert.equal(code, expected);
	assert.equal(disposed, 1);
	assert.deepEqual(signals(), before);
	assert.equal(input.listenerCount("end"), 0);
	assert.equal(input.listenerCount("data"), 0);
}
`);
	assert.equal(child.status, 0, child.stderr);
	assert.deepEqual(JSON.parse(child.stdout), {
		id: "eof", type: "response", command: "get_messages", success: true, data: { messages: [] },
	});
});

test("run() does not hang past shutdown", () => {
	const script = `
import { getUserInput, releaseUserInput } from ${JSON.stringify(renderModule)};
const host = { pendingUserInputs: [], onInputCallback: undefined, isShuttingDown: false };
const loop = (async () => {
	while (!host.isShuttingDown) {
		await getUserInput(host);
		if (host.isShuttingDown) break;
	}
})();
await new Promise((resolve) => setTimeout(resolve, 5));
host.isShuttingDown = true;
releaseUserInput(host);
const result = await Promise.race([
	loop.then(() => "ended"),
	new Promise((resolve) => setTimeout(() => resolve("hung"), 1000)),
]);
console.log(result);
`;
	const child = runChild(script);

	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stdout, /ended/);
});

test("a non-RequestExit uncaught exception is still fatal", () => {
	const script = `
import { installDetachedExitGuard } from ${JSON.stringify(daemonModule)};
installDetachedExitGuard();
setTimeout(() => {
	throw new Error("fatal-boom");
}, 0);
await new Promise((resolve) => setTimeout(resolve, 200));
console.log("should-not-reach");
`;
	const child = runChild(script);

	assert.notEqual(child.status, 0, child.stdout + child.stderr);
	assert.match(`${child.stderr}\n${child.stdout}`, /fatal-boom/);
	assert.doesNotMatch(child.stdout, /should-not-reach/);
});

test("a failing run still rejects instead of swallowing the error", async () => {
	await assert.rejects(
		runWithCapturedExit(async () => {
			throw new Error("boom");
		}),
		/boom/,
	);
});

test("getUserInput unblocks when releaseUserInput is called", async () => {
	const host = { pendingUserInputs: [] as string[], onInputCallback: undefined as ((text: string) => void) | undefined };
	const pending = getUserInput(host);
	releaseUserInput(host);
	assert.equal(await pending, "");
});
