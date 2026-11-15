/**
 * Env-flag parsing. Zero runtime dependencies so hot-path and probe modules can import it freely.
 */

/** Flags accept `1`, `true`, and `yes` in any casing; anything else (including unset) is false. */
export function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}
