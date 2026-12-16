export const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

/** The last entry is the only suffix that can overlap a split terminator. Join the payload once. */
export function appendPaste(parts: string[], data: string): { text: string; remaining: string } | undefined {
	const chunk = (parts.pop() ?? "") + data;
	const end = chunk.indexOf(BRACKETED_PASTE_END);
	if (end < 0) {
		const overlap = BRACKETED_PASTE_END.length - 1;
		parts.push(chunk.slice(0, -overlap), chunk.slice(-overlap));
		return undefined;
	}
	parts.push(chunk.slice(0, end));
	return { text: parts.join(""), remaining: chunk.slice(end + BRACKETED_PASTE_END.length) };
}
