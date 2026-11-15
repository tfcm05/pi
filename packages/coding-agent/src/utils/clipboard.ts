/**
 * System clipboard access: text and image, one backend list.
 *
 * Reads try the same ordered backends (Wayland → X11 → native). Text and image differ only in the
 * arguments each tool takes, so the command tables live here and the two readers share `spawnSync`.
 */
import { spawn } from "node:child_process";
import { getNativeClipboard } from "pi-tui";
import { baseMimeType, detectSupportedImageMimeType } from "./mime.ts";
import { convertImageBytesToPng } from "./image-convert.ts";

const MAX_OSC52_ENCODED_LENGTH = 100_000;
const READ_TIMEOUT_MS = 5000;
const LIST_TIMEOUT_MS = 1000;

/** Undefined means the command failed; an empty buffer is a successful result. */
function runClipboardCommand(
	command: string,
	args: readonly string[],
	options?: { input?: string; timeoutMs?: number; maxBufferBytes?: number },
): Promise<Buffer | undefined> {
	return new Promise((resolve) => {
		// Clipboard writers can daemonize. Do not give them output pipes to retain.
		// Detach on POSIX so the daemon leaves pi's process group and Ctrl+Z suspend
		// (SIGTSTP to the group) does not stop the clipboard owner (#11179).
		const child = spawn(command, args, {
			stdio: ["pipe", options?.input === undefined ? "pipe" : "ignore", "ignore"],
			detached: true,
		});
		const chunks: Buffer[] = [];
		let length = 0;
		let settled = false;
		const finish = (result: Buffer | undefined): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const abort = (): void => {
			child.kill("SIGKILL");
			child.stdout?.destroy();
			child.stdin?.destroy();
			finish(undefined);
		};
		const timer = setTimeout(abort, options?.timeoutMs ?? 3000);
		child.on("error", () => finish(undefined));
		child.on("close", (code) => {
			if (!settled) finish(code === 0 ? Buffer.concat(chunks, length) : undefined);
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			if (settled) return;
			length += chunk.length;
			if (length > (options?.maxBufferBytes ?? 50 * 1024 * 1024)) abort();
			else chunks.push(chunk);
		});
		child.stdin?.on("error", () => {}); // A writer may exit before consuming all input.
		child.stdin?.end(options?.input);
	});
}

/**
 * Remote sessions also emit OSC 52 so the client terminal receives the copy. PI_CLIPBOARD_OSC52=1
 * covers remote clients that leave no SSH markers, such as multiplexer attaches (#10114, #10835)
 * or IDE daemons (#10826).
 */
function isRemoteSession(env: NodeJS.ProcessEnv): boolean {
	return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.MOSH_CONNECTION || env.PI_CLIPBOARD_OSC52 === "1");
}

function emitOsc52(text: string): boolean {
	const encoded = Buffer.from(text).toString("base64");
	if (encoded.length > MAX_OSC52_ENCODED_LENGTH) {
		return false;
	}
	process.stdout.write(`\x1b]52;c;${encoded}\x07`);
	return true;
}

function splitLines(bytes: Buffer): string[] {
	return bytes
		.toString("utf-8")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

/** Read plain text from the system clipboard. */
export async function readClipboardText(): Promise<string | null> {
	const commands: [string, string[]][] = [];
	if (process.env.WAYLAND_DISPLAY) commands.push(["wl-paste", ["--no-newline", "--type", "text"]]);
	if (process.env.DISPLAY) {
		commands.push(["xclip", ["-selection", "clipboard", "-out"]], ["xsel", ["--clipboard", "--output"]]);
	}
	for (const [command, args] of commands) {
		const bytes = await runClipboardCommand(command, args, { timeoutMs: READ_TIMEOUT_MS });
		if (bytes !== undefined) return bytes.toString("utf8") || null;
	}
	try {
		return (await getNativeClipboard()?.getText()) || null;
	} catch {
		return null;
	}
}

export async function copyToClipboard(text: string): Promise<void> {
	const env = process.env;
	let copied = false;
	const commands: [string, string[]][] = [];
	if (env.WAYLAND_DISPLAY) commands.push(["wl-copy", []]);
	if (env.DISPLAY) {
		commands.push(["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]);
	}
	for (const [command, args] of commands) {
		if ((await runClipboardCommand(command, args, { input: text, timeoutMs: READ_TIMEOUT_MS })) !== undefined) {
			copied = true;
			break;
		}
	}
	// OSC 52 cannot be verified, so a desktop session with a display reports the failure
	// instead (#9618). Without a display the terminal is the only clipboard route
	// (containers), and remote sessions always emit it to reach the client clipboard.
	const headless = !env.DISPLAY && !env.WAYLAND_DISPLAY;
	let oversized = false;
	if (isRemoteSession(env) || (!copied && headless)) {
		if (emitOsc52(text)) copied = true;
		else oversized = true;
	}
	if (copied) return;
	if (oversized) throw new Error("Clipboard unavailable: text exceeds the OSC 52 size limit");
	if (env.WAYLAND_DISPLAY) {
		throw new Error("Clipboard unavailable: install `wl-clipboard` (`wl-copy`) or check Wayland access");
	}
	if (env.DISPLAY) {
		throw new Error("Clipboard unavailable: install `xclip` or `xsel`, or check X11 access");
	}
	throw new Error("Clipboard unavailable");
}

export type ClipboardImage = {
	bytes: Uint8Array;
	mimeType: string;
};

const SUPPORTED_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

export function isWaylandSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === "wayland";
}

export function extensionForImageMimeType(mimeType: string): string | null {
	switch (baseMimeType(mimeType)) {
		case "image/png":
			return "png";
		case "image/jpeg":
			return "jpg";
		case "image/webp":
			return "webp";
		case "image/gif":
			return "gif";
		default:
			return null;
	}
}

function selectPreferredImageMimeType(mimeTypes: string[]): string | null {
	const normalized = mimeTypes.map((raw) => ({ raw, base: baseMimeType(raw) }));
	for (const preferred of SUPPORTED_IMAGE_MIME_TYPES) {
		const match = normalized.find((t) => t.base === preferred);
		if (match) return match.raw;
	}
	return normalized.find((t) => t.base.startsWith("image/"))?.raw ?? null;
}

function isSupportedImageMimeType(mimeType: string): boolean {
	const base = baseMimeType(mimeType);
	return SUPPORTED_IMAGE_MIME_TYPES.some((t) => t === base);
}

/**
 * Pick the image MIME type advertised by the clipboard, then read it.
 * Undefined means the backend failed; null means it holds no image. An empty Wayland clipboard must
 * not fall through to stale X11 contents.
 */
async function readImageWithTypeList(command: string, listArgs: string[], readArgs: (type: string) => string[]) {
	const listed = await runClipboardCommand(command, listArgs, { timeoutMs: LIST_TIMEOUT_MS });
	if (listed === undefined) return undefined;

	const selectedType = selectPreferredImageMimeType(splitLines(listed));
	if (!selectedType) return null;

	const data = await runClipboardCommand(command, readArgs(selectedType));
	if (data === undefined) return undefined;
	if (data.length === 0) return null;
	return { bytes: data, mimeType: baseMimeType(selectedType) };
}

export async function readClipboardImage(options?: { env?: NodeJS.ProcessEnv }): Promise<ClipboardImage | null> {
	const env = options?.env ?? process.env;

	let image: ClipboardImage | null | undefined;
	if (isWaylandSession(env)) {
		image = await readImageWithTypeList("wl-paste", ["--list-types"], (type) => ["--type", type, "--no-newline"]);
	}
	if (image === undefined) {
		image = await readImageWithTypeList(
			"xclip",
			["-selection", "clipboard", "-t", "TARGETS", "-o"],
			(type) => ["-selection", "clipboard", "-t", type, "-o"],
		);
	}
	if (image === undefined) {
		const nativeBytes = await getNativeClipboard()?.getImage();
		if (nativeBytes === undefined) image = undefined;
		else if (!nativeBytes?.length) image = null;
		else image = { bytes: nativeBytes, mimeType: detectSupportedImageMimeType(nativeBytes) ?? "application/octet-stream" };
	}

	if (!image) return null;

	// Convert unsupported formats, such as BMP, to PNG.
	if (!isSupportedImageMimeType(image.mimeType)) {
		const pngBytes = await convertImageBytesToPng(image.bytes);
		return pngBytes ? { bytes: pngBytes, mimeType: "image/png" } : null;
	}
	return image;
}
