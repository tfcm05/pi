/**
 * Env-flag parsing. Zero runtime dependencies so hot-path and probe modules can import it freely.
 */

/** Flags accept `1`, `true`, and `yes` in any casing; anything else (including unset) is false. */
export function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

export function areExperimentalFeaturesEnabled(): boolean {
	return process.env.PI_EXPERIMENTAL === "1";
}

/** Apply after adopting the caller's environment, just as on a direct CLI launch. */
export function setCliAgentEnv(): void {
	process.env.PI_CODING_AGENT = "true";
	process.env.AI_AGENT = "pi";
}
