/**
 * Public package-root surface (whitelist).
 * Keep set = freeze suite + SDK/host commons ∪ extension named/ns/dynamic ∪ docs names.
 * Regenerate via the keep-set script; do not add by taste.
 */

export {
	parseArgs,
} from "../cli/args.ts";

export {
	CONFIG_DIR_NAME,
	getAgentDir,
	getPackageDir,
	VERSION,
} from "../config.ts";

export {
	AgentSession,
	type AgentSessionEvent,
} from "../core/agent-session.ts";

export {
	calculateContextTokens,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
} from "../core/compaction/index.ts";

export {
	createEventBus,
} from "../core/event-bus.ts";

export type {
	AgentEndEvent,
	AgentStartEvent,
	AgentToolResult,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	BeforeProviderHeadersEvent,
	BuildSystemPromptOptions,
	Extension,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	ExtensionHandler,
	ExtensionToolContext,
	ExtensionUIContext,
	MessageEndEvent,
	MessageEndEventResult,
	NormalizedBuildSystemPromptOptions,
	ProjectTrustHandler,
	ProviderConfig,
	ProviderModelConfig,
	RegisteredCommand,
	SessionBeforeCompactEvent,
	SessionBeforeTreeEvent,
	SessionCompactEvent,
	SessionInfoChangedEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	SessionTreeEvent,
	SourceInfo,
	ToolCallEvent,
	ToolCallEventResult,
	ToolDefinition,
	ToolInfo,
	ToolResultEvent,
	TurnEndEvent,
	TurnStartEvent,
} from "../core/extensions/index.ts";

export {
	defineTool,
	discoverAndLoadExtensions,
	isBashToolResult,
	isToolCallEventType,
} from "../core/extensions/index.ts";

export {
	convertToLlm,
} from "../core/messages.ts";

export {
	ModelRegistry,
} from "../core/model-registry.ts";

export {
	resolveCliModel,
} from "../core/model-resolver.ts";

export {
	ModelRuntime,
} from "../core/model-runtime.ts";

export type {
	ResourceLoader,
} from "../resources/resource-loader.ts";

export {
	DefaultResourceLoader,
} from "../resources/resource-loader.ts";

export {
	AgentSessionRuntime,
	type AgentSessionServices,
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	type CreateAgentSessionRuntimeFactory,
	createAgentSession,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createCodingTools,
	createReadTool,
} from "../core/sdk.ts";

export {
	type ProjectedSessionEntry,
	type SessionEntry,
	SessionManager,
	type SessionMessageEntry,
} from "../persistence/session-manager.ts";

export {
	SettingsManager,
} from "../settings/settings-manager.ts";

export type {
	Skill,
} from "../core/skills.ts";

export {
	type BashOperations,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type EditOperations,
	type ReadOperations,
	type WriteOperations,
} from "../tools/index.ts";

export {
	ProjectTrustStore,
} from "../core/trust-manager.ts";

export {
	createCodemodeExtension,
} from "../extensions/codemode/index.ts";

export {
	createMcpExtension,
} from "../extensions/mcp/index.ts";

export {
	createToolSearchExtension,
} from "../extensions/tool-search/index.ts";

export {
	AssistantMessageComponent,
	keyHint,
	keyText,
	rawKeyHint,
	renderDiff,
} from "../modes/interactive/components/index.ts";

export {
	getLanguageFromPath,
	getMarkdownTheme,
	getSelectListTheme,
	getSettingsListTheme,
	highlightCode,
	initTheme,
	Theme,
	type ThemeAppearance,
	type ThemeBg,
	type ThemeColor,
	type ThemeStyle,
	type ThemeToken,
} from "../ui-kit/theme/theme.ts";

export {
	parseFrontmatter,
} from "../utils/frontmatter.ts";
