/**
 * OSC 133 prompt marks: the terminal uses them to fold and jump between finished commands, so each
 * rendered message is wrapped in the zone it represents.
 */
const ZONE_START = "\x1b]133;A\x07";
const ZONE_END = "\x1b]133;B\x07";
const ZONE_FINAL = "\x1b]133;C\x07";

/** Mark the first and last rendered line as one OSC 133 zone. */
export function wrapInOsc133Zone(lines: string[]): string[] {
	if (lines.length === 0) return lines;
	lines[0] = ZONE_START + lines[0];
	lines[lines.length - 1] = ZONE_END + ZONE_FINAL + lines[lines.length - 1];
	return lines;
}
