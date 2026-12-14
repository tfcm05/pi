/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import type { AgentSessionRuntimeDiagnostic } from "./shared/view/diagnostics.ts";
import { areExperimentalFeaturesEnabled, isTruthyEnvFlag, setCliAgentEnv } from "./utils/process/env.ts";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { type ImageContent, modelsAreEqual } from "pi-ai";
import { setCapabilityOverrides, takeProgramResumeToken } from "pi-tui/dist/runtime.js";
import chalk from "chalk";
import { type Args, getPackageCommandName, normalizeSessionName, parseArgs, printHelp } from "./cli/input/args.ts";
import {
	type AuthCheckResult,
	checkProviderAuth,
	createAuthCheckModelRuntime,
	getProviderCredential,
} from "./cli/commands/auth-check.ts";
import {
	type AuthCommand,
	AuthCommandError,
	getAuthCommandName,
	getAuthCommandUsage,
	isAuthCommandHelp,
	parseAuthCommand,
	printAuthCommandHelp,
	validateAuthCommandArgs,
} from "./cli/commands/auth-command.ts";
import { resolveCredentialForPrint } from "./cli/commands/credential-print.ts";
import { processFileArguments } from "./cli/input/file-processor.ts";
import { buildInitialMessage } from "./cli/input/initial-message.ts";
import { listModels } from "./cli/commands/list-models.ts";
import { createProjectTrustContext, resolveProjectTrustedWithExtensions } from "./cli/commands/project-trust.ts";
import {
	APP_NAME,
	CONFIG_DIR_NAME,
	ENV_AGENT_DIR,
	ENV_SESSION_DIR,
	expandTildePath,
	getAgentDir,
	getExtensionHostPath,
	getSettingsPath,
	isBunBinary,
	PACKAGE_NAME,
	VERSION,
} from "./utils/storage/config.ts";
import { type CreateAgentSessionRuntimeFactory, createAgentSessionRuntime } from "./session/agent/runtime.ts";
import { createAgentSessionServices } from "./session/agent/services.ts";
import { formatNoModelsAvailableMessage } from "./models/auth/auth-guidance.ts";
import { AuthStorage, ReadOnlyAuthStorage } from "./models/auth/auth-storage.ts";
import type { InlineExtension } from "./core/extensions/contract/types.ts";
import { extensionHostState, setExtensionHostProvider } from "./core/extensions/host/registrations.ts";
import {
	applyHttpProxySettings,
	configureHttpDispatcher,
	setupCliHttpDispatcher,
} from "./models/observability/http-dispatcher.ts";
import { resolveCliModel, resolveModelScope, type ScopedModel } from "./models/catalog/model-resolver.ts";
import { ModelRuntime } from "./models/routing/model-runtime.ts";
import { flushCliStdio, restoreStdout, takeOverStdout } from "./utils/storage/output-guard.ts";
import { type AppMode } from "./settings/project-trust.ts";
import { type CreateAgentSessionOptions, createAgentSession } from "./session/sdk.ts";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdIssue,
	getMissingSessionCwdOptions,
	type MissingSessionCwdChoice,
	MissingSessionCwdError,
	type SessionCwdIssue,
} from "./persistence/session-cwd.ts";
import { resolveSessionId } from "./persistence/session-discovery.ts";
import { SessionManager } from "./persistence/session-manager.ts";
import { assertValidSessionId } from "./persistence/session-projection.ts";
import { collectSettingsDiagnostics, deduplicateDiagnostics } from "./settings/settings-diagnostics.ts";
import { SettingsManager } from "./settings/settings-manager.ts";
import { printTimings, resetTimings, time } from "./utils/process/timings.ts";
import { installPerfProbePrinter } from "./utils/process/perf-probe.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "./settings/trust-manager.ts";
import { builtInExtensions } from "./extensions/index.ts";
import { loadMcpCommand } from "./extensions/mcp/transport/cli.lazy.ts";
import { runMigrations, showDeprecationWarnings } from "./migrations.ts";
import { configureCliTheme, stopThemeWatcher, themeRuntime } from "./ui-kit/theme/theme-runtime.ts";
import { isLocalPath, normalizePath, resolvePath } from "./utils/storage/paths.ts";

const EXTENSION_LOAD_FAILURE_HINT = `Hint: Start without extensions using "${APP_NAME} -ne".`;

/**
 * Read all content from piped stdin.
 * Returns undefined if stdin is a TTY (interactive terminal).
 */
async function readPipedStdin(): Promise<string | undefined> {
	// If stdin is a TTY, we're running interactively - don't read stdin
	if (process.stdin.isTTY) {
		return undefined;
	}

	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", () => {
			resolve(data.trim() || undefined);
		});
		process.stdin.resume();
	});
}

function reportDiagnostics(diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const color = diagnostic.type === "error" ? chalk.red : diagnostic.type === "warning" ? chalk.yellow : chalk.dim;
		const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
		console.error(color(`${prefix}${diagnostic.message}`));
	}
}

function shouldRunFirstTimeSetup(): boolean {
	return (
		areExperimentalFeaturesEnabled() &&
		PACKAGE_NAME === "pi-coding-agent" &&
		APP_NAME === "pi" &&
		CONFIG_DIR_NAME === ".pi" &&
		!process.env[ENV_AGENT_DIR] &&
		!existsSync(getSettingsPath())
	);
}

function configureRuntime(settings: SettingsManager): void {
	setCapabilityOverrides(settings.getTerminalCapabilityOverrides());
	applyHttpProxySettings(settings.getGlobalSettings().httpProxy);
	configureHttpDispatcher(settings.getHttpIdleTimeoutMs());
}

function resolveAppMode(parsed: Args, stdinIsTTY: boolean, stdoutIsTTY: boolean): AppMode {
	if (parsed.mode === "rpc") {
		return "rpc";
	}
	if (parsed.mode === "json") {
		return "json";
	}
	if (parsed.print || !stdinIsTTY || !stdoutIsTTY) {
		return "print";
	}
	return "interactive";
}

async function runAuthCommand(args: string[]): Promise<boolean> {
	if (isAuthCommandHelp(args)) {
		printAuthCommandHelp();
		return true;
	}

	let command: AuthCommand | undefined;
	try {
		command = parseAuthCommand(args);
	} catch (error) {
		const message = error instanceof AuthCommandError ? error.message : "Failed to parse auth command";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
		return true;
	}
	if (!command) return false;

	const parsed = parseArgs(command.args);
	if (parsed.unknownFlags.size > 0) {
		const option = parsed.unknownFlags.keys().next().value;
		console.error(chalk.red(`Unknown option --${option} for "${getAuthCommandName(command.kind)}".`));
		console.error(chalk.dim(`Use "${APP_NAME} --help" or "${getAuthCommandUsage(command.kind)}".`));
		process.exitCode = 1;
		return true;
	}
	try {
		if (parsed.diagnostics.length > 0) {
			throw new AuthCommandError(parsed.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
		}
		if (command.kind !== "check") {
			const signal = AbortSignal.timeout(15_000);
			const modelRuntime = await ModelRuntime.create({ signal });
			const credential = await resolveCredentialForPrint(
				parsed,
				modelRuntime,
				command.kind,
				command.minExpiryMs,
				signal,
			);
			process.stdout.write(`${credential}\n`);
			return true;
		}

		const requestedAuth = validateAuthCommandArgs(parsed, command.kind);
		let result: AuthCheckResult;
		let credential: string | undefined;
		try {
			const credentials = command.noRefresh ? new ReadOnlyAuthStorage() : AuthStorage.create();
			const modelRuntime = await createAuthCheckModelRuntime(credentials);
			result = await checkProviderAuth(parsed, modelRuntime, { refresh: !command.noRefresh });
			if (command.credentials && result.status === "ready") {
				credential = await getProviderCredential(result.provider, modelRuntime, credentials, {
					refresh: !command.noRefresh,
				});
				if (!credential) {
					result = { status: "not_ready", provider: result.provider, reason: "credential_not_available" };
				}
			}
		} catch {
			result = {
				status: "invalid",
				provider: requestedAuth.provider ?? requestedAuth.model!,
				reason: "invalid_state",
			};
		}
		const output = command.json
			? JSON.stringify({ ...result, ...(credential ? { credentials: credential } : {}) })
			: (credential ?? result.status);
		process.stdout.write(`${output}\n`);
		process.exitCode = result.status === "ready" ? 0 : result.status === "not_ready" ? 1 : 2;
	} catch (error) {
		const message = error instanceof AuthCommandError ? error.message : "Failed to resolve credential";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = command.kind === "check" ? 2 : 1;
	}
	return true;
}

async function prepareInitialMessage(
	parsed: Args,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
}> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	// AgentSession resizes these after extension hooks select the request model.
	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages: false });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
}

/** Prompt user for yes/no confirmation */
async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		rl.question(`${message} [y/N] `, (answer) => {
			rl.close();
			resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
		});
	});
}

function exitWithError(error: unknown): never {
	console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
	process.exit(1);
}

function validateSessionFlags(parsed: Args): void {
	if (!parsed.fork && parsed.sessionId === undefined) return;
	const conflicts: string[] = [];
	if (parsed.session) conflicts.push("--session");
	if (parsed.continue) conflicts.push("--continue");
	if (parsed.resume) conflicts.push("--resume");
	if (parsed.fork && parsed.noSession) conflicts.push("--no-session");
	if (conflicts.length) {
		exitWithError(`${parsed.fork ? "--fork" : "--session-id"} cannot be combined with ${conflicts.join(", ")}`);
	}
	if (parsed.sessionId !== undefined) {
		try {
			assertValidSessionId(parsed.sessionId);
		} catch (error) {
			exitWithError(error);
		}
	}
}

function forkSessionOrExit(sourcePath: string, cwd: string, sessionDir?: string, sessionId?: string): SessionManager {
	try {
		return SessionManager.forkFrom(sourcePath, cwd, sessionDir, { id: sessionId });
	} catch (error) {
		exitWithError(error);
	}
}

export async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
): Promise<SessionManager> {
	if (parsed.noSession || parsed.help || parsed.listModels !== undefined) {
		return SessionManager.inMemory(cwd, parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined);
	}

	const source = parsed.fork || parsed.session;
	if (source) {
		if (parsed.fork && parsed.sessionId && SessionManager.findById(cwd, parsed.sessionId, sessionDir)) {
			console.error(chalk.red(`Session already exists with id '${parsed.sessionId}'`));
			process.exit(1);
		}
		const isPath = source.includes("/") || source.includes("\\") || source.endsWith(".jsonl");
		const match = isPath ? { path: resolvePath(source, cwd) } : await resolveSessionId(cwd, source, sessionDir);
		if (!match) {
			console.error(chalk.red(`No session found matching '${source}'`));
			process.exit(1);
		}
		if (parsed.fork) return forkSessionOrExit(match.path, cwd, sessionDir, parsed.sessionId);
		if (match.otherCwd !== undefined) {
			console.log(chalk.yellow(`Session found in different project: ${match.otherCwd}`));
			if (!(await promptConfirm("Fork this session into current directory?"))) {
				console.log(chalk.dim("Aborted."));
				process.exit(0);
			}
			return forkSessionOrExit(match.path, cwd, sessionDir);
		}
		try {
			return SessionManager.open(match.path, sessionDir);
		} catch (error) {
			exitWithError(error);
		}
	}

	if (parsed.resume) {
		try {
			const { selectSession } = await import("./cli/commands/session-picker.ts");
			const selectedPath = await selectSession(
				(onProgress, signal) => SessionManager.list(cwd, sessionDir, onProgress, signal),
				(onProgress, signal) => SessionManager.listAll(sessionDir, onProgress, signal),
				settingsManager,
			);
			if (!selectedPath) {
				console.log(chalk.dim("No session selected"));
				process.exit(0);
			}
			return SessionManager.open(selectedPath, sessionDir);
		} finally {
			stopThemeWatcher();
		}
	}

	if (parsed.continue) {
		return SessionManager.continueRecent(cwd, sessionDir);
	}

	if (parsed.sessionId) {
		const path = SessionManager.findById(cwd, parsed.sessionId, sessionDir);
		if (path) return SessionManager.open(path, sessionDir);
		console.error(
			chalk.yellow(
				`Warning: No project session found with id '${parsed.sessionId}'; creating a new session with that id.`,
			),
		);
	}

	return SessionManager.create(cwd, sessionDir, { id: parsed.sessionId });
}

function buildSessionOptions(
	parsed: Args,
	scopedModels: ScopedModel[],
	sessionManager: SessionManager,
	modelRuntime: ModelRuntime,
	settingsManager: SettingsManager,
): {
	options: CreateAgentSessionOptions;
	cliThinkingFromModel: boolean;
	diagnostics: AgentSessionRuntimeDiagnostic[];
} {
	const options: CreateAgentSessionOptions = {};
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	let cliThinkingFromModel = false;

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	if (parsed.provider && !parsed.model) {
		diagnostics.push({
			type: "error",
			message: `--provider requires --model (for example: --provider ${parsed.provider} --model <pattern>)`,
		});
	}
	if (parsed.model) {
		const resolved = resolveCliModel({
			cliProvider: parsed.provider,
			cliModel: parsed.model,
			cliThinking: parsed.thinking,
			inlineApiKey: Boolean(parsed.apiKey),
			modelRuntime,
		});
		if (resolved.warning) {
			diagnostics.push({ type: "warning", message: resolved.warning });
		}
		if (resolved.error) {
			diagnostics.push({ type: "error", message: resolved.error });
		}
		if (resolved.model) {
			options.model = resolved.model;
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (!parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				cliThinkingFromModel = true;
			}
		}
	}

	if (!options.model && scopedModels.length > 0 && !sessionManager.buildSessionContext().messages.length) {
		// Check if saved default is in scoped models - use it if so, otherwise first scoped model
		const savedProvider = settingsManager.getDefaultProvider();
		const savedModelId = settingsManager.getDefaultModel();
		const savedModel = savedProvider && savedModelId ? modelRuntime.getModel(savedProvider, savedModelId) : undefined;
		const savedInScope = savedModel ? scopedModels.find((sm) => modelsAreEqual(sm.model, savedModel)) : undefined;

		const selected = savedInScope ?? scopedModels[0];
		options.model = selected.model;
		if (!parsed.thinking && selected.thinkingLevel) options.thinkingLevel = selected.thinkingLevel;
	}

	if (parsed.thinking) options.thinkingLevel = parsed.thinking;
	// Keep undefined thinking levels so Ctrl+P can inherit the current level.
	if (scopedModels.length) options.scopedModels = scopedModels;

	if (parsed.noTools) options.noTools = "all";
	else if (parsed.noBuiltinTools) options.noTools = "builtin";
	if (parsed.tools) options.tools = [...parsed.tools];
	if (parsed.excludeTools) options.excludeTools = [...parsed.excludeTools];

	return { options, cliThinkingFromModel, diagnostics };
}

function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolvePath(value, cwd) : value));
}

async function promptForMissingSessionCwd(
	issue: SessionCwdIssue,
	settingsManager: SettingsManager,
): Promise<MissingSessionCwdChoice | undefined> {
	const { showStartupSelector } = await import("./cli/startup-ui.ts");
	return showStartupSelector(
		settingsManager,
		formatMissingSessionCwdPrompt(issue),
		getMissingSessionCwdOptions(issue),
	);
}

/** Shared process setup for the CLI and RPC executables, never for SDK callers of main(). */
export function setupCli(hostProvider: () => Promise<object>, title = APP_NAME): void {
	setExtensionHostProvider(getExtensionHostPath() ?? hostProvider);
	process.title = title;
	setCliAgentEnv();
	process.emitWarning = (() => {}) as typeof process.emitWarning;
	// Workers prewarm once, before they adopt each client's environment.
	if (isBunBinary || isTruthyEnvFlag(process.env.PI_DAEMON_WORKER)) {
		configureHttpDispatcher();
	} else {
		// Extensions can inspect the dispatcher or capture Request before ever reading fetch.
		const activate = setupCliHttpDispatcher();
		if (activate) extensionHostState.onFileLoad = activate;
	}
}

export interface MainOptions {
	extensionFactories?: InlineExtension[];
}

export async function main(args: string[], options?: MainOptions) {
	installPerfProbePrinter();
	resetTimings();
	// Taken before anything starts a child process: host reports its own resume command, and shells, editors
	// and extension processes it starts must not replace it or register commands that later run with the
	// user's rights (OSC 7577).
	const programResumeToken = takeProgramResumeToken();
	const offlineMode = args.includes("--offline") || isTruthyEnvFlag(process.env.PI_OFFLINE);
	if (offlineMode) {
		process.env.PI_OFFLINE = "1";
	}

	if (await runAuthCommand(args)) {
		return;
	}

	// Commands and startup selectors can load user-authored themes before runtime creation.
	await configureCliTheme();
	const extensionFactories = [...builtInExtensions, ...(options?.extensionFactories ?? [])];

	// A positional prompt is not a package command. Managed installs still clean staging.
	const packageCommand = args[0] === "config" || getPackageCommandName(args[0]) !== undefined;
	const packageCommands = process.env.PI_MANAGED_INSTALL_ROOT || packageCommand
		? await import("./cli/commands/package-command.ts")
		: undefined;
	packageCommands?.cleanupManagedInstall();

	let cwd: string;
	try {
		cwd = process.cwd();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		exitWithError("The current working directory no longer exists. Change to an existing directory and try again.");
	}
	const agentDir = getAgentDir();
	// Only subcommands need HTTP before migrations and session selection.
	if (packageCommand || args[0] === "mcp") {
		const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		applyHttpProxySettings(settings.getGlobalSettings().httpProxy);
		configureHttpDispatcher();
	}
	if (packageCommand && packageCommands) {
		if (await packageCommands.handlePackageCommand(args, { extensionFactories })) process.exit(process.exitCode ?? 0);
		if (await packageCommands.handleConfigCommand(args, { extensionFactories })) return;
	}

	if (args[0] === "mcp") {
		const { runMcpCommand } = await loadMcpCommand();
		process.exitCode = await runMcpCommand(args.slice(1), { cwd, agentDir });
		return;
	}

	const parsed = parseArgs(args);
	reportDiagnostics(parsed.diagnostics);
	if (parsed.diagnostics.some((d) => d.type === "error")) process.exit(1);
	time("parseArgs");

	if (parsed.version) {
		console.log(VERSION);
		process.exit(0);
	}

	let appMode = resolveAppMode(parsed, process.stdin.isTTY, process.stdout.isTTY);
	const metadata = parsed.help || parsed.listModels !== undefined;
	if (appMode !== "interactive" && (!metadata || parsed.print || parsed.mode !== undefined)) {
		takeOverStdout();
	}

	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) {
		exitWithError("@file arguments are not supported in RPC mode");
	}

	validateSessionFlags(parsed);

	// Run migrations (pass cwd for project-local migrations)
	const { migratedAuthProviders: migratedProviders, deprecationWarnings } = runMigrations(cwd);
	time("runMigrations");

	const startupSettingsManager = SettingsManager.create(cwd, agentDir);
	applyHttpProxySettings(startupSettingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher();
	const startupSettingsDiagnostics = collectSettingsDiagnostics(startupSettingsManager);

	if (appMode === "interactive" && !metadata && shouldRunFirstTimeSetup()) {
		const { showFirstTimeSetup } = await import("./cli/startup-ui.ts");
		await showFirstTimeSetup(startupSettingsManager);
		time("firstTimeSetup");
	}

	if (appMode === "interactive" && parsed.useTheme !== undefined) {
		startupSettingsManager.applyOverrides({ theme: parsed.useTheme });
	}

	// Decide the final runtime cwd before creating cwd-bound runtime services.
	// --session and --resume may select a session from another project, so project-local
	// settings, resources, provider registrations, and models must be resolved only after
	// the target session cwd is known. The startup-cwd settings manager is used only for
	// sessionDir lookup during session selection.
	const envSessionDir = process.env[ENV_SESSION_DIR];
	const sessionDir =
		(parsed.sessionDir ? normalizePath(parsed.sessionDir) : undefined) ??
		(envSessionDir ? expandTildePath(envSessionDir) : undefined) ??
		startupSettingsManager.getSessionDir();
	let sessionManager = await createSessionManager(parsed, cwd, sessionDir, startupSettingsManager);
	const missingSessionCwdIssue = getMissingSessionCwdIssue(sessionManager, cwd);
	if (missingSessionCwdIssue) {
		if (appMode === "interactive") {
			const sessionFile = missingSessionCwdIssue.sessionFile!;
			const choice = await promptForMissingSessionCwd(missingSessionCwdIssue, startupSettingsManager);
			switch (choice) {
				case "continue":
					sessionManager = SessionManager.open(sessionFile, sessionDir, missingSessionCwdIssue.fallbackCwd);
					break;
				// Fork like `--session <id>` from another project, so the choice sticks without rewriting history.
				case "fork":
					sessionManager = forkSessionOrExit(sessionFile, missingSessionCwdIssue.fallbackCwd, sessionDir);
					break;
				case undefined:
					process.exit(0);
			}
		} else {
			console.error(chalk.red(new MissingSessionCwdError(missingSessionCwdIssue).message));
			process.exit(1);
		}
	}
	if (parsed.name !== undefined) {
		const name = normalizeSessionName(parsed.name);
		if (name === undefined) exitWithError("--name requires a non-empty value");
		sessionManager.appendSessionInfo(name);
	}
	time("createSessionManager");

	const trustStore = new ProjectTrustStore(agentDir);
	let autoTrustOnReloadCwd: string | undefined;
	const trustPromptMode: AppMode = metadata ? "print" : appMode;
	const projectTrustByCwd = new Map<string, boolean>();

	const resolvedExtensionPaths = resolveCliPaths(cwd, parsed.extensions);
	const resolvedSkillPaths = resolveCliPaths(cwd, parsed.skills);
	const resolvedPromptTemplatePaths = resolveCliPaths(cwd, parsed.promptTemplates);
	const resolvedThemePaths = resolveCliPaths(cwd, parsed.themes);
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
		projectTrustContext,
	}) => {
		const isInitialRuntime = sessionStartEvent === undefined;
		const projectTrustDiagnostics: AgentSessionRuntimeDiagnostic[] = [];
		const decision = projectTrustByCwd.get(cwd) ?? parsed.projectTrustOverride;
		const shouldResolveProjectTrust = decision === undefined && hasTrustRequiringProjectResources(cwd);
		// Absence of project resources is not a trust decision. Check again on the next runtime.
		if (isInitialRuntime && decision === undefined && !shouldResolveProjectTrust) autoTrustOnReloadCwd = cwd;
		const runtimeSettingsManager = SettingsManager.create(cwd, agentDir, {
			projectTrusted: decision ?? !shouldResolveProjectTrust,
		});
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager: runtimeSettingsManager,
			modelRuntimeSignal: AbortSignal.timeout(15_000),
			extensionFlagValues: parsed.unknownFlags,
			resourceLoaderReloadOptions: shouldResolveProjectTrust
				? {
						resolveProjectTrust: async ({ extensionsResult }) => {
							const trusted = await resolveProjectTrustedWithExtensions({
								cwd,
								trustStore,
								trustOverride: parsed.projectTrustOverride,
								defaultProjectTrust: startupSettingsManager.getDefaultProjectTrust(),
								extensionsResult,
								projectTrustContext:
									projectTrustContext ??
									createProjectTrustContext({
										cwd,
										mode: isInitialRuntime ? trustPromptMode : appMode,
										settingsManager: startupSettingsManager,
										hasUI: isInitialRuntime && trustPromptMode === "interactive",
									}),
								onExtensionError: (message) => projectTrustDiagnostics.push({ type: "warning", message }),
							});
							projectTrustByCwd.set(cwd, trusted);
							return trusted;
						},
					}
				: undefined,
			resourceLoaderOptions: {
				additionalExtensionPaths: resolvedExtensionPaths,
				additionalSkillPaths: resolvedSkillPaths,
				additionalPromptTemplatePaths: resolvedPromptTemplatePaths,
				additionalThemePaths: resolvedThemePaths,
				noExtensions: parsed.noExtensions,
				disabledBuiltinExtensions: parsed.noMcp ? ["mcp"] : undefined,
				noSkills: parsed.noSkills,
				noPromptTemplates: parsed.noPromptTemplates,
				noThemes: parsed.noThemes,
				noContextFiles: parsed.noContextFiles,
				systemPrompt: parsed.systemPrompt,
				appendSystemPrompt: parsed.appendSystemPrompt,
				extensionFactories,
			},
		});
		const { settingsManager, modelRuntime, resourceLoader } = services;
		const extensions = resourceLoader.getExtensions();
		const diagnostics: AgentSessionRuntimeDiagnostic[] = [
			...projectTrustDiagnostics,
			...services.diagnostics,
			...collectSettingsDiagnostics(settingsManager),
			...extensions.errors.map(({ path, error }) => ({
				type: "error" as const,
				message: `Failed to load extension "${path}": ${error}`,
			})),
			...(extensions.warnings ?? []).map(({ path, warning }) => ({
				type: "warning" as const,
				message: `Extension package "${path}": ${warning}`,
			})),
		];

		const modelPatterns = parsed.models ?? settingsManager.getEnabledModels();
		const scopedModels =
			modelPatterns && modelPatterns.length > 0
				? await resolveModelScope(modelPatterns, modelRuntime, { signal: AbortSignal.timeout(15_000) })
				: [];
		const {
			options: sessionOptions,
			cliThinkingFromModel,
			diagnostics: sessionOptionDiagnostics,
		} = buildSessionOptions(parsed, scopedModels, sessionManager, modelRuntime, settingsManager);
		diagnostics.push(...sessionOptionDiagnostics);

		if (parsed.apiKey) {
			if (!sessionOptions.model) {
				diagnostics.push({
					type: "error",
					message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
				});
			} else {
				await modelRuntime.setRuntimeApiKey(sessionOptions.model.provider, parsed.apiKey);
			}
		}

		// Help needs registered flags, and list-models needs the final providers and CLI key, not an agent.
		if (metadata) {
			configureRuntime(settingsManager);
			reportDiagnostics(startupSettingsDiagnostics);
			if (parsed.help) {
				printHelp(extensions.extensions.flatMap((extension) => Array.from(extension.flags.values())));
			} else {
				const pattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
				await listModels(modelRuntime, pattern, AbortSignal.timeout(15_000));
			}
			await flushCliStdio();
			process.exit(0);
		}

		const created = await createAgentSession({
			cwd: services.cwd,
			agentDir: services.agentDir,
			modelRuntime,
			settingsManager,
			resourceLoader,
			sessionManager,
			sessionStartEvent,
			...sessionOptions,
		});
		const cliThinkingOverride = parsed.thinking !== undefined || cliThinkingFromModel;
		if (created.session.model && cliThinkingOverride) {
			created.session.setThinkingLevel(created.session.thinkingLevel);
		}

		return { ...created, services, diagnostics };
	};
	time("createRuntime");
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: sessionManager.getCwd(),
		agentDir,
		sessionManager,
	});
	time("createAgentSessionRuntime");
	const { services, session, modelFallbackMessage } = runtime;
	const { settingsManager, modelRuntime } = services;
	configureRuntime(settingsManager);

	// Read piped stdin content (if any) - skip for RPC mode which uses stdin for JSON-RPC
	let stdinContent: string | undefined;
	if (appMode !== "rpc") {
		stdinContent = await readPipedStdin();
		if (stdinContent !== undefined && appMode === "interactive") {
			appMode = "print";
		}
	}
	time("readPipedStdin");

	const { initialMessage, initialImages } = await prepareInitialMessage(parsed, stdinContent);
	time("prepareInitialMessage");
	themeRuntime().initTheme(settingsManager.getTheme(), appMode === "interactive");
	time("initTheme");

	// Show deprecation warnings in interactive mode
	if (appMode === "interactive" && deprecationWarnings.length > 0) {
		await showDeprecationWarnings(deprecationWarnings);
	}

	time("resolveModelScope");
	const startupDiagnostics = deduplicateDiagnostics([...startupSettingsDiagnostics, ...runtime.diagnostics]);
	const hasRuntimeErrors = runtime.diagnostics.some((diagnostic) => diagnostic.type === "error");
	if (appMode !== "interactive" || hasRuntimeErrors) {
		reportDiagnostics(startupDiagnostics);
	}
	if (hasRuntimeErrors) {
		if (runtime.diagnostics.some((diagnostic) => diagnostic.message.includes("Failed to load extension"))) {
			console.error(chalk.yellow(EXTENSION_LOAD_FAILURE_HINT));
		}
		process.exit(1);
	}
	time("createAgentSession");

	if (appMode !== "interactive" && !session.model) {
		console.error(chalk.red(formatNoModelsAvailableMessage()));
		process.exit(1);
	}

	const startupBenchmark = isTruthyEnvFlag(process.env.PI_STARTUP_BENCHMARK);
	if (startupBenchmark && appMode !== "interactive") exitWithError("PI_STARTUP_BENCHMARK only supports interactive mode");

	// RPC refreshes catalogs here in the background; interactive mode starts its refresh after TUI initialization.
	if (!offlineMode && appMode === "rpc") {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 15_000);
		void modelRuntime
			.refresh({ signal: controller.signal })
			.catch(() => {})
			.finally(() => clearTimeout(timeout));
	}

	if (appMode === "rpc") {
		printTimings();
		const { runRpcMode } = await import("./modes/rpc/rpc-mode.ts");
		await runRpcMode(runtime);
	} else if (appMode === "interactive") {
		const { InteractiveMode } = await import("./modes/interactive/mode/interactive-mode.ts");
		const controller = await import("./modes/interactive/mode/interactive-controller.ts");
		const interactiveMode = new InteractiveMode(runtime, {
			migratedProviders,
			startupDiagnostics,
			modelFallbackMessage,
			autoTrustOnReloadCwd,
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
			tuiMode: parsed.tuiMode,
			initialThemeSetting: parsed.useTheme,
			programResumeToken,
			programResumeFlags: parsed.resumeFlags,
		});
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			// Give the TUI's stdin handler a brief chance to consume terminal query replies
			// (Kitty keyboard protocol, device attributes, cell size) before restoring the terminal.
			await new Promise((resolve) => setTimeout(resolve, 150));
			controller.stop(interactiveMode);
			stopThemeWatcher();
			printTimings();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			return;
		}

		printTimings();
		await interactiveMode.run();
	} else {
		printTimings();
		const { runPrintMode } = await import("./modes/print-mode.ts");
		const exitCode = await runPrintMode(runtime, {
			mode: appMode === "json" ? "json" : "text",
			messages: parsed.messages,
			initialMessage,
			initialImages,
		});
		stopThemeWatcher();
		restoreStdout();
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
		return;
	}
}
