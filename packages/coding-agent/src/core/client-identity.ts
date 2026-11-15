import type { ClientIdentity } from "pi-ai";
import { VERSION } from "../config.ts";
import type { SettingsManager } from "../settings/settings-manager.ts";

/**
 * How pi's requests identify it to providers: a detailed `User-Agent` with pi's version and no attribution headers.
 */
export function getClientIdentity(_settingsManager: SettingsManager): ClientIdentity {
	return {
		userAgent: "detailed",
		version: VERSION,
		attribution: null,
	};
}
