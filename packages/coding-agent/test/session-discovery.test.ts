import assert from "node:assert/strict";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getKeybindings, setKeybindings, stripTerminalSequences } from "pi-tui";
import { SessionSelectorComponent } from "../src/modes/interactive/components/selectors/session-selector.ts";
import {
	filterAndSortSessions,
	parseSearchQuery,
} from "../src/modes/interactive/components/selectors/session-selector-search.ts";
import {
	buildSessionInfosWithConcurrency,
	getDefaultSessionDir,
	resolveSessionId,
} from "../src/persistence/session-discovery.ts";
import { findMostRecentSession, SessionManager, sessionIndexPath, type SessionInfo } from "../src/persistence/session-manager.ts";
import { readSessionHeader, SessionHeaderScanLimitError } from "../src/persistence/session-store.ts";
import { KeybindingsManager } from "../src/settings/keybindings.ts";
import { initTheme } from "../src/ui-kit/theme/theme.ts";
import { ENV_AGENT_DIR } from "../src/utils/storage/config.ts";

function directory(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-session-discovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function header(cwd: string, id: string): string {
	return JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-02-02T12:00:00Z" });
}

function user(content: string, timestamp: number): string {
	return JSON.stringify({ type: "message", message: { role: "user", content, timestamp } });
}

function agentDirectory(t: TestContext): string {
	const dir = directory(t);
	const original = process.env[ENV_AGENT_DIR];
	process.env[ENV_AGENT_DIR] = dir;
	t.after(() => {
		if (original === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = original;
	});
	return dir;
}

test("local exact IDs beat active prefixes even when the transcript is not listable", async (t) => {
	const dir = directory(t);
	const exact = join(dir, "renamed.jsonl");
	writeFileSync(exact, `${header(dir, "task")}\n{"type":"message"}\n`);
	writeFileSync(join(dir, "task.jsonl"), `${header(dir, "task-next")}\n${user("recent", Date.now())}`);
	assert.equal(SessionManager.findById(dir, "task", dir), exact);
	assert.deepEqual(await resolveSessionId(dir, "task", dir), { path: exact });
	assert.equal(SessionManager.findById(dir, "tas", dir), undefined);
});

test("shared roots prefer local prefixes without parsing unrelated or foreign bodies", async (t) => {
	const dir = directory(t);
	const local = join(dir, "a.jsonl");
	const foreign = join(dir, "b.jsonl");
	const other = join(dir, "elsewhere");
	const unrelated = user("unrelated", 20);
	const remote = user("other project", 30);
	writeFileSync(local, `${header(dir, "topic-local")}\n${user("local", 1)}`);
	writeFileSync(foreign, `${header(other, "topic")}\n${remote}`);
	writeFileSync(join(dir, "topic.jsonl"), `${header(dir, "unrelated")}\n${unrelated}`);
	const parse = t.mock.method(JSON, "parse");
	assert.deepEqual(await resolveSessionId(dir, "topic", dir), { path: local });
	assert.ok(!parse.mock.calls.some(({ arguments: [line] }) => line === remote || line === unrelated));
	rmSync(local);
	assert.deepEqual(await resolveSessionId(dir, "topic", dir), { path: foreign, otherCwd: other });
	assert.equal(await resolveSessionId(dir, "missing", dir), undefined);
});

test("prefix ties use list order, including CR records, long headers and invalid cwd URLs", async (t) => {
	const dir = directory(t);
	const first = join(dir, "a.jsonl");
	const second = join(dir, "b.jsonl");
	writeFileSync(first, `${header(dir, "log-a")}\r${user("old", 10)}`);
	writeFileSync(second, `${" ".repeat(1024 * 1024)}${header(dir, "log-b")}\n${user("tie", 10)}`);
	writeFileSync(join(dir, "z.jsonl"), `${header("file:///bad/%", "log-c")}\n${user("invalid", 40)}`);
	utimesSync(first, 200, 200);
	utimesSync(second, 1, 1);
	assert.deepEqual(await resolveSessionId(dir, "log", dir), { path: second });
	appendFileSync(first, `\r${user("new", 20)}`);
	assert.deepEqual(await resolveSessionId(dir, "log", dir), { path: first });
});

test("global resolution prefers exact IDs then activity, never escaping an explicit root", async (t) => {
	const cwd = agentDirectory(t);
	const local = getDefaultSessionDir(cwd);
	const other = join(cwd, "other");
	const away = getDefaultSessionDir(other);
	const exact = join(away, "one.jsonl");
	const prefix = join(away, "two.jsonl");
	writeFileSync(exact, `${header(other, "branch")}\n${user("older", 2)}`);
	writeFileSync(prefix, `${header(other, "branch-next")}\n${user("newer", 9)}`);
	utimesSync(exact, 100, 100);
	utimesSync(prefix, 1, 1);
	assert.equal(await resolveSessionId(cwd, "branch", local), undefined);
	assert.deepEqual(await resolveSessionId(cwd, "branch"), { path: exact, otherCwd: other });
	assert.deepEqual(await resolveSessionId(cwd, "bra"), { path: prefix, otherCwd: other });
});

test("discovery keeps complete searchable text, names, counts and activity across byte boundaries", async (t) => {
	const dir = directory(t);
	const file = join(dir, "session.jsonl");
	const prefix = `invalid\r\n\n${header(dir, "a")}\r`;
	const offset = Buffer.byteLength(prefix) + user("@", 3).indexOf("@");
	const text = "x".repeat(65535 - offset) + "末尾".repeat(26_000);
	const body = [
		prefix + user(text, 3),
		JSON.stringify({ type: "session_info", name: "old" }),
		JSON.stringify({ type: "message", message: { role: "toolResult", content: "hidden", timestamp: 999 } }),
		JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				timestamp: 90,
				content: [
					{ type: "thinking", thinking: "hidden" },
					{ type: "text", text: "hello" },
					{ type: "text", text: "world" },
				],
			},
		}),
		JSON.stringify({ type: "session_info", name: "  " }),
		user("last", 20),
	].join("\r\n");
	writeFileSync(file, body);
	const sessions = await SessionManager.list(dir, dir);
	assert.equal(sessions.length, 1);
	const [info] = sessions;
	assert.equal(info.messageCount, 4);
	assert.equal(info.modified.getTime(), 90);
	assert.equal(info.name, undefined);
	assert.equal(info.firstMessage, text);
	assert.equal(info.allMessagesText, `${text} hello world last`);
	assert.deepEqual(filterAndSortSessions(sessions, '"HELLO WORLD" last', "relevance"), sessions);
	assert.deepEqual(filterAndSortSessions(sessions, "hidden", "recent"), []);
	assert.equal(readFileSync(file, "utf8"), body);
});

test("sidecars are optional hints: a bad role, hole, stale size or malformed JSON cannot hide text", async (t) => {
	const dir = directory(t);
	const manager = SessionManager.create(dir, dir);
	const text = "正文".repeat(15000);
	manager.appendMessage({ role: "user", content: text, timestamp: 1 });
	manager.appendMessage({
		role: "toolResult",
		toolName: "read",
		toolCallId: "call",
		isError: false,
		content: [{ type: "text", text: "excluded".repeat(30_000) }],
		timestamp: 5,
	});
	manager.appendSessionInfo("  after tools ");
	manager.flushSessionIndex();
	const file = manager.getSessionFile()!;
	const index = sessionIndexPath(file);
	const [expected] = await SessionManager.list(dir, dir);
	assert.equal(expected.messageCount, 2);
	assert.equal(expected.modified.getTime(), 1);
	assert.equal(expected.allMessagesText, text);
	assert.equal(expected.name, "after tools");
	const raw = readFileSync(index, "utf8");
	const seal: { entries: unknown[] } = JSON.parse(raw);
	seal.entries.splice(1, 1);
	for (const bad of [raw.replace('"role":"user"', '"role":"toolResult"'), JSON.stringify(seal), "broken"]) {
		writeFileSync(index, bad);
		assert.deepEqual(await SessionManager.list(dir, dir), [expected]);
		assert.equal(readFileSync(index, "utf8"), bad);
	}
	writeFileSync(index, raw);
	manager.appendMessage({ role: "user", content: "new", timestamp: 30 });
	const changed = await SessionManager.list(dir, dir);
	assert.equal(changed[0].allMessagesText, `${text} new`);
	rmSync(index);
	assert.deepEqual(await SessionManager.list(dir, dir), changed);
});

test("current-folder progress counts rejected candidates, publishes filtered snapshots and sorts activity ties", async (t) => {
	const dir = directory(t);
	for (let i = 0; i < 22; i++) {
		const cwd = i % 2 ? dir : join(dir, "elsewhere");
		const id = String(i).padStart(2, "0");
		writeFileSync(join(dir, `${id}.jsonl`), `${header(cwd, id)}\n${user(id, 1)}\n`);
	}
	writeFileSync(join(dir, "invalid.jsonl"), `{}\n${header(dir, "bad")}\n`);
	const snapshots: [number, readonly SessionInfo[]][] = [];
	const progress: [number, number][] = [];
	const sessions = await SessionManager.list(dir, dir, (loaded, total, partial) => {
		progress.push([loaded, total]);
		if (partial) snapshots.push([loaded, partial]);
	});
	assert.deepEqual(progress, Array.from({ length: 23 }, (_, i) => [i + 1, 23]));
	assert.deepEqual(snapshots.map(([n]) => n), [1, 10, 20, 23]);
	for (const [loaded, snapshot] of snapshots) {
		assert.ok(snapshot.length <= loaded);
		assert.ok(snapshot.every((s) => s.cwd === dir));
	}
	assert.deepEqual(sessions.map((s) => s.id), ["21", "19", "17", "15", "13", "11", "09", "07", "05", "03", "01"]);
	assert.equal((await SessionManager.listAll(dir)).length, 22);
});

test("global progress waits for the newest candidate but final results use message activity", async (t) => {
	const dir = agentDirectory(t);
	for (const id of ["a", "b"]) {
		const folder = join(dir, "sessions", id);
		mkdirSync(folder, { recursive: true });
		const file = join(folder, "s.jsonl");
		writeFileSync(file, `${header(folder, id)}\n${id === "a" ? user("long".repeat(45000), 1) : user("short", 2)}`);
		utimesSync(file, 1, id === "a" ? 200 : 100);
	}
	const partials: string[][] = [];
	const sessions = await SessionManager.listAll((_loaded, _total, partial) => {
		if (partial) partials.push(partial.map((s) => s.id));
	});
	assert.deepEqual(sessions.map((s) => s.id), ["b", "a"]);
	assert.ok(partials[0].includes("a"));
	assert.deepEqual(partials.at(-1), ["b", "a"]);
});

test("aborting even the last progress callback rejects with the original reason", async (t) => {
	const dir = directory(t);
	writeFileSync(join(dir, "a.jsonl"), header(dir, "a"));
	const controller = new AbortController();
	const error = new Error("cancel list");
	await assert.rejects(SessionManager.list(dir, dir, () => controller.abort(error), controller.signal), (e) => e === error);
	await assert.rejects(SessionManager.listAll(undefined, controller.signal), (e) => e === error);
});

test("a candidate stat taken before a concurrent append cannot truncate discovery", async (t) => {
	const dir = directory(t);
	const path = join(dir, "a.jsonl");
	writeFileSync(path, `${header(dir, "a")}\n`);
	const stats = statSync(path);
	appendFileSync(path, user("added", 1234));
	const [info] = await buildSessionInfosWithConcurrency([{ path, stats }], () => {});
	assert.equal(info?.allMessagesText, "added");
});

test("bounded header discovery accepts a final line exactly at the limit but not one byte beyond it", (t) => {
	const dir = directory(t);
	const path = join(dir, "large.jsonl");
	const json = header(dir, "large");
	const padding = 1024 * 1024 - Buffer.byteLength(json);
	writeFileSync(path, " ".repeat(padding) + json);
	assert.equal(readSessionHeader(path)?.id, "large");
	appendFileSync(path, " ");
	assert.throws(() => readSessionHeader(path), SessionHeaderScanLimitError);
	assert.equal(findMostRecentSession(dir, dir), null);
});

test("a dangling sibling does not mask the most recent readable session", { skip: process.platform === "win32" }, (t) => {
	const dir = directory(t);
	const file = join(dir, "valid.jsonl");
	writeFileSync(file, header(dir, "valid"));
	symlinkSync(join(dir, "absent"), join(dir, "missing.jsonl"));
	assert.equal(findMostRecentSession(dir, dir), file);
});

test("threaded progress links aliased parents by subtree activity", { skip: process.platform === "win32" }, async (t) => {
	const dir = directory(t);
	const root = join(dir, "root.jsonl");
	const alias = join(dir, "alias");
	writeFileSync(root, `${header(dir, "root")}\n${user("root", 1)}`);
	symlinkSync(root, alias);
	writeFileSync(join(dir, "other.jsonl"), `${header(dir, "other")}\n${user("other", 5)}`);
	const child = SessionManager.create(dir, dir, { parentSession: alias });
	child.appendMessage({ role: "user", content: "child", timestamp: 3 });
	const leaf = SessionManager.create(dir, dir, { parentSession: child.getSessionFile() });
	leaf.appendMessage({ role: "user", content: "leaf", timestamp: 10 });
	const sessions = await SessionManager.list(dir, dir);
	const noop = () => {};
	const selector = new SessionSelectorComponent(async () => [], async () => [], noop, noop, noop, noop, {
		keybindings: new KeybindingsManager(),
	});
	const list = selector.getSessionList();
	list.setSessions(sessions.slice(0, -1), false);
	assert.equal(list.getSelectedSessionPath(), child.getSessionFile());
	list.setSessions(sessions, false);
	assert.equal(list.getSelectedSessionPath(), root);
	sessions[0].parentSessionPath = join(dir, "other.jsonl");
	list.setSessions(sessions, false);
	assert.equal(list.getSelectedSessionPath(), sessions[1].path);
	list.setSortMode("recent");
	assert.equal(list.getSelectedSessionPath(), leaf.getSessionFile());
});

function session(path: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		path,
		id: path,
		cwd: "",
		created: new Date(0),
		modified: new Date(0),
		firstMessage: path,
		allMessagesText: "",
		messageCount: 1,
		...overrides,
	};
}

test("recent searches skip transcripts for fuzzy hits; ranked searches still prefer exact hits", () => {
	let reads = 0;
	const fuzzy = {
		...session("a", { name: "Example" }),
		get allMessagesText() {
			reads++;
			return "";
		},
	};
	const exact = session("b", { name: "Example", allMessagesText: "EXMP" });
	const title = session("c", { name: "exmp" });
	const cwd = session("d", { cwd: "/example" });
	const items = [fuzzy, cwd, exact, title];
	assert.deepEqual(filterAndSortSessions(items, "exmp", "recent").map((s) => s.id), ["a", "d", "b", "c"]);
	assert.equal(reads, 0);
	assert.deepEqual(filterAndSortSessions(items, "exmp", "threaded", "named"), [title, exact, fuzzy]);
	assert.deepEqual(filterAndSortSessions(items, '"exmp"', "relevance"), [title, exact]);
	assert.deepEqual(filterAndSortSessions(items, "re:^exmp$", "relevance"), [title, exact]);
	assert.deepEqual(filterAndSortSessions(items, "re:[", "recent"), []);
});

test("message search handles prefix edits, different fields, normalized phrases and replaced bodies", () => {
	const entry = session("id", { cwd: "one\t two", allMessagesText: "ax abcx   foo\nBAR" });
	const items = [entry];
	for (const q of ["a", "ab", "abc", "ABCX", "ax", '"foo"', '"foo bar" "one two"', 'id"foo bar"']) {
		assert.deepEqual(filterAndSortSessions(items, q, "relevance"), items, q);
	}
	for (const q of ["abcd", "abcde", '"id ax"', '"foo bar" "one']) {
		assert.deepEqual(filterAndSortSessions(items, q, "recent"), [], q);
	}
	assert.deepEqual(parseSearchQuery('"a" b"').tokens, [
		{ kind: "fuzzy", value: '"a"' },
		{ kind: "fuzzy", value: 'b"' },
	]);
	entry.allMessagesText = "abcde";
	assert.deepEqual(filterAndSortSessions(items, "abcde", "recent"), items);
	assert.deepEqual(filterAndSortSessions(items, '"foo bar"', "recent"), []);
	entry.allMessagesText = "changed";
	assert.deepEqual(filterAndSortSessions(items, "abcde", "recent"), []);
});

function sessionList(t: TestContext, current?: string) {
	initTheme("dark");
	const previous = getKeybindings();
	t.after(() => setKeybindings(previous));
	const keybindings = new KeybindingsManager({
		"tui.select.down": "j",
		"app.session.delete": "d",
		"tui.select.confirm": "y",
	});
	setKeybindings(keybindings);
	const noop = () => {};
	const load = async () => [];
	return new SessionSelectorComponent(load, load, noop, noop, noop, noop, { keybindings }, current).getSessionList();
}

test("threaded rows show subtree order, keep user selection and remove prefixes in flat mode", (t) => {
	const list = sessionList(t);
	const items = [
		session("root"),
		session("left", { parentSessionPath: "root" }),
		session("right", { parentSessionPath: "root" }),
		session("leaf", { parentSessionPath: "right", modified: new Date(100) }),
	];
	list.setSessions(items, false);
	const screen = () => stripTerminalSequences(list.render(80).join("\n"));
	assert.match(screen(), /root.*├─ right.*│  └─ leaf.*└─ left/s);
	list.handleInput("j");
	list.setSessions([session("new", { modified: new Date(200) }), ...items], false);
	assert.equal(list.getSelectedSessionPath(), "right");
	list.setSortMode("recent");
	assert.doesNotMatch(screen(), /[├└│]/);
	assert.deepEqual(items.map((s) => s.id), ["root", "left", "right", "leaf"]);
});

test("deletion rechecks an alias retargeted to the active session", { skip: process.platform === "win32" }, (t) => {
	const dir = directory(t);
	const current = join(dir, "active");
	const other = join(dir, "other");
	const alias = join(dir, "alias");
	writeFileSync(current, "");
	writeFileSync(other, "");
	symlinkSync(other, alias);
	const list = sessionList(t, current);
	list.setSessions([session(alias)], false);
	const errors: string[] = [];
	list.onError = (message) => errors.push(message);
	list.onDeleteSession = () => assert.fail("must not delete the active session");
	list.render(120);
	list.handleInput("d");
	assert.deepEqual(errors, []);
	rmSync(alias);
	symlinkSync(current, alias);
	list.handleInput("y");
	list.handleInput("d");
	assert.deepEqual(errors, Array(2).fill("Cannot delete the currently active session"));
});
