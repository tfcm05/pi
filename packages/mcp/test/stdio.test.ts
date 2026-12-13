import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { StdioTransport } from "../src/transports/stdio.ts";

test("stdio close lets a server finish its last reply after stdin EOF", async () => {
	const transport = new StdioTransport({
		command: process.execPath,
		args: ["-e", `process.stdin.resume(); process.stdin.on("end", () => {
			console.log(JSON.stringify({ jsonrpc: "2.0", method: "notifications/finished" }));
		});`],
	});
	const seen: unknown[] = [];
	transport.onMessage((message) => seen.push(message));
	await transport.start();
	await transport.close();
	assert.deepEqual(seen, [{ jsonrpc: "2.0", method: "notifications/finished" }]);
});

const posix = { skip: process.platform === "win32", timeout: 10_000 };

test("stdio close completes while an independent helper holds the pipes", posix, async () => {
	const transport = new StdioTransport({
		command: process.execPath,
		args: ["-e", `const child = require("node:child_process").spawn(process.execPath, [
			"-e", "setTimeout(() => {}, 1600)"
		], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
		child.unref();
		console.log(JSON.stringify({ jsonrpc: "2.0", method: "notifications/ready" }));`],
		closeTimeoutMs: 30,
	});
	let closed = 0;
	transport.onClose(() => closed++);
	const ready = new Promise<void>((resolve) => transport.onMessage(() => resolve()));
	await transport.start();
	await ready;
	const result = await Promise.race([
		transport.close().then(() => "closed"),
		delay(1_000, "waiting", { ref: false }),
	]);
	assert.equal(result, "closed");
	assert.equal(closed, 1);
});

test("a server ending on its own shuts down helpers in its process group", posix, async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-mcp-stdio-"));
	const marker = join(dir, "finished");
	const helper = `const fs = require("node:fs");
		const finish = (reason) => { fs.writeFileSync(process.argv[1], reason); process.exit(0); };
		process.on("SIGTERM", () => finish("shutdown"));
		setTimeout(() => finish("deadline"), 1500);
		process.send("ready");`;
	const launcher = `const child = require("node:child_process").fork("-e", [
		process.argv[1], process.argv[2]
	], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
	child.once("message", () => process.exit(0));`;
	const transport = new StdioTransport({ command: process.execPath, args: ["-e", launcher, helper, marker] });
	try {
		const closed = new Promise<void>((resolve) => transport.onClose(resolve));
		await transport.start();
		await closed;
		let result: string | undefined;
		for (let i = 0; i < 100 && !result; i++) {
			result = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
				return undefined;
			});
			if (!result) await delay(25);
		}
		assert.equal(result, "shutdown");
	} finally {
		await transport.close();
		await rm(dir, { recursive: true, force: true });
	}
});
