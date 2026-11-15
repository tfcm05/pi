import { capItems } from "../format.ts";
import type { NormalizedBlock } from "../types.ts";

/** Characters kept per captured entry. One truncated line, not a parsed structure. */
const MAX_ENTRY_CHARS = 80;

/** Entries kept per command, newest last. */
export const COMMANDS_PER_NAME = 10;

/** Separator between entries of one command. " | " rather than "," because an
 *  entry such as `kubectl get pods,svc` legitimately contains a comma. */
export const COMMAND_SEPARATOR = " | ";

/**
 * Index of every unquoted shell separator (`;`, `&`, `|`, newline). Quote state
 * tracks ' and " plus backslash escapes, so a separator inside quotes is not a
 * boundary. `$( )` and backticks are not handled: this stays a tokenizer, not a
 * shell parser.
 */
const unquotedSeparators = (cmd: string): number[] => {
	const seps: number[] = [];
	let quote: string | null = null;
	for (let i = 0; i < cmd.length; i++) {
		const c = cmd[i];
		if (quote) {
			// Backslash escapes inside "..." only; inside '...' it is literal.
			if (c === "\\" && quote === '"') i++;
			else if (c === quote) quote = null;
			continue;
		}
		if (c === "\\") i++;
		else if (c === "'" || c === '"') quote = c;
		// A comment runs to the newline; its apostrophes (`# don't`) are not quotes.
		else if (c === "#" && (i === 0 || /[\s;&|(]/.test(cmd[i - 1]))) {
			while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++;
		}
		// `2>&1`, `<&3`, `&>file` are redirections, not separators.
		else if (c === "&" && (cmd[i - 1] === ">" || cmd[i - 1] === "<" || cmd[i + 1] === ">")) continue;
		else if (c === ";" || c === "&" || c === "|" || c === "\n") seps.push(i);
	}
	return seps;
};

/**
 * Cut `text` at the next unquoted separator. Quotes are kept as written, and the
 * cut never lands inside one. Nothing is truncated here: dedup must see the whole
 * string, and render-time truncation happens in {@link formatTrackedCommands}.
 */
const captureEntry = (text: string): string => {
	const seps = unquotedSeparators(text);
	return (seps.length > 0 ? text.slice(0, seps[0]) : text).trim();
};

/** Prefixes that hide the real command name: `VAR=val` assignments and a small,
 *  stable wrapper list. They are skipped only to find the name; the recorded
 *  entry keeps them, so `sudo -u root kubectl get pods` reads as it ran. */
const WRAPPERS = new Set(["sudo", "env", "nohup", "time", "command"]);
const WRAPPER_VALUE_FLAGS: Record<string, RegExp> = {
	sudo: /^-[ugpCDRT]$/,
	env: /^-[uS]$/,
};

/** Next token from `pos` on the same line: a newline is a separator, so a lone
 *  `VAR=x` line must not borrow the command on the next one. */
const tokenAt = (cmd: string, pos: number): [string, number] => {
	while (pos < cmd.length && (cmd[pos] === " " || cmd[pos] === "\t")) pos++;
	const token = cmd.slice(pos).match(/^\S+/)?.[0] ?? "";
	return [token, pos];
};

/** Skip `VAR=val` prefixes and wrapper invocations from `pos`; return where the
 *  real command begins. */
const skipToCommand = (cmd: string, pos: number): number => {
	for (;;) {
		const [token, at] = tokenAt(cmd, pos);
		if (!token) return at;
		if (/^[A-Za-z_]\w*=/.test(token)) {
			pos = at + token.length;
			continue;
		}
		if (!WRAPPERS.has(token)) return at;
		pos = at + token.length;
		for (;;) {
			const [flag, flagAt] = tokenAt(cmd, pos);
			if (!flag.startsWith("-")) break;
			pos = flagAt + flag.length;
			if (WRAPPER_VALUE_FLAGS[token]?.test(flag)) {
				const [value, valueAt] = tokenAt(cmd, pos);
				pos = valueAt + value.length;
			}
		}
	}
};

/**
 * Starts of the segments that invoke `name`: position 0 or right after an
 * unquoted separator, so `echo "a; docker restart"` is not an invocation.
 * Whitespace (or end of string) must follow `name`, so `ssh-keygen` and
 * `docker-compose` match neither `ssh` nor `docker`.
 */
const findTopLevelInvocations = (cmd: string, name: string): number[] => {
	const starts: number[] = [];
	for (const bound of [0, ...unquotedSeparators(cmd).map((index) => index + 1)]) {
		const pos = skipToCommand(cmd, bound);
		if (!cmd.startsWith(name, pos)) continue;
		const after = cmd[pos + name.length];
		if (after === undefined || /\s/.test(after)) starts.push(bound);
	}
	return starts;
};

/** ssh flags that take no argument; every other leading `-flag` consumes the next
 *  token. Without this, `ssh -T host 'cmd'` reads `host` as the value of -T. */
const SSH_BOOL_FLAG = /^-[46ACfGgKkMNTtVvXxYynaq]+$/;

/** The command ssh runs on the far side, located by token position: a substring
 *  search would find `prod` inside `ssh -i key-prod prod ...`. */
const sshRemoteCommand = (afterSsh: string): string | undefined => {
	const tokens = [...afterSsh.matchAll(/\S+/g)];
	let i = 0;
	while (i < tokens.length && tokens[i][0].startsWith("-")) i += SSH_BOOL_FLAG.test(tokens[i][0]) ? 1 : 2;
	const target = tokens[i];
	if (!target?.index) return undefined;
	const rest = afterSsh.slice(target.index + target[0].length).trim();
	return rest || undefined;
};

/** Entry seen for one tracked command name, in the order it was last used. */
type TrackedCommandActivity = Map<string, Set<string>>;

/**
 * Bash invocations of any name in `trackCommands`, one line each. Deliberately
 * shallow: no per-command argument parsing, so it never needs updating as a CLI's
 * flags evolve. When "ssh" is tracked, the remote command is scanned too, since
 * running a command over ssh is as common as running it locally.
 */
export const extractTrackedCommands = (
	blocks: readonly NormalizedBlock[],
	trackCommands: readonly string[],
): TrackedCommandActivity => {
	const byCommand: TrackedCommandActivity = new Map();
	if (trackCommands.length === 0) return byCommand;
	for (const name of trackCommands) byCommand.set(name, new Set());
	const trackSsh = trackCommands.includes("ssh");

	const record = (name: string, entry: string): void => {
		const entries = byCommand.get(name);
		if (!entries || !entry) return;
		// Re-running a command moves it to the tail, so the cap keeps the most
		// recently used entries rather than the first ones seen.
		entries.delete(entry);
		entries.add(entry);
	};

	for (const block of blocks) {
		const cmd = block.kind === "bash" ? block.command : block.kind === "tool_call" && block.name === "bash" ? String(block.args.command ?? "") : "";
		if (!cmd) continue;

		for (const name of trackCommands) {
			for (const start of findTopLevelInvocations(cmd, name)) record(name, captureEntry(cmd.slice(start).trim()));
		}

		if (!trackSsh) continue;
		for (const start of findTopLevelInvocations(cmd, "ssh")) {
			const segment = cmd.slice(start);
			const remote = sshRemoteCommand(segment.slice(skipToCommand(segment, 0) + 3));
			if (!remote) continue;
			// The remote string's quotes were the local shell's syntax, not the remote
			// command's; a stray ' would open a phantom quote and swallow the line.
			const unquoted = remote.replace(/['"]/g, "");
			for (const name of trackCommands) {
				if (name === "ssh") continue;
				for (const inner of findTopLevelInvocations(unquoted, name)) record(name, captureEntry(unquoted.slice(inner).trim()));
			}
		}
	}

	return byCommand;
};

/** One line per command: a quoted multi-line argument would otherwise break the
 *  line format, and an inner separator is escaped so the merge keeps the entry
 *  whole. Then truncated. */
const renderEntry = (entry: string): string => {
	const line = entry.replace(/\s+/g, " ").replaceAll(COMMAND_SEPARATOR, " \\| ");
	return line.length > MAX_ENTRY_CHARS ? `${line.slice(0, MAX_ENTRY_CHARS)}…` : line;
};

/** `[Tracked Commands]` body lines: `<name>: <entry> | <entry>`, newest kept. */
export const formatTrackedCommands = (activity: TrackedCommandActivity): string[] => {
	const lines: string[] = [];
	for (const [name, entries] of activity) {
		if (entries.size > 0) lines.push(`${name}: ${capItems([...entries].map(renderEntry), COMMANDS_PER_NAME, COMMAND_SEPARATOR)}`);
	}
	return lines;
};
