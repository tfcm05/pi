import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("RPC binds extensions once per replacement and keeps the chosen transcript", { timeout: 30_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-rpc-replacement-"));
	const trace = join(dir, "bindings");
	const fixture = join(dir, "input.jsonl");
	const original = "00000000-0000-7000-8000-000000000001";
	const timestamp = "2026-01-01T00:00:00.000Z";
	writeFileSync(fixture, [
		{ type: "session", version: 3, id: original, timestamp, cwd: dir },
		{ type: "message", id: "a0000001", parentId: null, timestamp, message: { role: "user", content: "keep", timestamp: 1 } },
		{ type: "message", id: "a0000002", parentId: "a0000001", timestamp, message: { role: "user", content: "later", timestamp: 2 } },
	].map((row) => JSON.stringify(row)).join("\n") + "\n");
	const moduleUrl = new URL("../src/session/agent/agent-session.ts", import.meta.url).href;
	const instrument = `import { appendFileSync } from "node:fs";
		import { AgentSession } from ${JSON.stringify(moduleUrl)};
		const bind = AgentSession.prototype.bindExtensions;
		AgentSession.prototype.bindExtensions = function (...args) {
			appendFileSync(${JSON.stringify(trace)}, this.sessionManager.getSessionId() + "\\n");
			return bind.apply(this, args);
		};`;
	const child = spawn(process.execPath, [
		"--import", new URL("../src/experimental/source-resolver.ts", import.meta.url).href,
		"--import", "data:text/javascript," + encodeURIComponent(instrument),
		fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
		"--offline", "--mode", "rpc", "--no-extensions", "--session-dir", dir,
	], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir } });
	const closed = once(child, "close");
	const reader = createInterface({ input: child.stdout });
	t.after(async () => {
		reader.close();
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await closed;
		rmSync(dir, { recursive: true, force: true });
	});
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
	const results = reader[Symbol.asyncIterator]();
	let serial = 0;
	async function call(type: string, fields: Record<string, unknown> = {}) {
		const id = String(++serial);
		child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
		while (true) {
			const result = await results.next();
			assert.ok(!result.done, stderr);
			const row = JSON.parse(result.value);
			if (row.id !== id) continue;
			assert.equal(row.success, true, JSON.stringify(row));
			return row.data;
		}
	}
	const initial = (await call("get_state")).sessionId;
	assert.equal((await call("new_session")).cancelled, false);
	const created = (await call("get_state")).sessionId;
	assert.equal((await call("switch_session", { sessionPath: fixture })).cancelled, false);
	assert.equal((await call("get_state")).sessionId, original);
	assert.equal((await call("fork", { entryId: "a0000002" })).text, "later");
	const forked = (await call("get_state")).sessionId;
	assert.equal((await call("clone")).cancelled, false);
	const cloned = (await call("get_state")).sessionId;
	const { entries } = await call("get_entries");
	assert.deepEqual(entries.filter((e: { message?: { role: string } }) => e.message?.role === "user")
		.map((e: { message: { content: string } }) => e.message.content), ["keep"]);
	assert.deepEqual(readFileSync(trace, "utf8").trim().split("\n"), [initial, created, original, forked, cloned]);
	child.stdin.end();
	assert.equal((await closed)[0], 0, stderr);
});
