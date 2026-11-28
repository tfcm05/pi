import type { AgentSessionRuntimeDiagnostic } from "../../../shared/view/diagnostics.ts";
import * as fs from "node:fs";
import type { AgentMessage } from "pi-agent-core";
import type { ImageContent, Model, Usage } from "pi-ai";
import { fuzzyFilter, type ProgramResumeCommand } from "pi-tui";
import type { AutocompleteItem, Component, EditorComponent, TUI, Terminal } from "pi-tui";
import { defaultModelPerProvider } from "../../../models/catalog/model-resolver.ts";
import { SessionManager } from "../../../persistence/session-manager.ts";
import type { SessionEntry } from "../../../shared/schema/session-entry.ts";
import type { AgentSession } from "../../../session/agent/agent-session.ts";
import type { TuiMode } from "../../../settings/settings-manager.ts";
import { theme } from "../../../ui-kit/theme/theme.ts";
import { APP_NAME } from "../../../utils/storage/config.ts";
import { canonicalizePath } from "../../../utils/storage/paths.ts";
import type { StatusIndicator } from "../components/chrome/status-indicator.ts";
import { ThemedText } from "../components/render/themed-text.ts";
import { formatAuthSelectorProviderType } from "../components/selectors/oauth-selector.ts";
import type { AuthSelectorProvider } from "../components/selectors/oauth-selector.ts";
import type { BlockedStatus } from "../program-status-reporter.ts";
import { createInteractiveTui, createInteractiveTuiReference } from "../view/tui-renderer.ts";

/**
 * Interactive mode for the coding agent.
 * Handles TUI rendering and user interaction, delegating business logic to AgentSession.
 */



export { createInteractiveTui, createInteractiveTuiReference } from "../view/tui-renderer.ts";

/** Interface for components that can be expanded/collapsed */
export interface Expandable {
	setExpanded(expanded: boolean): void;
}

export interface ActiveEditor extends EditorComponent {
	getCursor?(): { line: number; col: number };
}

export interface WorkingStatusEditor extends EditorComponent {
	readonly embedWorkingStatus: boolean;
	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void;
}

export function isEmbeddedStatus(editor: EditorComponent): editor is WorkingStatusEditor {
	return (
		"embedWorkingStatus" in editor &&
		editor.embedWorkingStatus === true &&
		"setWorkingStatusIndicator" in editor &&
		typeof editor.setWorkingStatusIndicator === "function"
	);
}

export function isExpandable(obj: unknown): obj is Expandable {
	return typeof obj === "object" && obj !== null && "setExpanded" in obj && typeof obj.setExpanded === "function";
}

export class ExpandableText extends ThemedText implements Expandable {
	private readonly state: { expanded: boolean };

	constructor(
		getCollapsedText: () => string,
		getExpandedText: () => string,
		expanded = false,
		paddingX = 0,
		paddingY = 0,
	) {
		const state = { expanded };
		super(() => (state.expanded ? getExpandedText() : getCollapsedText()), paddingX, paddingY);
		this.state = state;
	}

	setExpanded(expanded: boolean): void {
		this.state.expanded = expanded;
		this.invalidate();
	}
}

/** The built-in header. */
export class BuiltInHeader extends ExpandableText {}

export type ExtensionDialogComponent = Component & { dispose?(): void };

export type EditorSlotDialog = {
	component: ExtensionDialogComponent;
	/** Keyboard focus target; defaults to component (built-in selectors may focus an inner list). */
	focus?: Component;
	blocked: BlockedStatus | undefined;
	dispose?: () => void;
};

export type CompactionQueuedMessage = {
	text: string;
	mode: "steer" | "followUp";
};

export type CompactionCostNotice = {
	type: "compaction_cost";
	kind: "compaction" | "branch_summary";
	usage: Usage;
};

export type RenderSessionItem = AgentMessage | Extract<SessionEntry, { type: "custom" | "usage" }> | CompactionCostNotice;

export function isCustomSessionEntry(item: RenderSessionItem): item is Extract<SessionEntry, { type: "custom" }> {
	return "type" in item && item.type === "custom";
}

export function isCompactionCostNotice(item: RenderSessionItem): item is CompactionCostNotice {
	return "type" in item && item.type === "compaction_cost";
}

export function isUsageSessionEntry(item: RenderSessionItem): item is Extract<SessionEntry, { type: "usage" }> {
	return "type" in item && item.type === "usage";
}

// EIO: tty reads/ioctls from an orphaned background process group, or writes after hangup.
// ENOTTY: the tty was revoked (macOS) and stdin is no longer a terminal.
export const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN", "ENOTTY"]);

export function isDeadTerminalError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) {
		return false;
	}
	const code = (error as NodeJS.ErrnoException).code;
	return code !== undefined && DEAD_TERMINAL_ERROR_CODES.has(code);
}

export function formatCrashExtensionHint(extensionMatches: readonly string[] | undefined): string | undefined {
	const matches = Array.isArray(extensionMatches)
		? extensionMatches.filter((match): match is string => typeof match === "string" && match.length > 0)
		: [];
	if (matches.length === 0) return undefined;
	const quoted = matches.map((match) => `\`${match}\``);
	const labels =
		quoted.length === 1
			? quoted[0]
			: quoted.length === 2
				? quoted.join(" and ")
				: `${quoted.slice(0, -1).join(", ")}, and ${quoted[quoted.length - 1]}`;
	const noun = matches.length === 1 ? "extension" : "extensions";
	const pronoun = matches.length === 1 ? "it" : "them";
	return `A stack frame came from loaded ${noun} ${labels}, which may be involved. Try disabling ${pronoun} with \`${APP_NAME} config\`, or run \`${APP_NAME} -ne\` to confirm.`;
}

export const ANTHROPIC_SUBSCRIPTION_AUTH_WARNING =
	"Anthropic subscription auth is active. Third-party harness usage draws from extra usage and is billed per token, not your Claude plan limits. Manage extra usage at https://claude.ai/settings/usage. Disable this warning in /settings.";

export function isAnthropicSubscriptionAuthKey(apiKey: string | undefined): boolean {
	return typeof apiKey === "string" && apiKey.startsWith("sk-ant-oat");
}

export function isUnknownModel(model: Model<any> | undefined): boolean {
	return !!model && model.provider === "unknown" && model.id === "unknown" && model.api === "unknown";
}

export function quoteIfNeeded(value: string): string {
	if (value.length > 0 && !/[^a-zA-Z0-9_\-./~:@]/.test(value)) {
		return value;
	}
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Arguments that open the session in a new process, or undefined while the session has no file to open.
 * Both the copyable resume command and the OSC 7577 report are built from these.
 */
export function getResumeArgs(sessionManager: SessionManager): string[] | undefined {
	if (!sessionManager.isPersisted()) return undefined;

	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile || !fs.existsSync(sessionFile)) return undefined;

	const args = [APP_NAME];
	if (!sessionManager.usesDefaultSessionDir()) {
		args.push("--session-dir", sessionManager.getSessionDir());
	}
	args.push("--session", sessionManager.getSessionId());
	return args;
}

export function formatResumeCommand(sessionManager: SessionManager): string | undefined {
	if (!process.stdout.isTTY) return undefined;
	return getResumeArgs(sessionManager)?.map(quoteIfNeeded).join(" ");
}

/**
 * The command a terminal runs to bring this session back (OSC 7577): the command printed on exit plus the
 * restriction and resource flags the host session was started with, run in the session's directory. Undefined,
 * so the terminal clears it, when there is no session file, or when flags were typed in another directory than
 * the session's: a relative path in them would point elsewhere, and a session without its restrictions must not
 * come back.
 */
export function getProgramResumeCommand(
	sessionManager: SessionManager,
	resumeFlags: readonly string[],
): ProgramResumeCommand | undefined {
	const argv = getResumeArgs(sessionManager);
	if (!argv) return undefined;
	const cwd = sessionManager.getCwd();
	// host never changes its working directory, so it is still the one the flags were typed in.
	if (resumeFlags.length > 0 && canonicalizePath(cwd) !== canonicalizePath(process.cwd())) return undefined;
	return { argv: [...argv, ...resumeFlags], cwd };
}

export function hasDefaultModelProvider(providerId: string): providerId is keyof typeof defaultModelPerProvider {
	return providerId in defaultModelPerProvider;
}

export type LoginProviderCompletionOption = {
	id: string;
	name: string;
	authTypes: AuthSelectorProvider["authType"][];
	subscription?: boolean;
};

export const AUTH_TYPE_ORDER = { oauth: 0, api_key: 1 } satisfies Record<AuthSelectorProvider["authType"], number>;

export function createFuzzyAutocompleteItems<T>(
	items: T[],
	prefix: string,
	getSearchText: (item: T) => string,
	toAutocompleteItem: (item: T) => AutocompleteItem,
): AutocompleteItem[] | null {
	const filtered = fuzzyFilter(items, prefix, getSearchText);
	if (filtered.length === 0) return null;
	return filtered.map(toAutocompleteItem);
}

export function getLoginProviderCompletionOptions(
	providerOptions: readonly AuthSelectorProvider[],
): LoginProviderCompletionOption[] {
	const byId = new Map<string, LoginProviderCompletionOption>();
	for (const provider of providerOptions) {
		const existing = byId.get(provider.id);
		if (existing) {
			if (!existing.authTypes.includes(provider.authType)) {
				existing.authTypes.push(provider.authType);
				existing.authTypes.sort((a, b) => AUTH_TYPE_ORDER[a] - AUTH_TYPE_ORDER[b]);
			}
			continue;
		}
		byId.set(provider.id, {
			id: provider.id,
			name: provider.name,
			authTypes: [provider.authType],
			subscription: provider.subscription,
		});
	}
	return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function getLoginProviderSearchText(provider: LoginProviderCompletionOption): string {
	const authTypes = provider.authTypes
		.map((authType) => `${authType} ${formatAuthSelectorProviderType(authType, provider.subscription)}`)
		.join(" ");
	return `${provider.id} ${provider.name} ${authTypes}`;
}

export function formatLoginProviderCompletionDescription(provider: LoginProviderCompletionOption): string {
	const authTypes = provider.authTypes
		.map((authType) => formatAuthSelectorProviderType(authType, provider.subscription))
		.join("/");
	return provider.name === provider.id ? authTypes : `${provider.name} · ${authTypes}`;
}

/**
 * Options for InteractiveMode initialization.
 */
export interface InteractiveModeOptions {
	/** Providers that were migrated to auth.json (shows warning) */
	migratedProviders?: string[];
	/** Diagnostics collected before the interactive TUI was initialized. */
	startupDiagnostics?: AgentSessionRuntimeDiagnostic[];
	/** Warning message if session model couldn't be restored */
	modelFallbackMessage?: string;
	/** Cwd to trust after reload if it gained a .pi directory during this implicitly trusted session. */
	autoTrustOnReloadCwd?: string;
	/** Initial message to send on startup (can include @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Additional messages to send after the initial message */
	initialMessages?: string[];
	/** Force verbose startup (overrides quietStartup setting) */
	verbose?: boolean;
	/** TUI layout mode. */
	tuiMode?: TuiMode;
	/** Initial interactive theme setting for this invocation. */
	initialThemeSetting?: string;
	/** Terminal implementation. Defaults to the current process terminal. */
	terminal?: Terminal;
	/**
	 * Token the terminal set in `OSC7577_TOKEN`, taken out of the environment before any child process starts.
	 * When set, host tells the terminal how to resume the session after the terminal restarts.
	 */
	programResumeToken?: string;
	/** Restriction and resource flags as typed (`Args.resumeFlags`), repeated in the OSC 7577 resume command. */
	programResumeFlags?: readonly string[];
}

