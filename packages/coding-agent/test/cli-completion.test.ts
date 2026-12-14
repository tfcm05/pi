import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { VERSION } from "../src/utils/storage/config.ts";

const resolver = new URL("../src/experimental/source-resolver.ts", import.meta.url).href;
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const compat = new URL("../src/api/compat-surface.ts", import.meta.url).href;

function isolated(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-cli-completion-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	return { cwd, env: { PATH: process.env.PATH, HOME: cwd, PI_OFFLINE: "1", NO_COLOR: "1" } };
}

test("standalone version flags are fast paths, combined flags still get validated", (t) => {
	const options = isolated(t);
	for (const args of [["-v"], ["--version"], ["--version", "--no-extensions"], ["--version", "--mode", "bad"]]) {
		const result = spawnSync(process.execPath, ["--import", resolver, cli, ...args], {
			...options, encoding: "utf8", timeout: 10_000,
		});
		assert.ifError(result.error);
		const invalid = args.includes("bad");
		assert.equal(result.status, invalid ? 1 : 0, result.stderr);
		assert.equal(result.stdout.trim(), invalid ? "" : VERSION);
	}
});

test("a file extension sees the same host modules in CLI help and the RPC entry", (t) => {
	const options = isolated(t);
	const extension = join(options.cwd, "example.ts");
	writeFileSync(extension, `import { CustomEditor, VERSION, SessionManager, type ExtensionAPI } from "pi-coding-agent";
		import { SessionManager as Compat } from "pi-coding-agent/compat";
		import { Editor, visibleWidth } from "pi-tui";
		import { Type } from "typebox";
		import { Compile } from "typebox/compile";
		import { EnvHttpProxyAgent, getGlobalDispatcher } from ${JSON.stringify(import.meta.resolve("undici"))};
		if (!(getGlobalDispatcher() instanceof EnvHttpProxyAgent)) throw new Error("dispatcher not ready at import");
		export default function example(pi: ExtensionAPI) {
			if (SessionManager !== Compat || visibleWidth("pi") !== 2) throw new Error("wrong host");
			if (!(CustomEditor.prototype instanceof Editor)) throw new Error("duplicate TUI");
			if (!Compile(Type.String()).Check(VERSION)) throw new Error("missing validator");
			pi.registerFlag("fixture-flag", { type: "boolean", description: "host-" + VERSION });
			pi.registerCommand("fixture-command", { description: "host-" + VERSION, handler: async () => {} });
		}`);
	const args = ["--import", resolver];
	const help = spawnSync(process.execPath, [...args, cli, "-e", extension, "--help"], {
		...options, encoding: "utf8", timeout: 15_000,
	});
	assert.equal(help.status, 0, help.stderr);
	assert.ok(help.stdout.split("\n").some((line) => line.includes("--fixture-flag") && line.includes(`host-${VERSION}`)));
	const rpc = fileURLToPath(new URL("../src/rpc-entry.ts", import.meta.url));
	for (const flags of [[], ["--no-experimental-require-module"]]) {
		const result = spawnSync(process.execPath, [...flags, ...args, rpc, "-e", extension, "--no-session"], {
			...options, encoding: "utf8", timeout: 15_000, input: '{"type":"get_commands","id":"probe"}\n',
		});
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		const response = result.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((row) => row.id === "probe");
		assert.ok(response?.success, result.stdout);
		const commands = response.data.commands.filter((command: { name: string }) => command.name === "fixture-command");
		assert.equal(commands.length, 1, result.stderr);
		assert.equal(commands[0].description, `host-${VERSION}`);
	}
});

test("compat main returns to the host on auth help but exits for version", (t) => {
	const options = isolated(t);
	const script = `import { main } from ${JSON.stringify(compat)};
		await main(process.argv.slice(1)); console.log("HOST_CONTINUED");`;
	for (const args of [["auth", "--help"], ["--version"]]) {
		const result = spawnSync(process.execPath, ["--import", resolver, "--input-type=module", "-e", script, "--", ...args], {
			...options, encoding: "utf8", timeout: 10_000,
		});
		assert.equal(result.status, 0, result.stderr);
		assert.ok(result.stdout.trimEnd().endsWith(args[0] === "auth" ? "HOST_CONTINUED" : VERSION));
	}
});

test("help drains every extension flag even with a slow reader", { timeout: 20_000 }, async (t) => {
	const script = `import { main } from ${JSON.stringify(compat)};
		await main(["--help"], { extensionFactories: [pi => {
			for (let i = 0; i < 1600; i++) pi.registerFlag("slow-" + i, { type: "boolean", description: "x".repeat(200) });
		}] });`;
	const child = spawn(process.execPath, ["--import", resolver, "--input-type=module", "-e", script], isolated(t));
	t.after(() => { if (child.exitCode === null) child.kill(); });
	const closed = once(child, "close");
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
	await Promise.race([once(child.stdout, "readable"), closed]);
	await delay(100);
	let output = "";
	for await (const chunk of child.stdout.setEncoding("utf8")) output += chunk;
	assert.equal((await closed)[0], 0, stderr);
	assert.equal(Array.from(output.matchAll(/^\s+--slow-\d+\s+/gm)).length, 1600, stderr);
});

test("positional help respects project trust and shows only the enabled extension flags", (t) => {
	const options = isolated(t);
	const local = join(options.cwd, ".pi", "extensions");
	mkdirSync(local, { recursive: true });
	writeFileSync(join(local, "project.ts"), `export default pi => pi.registerFlag("local-only", { type: "boolean" });`);
	for (const decision of ["--no-approve", "--approve"]) {
		const result = spawnSync(process.execPath, ["--import", resolver, cli, "message", "--help", decision], {
			...options, encoding: "utf8", timeout: 15_000,
		});
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout.includes("--local-only"), decision === "--approve");
	}
});

test("a remote prefix asks before forking and --fork rejects an existing local target", (t) => {
	const options = isolated(t);
	const dir = join(options.cwd, "sessions");
	mkdirSync(dir);
	for (const [id, cwd] of [["target", options.cwd], ["remote-session", dir]]) {
		writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify({ type: "session", version: 3, id, cwd }));
	}
	const args = ["--import", resolver, cli, "--session-dir", dir];
	const result = spawnSync(process.execPath, [...args, "--session", "remote"], {
		...options, input: "n\n", encoding: "utf8", timeout: 15_000,
	});
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stderr + result.stdout, /Fork this session into current directory\?/);
	const conflict = spawnSync(process.execPath, [...args, "--fork", "remote", "--session-id", "target"], {
		...options, encoding: "utf8", timeout: 15_000,
	});
	assert.equal(conflict.status, 1);
	assert.match(conflict.stderr, /Session already exists with id 'target'/);
	assert.deepEqual(readdirSync(dir).sort(), ["remote-session.jsonl", "target.jsonl"]);
});
