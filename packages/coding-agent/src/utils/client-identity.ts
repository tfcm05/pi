import { type ClientIdentity, formatUserAgent } from "pi-ai";
import { VERSION } from "./storage/config.ts";

/**
 * How pi's requests identify it to providers: a detailed `User-Agent` with pi's version and no
 * attribution headers.
 */
export function getClientIdentity(): ClientIdentity {
	return {
		userAgent: "detailed",
		version: VERSION,
		attribution: null,
	};
}

/** pi's `User-Agent` for its own network requests; the same detailed form pi-ai sends to providers. */
export function getPiUserAgent(version: string): string {
	return formatUserAgent({ userAgent: "detailed", version });
}
