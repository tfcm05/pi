/** ANSI escape sequence scanning and style tracking. */

/** Visit escapes and intervening text in source order. Incomplete escapes stay
 * in the text. Returning true from onText stops before the next escape.
 */
export function scanAnsi(
	text: string,
	onAnsi?: (start: number, end: number) => void,
	onText?: (start: number, end: number) => boolean | void,
): void {
	let from = 0;
	let noCsiEnd = false;
	let noStringEnd = false;
	for (let i = text.indexOf("\x1b"); i !== -1; i = text.indexOf("\x1b", i)) {
		const kind = text[i + 1];
		const incomplete = kind === "[" ? noCsiEnd : noStringEnd;
		const length = incomplete ? 0 : ansiCodeLength(text, i);
		if (!length) {
			// A failed search already checked the whole suffix. OSC and APC share
			// terminators, but neither rules out a later, valid CSI (or vice versa).
			if (kind === "[") noCsiEnd = true;
			if (kind === "]" || kind === "_") noStringEnd = true;
			if (noCsiEnd && noStringEnd) break;
			i++;
			continue;
		}
		if (from < i && onText?.(from, i)) return;
		onAnsi?.(i, i + length);
		i += length;
		from = i;
	}
	if (from < text.length) onText?.(from, text.length);
}

/** Remove ANSI, OSC, and APC control sequences while preserving visible text. */
export function stripTerminalSequences(str: string): string {
	if (!str.includes("\x1b")) return str;
	let result = "";
	scanAnsi(str, undefined, (start, end) => {
		result += str.slice(start, end);
	});
	return result;
}

/**
 * Extract ANSI escape sequences from a string at the given position.
 */
export function extractAnsiCode(str: string, pos: number): { code: string; length: number } | null {
	const length = ansiCodeLength(str, pos);
	return length > 0 ? { code: str.substring(pos, pos + length), length } : null;
}

/** Width of printable ASCII, tabs and escapes without allocating, or -1 for other text. */
export function asciiVisibleWidth(str: string): number {
	let width = 0;
	let i = 0;
	while (i < str.length) {
		const code = str.charCodeAt(i);
		if (code >= 0x20 && code <= 0x7e) {
			width++;
			i++;
		} else if (code === 0x09) {
			width += 3;
			i++;
		} else if (code === 0x1b) {
			const length = ansiCodeLength(str, i);
			if (length === 0) return -1;
			i += length;
		} else {
			return -1;
		}
	}
	return width;
}

/** Length of the ANSI/OSC/APC escape sequence starting at `pos`, or 0 if there is none. */
export function ansiCodeLength(str: string, pos: number): number {
	if (pos >= str.length || str.charCodeAt(pos) !== 0x1b) return 0;

	const next = str[pos + 1];

	// CSI sequence: ESC [ ... m/G/K/H/J
	if (next === "[") {
		for (let j = pos + 2; j < str.length; j++) {
			const c = str.charCodeAt(j);
			// m, G, K, H, J
			if (c === 0x6d || c === 0x47 || c === 0x4b || c === 0x48 || c === 0x4a) return j + 1 - pos;
		}
		return 0;
	}

	// OSC sequence: ESC ] ... BEL or ESC ] ... ST (ESC \)
	// Used for hyperlinks (OSC 8), window titles, etc.
	// APC sequence: ESC _ ... BEL or ESC _ ... ST (ESC \)
	// Used for cursor marker and application-specific commands
	if (next === "]" || next === "_") {
		for (let j = pos + 2; j < str.length; j++) {
			const c = str.charCodeAt(j);
			if (c === 0x07) return j + 1 - pos;
			if (c === 0x1b && str[j + 1] === "\\") return j + 2 - pos;
		}
		return 0;
	}

	return 0;
}

// Keep the original opener, including params and the BEL/ST terminator. Some terminals
// only make BEL-terminated links clickable, including on continuation lines.
function parseOsc8Hyperlink(code: string): string | undefined {
	if (!code.startsWith("\x1b]8;")) return undefined;
	const separator = code.indexOf(";", 4);
	if (separator < 0) return undefined;
	const end = code.length - (code.endsWith("\x07") ? 1 : 2);
	return separator + 1 < end ? code : "";
}

function formatOsc8Close(opener: string): string {
	if (!opener) return "";
	return opener.endsWith("\x07") ? "\x1b]8;;\x07" : "\x1b]8;;\x1b\\";
}

export function getActiveOsc8Close(prefix: string): string {
	if (!prefix.includes("\x1b]8;")) return "";
	let opener = "";
	scanAnsi(prefix, (start, end) => {
		opener = parseOsc8Hyperlink(prefix.slice(start, end)) ?? opener;
	});
	return formatOsc8Close(opener);
}

/** Track active SGR attributes and OSC 8 links across line breaks. */
export class AnsiCodeTracker {
	// Bit n represents SGR n. Selective resets use n + 20, except 22 which clears bold and dim.
	private attributes = 0;
	private fgColor: string | null = null;
	private bgColor: string | null = null;
	private activeHyperlink = "";

	process(ansiCode: string): void {
		if (!ansiCode.endsWith("m")) {
			this.activeHyperlink = parseOsc8Hyperlink(ansiCode) ?? this.activeHyperlink;
			return;
		}
		const params = /\x1b\[([\d;]*)m/.exec(ansiCode)?.[1];
		if (params === undefined) return;
		if (params === "" || params === "0") {
			this.reset();
			return;
		}

		const parts = params.split(";");
		for (let i = 0; i < parts.length; i++) {
			const code = Number.parseInt(parts[i], 10);
			if (code === 0) {
				this.reset();
			} else if (code >= 1 && code <= 9 && code !== 6) {
				this.attributes |= 1 << code;
			} else if (code === 22) {
				this.attributes &= ~((1 << 1) | (1 << 2));
			} else if (code >= 21 && code <= 29) {
				this.attributes &= ~(1 << (code - 20));
			} else if (code === 38 || code === 48) {
				// Preserve the original parameters of indexed (5;N) and RGB (2;R;G;B) colors.
				const size = parts[i + 1] === "5" ? 3 : parts[i + 1] === "2" ? 5 : 0;
				if (!size || i + size > parts.length) continue;
				const color = size === parts.length ? params : parts.slice(i, i + size).join(";");
				if (code === 38) this.fgColor = color;
				else this.bgColor = color;
				i += size - 1;
			} else if (code === 39) {
				this.fgColor = null;
			} else if (code === 49) {
				this.bgColor = null;
			} else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
				this.fgColor = String(code);
			} else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
				this.bgColor = String(code);
			}
		}
	}

	// SGR reset does not close the active hyperlink.
	private reset(): void {
		this.attributes = 0;
		this.fgColor = null;
		this.bgColor = null;
	}

	clear(): void {
		this.reset();
		this.activeHyperlink = "";
	}

	getActiveCodes(): string {
		if (!this.attributes && !this.fgColor && !this.bgColor) return this.activeHyperlink;
		const codes: string[] = [];
		for (let code = 1; code <= 9; code++) {
			if (this.attributes & (1 << code)) codes.push(String(code));
		}
		if (this.fgColor) codes.push(this.fgColor);
		if (this.bgColor) codes.push(this.bgColor);
		return `\x1b[${codes.join(";")}m${this.activeHyperlink}`;
	}

	getActiveBackgroundCode(): string {
		return this.bgColor ? `\x1b[${this.bgColor}m` : "";
	}

	hasActiveCodes(): boolean {
		return !!(this.attributes || this.fgColor || this.bgColor || this.activeHyperlink);
	}

	/** Don't extend underline, strikethrough or hyperlinks into line padding. */
	getLineEndReset(): string {
		let result = "";
		if (this.attributes & (1 << 4)) result += "\x1b[24m";
		if (this.attributes & (1 << 9)) result += "\x1b[29m";
		return result + formatOsc8Close(this.activeHyperlink);
	}
}

/** Optionally retain the codes from whitespace discarded during wrapping. */
export function updateTrackerFromText(text: string, tracker: AnsiCodeTracker, collect = false): string {
	let codes = "";
	scanAnsi(text, (start, end) => {
		const code = text.slice(start, end);
		tracker.process(code);
		if (collect) codes += code;
	});
	return codes;
}
