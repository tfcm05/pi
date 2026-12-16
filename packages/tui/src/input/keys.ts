/**
 * Keyboard input handling for terminal applications.
 *
 * Supports both legacy terminal sequences and Kitty keyboard protocol.
 * Key sequence parsing follows OpenTUI's parse.keypress.ts
 * (https://github.com/sst/opentui/blob/7da92b4088aebfe27b9f691c04163a48821e49fd/packages/core/src/lib/parse.keypress.ts),
 * Copyright (c) 2025 opentui, used under the MIT license:
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction, including
 * without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the
 * following conditions: The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
 * KIND, EXPRESS OR IMPLIED.
 *
 * Symbol keys are also supported, however some ctrl+symbol combos
 * overlap with ASCII codes, e.g. ctrl+[ = ESC.
 * See: https://sw.kovidgoyal.net/kitty/keyboard-protocol/#legacy-ctrl-mapping-of-ascii-keys
 * Those can still be * used for ctrl+shift combos
 *
 * API:
 * - matchesKey(data, keyId) - Check if input matches a key identifier
 * - parseKey(data) - Parse input and return the key identifier
 * - Key - Helper object for creating typed key identifiers
 * - setKittyProtocolActive(active) - Set global Kitty protocol state
 * - isKittyProtocolActive() - Query global Kitty protocol state
 */

// =============================================================================
// Global Kitty Protocol State
// =============================================================================

let _kittyProtocolActive = false;

/**
 * Set the global Kitty keyboard protocol state.
 * Called by ProcessTerminal after detecting protocol support.
 */
export function setKittyProtocolActive(active: boolean): void {
	_kittyProtocolActive = active;
}

/**
 * Query whether Kitty keyboard protocol is currently active.
 */
export function isKittyProtocolActive(): boolean {
	return _kittyProtocolActive;
}

// =============================================================================
// Type-Safe Key Identifiers
// =============================================================================

type Letter =
	| "a"
	| "b"
	| "c"
	| "d"
	| "e"
	| "f"
	| "g"
	| "h"
	| "i"
	| "j"
	| "k"
	| "l"
	| "m"
	| "n"
	| "o"
	| "p"
	| "q"
	| "r"
	| "s"
	| "t"
	| "u"
	| "v"
	| "w"
	| "x"
	| "y"
	| "z";

type Digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";

type SymbolKey =
	| "`"
	| "-"
	| "="
	| "["
	| "]"
	| "\\"
	| ";"
	| "'"
	| ","
	| "."
	| "/"
	| "!"
	| "@"
	| "#"
	| "$"
	| "%"
	| "^"
	| "&"
	| "*"
	| "("
	| ")"
	| "_"
	| "+"
	| "|"
	| "~"
	| "{"
	| "}"
	| ":"
	| "<"
	| ">"
	| "?";

type SpecialKey =
	| "escape"
	| "esc"
	| "enter"
	| "return"
	| "tab"
	| "space"
	| "backspace"
	| "delete"
	| "insert"
	| "clear"
	| "home"
	| "end"
	| "pageUp"
	| "pageDown"
	| "up"
	| "down"
	| "left"
	| "right"
	| "f1"
	| "f2"
	| "f3"
	| "f4"
	| "f5"
	| "f6"
	| "f7"
	| "f8"
	| "f9"
	| "f10"
	| "f11"
	| "f12";

type BaseKey = Letter | Digit | SymbolKey | SpecialKey;
type ModifierName = "ctrl" | "shift" | "alt" | "super";

type ModifiedKeyId<Key extends string, RemainingModifiers extends ModifierName = ModifierName> = {
	[M in RemainingModifiers]: `${M}+${Key}` | `${M}+${ModifiedKeyId<Key, Exclude<RemainingModifiers, M>>}`;
}[RemainingModifiers];

/**
 * Union type of all valid key identifiers.
 * Provides autocomplete and catches typos at compile time.
 */
export type KeyId = BaseKey | ModifiedKeyId<BaseKey>;

/**
 * Helper object for creating typed key identifiers with autocomplete.
 *
 * Usage:
 * - Key.escape, Key.enter, Key.tab, etc. for special keys
 * - Key.backtick, Key.comma, Key.period, etc. for symbol keys
 * - Key.ctrl("c"), Key.alt("x"), Key.super("k") for single modifiers
 * - Key.ctrlShift("p"), Key.ctrlAlt("x"), Key.ctrlSuper("k") for combined modifiers
 */
export const Key = {
	// Special keys
	escape: "escape" as const,
	esc: "esc" as const,
	enter: "enter" as const,
	return: "return" as const,
	tab: "tab" as const,
	space: "space" as const,
	backspace: "backspace" as const,
	delete: "delete" as const,
	insert: "insert" as const,
	clear: "clear" as const,
	home: "home" as const,
	end: "end" as const,
	pageUp: "pageUp" as const,
	pageDown: "pageDown" as const,
	up: "up" as const,
	down: "down" as const,
	left: "left" as const,
	right: "right" as const,
	f1: "f1" as const,
	f2: "f2" as const,
	f3: "f3" as const,
	f4: "f4" as const,
	f5: "f5" as const,
	f6: "f6" as const,
	f7: "f7" as const,
	f8: "f8" as const,
	f9: "f9" as const,
	f10: "f10" as const,
	f11: "f11" as const,
	f12: "f12" as const,

	// Symbol keys
	backtick: "`" as const,
	hyphen: "-" as const,
	equals: "=" as const,
	leftbracket: "[" as const,
	rightbracket: "]" as const,
	backslash: "\\" as const,
	semicolon: ";" as const,
	quote: "'" as const,
	comma: "," as const,
	period: "." as const,
	slash: "/" as const,
	exclamation: "!" as const,
	at: "@" as const,
	hash: "#" as const,
	dollar: "$" as const,
	percent: "%" as const,
	caret: "^" as const,
	ampersand: "&" as const,
	asterisk: "*" as const,
	leftparen: "(" as const,
	rightparen: ")" as const,
	underscore: "_" as const,
	plus: "+" as const,
	pipe: "|" as const,
	tilde: "~" as const,
	leftbrace: "{" as const,
	rightbrace: "}" as const,
	colon: ":" as const,
	lessthan: "<" as const,
	greaterthan: ">" as const,
	question: "?" as const,

	// Single modifiers
	ctrl: <K extends BaseKey>(key: K): `ctrl+${K}` => `ctrl+${key}`,
	shift: <K extends BaseKey>(key: K): `shift+${K}` => `shift+${key}`,
	alt: <K extends BaseKey>(key: K): `alt+${K}` => `alt+${key}`,
	super: <K extends BaseKey>(key: K): `super+${K}` => `super+${key}`,

	// Combined modifiers
	ctrlShift: <K extends BaseKey>(key: K): `ctrl+shift+${K}` => `ctrl+shift+${key}`,
	shiftCtrl: <K extends BaseKey>(key: K): `shift+ctrl+${K}` => `shift+ctrl+${key}`,
	ctrlAlt: <K extends BaseKey>(key: K): `ctrl+alt+${K}` => `ctrl+alt+${key}`,
	altCtrl: <K extends BaseKey>(key: K): `alt+ctrl+${K}` => `alt+ctrl+${key}`,
	shiftAlt: <K extends BaseKey>(key: K): `shift+alt+${K}` => `shift+alt+${key}`,
	altShift: <K extends BaseKey>(key: K): `alt+shift+${K}` => `alt+shift+${key}`,
	ctrlSuper: <K extends BaseKey>(key: K): `ctrl+super+${K}` => `ctrl+super+${key}`,
	superCtrl: <K extends BaseKey>(key: K): `super+ctrl+${K}` => `super+ctrl+${key}`,
	shiftSuper: <K extends BaseKey>(key: K): `shift+super+${K}` => `shift+super+${key}`,
	superShift: <K extends BaseKey>(key: K): `super+shift+${K}` => `super+shift+${key}`,
	altSuper: <K extends BaseKey>(key: K): `alt+super+${K}` => `alt+super+${key}`,
	superAlt: <K extends BaseKey>(key: K): `super+alt+${K}` => `super+alt+${key}`,

	// Triple modifiers
	ctrlShiftAlt: <K extends BaseKey>(key: K): `ctrl+shift+alt+${K}` => `ctrl+shift+alt+${key}`,
	ctrlShiftSuper: <K extends BaseKey>(key: K): `ctrl+shift+super+${K}` => `ctrl+shift+super+${key}`,
} as const;

// =============================================================================
// Constants
// =============================================================================

const SHIFTED_SYMBOL_KEYS = new Set("~!@#$%^&*()_+|{}:<>?");
const SYMBOL_KEYS = new Set([..."`-=[]\\;',./", ...SHIFTED_SYMBOL_KEYS]);

const MODIFIER_NAMES = ["shift", "alt", "ctrl", "super"] as const;

const MODIFIERS = {
	shift: 1,
	alt: 2,
	ctrl: 4,
	super: 8,
} as const;

const LOCK_MASK = 64 + 128; // Caps Lock + Num Lock

const CODEPOINTS = {
	escape: 27,
	tab: 9,
	enter: 13,
	space: 32,
	backspace: 127,
	kpEnter: 57414, // Numpad Enter (Kitty protocol)
} as const;

const ARROW_CODEPOINTS = {
	up: -1,
	down: -2,
	right: -3,
	left: -4,
} as const;

const FUNCTIONAL_CODEPOINTS = {
	delete: -10,
	insert: -11,
	pageUp: -12,
	pageDown: -13,
	home: -14,
	end: -15,
} as const;

const KITTY_FUNCTIONAL_KEY_EQUIVALENTS = new Map<number, number>([
	[57399, 48], // KP_0 -> 0
	[57400, 49], // KP_1 -> 1
	[57401, 50], // KP_2 -> 2
	[57402, 51], // KP_3 -> 3
	[57403, 52], // KP_4 -> 4
	[57404, 53], // KP_5 -> 5
	[57405, 54], // KP_6 -> 6
	[57406, 55], // KP_7 -> 7
	[57407, 56], // KP_8 -> 8
	[57408, 57], // KP_9 -> 9
	[57409, 46], // KP_DECIMAL -> .
	[57410, 47], // KP_DIVIDE -> /
	[57411, 42], // KP_MULTIPLY -> *
	[57412, 45], // KP_SUBTRACT -> -
	[57413, 43], // KP_ADD -> +
	[57415, 61], // KP_EQUAL -> =
	[57416, 44], // KP_SEPARATOR -> ,
	[57417, ARROW_CODEPOINTS.left],
	[57418, ARROW_CODEPOINTS.right],
	[57419, ARROW_CODEPOINTS.up],
	[57420, ARROW_CODEPOINTS.down],
	[57421, FUNCTIONAL_CODEPOINTS.pageUp],
	[57422, FUNCTIONAL_CODEPOINTS.pageDown],
	[57423, FUNCTIONAL_CODEPOINTS.home],
	[57424, FUNCTIONAL_CODEPOINTS.end],
	[57425, FUNCTIONAL_CODEPOINTS.insert],
	[57426, FUNCTIONAL_CODEPOINTS.delete],
]);

function normalizeKittyFunctionalCodepoint(codepoint: number): number {
	if (codepoint < 57399) return codepoint;
	return KITTY_FUNCTIONAL_KEY_EQUIVALENTS.get(codepoint) ?? codepoint;
}

const LEGACY_SEQUENCE_KEY_IDS: Record<string, KeyId> = {
	"\x1b[A": "up",
	"\x1b[B": "down",
	"\x1b[C": "right",
	"\x1b[D": "left",
	"\x1b[H": "home",
	"\x1b[F": "end",
	"\x1b[Z": "shift+tab",
	"\x1bOM": "enter",
	"\x1bOA": "up",
	"\x1bOB": "down",
	"\x1bOC": "right",
	"\x1bOD": "left",
	"\x1bOH": "home",
	"\x1bOF": "end",
	"\x1b[E": "clear",
	"\x1bOE": "clear",
	"\x1bOe": "ctrl+clear",
	"\x1b[e": "shift+clear",
	"\x1b[2~": "insert",
	"\x1b[2$": "shift+insert",
	"\x1b[2^": "ctrl+insert",
	"\x1b[3$": "shift+delete",
	"\x1b[3^": "ctrl+delete",
	"\x1b[[5~": "pageUp",
	"\x1b[[6~": "pageDown",
	"\x1b[a": "shift+up",
	"\x1b[b": "shift+down",
	"\x1b[c": "shift+right",
	"\x1b[d": "shift+left",
	"\x1bOa": "ctrl+up",
	"\x1bOb": "ctrl+down",
	"\x1bOc": "ctrl+right",
	"\x1bOd": "ctrl+left",
	"\x1b[5$": "shift+pageUp",
	"\x1b[6$": "shift+pageDown",
	"\x1b[7$": "shift+home",
	"\x1b[8$": "shift+end",
	"\x1b[5^": "ctrl+pageUp",
	"\x1b[6^": "ctrl+pageDown",
	"\x1b[7^": "ctrl+home",
	"\x1b[8^": "ctrl+end",
	"\x1bOP": "f1",
	"\x1bOQ": "f2",
	"\x1bOR": "f3",
	"\x1bOS": "f4",
	"\x1b[11~": "f1",
	"\x1b[12~": "f2",
	"\x1b[13~": "f3",
	"\x1b[14~": "f4",
	"\x1b[[A": "f1",
	"\x1b[[B": "f2",
	"\x1b[[C": "f3",
	"\x1b[[D": "f4",
	"\x1b[[E": "f5",
	"\x1b[15~": "f5",
	"\x1b[17~": "f6",
	"\x1b[18~": "f7",
	"\x1b[19~": "f8",
	"\x1b[20~": "f9",
	"\x1b[21~": "f10",
	"\x1b[23~": "f11",
	"\x1b[24~": "f12",
	"\x1bb": "alt+left",
	"\x1bf": "alt+right",
	"\x1bp": "alt+up",
	"\x1bn": "alt+down",
} as const;

/**
 * Event types from Kitty keyboard protocol (flag 2)
 * 1 = key press, 2 = key repeat, 3 = key release
 */
export type KeyEventType = "press" | "repeat" | "release";

/** Check for Kitty release events, ignoring bracketed pastes that contain text like ":3F". */
export function isKeyRelease(data: string): boolean {
	return data.length >= 3 && !data.includes("\x1b[200~") && /:3[u~ABCDHF]/.test(data);
}

/** Check for Kitty repeat events outside bracketed paste. */
export function isKeyRepeat(data: string): boolean {
	return data.length >= 3 && !data.includes("\x1b[200~") && /:2[u~ABCDHFPQS]/.test(data);
}

const SUPPORTED_MODIFIERS = MODIFIERS.shift | MODIFIERS.ctrl | MODIFIERS.alt | MODIFIERS.super;

function formatKeyNameWithModifiers(keyName: string, modifier: number): string | undefined {
	if (modifier & ~(SUPPORTED_MODIFIERS | LOCK_MASK)) return undefined;
	let prefix = "";
	if (modifier & MODIFIERS.shift) prefix += "shift+";
	if (modifier & MODIFIERS.ctrl) prefix += "ctrl+";
	if (modifier & MODIFIERS.alt) prefix += "alt+";
	if (modifier & MODIFIERS.super) prefix += "super+";
	return prefix + keyName;
}

// Bindings are stable across keystrokes. Cache their canonical spelling, never an action
// or its priority: setUserBindings and extension shortcuts must take effect immediately.
const keyIds = new Map<KeyId, string>();

function parseKeyId(keyId: KeyId): string | undefined {
	const cached = keyIds.get(keyId);
	if (cached !== undefined) return cached;
	let key = keyId.toLowerCase();
	let modifier = 0;
	while (key.length > 1 && key.includes("+")) {
		const name = MODIFIER_NAMES.find((name) => key.startsWith(`${name}+`));
		if (!name || (modifier & MODIFIERS[name])) return undefined;
		modifier |= MODIFIERS[name];
		key = key.slice(name.length + 1);
	}
	if (!key) return undefined;
	if (key === "esc") key = "escape";
	else if (key === "return") key = "enter";
	else if (key === "pageup") key = "pageUp";
	else if (key === "pagedown") key = "pageDown";
	const id = formatKeyNameWithModifiers(key, modifier);
	if (id && keyId.length <= 32) {
		if (keyIds.size >= 256) keyIds.clear();
		keyIds.set(keyId, id);
	}
	return id;
}

/**
 * Match input data against a key identifier string.
 *
 * Supported key identifiers:
 * - Single keys: "escape", "tab", "enter", "backspace", "delete", "home", "end", "space"
 * - Arrow keys: "up", "down", "left", "right"
 * - Ctrl combinations: "ctrl+c", "ctrl+z", etc.
 * - Shift combinations: "shift+tab", "shift+enter"
 * - Alt combinations: "alt+enter", "alt+backspace"
 * - Super combinations: "super+k", "super+enter"
 * - Combined modifiers: "shift+ctrl+p", "ctrl+alt+x", "ctrl+super+k"
 *
 * Use the Key helper for autocomplete: Key.ctrl("c"), Key.escape, Key.ctrlShift("p"), Key.super("k")
 *
 * @param data - Raw input data from terminal
 * @param keyId - Key identifier (e.g., "ctrl+c", "escape", Key.ctrl("c"))
 */
export function matchesKey(data: string, keyId: KeyId): boolean {
	const id = parseKeyId(keyId);
	return id !== undefined && parseInput(data).matches.includes(id);
}

/** The display name is not necessarily the only binding (e.g. Tab is also Ctrl+I). */
interface KeyInput {
	name: string | undefined;
	matches: readonly string[];
	printable?: string;
}

const unknownInput: KeyInput = { name: undefined, matches: [] };
let lastData: string | undefined;
let lastKitty = false;
let lastInput: KeyInput;

function parseInput(data: string): KeyInput {
	if (data === lastData && lastKitty === _kittyProtocolActive) return lastInput;
	// A dispatch can check dozens of bindings. Keep just this short event, never a paste.
	if (!data || (data.length > 1 && data[0] !== "\x1b") || data.startsWith("\x1b[200~")) return unknownInput;
	const input = data.length <= 2 ? parseRawKey(data) : parseSequence(data);
	if (data.length <= 64) {
		lastData = data;
		lastKitty = _kittyProtocolActive;
		lastInput = input;
	}
	return input;
}

function formatParsedKey(effectiveCodepoint: number, modifier: number): string | undefined {
	let keyName: string | undefined;
	if (effectiveCodepoint === CODEPOINTS.escape) keyName = "escape";
	else if (effectiveCodepoint === CODEPOINTS.tab) keyName = "tab";
	else if (effectiveCodepoint === CODEPOINTS.enter || effectiveCodepoint === CODEPOINTS.kpEnter) keyName = "enter";
	else if (effectiveCodepoint === CODEPOINTS.space) keyName = "space";
	else if (effectiveCodepoint === CODEPOINTS.backspace) keyName = "backspace";
	else if (effectiveCodepoint === FUNCTIONAL_CODEPOINTS.delete) keyName = "delete";
	else if (effectiveCodepoint === FUNCTIONAL_CODEPOINTS.insert) keyName = "insert";
	else if (effectiveCodepoint === FUNCTIONAL_CODEPOINTS.home) keyName = "home";
	else if (effectiveCodepoint === FUNCTIONAL_CODEPOINTS.end) keyName = "end";
	else if (effectiveCodepoint === FUNCTIONAL_CODEPOINTS.pageUp) keyName = "pageUp";
	else if (effectiveCodepoint === FUNCTIONAL_CODEPOINTS.pageDown) keyName = "pageDown";
	else if (effectiveCodepoint === ARROW_CODEPOINTS.up) keyName = "up";
	else if (effectiveCodepoint === ARROW_CODEPOINTS.down) keyName = "down";
	else if (effectiveCodepoint === ARROW_CODEPOINTS.left) keyName = "left";
	else if (effectiveCodepoint === ARROW_CODEPOINTS.right) keyName = "right";
	else if (effectiveCodepoint >= 48 && effectiveCodepoint <= 57) keyName = String.fromCharCode(effectiveCodepoint);
	else if (effectiveCodepoint >= 97 && effectiveCodepoint <= 122) keyName = String.fromCharCode(effectiveCodepoint);
	else if (SYMBOL_KEYS.has(String.fromCharCode(effectiveCodepoint))) keyName = String.fromCharCode(effectiveCodepoint);

	if (!keyName) return undefined;
	return formatKeyNameWithModifiers(keyName, modifier);
}

function parseRawKey(data: string): KeyInput {
	const alt = data.length === 2;
	const code = data.charCodeAt(alt ? 1 : 0);
	const key = String.fromCharCode(code);
	const matches: string[] = [];
	let name: string | undefined;
	if (alt) {
		name = LEGACY_SEQUENCE_KEY_IDS[data];
		if (key === "\r") name = _kittyProtocolActive ? "shift+enter" : "alt+enter";
		else if (key === "\b" || key === "\x7f") name = "alt+backspace";
		else if (!_kittyProtocolActive && key === " ") name = "alt+space";
		else if (!_kittyProtocolActive && key === "B") name = "alt+left";
		else if (!_kittyProtocolActive && key === "F") name = "alt+right";
		if (name) matches.push(name);
		// Legacy ESC+b, for example, matches both Alt+Left and Alt+B.
		const printable = (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || SYMBOL_KEYS.has(key);
		if (!_kittyProtocolActive && printable) matches.push(`alt+${key}`);
	} else if (code >= 33 && code <= 126) {
		name = key;
		if (code >= 65 && code <= 90) matches.push(`shift+${key.toLowerCase()}`);
		else if (code >= 97 || (code >= 48 && code <= 57) || SYMBOL_KEYS.has(key)) matches.push(key);
	} else {
		if (key === "\x00") name = "ctrl+space";
		else if (key === "\b" || key === "\x7f") name = "backspace";
		else if (key === "\t") name = "tab";
		else if (key === "\n") name = _kittyProtocolActive ? "shift+enter" : "enter";
		else if (key === "\r") name = "enter";
		else if (key === "\x1b") name = "escape";
		else if (key === " ") name = "space";
		if (name && (code !== 0 || !_kittyProtocolActive)) matches.push(name);
	}

	// Control bytes can be shortcuts even when their preferred name is a special key.
	if ((code >= 1 && code <= 29) || code === 31) {
		const prefix = alt ? "ctrl+alt+" : "ctrl+";
		const ctrlKey = code === 31 ? "-" : String.fromCharCode(code <= 26 ? code + 96 : code + 64);
		if (!alt || !_kittyProtocolActive) {
			matches.push(prefix + ctrlKey);
			if (code === 31) matches.push(`${prefix}_`);
		} else if (code >= 27) {
			name = prefix + ctrlKey;
		}
	}
	return { name: name ?? matches[0], matches };
}

const cursorCodes: Record<string, number> = {
	A: ARROW_CODEPOINTS.up, B: ARROW_CODEPOINTS.down, C: ARROW_CODEPOINTS.right, D: ARROW_CODEPOINTS.left,
	H: FUNCTIONAL_CODEPOINTS.home, F: FUNCTIONAL_CODEPOINTS.end,
};
const functionCodes: Record<number, number> = {
	2: FUNCTIONAL_CODEPOINTS.insert, 3: FUNCTIONAL_CODEPOINTS.delete,
	5: FUNCTIONAL_CODEPOINTS.pageUp, 6: FUNCTIONAL_CODEPOINTS.pageDown,
	7: FUNCTIONAL_CODEPOINTS.home, 8: FUNCTIONAL_CODEPOINTS.end,
};

function parseSequence(data: string): KeyInput {
	// Longer sequences are never table entries. Avoid hashing arbitrary terminal text.
	if (data.length <= 5) {
		const legacy = LEGACY_SEQUENCE_KEY_IDS[data];
		if (legacy) return { name: legacy, matches: [legacy] };
		// Legacy aliases recognized by matchesKey but not named by parseKey.
		if (data === "\x1b[1~" || data === "\x1b[4~") {
			return { name: undefined, matches: [data[2] === "1" ? "home" : "end"] };
		}
	}
	if (data[1] !== "[") return unknownInput;
	if (data.endsWith("u")) {
		const key = parseKittyCharacter(data);
		return key ? parseCharacterKey(key) : unknownInput;
	}
	if (data.endsWith("~")) {
		// xterm modifyOtherKeys: CSI 27 ; modifier ; keycode ~
		const other = /^\x1b\[27;(\d+);(\d+)~$/.exec(data);
		if (other) return parseCharacterKey({ codepoint: Number(other[2]), modifier: Number(other[1]) - 1 }, true);
		const match = /^\x1b\[(\d+)(?:;(\d+))?(?::\d+)?~$/.exec(data);
		if (!match) return unknownInput;
		const code = functionCodes[Number(match[1])];
		if (code === undefined) return unknownInput;
		const name = formatParsedKey(code, Number(match[2] ?? 1) - 1);
		return name ? { name, matches: [name] } : unknownInput;
	}
	const cursor = /^\x1b\[1;(\d+)(?::\d+)?([ABCDHF])$/.exec(data);
	if (!cursor) return unknownInput;
	const name = formatParsedKey(cursorCodes[cursor[2]!]!, Number(cursor[1]) - 1);
	return name ? { name, matches: [name] } : unknownInput;
}

function isBindable(code: number, modifier: number, modifyOtherKeys: boolean): boolean {
	if (code === CODEPOINTS.escape && modifier !== 0) return false;
	if (code > 127) return !modifyOtherKeys && code === CODEPOINTS.kpEnter;
	// Unmodified Tab and Enter only accept their raw or Kitty spellings.
	return !modifyOtherKeys || modifier !== 0 || (code !== CODEPOINTS.tab && code !== CODEPOINTS.enter);
}

interface CharacterKey {
	codepoint: number;
	modifier: number;
	shiftedKey?: number;
	baseLayoutKey?: number;
}

function parseKittyCharacter(data: string): CharacterKey | undefined {
	// CSI-u: codepoint[:shifted[:base-layout]][;modifier][:event]u
	const match = /^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::\d+)?u$/.exec(data);
	if (!match) return undefined;
	return {
		codepoint: normalizeKittyFunctionalCodepoint(Number(match[1])),
		modifier: Number(match[4] ?? 1) - 1,
		shiftedKey: match[2] ? normalizeKittyFunctionalCodepoint(Number(match[2])) : undefined,
		baseLayoutKey: match[3] ? Number(match[3]) : undefined,
	};
}

function printableCharacter({ codepoint, modifier, shiftedKey }: CharacterKey): string | undefined {
	if ((modifier & ~(MODIFIERS.shift | LOCK_MASK)) !== 0 || !Number.isFinite(codepoint)) return undefined;
	const text = (modifier & MODIFIERS.shift) && shiftedKey !== undefined ? shiftedKey : codepoint;
	return text >= 32 && text <= 0x10ffff ? String.fromCodePoint(text) : undefined;
}

function parseCharacterKey(key: CharacterKey, modifyOtherKeys = false): KeyInput {
	const { codepoint, modifier, shiftedKey, baseLayoutKey } = key;
	const shift = modifier & MODIFIERS.shift;
	const normalized = modifyOtherKeys ? normalizeKittyFunctionalCodepoint(codepoint) : codepoint;
	const physical = shift && normalized >= 65 && normalized <= 90 ? normalized + 32 : normalized;
	const physicalName = formatParsedKey(physical, modifier);
	let name = physicalName;

	// Kitty ignores lock bits. xterm bindings use the exact modifier and raw keycode,
	// even though parseKey displays the same normalized names for both protocols.
	const mod = modifyOtherKeys ? modifier : modifier & ~LOCK_MASK;
	const supported = mod >= 0 && mod <= SUPPORTED_MODIFIERS;
	const matches = physicalName && supported && isBindable(codepoint, mod, modifyOtherKeys) ? [physicalName] : [];

	// A recognized Latin key or symbol is authoritative on remapped layouts. A digit
	// keeps its display name but may also match its reported base-layout shortcut.
	if (
		baseLayoutKey !== undefined &&
		(physical < 97 || physical > 122) &&
		!SYMBOL_KEYS.has(String.fromCharCode(physical))
	) {
		const baseName = formatParsedKey(baseLayoutKey, modifier);
		if (baseName && isBindable(baseLayoutKey, mod, false)) matches.push(baseName);
		if (physical < 48 || physical > 57) name = baseName;
	}

	// Keep both spellings: e.g. Ctrl+Shift+= and Ctrl++. Kitty supplies the shifted
	// key separately, while xterm sends the resulting symbol as the primary keycode.
	const logical = modifyOtherKeys ? normalized : shiftedKey;
	const symbols = modifyOtherKeys ? SHIFTED_SYMBOL_KEYS : SYMBOL_KEYS;
	if (shift && logical !== undefined && symbols.has(String.fromCharCode(logical))) {
		name = formatParsedKey(logical, modifier & ~MODIFIERS.shift);
		if (name && supported && logical <= 127) matches.push(name);
	}

	return { name, matches, printable: printableCharacter(key) };
}

/** Preferred key name for display. Use matchesKey to test a binding, including aliases. */
export function parseKey(data: string): string | undefined {
	return parseInput(data).name;
}

/** Decode a plain or Shift-modified Kitty CSI-u text key. */
export function decodeKittyPrintable(data: string): string | undefined {
	if (!data.endsWith("u")) return undefined;
	if (data === lastData) return lastInput.printable;
	// Text-only consumers need neither shortcut aliases nor a display name.
	const key = parseKittyCharacter(data);
	return key && printableCharacter(key);
}

export function decodePrintableKey(data: string): string | undefined {
	return parseInput(data).printable;
}
