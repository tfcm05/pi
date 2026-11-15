import type { CacheRetention, ProviderEnv } from "../types.ts";
import { getProviderEnvValue } from "./catalog/provider-env.ts";

/**
 * Prompt-cache retention a request asks for: the explicit option, else `PI_CACHE_RETENTION=long`, else short.
 */
export function resolveCacheRetention(cacheRetention?: CacheRetention, env?: ProviderEnv): CacheRetention {
	if (cacheRetention) return cacheRetention;
	return getProviderEnvValue("PI_CACHE_RETENTION", env) === "long" ? "long" : "short";
}
