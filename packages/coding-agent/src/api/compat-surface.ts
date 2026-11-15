/**
 * Long tail: every package export outside the root contract.
 *
 * Extensions resolve `pi-coding-agent` to src/api/extension-entry.ts
 * (root ∪ this file), so dropping a name from the root never strands one.
 * `pi-coding-agent/compat` resolves here, for callers that want only the tail.
 */

export {
	parseArgs,
} from "../cli/input/args.ts";

export {
	calculateContextTokens,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
} from "../session/compaction/index.ts";

export {
	createEventBus,
} from "../utils/event-bus.ts";

export type {
	AgentEndEvent,
	AgentStartEvent,
	AgentToolResult,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	BeforeProviderHeadersEvent,
	BuildSystemPromptOptions,
	Extension,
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
} from "../shared/schema/messages.ts";

export {
	resolveCliModel,
} from "../models/catalog/model-resolver.ts";

export {
	ModelRuntime,
} from "../models/routing/model-runtime.ts";

export type {
	ResourceLoader,
} from "../resources/resource-loader.ts";

export {
	DefaultResourceLoader,
} from "../resources/resource-loader.ts";

export {
	createReadTool,
} from "../session/sdk.ts";

export {
	AgentSessionRuntime,
	type AgentSessionServices,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../session/agent/runtime.ts";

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
} from "../resources/skills.ts";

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
} from "../settings/trust-manager.ts";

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
	getMarkdownTheme,
	getSelectListTheme,
	getSettingsListTheme,
	initTheme,
	Theme,
	type ThemeAppearance,
	type ThemeBg,
	type ThemeColor,
	type ThemeStyle,
	type ThemeToken,
} from "../ui-kit/theme/theme.ts";

export {
	getLanguageFromPath,
	highlightCode,
} from "../ui-kit/theme/theme-highlight.ts";

export {
	parseFrontmatter,
} from "../utils/storage/frontmatter.ts";

export type {
	Args,
} from "../cli/input/args.ts";

export {
	type AgentSessionConfig,
	type AgentSessionEventListener,
	type ModelCycleResult,
	type ParsedSkillBlock,
	type PromptOptions,
	parseSkillBlock,
	type SessionStats,
} from "../session/agent/agent-session.ts";

export {
	readStoredCredential,
} from "../models/auth/auth-storage.ts";

export type {
	CacheWarmingDecision,
	CacheWarmingStatus,
} from "../models/observability/cache-warmer.ts";

export {
	type BranchPreparation,
	type BranchSummaryResult,
	type CollectEntriesResult,
	type CompactionResult,
	type CutPointResult,
	collectEntriesForBranchSummary,
	estimateTokens,
	type FileOperations,
	findCutPoint,
	findTurnStartIndex,
	type GenerateBranchSummaryOptions,
	generateBranchSummary,
	generateSummary,
	generateSummaryWithUsage,
	getLastAssistantUsage,
	prepareBranchEntries,
	serializeConversation,
	shouldCompact,
} from "../session/compaction/index.ts";

export type {
	EventBus,
	EventBusController,
} from "../utils/event-bus.ts";

export type {
	AfterProviderResponseEvent,
	AgentActivityOutcome,
	AgentBeforeSettleEvent,
	AgentBeforeSettleEventResult,
	AgentSettledEvent,
	AgentToolUpdateCallback,
	AppKeybinding,
	AutocompleteProviderFactory,
	BashToolCallEvent,
	BeforeAgentStartCustomEvent,
	BeforeAgentStartUserEvent,
	BeforeProviderRequestEvent,
	BeforeProviderRequestEventResult,
	BoundaryContextPreview,
	BoundaryResult,
	BoundaryState,
	CacheWarmingDecisionEvent,
	CacheWarmingDecisionEventResult,
	CompactionEntryDraft,
	CompactOptions,
	ContextEditEntryDraft,
	ContextEvent,
	ContextEventResult,
	ContextUsage,
	ContextWithSystemEvent,
	CustomEntryDraft,
	CustomMessageEntryDraft,
	CustomToolCallEvent,
	EditToolCallEvent,
	EntryRenderer,
	EntryRenderOptions,
	ExecOptions,
	ExecResult,
	ExecuteToolOptions,
	ExtensionActions,
	ExtensionCommandContextActions,
	ExtensionContextActions,
	ExtensionError,
	ExtensionEvent,
	ExtensionFlag,
	ExtensionRuntime,
	ExtensionShortcut,
	ExtensionUIDialogOptions,
	ExtensionVirtualModel,
	ExtensionWidgetOptions,
	FindToolCallEvent,
	GrepToolCallEvent,
	InlineExtension,
	InputEvent,
	InputEventResult,
	InputSource,
	KeybindingsManager,
	LoadExtensionsResult,
	LsToolCallEvent,
	MarkdownTransformContext,
	MarkdownTransformer,
	McpServersChangeEvent,
	MessageRenderer,
	MessageRenderOptions,
	MessageStartEvent,
	MessageUpdateEvent,
	ModelSelectEvent,
	ModelSelectSource,
	ProjectTrustContext,
	ProjectTrustEvent,
	ProjectTrustEventDecision,
	ProjectTrustEventResult,
	ProviderStreamEvent,
	ReadToolCallEvent,
	RegisteredTool,
	ResolvedCommand,
	ResourcesDiscoverEvent,
	ResourcesDiscoverResult,
	SessionBeforeCompactResult,
	SessionBeforeForkEvent,
	SessionBeforeForkResult,
	SessionBeforeSwitchEvent,
	SessionBeforeSwitchResult,
	SessionBeforeTreeResult,
	SessionBoundaryDraft,
	SessionCompactFailedEvent,
	SlashCommandInfo,
	SlashCommandSource,
	TerminalInputHandler,
	ThinkingLevelSelectEvent,
	ToolAnnotations,
	ToolExecutionEndEvent,
	ToolExecutionMode,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
	ToolExposure,
	ToolLoadout,
	ToolLoadoutChanges,
	ToolNamespace,
	ToolRendererResolver,
	ToolRenderers,
	ToolRenderResultOptions,
	ToolResultEventResult,
	TurnEndEventResult,
	UIPromptEndEvent,
	UIPromptKind,
	UIPromptStartEvent,
	UserBashEvent,
	UserBashEventResult,
	WidgetPlacement,
	WorkingIndicatorOptions,
	WriteToolCallEvent,
} from "../core/extensions/index.ts";

export {
	createExtensionRuntime,
	ExtensionRunner,
	isEditToolResult,
	isFindToolResult,
	isGrepToolResult,
	isLsToolResult,
	isReadToolResult,
	isWriteToolResult,
	wrapRegisteredTool,
	wrapRegisteredTools,
} from "../core/extensions/index.ts";

export type {
	ReadonlyFooterDataProvider,
} from "../shared/view/footer-data-provider.ts";

export type {
	RegisteredMcpServer,
} from "../shared/view/mcp-servers.ts";

export {
	type ModelScopeDiagnostic,
	type ResolveCliModelResult,
	type ResolveModelScopeResult,
	resolveModelScopeWithDiagnostics,
	type ScopedModel,
} from "../models/catalog/model-resolver.ts";

export {
	type CreateModelRuntimeOptions,
	CredentialSynchronizationError,
	type CredentialSynchronizationOperation,
	type ModelRuntimeAuthOverrides,
} from "../models/routing/model-runtime.ts";

export type {
	PackageManager,
	PathMetadata,
	ProgressCallback,
	ProgressEvent,
	ResolvedPaths,
	ResolvedResource,
} from "../packages/package-manager.ts";

export {
	DefaultPackageManager,
} from "../packages/package-manager.ts";

export type {
	ResourceCollision,
	ResourceDiagnostic,
} from "../resources/resource-loader.ts";

export {
	loadProjectContextFiles,
} from "../resources/resource-loader.ts";

export {
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadOnlyTools,
	createWriteTool,
	type PromptTemplate,
} from "../session/sdk.ts";

export type {
	AgentSessionRuntimeDiagnostic,
	CreateAgentSessionRuntimeResult,
	CreateAgentSessionServicesOptions,
} from "../session/agent/runtime.ts";

export {
	type BranchSummaryEntry,
	buildContextEntries,
	buildSessionContext,
	buildSessionProjection,
	type CompactionEntry,
	type ContextEditableContent,
	type ContextEditEntry,
	CURRENT_SESSION_VERSION,
	type CustomEntry,
	type CustomMessageEntry,
	type FileEntry,
	getLatestCompactionEntry,
	type ModelChangeEntry,
	migrateSessionEntries,
	type NewSessionOptions,
	parseSessionEntries,
	type SessionContext,
	type SessionEntryBase,
	type SessionHeader,
	type SessionInfo,
	type SessionInfoEntry,
	type SessionProjection,
	type SessionTreeNode,
	sessionEntryToContextMessages,
	type ThinkingLevelChangeEntry,
} from "../persistence/session-manager.ts";

export type {
	CacheWarmingMode,
	CompactionModelOverride,
	CompactionSettings,
	DefaultProjectTrust,
	FullscreenExitOutput,
	ImageSettings,
	PackageSource,
	QuietStartup,
	RetrySettings,
	SettingsManagerCreateOptions,
	TuiMode,
} from "../settings/settings-manager.ts";

export {
	formatSkillsForPrompt,
	type LoadSkillsFromDirOptions,
	type LoadSkillsResult,
	loadSkills,
	loadSkillsFromDir,
	type SkillFrontmatter,
} from "../resources/skills.ts";

export {
	createSyntheticSourceInfo,
} from "../shared/view/source-info.ts";

export {
	type EditDiffResult,
	generateDiffString,
	generateUnifiedPatch,
} from "../tools/files/edit-diff.ts";

export {
	type BashSpawnContext,
	type BashSpawnHook,
	type BashToolDetails,
	type BashToolInput,
	type BashToolOptions,
	createLocalBashOperations,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type EditToolDetails,
	type EditToolInput,
	type EditToolOptions,
	type FindOperations,
	type FindToolDetails,
	type FindToolInput,
	type FindToolOptions,
	formatSize,
	type GrepOperations,
	type GrepToolDetails,
	type GrepToolInput,
	type GrepToolOptions,
	type LsOperations,
	type LsToolDetails,
	type LsToolInput,
	type LsToolOptions,
	type ReadToolDetails,
	type ReadToolInput,
	type ReadToolOptions,
	type ToolsOptions,
	type TruncationOptions,
	type TruncationResult,
	truncateHead,
	truncateLine,
	truncateTail,
	type WriteToolInput,
	type WriteToolOptions,
	withFileMutationQueue,
} from "../tools/index.ts";

export {
	formatReadLineRange,
} from "../tools/renderers/render-utils.ts";

export {
	hasTrustRequiringProjectResources,
	type ProjectTrustDecision,
	type ProjectTrustStoreEntry,
	type ProjectTrustUpdate,
} from "../settings/trust-manager.ts";

export {
	type ModelRoute,
	type ModelRouteReason,
	type ModelRouteRequest,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelDefinition,
	type VirtualModelStateData,
} from "../models/routing/virtual-models.ts";

export type {
	CodemodeExtensionOptions,
} from "../extensions/codemode/index.ts";

export type {
	CodemodeStoreEntryData,
	CodemodeToolDetails,
} from "../extensions/codemode/tool.ts";

export type {
	LoadedMcpConfig,
	McpExposure,
	McpServerConfig,
	McpServerEntry,
} from "../extensions/mcp/config.ts";

export type {
	McpExtensionOptions,
	McpTransportFactory,
} from "../extensions/mcp/index.ts";

export {
	type MainOptions,
	main,
} from "../main.ts";

export {
	InteractiveMode,
	type InteractiveModeOptions,
	type JsonAgentSessionEvent,
	type ModelInfo,
	type PrintModeOptions,
	RpcClient,
	type RpcClientOptions,
	type RpcCommand,
	type RpcEventListener,
	type RpcExtensionUIRequest,
	type RpcExtensionUIResponse,
	type RpcResponse,
	type RpcSessionState,
	runPrintMode,
	runRpcMode,
} from "../modes/index.ts";

export {
	ArminComponent,
	BashExecutionComponent,
	BorderedLoader,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomEditor,
	type CustomEditorOptions,
	CustomMessageComponent,
	DynamicBorder,
	ExtensionEditorComponent,
	ExtensionInputComponent,
	ExtensionSelectorComponent,
	FooterComponent,
	LoginDialogComponent,
	ModelSelectorComponent,
	OAuthSelectorComponent,
	type RenderDiffOptions,
	SessionSelectorComponent,
	type SettingsCallbacks,
	type SettingsConfig,
	SettingsSelectorComponent,
	ShowImagesSelectorComponent,
	SkillInvocationMessageComponent,
	ThemeSelectorComponent,
	ThinkingSelectorComponent,
	ToolExecutionComponent,
	type ToolExecutionOptions,
	TreeSelectorComponent,
	truncateToVisualLines,
	UserMessageComponent,
	UserMessageSelectorComponent,
	type VisualTruncateResult,
} from "../modes/interactive/components/index.ts";

export {
	copyToClipboard,
} from "../utils/image/clipboard.ts";

export {
	stripFrontmatter,
} from "../utils/storage/frontmatter.ts";

export {
	convertToPng,
} from "../utils/image/image-convert.ts";

export {
	formatDimensionNote,
	type ResizedImage,
	resizeImage,
} from "../utils/image/image-resize.ts";

export {
	detectSupportedImageMimeTypeFromFile,
} from "../utils/image/mime.ts";

export {
	getShellConfig,
} from "../utils/process/shell.ts";
