/**
 * Committed root contract (src/index.ts re-exports exactly this).
 * Curated in scripts/build-public-surfaces.mjs; regenerate, do not add by taste.
 */

export {
	CONFIG_DIR_NAME,
	getAgentDir,
	getPackageDir,
	VERSION,
} from "../utils/storage/config.ts";

export {
	AgentSession,
	type AgentSessionEvent,
} from "../session/agent/agent-session.ts";

export type {
	ExtensionAPI,
} from "../core/extensions/index.ts";

export {
	ModelRegistry,
} from "../models/catalog/model-registry.ts";

export {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
	createCodingTools,
} from "../session/sdk.ts";
