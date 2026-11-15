/**
 * Startup and runtime diagnostics: from wherever a problem was noticed up to the UI that shows it.
 */
export interface AgentSessionRuntimeDiagnostic {
	type: "info" | "warning" | "error";
	message: string;
}
