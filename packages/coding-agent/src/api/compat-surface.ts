/**
 * Long-tail surface: symbols the package root used to export but the keep
 * whitelist drops. src/index.ts re-exports this, so the root stays a superset.
 *
 * Do NOT import this file directly. It is one half of the root surface.
 * Extension-facing names belong in src/api/keep.json (which src/api/public-surface.ts
 * satisfies); everything else that code outside the package might name lands here.
 */

export type {
	Args,
} from "../cli/args.ts";

export {
	type AgentSessionConfig,
	type AgentSessionEventListener,
	type ModelCycleResult,
	type ParsedSkillBlock,
	type PromptOptions,
	parseSkillBlock,
	type SessionStats,
} from "../core/agent-session.ts";

export {
	readStoredCredential,
} from "../core/auth-storage.ts";

export type {
	CacheWarmingDecision,
	CacheWarmingStatus,
} from "../core/cache-warmer.ts";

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
} from "../core/compaction/index.ts";

export type {
	EventBus,
	EventBusController,
} from "../core/event-bus.ts";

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
} from "../core/footer-data-provider.ts";

export type {
	RegisteredMcpServer,
} from "../core/mcp-servers.ts";

export {
	type ModelScopeDiagnostic,
	type ResolveCliModelResult,
	type ResolveModelScopeResult,
	resolveModelScopeWithDiagnostics,
	type ScopedModel,
} from "../core/model-resolver.ts";

export {
	type CreateModelRuntimeOptions,
	CredentialSynchronizationError,
	type CredentialSynchronizationOperation,
	type ModelRuntimeAuthOverrides,
} from "../core/model-runtime.ts";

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
	type AgentSessionRuntimeDiagnostic,
	type CreateAgentSessionRuntimeResult,
	type CreateAgentSessionServicesOptions,
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadOnlyTools,
	createWriteTool,
	type PromptTemplate,
} from "../core/sdk.ts";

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
} from "../core/skills.ts";

export {
	createSyntheticSourceInfo,
} from "../core/source-info.ts";

export {
	type EditDiffResult,
	generateDiffString,
	generateUnifiedPatch,
} from "../tools/edit-diff.ts";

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
} from "../tools/render-utils.ts";

export {
	hasTrustRequiringProjectResources,
	type ProjectTrustDecision,
	type ProjectTrustStoreEntry,
	type ProjectTrustUpdate,
} from "../core/trust-manager.ts";

export {
	type ModelRoute,
	type ModelRouteReason,
	type ModelRouteRequest,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelDefinition,
	type VirtualModelStateData,
} from "../core/virtual-models.ts";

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
} from "../utils/clipboard.ts";

export {
	stripFrontmatter,
} from "../utils/frontmatter.ts";

export {
	convertToPng,
} from "../utils/image-convert.ts";

export {
	formatDimensionNote,
	type ResizedImage,
	resizeImage,
} from "../utils/image-resize.ts";

export {
	detectSupportedImageMimeTypeFromFile,
} from "../utils/mime.ts";

export {
	getShellConfig,
} from "../utils/shell.ts";
