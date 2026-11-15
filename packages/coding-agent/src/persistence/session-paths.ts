/**
 * Session path derivation.
 *
 * Leaf module: pure string/path math over a cwd and an agent directory. It must not import
 * session-projection / session-store / session-discovery — those three form the persistence
 * triangle, and this file has to stay acyclic from all of them.
 */

import { join } from "path";
import { getAgentDir as getDefaultAgentDir } from "../utils/storage/config.ts";
import { resolvePath } from "../utils/storage/paths.ts";

/**
 * Compute the default session directory for a cwd.
 * Encodes cwd into a safe directory name under ~/.pi/agent/sessions/.
 */
export function getDefaultSessionDirPath(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(resolvedAgentDir, "sessions", safePath);
}
