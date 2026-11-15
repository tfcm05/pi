import type { ClientIdentity } from "pi-ai";
import { VERSION } from "../utils/config.ts";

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
