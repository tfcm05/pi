import {
	crypto,
	fs,
	os,
	path,
	TuiLayouts,
	chalk,
	isRetryableAssistantError,
	CombinedAutocompleteProvider,
	Container,
	fuzzyFilter,
	Markdown,
	matchesKey,
	Spacer,
	setCapabilityOverrides,
	setKeybindings,
	Text,
	TranscriptContainer,
	TuiAltScreen,
	TuiMainScreen,
	markAlwaysDirty,
	markComponentDirty,
	visibleWidth,
	spawn,
	APP_NAME,
	APP_TITLE,
	CONFIG_DIR_NAME,
	detectInstallChange,
	getAgentDir,
	getAuthPath,
	getDebugLogPath,
	VERSION,
	parseSkillBlock,
	SessionImportFileNotFoundError,
	CACHE_TTL_MS,
	collectCacheMisses,
	computeCacheWaste,
	detectCacheMiss,
	formatCacheWarmingStatus,
	formatCacheWarmingUsage,
	findExtensionStackMatches,
	recordCrash as recordCrashToLog,
	takeUnnotifiedCrash,
	DEFAULT_THINKING_LEVEL,
	THINKING_LEVEL_OPTIONS,
	FooterDataProvider,
	configureHttpDispatcher,
	formatHttpIdleTimeoutMs,
	KeybindingsManager,
	createCompactionSummaryMessage,
	createCustomMessage,
	defaultModelPerProvider,
	findExactModelReferenceMatch,
	resolveModelScopeFromModels,
	CredentialSynchronizationError,
	DefaultPackageManager,
	formatMissingSessionCwdPrompt,
	MissingSessionCwdError,
	SessionManager,
	sessionEntryToContextMessages,
	BUILTIN_SLASH_COMMANDS,
	withBuiltInRenderers,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
	getUsageCostBreakdown,
	copyToClipboard,
	readClipboardText,
	extensionForImageMimeType,
	readClipboardImage,
	parseGitUrl,
	ensurePngTranscoder as ensurePngTranscoderUtil,
	getCwdRelativePath,
	killTrackedDetachedChildren,
	createModeCommandActions,
	loadAllHighlightLanguages,
	ensureTool,
	createChatViewport,
	ArminComponent,
	AssistantMessageComponent,
	BashExecutionComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomEditor,
	CustomEntryComponent,
	CustomMessageComponent,
	DynamicBorder,
	ExtensionEditorComponent,
	ExtensionInputComponent,
	ExtensionSelectorComponent,
	FooterComponent,
	formatTokens,
	formatKeyText,
	keyDisplayText,
	keyHint,
	keyText,
	rawKeyHint,
	LoginDialogComponent,
	createMermaidMarkdownTransformer,
	ModelSelectorComponent,
	formatAuthSelectorProviderType,
	OAuthSelectorComponent,
	piLogoLines,
	piWordmark,
	supportsPiLogo,
	ScopedModelsSelectorComponent,
	SessionSelectorComponent,
	SettingsSelectorComponent,
	SkillInvocationMessageComponent,
	BranchSummaryStatusIndicator,
	CompactionStatusIndicator,
	IdleStatus,
	RetryStatusIndicator,
	WorkingStatusIndicator,
	ThemedText,
	ThinkingSelectorComponent,
	ToolExecutionComponent,
	TreeSelectorComponent,
	TrustSelectorComponent,
	UserMessageComponent,
	UserMessageSelectorComponent,
	editInExternalEditor,
	refreshModelCatalogs,
	getModelSearchText,
	ProgramStatusReporter,
	StreamingContentCoalescer,
	getAvailableThemes,
	getAvailableThemesWithPaths,
	getEditorTheme,
	getMarkdownTheme,
	getThemeByName,
	onThemeChange,
	SYSTEM_THEME_NAME,
	setRegisteredThemes,
	stopThemeWatcher,
	Theme,
	theme,
	InteractiveThemeController,
	createInteractiveTui,
	createInteractiveTuiReference,
} from "./interactive-deps.ts";
import type {
	AgentMessage,
	ThinkingLevel,
	AuthEvent,
	AuthPrompt,
	AssistantMessage,
	ImageContent,
	Message,
	Model,
	Usage,
	AutocompleteItem,
	AutocompleteProvider,
	EditorComponent,
	Keybinding,
	KeyId,
	MarkdownTheme,
	OverlayHandle,
	OverlayOptions,
	SlashCommand,
	TuiMainScreenRenderState,
	Component,
	Terminal,
	TUI,
	AgentSession,
	AgentSessionEvent,
	AgentSessionRuntime,
	AgentSessionRuntimeDiagnostic,
	CacheMiss,
	AutocompleteProviderFactory,
	EditorFactory,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	MarkdownTransformer,
	ProjectTrustContext,
	UserBashEventResult,
	WorkingIndicatorOptions,
	ReadonlyFooterDataProvider,
	AppKeybinding,
	ResourceDiagnostic,
	SessionEntry,
	UsageEntry,
	FullscreenExitOutput,
	TuiMode,
	SourceInfo,
	TruncationResult,
	ToolStatus,
	AuthSelectorProvider,
	StatusIndicator,
	BlockedStatus,
	ThemeColor,
} from "./interactive-deps.ts";

import {
	ANTHROPIC_SUBSCRIPTION_AUTH_WARNING,
	AUTH_TYPE_ORDER,
	type ActiveEditor,
	BuiltInHeader,
	type CompactionCostNotice,
	type CompactionQueuedMessage,
	DEAD_TERMINAL_ERROR_CODES,
	type EditorSlotDialog,
	type Expandable,
	ExpandableText,
	type ExtensionDialogComponent,
	type InteractiveModeOptions,
	type LoginProviderCompletionOption,
	type RenderSessionItem,
	type WorkingStatusEditor,
	createFuzzyAutocompleteItems,
	formatCrashExtensionHint,
	formatLoginProviderCompletionDescription,
	formatResumeCommand,
	getLoginProviderCompletionOptions,
	getLoginProviderSearchText,
	hasDefaultModelProvider,
	isAnthropicSubscriptionAuthKey,
	isCompactionCostNotice,
	isCustomSessionEntry,
	isDeadTerminalError,
	isEmbeddedStatus,
	isExpandable,
	isUnknownModel,
	isUsageSessionEntry,
	quoteIfNeeded,
} from "./interactive-shared.ts";
import type { InteractiveMode } from "./interactive-mode.ts";

// Extension System
// =========================================================================

export function formatDisplayPath(this: InteractiveMode, p: string): string {
	const home = os.homedir();
	let result = p;

	// Replace home directory with ~
	if (result.startsWith(home)) {
		result = `~${result.slice(home.length)}`;
	}

	return result;
}

export function formatExtensionDisplayPath(this: InteractiveMode, path: string): string {
	let result = this.formatDisplayPath(path);
	result = result.replace(/\/index\.ts$/, "").replace(/\/index\.js$/, "");
	return result;
}

export function formatContextPath(this: InteractiveMode, p: string): string {
	const cwd = path.resolve(this.sessionManager.getCwd());
	const absolutePath = path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
	const relativePath = getCwdRelativePath(absolutePath, cwd);
	if (relativePath !== undefined) {
		return relativePath;
	}

	return this.formatDisplayPath(absolutePath);
}

export function getStartupExpansionState(this: InteractiveMode): boolean {
	return this.options.verbose || this.toolOutputExpanded;
}

/** Startup header (logo, version, key hints). Hidden only by quietStartup: true. */
export function shouldShowStartupHeader(this: InteractiveMode): boolean {
	return this.options.verbose === true || this.settingsManager.getQuietStartup() !== true;
}

/** Startup details (model scope, loaded resources). Hidden by quietStartup: true or "header". */
export function shouldShowStartupDetails(this: InteractiveMode): boolean {
	return this.options.verbose === true || this.settingsManager.getQuietStartup() === false;
}

/**
 * Get a short path relative to the package root for display.
 */
export function getShortPath(this: InteractiveMode, fullPath: string, sourceInfo?: SourceInfo): string {
	const normalizedFullPath = fullPath.replace(/\\/g, "/");
	const baseDir = sourceInfo?.baseDir;
	if (baseDir && this.isPackageSource(sourceInfo)) {
		const normalizedBaseDir = baseDir.replace(/\\/g, "/");
		const npmRootMatch = normalizedBaseDir.match(/^(.*\/node_modules)\/(@?[^/]+(?:\/[^/]+)?)$/);
		// If fullPath is under the same node_modules root as baseDir, preserve that relative topology.
		if (npmRootMatch?.[1] && normalizedFullPath.startsWith(`${npmRootMatch[1]}/`)) {
			return path.posix.relative(normalizedBaseDir, normalizedFullPath);
		}

		const relativePath = path.relative(path.resolve(baseDir), path.resolve(fullPath));
		if (
			relativePath &&
			relativePath !== "." &&
			!relativePath.startsWith("..") &&
			!relativePath.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relativePath)
		) {
			return relativePath.replace(/\\/g, "/");
		}
	}

	const source = sourceInfo?.source ?? "";
	const npmMatch = normalizedFullPath.match(/node_modules\/(@?[^/]+(?:\/[^/]+)?)\/(.*)/);
	if (npmMatch && source.startsWith("npm:")) {
		return npmMatch[2];
	}

	const gitMatch = normalizedFullPath.match(/git\/[^/]+\/[^/]+\/(.*)/);
	if (gitMatch && source.startsWith("git:")) {
		return gitMatch[1];
	}

	return this.formatDisplayPath(fullPath);
}

export function getCompactPathLabel(this: InteractiveMode, resourcePath: string, sourceInfo?: SourceInfo): string {
	const shortPath = this.getShortPath(resourcePath, sourceInfo);
	const normalizedPath = shortPath.replace(/\\/g, "/");
	const segments = normalizedPath.split("/").filter((segment) => segment.length > 0 && segment !== "~");
	if (segments.length > 0) {
		return segments[segments.length - 1]!;
	}
	return shortPath;
}

export function getCompactPackageSourceLabel(this: InteractiveMode, sourceInfo?: SourceInfo): string {
	const source = sourceInfo?.source ?? "";
	if (source.startsWith("npm:")) {
		return source.slice("npm:".length) || source;
	}

	const gitSource = parseGitUrl(source);
	if (gitSource) {
		return gitSource.path || source;
	}

	return source;
}

export function getCompactExtensionLabel(this: InteractiveMode, resourcePath: string, sourceInfo?: SourceInfo): string {
	if (!this.isPackageSource(sourceInfo)) {
		return this.getCompactPathLabel(resourcePath, sourceInfo);
	}

	const sourceLabel = this.getCompactPackageSourceLabel(sourceInfo);
	if (!sourceLabel) {
		return this.getCompactPathLabel(resourcePath, sourceInfo);
	}

	const shortPath = this.getShortPath(resourcePath, sourceInfo).replace(/\\/g, "/");
	const packagePath = shortPath.startsWith("extensions/") ? shortPath.slice("extensions/".length) : shortPath;
	const parsedPath = path.posix.parse(packagePath);

	if (parsedPath.name === "index") {
		return !parsedPath.dir || parsedPath.dir === "." ? sourceLabel : `${sourceLabel}:${parsedPath.dir}`;
	}

	return `${sourceLabel}:${packagePath}`;
}

export function getCompactDisplayPathSegments(this: InteractiveMode, resourcePath: string): string[] {
	return this.formatDisplayPath(resourcePath)
		.replace(/\\/g, "/")
		.split("/")
		.filter((segment) => segment.length > 0 && segment !== "~");
}

export function getCompactNonPackageExtensionLabel(this: InteractiveMode, 
	resourcePath: string,
	index: number,
	allPaths: Array<{ path: string; segments: string[] }>,
): string {
	const segments = allPaths[index]?.segments;
	if (!segments || segments.length === 0) {
		return this.getCompactPathLabel(resourcePath);
	}

	for (let segmentCount = 1; segmentCount <= segments.length; segmentCount += 1) {
		const candidate = segments.slice(-segmentCount).join("/");
		const isUnique = allPaths.every((item, itemIndex) => {
			if (itemIndex === index) {
				return true;
			}
			return item.segments.slice(-segmentCount).join("/") !== candidate;
		});

		if (isUnique) {
			return candidate;
		}
	}

	return segments.join("/");
}

export function getCompactExtensionLabels(this: InteractiveMode, extensions: Array<{ path: string; sourceInfo?: SourceInfo }>): string[] {
	const nonPackageExtensions = extensions
		.map((extension) => {
			const segments = this.getCompactDisplayPathSegments(extension.path);
			const lastSegment = segments[segments.length - 1];
			if (segments.length > 1 && (lastSegment === "index.ts" || lastSegment === "index.js")) {
				segments.pop();
			}
			return {
				path: extension.path,
				sourceInfo: extension.sourceInfo,
				segments,
			};
		})
		.filter((extension) => !this.isPackageSource(extension.sourceInfo));

	return extensions.map((extension) => {
		if (this.isPackageSource(extension.sourceInfo)) {
			return this.getCompactExtensionLabel(extension.path, extension.sourceInfo);
		}

		const nonPackageIndex = nonPackageExtensions.findIndex((item) => item.path === extension.path);
		if (nonPackageIndex === -1) {
			return this.getCompactPathLabel(extension.path, extension.sourceInfo);
		}

		return this.getCompactNonPackageExtensionLabel(extension.path, nonPackageIndex, nonPackageExtensions);
	});
}

export function getDisplaySourceInfo(this: InteractiveMode, sourceInfo?: SourceInfo): {
	label: string;
	scopeLabel?: string;
	color: "accent" | "muted";
} {
	const source = sourceInfo?.source ?? "local";
	const scope = sourceInfo?.scope ?? "project";
	if (source === "local") {
		if (scope === "user") {
			return { label: "user", color: "muted" };
		}
		if (scope === "project") {
			return { label: "project", color: "muted" };
		}
		if (scope === "temporary") {
			return { label: "path", scopeLabel: "temp", color: "muted" };
		}
		return { label: "path", color: "muted" };
	}

	if (source === "cli") {
		return { label: "path", scopeLabel: scope === "temporary" ? "temp" : undefined, color: "muted" };
	}

	const scopeLabel =
		scope === "user" ? "user" : scope === "project" ? "project" : scope === "temporary" ? "temp" : undefined;
	return { label: source, scopeLabel, color: "accent" };
}

export function getScopeGroup(this: InteractiveMode, sourceInfo?: SourceInfo): "user" | "project" | "path" {
	const source = sourceInfo?.source ?? "local";
	const scope = sourceInfo?.scope ?? "project";
	if (source === "cli" || scope === "temporary") return "path";
	if (scope === "user") return "user";
	if (scope === "project") return "project";
	return "path";
}

export function isPackageSource(this: InteractiveMode, sourceInfo?: SourceInfo): boolean {
	const source = sourceInfo?.source ?? "";
	return source.startsWith("npm:") || source.startsWith("git:");
}

export function buildScopeGroups(this: InteractiveMode, items: Array<{ path: string; sourceInfo?: SourceInfo }>): Array<{
	scope: "user" | "project" | "path";
	paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
	packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
}> {
	const groups: Record<
		"user" | "project" | "path",
		{
			scope: "user" | "project" | "path";
			paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
			packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
		}
	> = {
		user: { scope: "user", paths: [], packages: new Map() },
		project: { scope: "project", paths: [], packages: new Map() },
		path: { scope: "path", paths: [], packages: new Map() },
	};

	for (const item of items) {
		const groupKey = this.getScopeGroup(item.sourceInfo);
		const group = groups[groupKey];
		const source = item.sourceInfo?.source ?? "local";

		if (this.isPackageSource(item.sourceInfo)) {
			const list = group.packages.get(source) ?? [];
			list.push(item);
			group.packages.set(source, list);
		} else {
			group.paths.push(item);
		}
	}

	return [groups.project, groups.user, groups.path].filter(
		(group) => group.paths.length > 0 || group.packages.size > 0,
	);
}

export function formatScopeGroups(this: InteractiveMode, 
	groups: Array<{
		scope: "user" | "project" | "path";
		paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
		packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
	}>,
	options: {
		formatPath: (item: { path: string; sourceInfo?: SourceInfo }) => string;
		formatPackagePath: (item: { path: string; sourceInfo?: SourceInfo }, source: string) => string;
	},
): string {
	const lines: string[] = [];

	for (const group of groups) {
		lines.push(`  ${theme.fg("accent", group.scope)}`);

		const sortedPaths = [...group.paths].sort((a, b) => a.path.localeCompare(b.path));
		for (const item of sortedPaths) {
			lines.push(theme.fg("dim", `    ${options.formatPath(item)}`));
		}

		const sortedPackages = Array.from(group.packages.entries()).sort(([a], [b]) => a.localeCompare(b));
		for (const [source, items] of sortedPackages) {
			lines.push(`    ${theme.fg("mdLink", source)}`);
			const sortedPackagePaths = [...items].sort((a, b) => a.path.localeCompare(b.path));
			for (const item of sortedPackagePaths) {
				lines.push(theme.fg("dim", `      ${options.formatPackagePath(item, source)}`));
			}
		}
	}

	return lines.join("\n");
}

export function findSourceInfoForPath(this: InteractiveMode, p: string, sourceInfos: Map<string, SourceInfo>): SourceInfo | undefined {
	const exact = sourceInfos.get(p);
	if (exact) return exact;

	let current = p;
	while (current.includes("/")) {
		current = current.substring(0, current.lastIndexOf("/"));
		const parent = sourceInfos.get(current);
		if (parent) return parent;
	}

	return undefined;
}

export function formatPathWithSource(this: InteractiveMode, p: string, sourceInfo?: SourceInfo): string {
	if (sourceInfo) {
		const shortPath = this.getShortPath(p, sourceInfo);
		const { label, scopeLabel } = this.getDisplaySourceInfo(sourceInfo);
		const labelText = scopeLabel ? `${label} (${scopeLabel})` : label;
		return `${labelText} ${shortPath}`;
	}
	return this.formatDisplayPath(p);
}

export function formatDiagnostics(this: InteractiveMode, diagnostics: readonly ResourceDiagnostic[], sourceInfos: Map<string, SourceInfo>): string {
	const lines: string[] = [];

	// Group collision diagnostics by name
	const collisions = new Map<string, ResourceDiagnostic[]>();
	const otherDiagnostics: ResourceDiagnostic[] = [];

	for (const d of diagnostics) {
		if (d.type === "collision" && d.collision) {
			const list = collisions.get(d.collision.name) ?? [];
			list.push(d);
			collisions.set(d.collision.name, list);
		} else {
			otherDiagnostics.push(d);
		}
	}

	// Format collision diagnostics grouped by name
	for (const [name, collisionList] of collisions) {
		const first = collisionList[0]?.collision;
		if (!first) continue;
		lines.push(theme.fg("warning", `  "${name}" collision:`));
		lines.push(
			theme.fg(
				"dim",
				`    ${theme.fg("success", "✓")} ${this.formatPathWithSource(first.winnerPath, this.findSourceInfoForPath(first.winnerPath, sourceInfos))}`,
			),
		);
		for (const d of collisionList) {
			if (d.collision) {
				lines.push(
					theme.fg(
						"dim",
						`    ${theme.fg("warning", "✗")} ${this.formatPathWithSource(d.collision.loserPath, this.findSourceInfoForPath(d.collision.loserPath, sourceInfos))} (skipped)`,
					),
				);
			}
		}
	}

	for (const d of otherDiagnostics) {
		if (d.path) {
			const formattedPath = this.formatPathWithSource(d.path, this.findSourceInfoForPath(d.path, sourceInfos));
			lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${formattedPath}`));
			lines.push(theme.fg(d.type === "error" ? "error" : "warning", `    ${d.message}`));
		} else {
			lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${d.message}`));
		}
	}

	return lines.join("\n");
}

export function showLoadedResources(this: InteractiveMode, options?: {
	extensions?: Array<{ path: string; sourceInfo?: SourceInfo }>;
	force?: boolean;
	showDiagnosticsWhenQuiet?: boolean;
}): void {
	// Resource rendering is idempotent; chat clears no longer clear this separate container.
	this.loadedResourcesContainer.clear();

	const showListing = options?.force || this.shouldShowStartupDetails();
	const showDiagnostics = showListing || options?.showDiagnosticsWhenQuiet === true;
	if (!showListing && !showDiagnostics) {
		return;
	}

	const sectionHeader = (name: string, color: ThemeColor = "mdHeading") => theme.fg(color, `[${name}]`);
	const formatCompactList = (items: string[], options?: { sort?: boolean }): string => {
		const labels = items.map((item) => item.trim()).filter((item) => item.length > 0);
		if (options?.sort !== false) {
			labels.sort((a, b) => a.localeCompare(b));
		}
		return theme.fg("dim", `  ${labels.join(", ")}`);
	};
	// Bodies are built on demand so the listing follows theme changes.
	const addLoadedSection = (
		name: string,
		collapsedBody: () => string,
		expandedBody = collapsedBody,
		color: ThemeColor = "mdHeading",
	): void => {
		const section = new ExpandableText(
			() => `${sectionHeader(name, color)}\n${collapsedBody()}`,
			() => `${sectionHeader(name, color)}\n${expandedBody()}`,
			this.getStartupExpansionState(),
			0,
			0,
		);
		this.loadedResourcesContainer.addChild(section);
		this.loadedResourcesContainer.addChild(new Spacer(1));
	};

	const skillsResult = this.session.resourceLoader.getSkills();
	const promptsResult = this.session.resourceLoader.getPrompts();
	const themesResult = this.session.resourceLoader.getThemes();
	const extensions =
		options?.extensions ??
		this.session.resourceLoader
			.getExtensions()
			.extensions.filter((extension) => !extension.hidden)
			.map((extension) => ({
				path: extension.path,
				sourceInfo: extension.sourceInfo,
			}));
	const sourceInfos = new Map<string, SourceInfo>();
	for (const extension of extensions) {
		if (extension.sourceInfo) {
			sourceInfos.set(extension.path, extension.sourceInfo);
		}
	}
	for (const skill of skillsResult.skills) {
		if (skill.sourceInfo) {
			sourceInfos.set(skill.filePath, skill.sourceInfo);
		}
	}
	for (const prompt of promptsResult.prompts) {
		if (prompt.sourceInfo) {
			sourceInfos.set(prompt.filePath, prompt.sourceInfo);
		}
	}
	for (const loadedTheme of themesResult.themes) {
		if (loadedTheme.sourcePath && loadedTheme.sourceInfo) {
			sourceInfos.set(loadedTheme.sourcePath, loadedTheme.sourceInfo);
		}
	}

	if (showListing) {
		const systemPromptSource = this.session.resourceLoader.getSystemPromptSource();
		const contextFiles = [
			...(systemPromptSource ? [systemPromptSource] : []),
			...this.session.resourceLoader.getAppendSystemPromptSources(),
			...this.session.resourceLoader.getAgentsFiles().agentsFiles,
		];
		if (contextFiles.length > 0) {
			this.loadedResourcesContainer.addChild(new Spacer(1));
			const contextList = () =>
				contextFiles.map((f) => theme.fg("dim", `  ${this.formatDisplayPath(f.path)}`)).join("\n");
			const contextCompactList = () =>
				formatCompactList(
					contextFiles.map((contextFile) => this.formatContextPath(contextFile.path)),
					{ sort: false },
				);
			addLoadedSection("Context", contextCompactList, contextList);
		}

		const skills = skillsResult.skills;
		if (skills.length > 0) {
			const groups = this.buildScopeGroups(
				skills.map((skill) => ({ path: skill.filePath, sourceInfo: skill.sourceInfo })),
			);
			const skillList = () =>
				this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				});
			const skillCompactList = () => formatCompactList(skills.map((skill) => skill.name));
			addLoadedSection("Skills", skillCompactList, skillList);
		}

		const templates = this.session.promptTemplates;
		if (templates.length > 0) {
			const groups = this.buildScopeGroups(
				templates.map((template) => ({ path: template.filePath, sourceInfo: template.sourceInfo })),
			);
			const templateByPath = new Map(templates.map((t) => [t.filePath, t]));
			const templateList = () =>
				this.formatScopeGroups(groups, {
					formatPath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
					formatPackagePath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
				});
			const promptCompactList = () => formatCompactList(templates.map((template) => `/${template.name}`));
			addLoadedSection("Prompts", promptCompactList, templateList);
		}

		if (extensions.length > 0) {
			const groups = this.buildScopeGroups(extensions);
			const extList = () =>
				this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatExtensionDisplayPath(item.path),
					formatPackagePath: (item) =>
						this.formatExtensionDisplayPath(this.getShortPath(item.path, item.sourceInfo)),
				});
			const extensionLabels = this.getCompactExtensionLabels(extensions);
			const extensionCompactList = () => formatCompactList(extensionLabels);
			addLoadedSection("Extensions", extensionCompactList, extList, "mdHeading");
		}
	}

	if (showDiagnostics) {
		const skillDiagnostics = skillsResult.diagnostics;
		if (skillDiagnostics.length > 0) {
			const warningLines = () => this.formatDiagnostics(skillDiagnostics, sourceInfos);
			this.loadedResourcesContainer.addChild(
				new ThemedText(() => `${theme.fg("warning", "[Skill conflicts]")}\n${warningLines()}`, 0, 0),
			);
			this.loadedResourcesContainer.addChild(new Spacer(1));
		}

		const promptDiagnostics = promptsResult.diagnostics;
		if (promptDiagnostics.length > 0) {
			const warningLines = () => this.formatDiagnostics(promptDiagnostics, sourceInfos);
			this.loadedResourcesContainer.addChild(
				new ThemedText(() => `${theme.fg("warning", "[Prompt conflicts]")}\n${warningLines()}`, 0, 0),
			);
			this.loadedResourcesContainer.addChild(new Spacer(1));
		}

		const extensionDiagnostics: ResourceDiagnostic[] = [];
		const extensionsResult = this.session.resourceLoader.getExtensions();
		for (const error of extensionsResult.errors) {
			extensionDiagnostics.push({ type: "error", message: error.error, path: error.path });
		}
		for (const warning of extensionsResult.warnings ?? []) {
			extensionDiagnostics.push({ type: "warning", message: warning.warning, path: warning.path });
		}

		const commandDiagnostics = this.session.extensionRunner.getCommandDiagnostics();
		extensionDiagnostics.push(...commandDiagnostics);
		extensionDiagnostics.push(...this.getBuiltInCommandConflictDiagnostics(this.session.extensionRunner));

		const shortcutDiagnostics = this.session.extensionRunner.getShortcutDiagnostics();
		extensionDiagnostics.push(...shortcutDiagnostics);

		if (extensionDiagnostics.length > 0) {
			const warningLines = () => this.formatDiagnostics(extensionDiagnostics, sourceInfos);
			this.loadedResourcesContainer.addChild(
				new ThemedText(() => `${theme.fg("warning", "[Extension issues]")}\n${warningLines()}`, 0, 0),
			);
			this.loadedResourcesContainer.addChild(new Spacer(1));
		}

		const themeDiagnostics = themesResult.diagnostics;
		if (themeDiagnostics.length > 0) {
			const warningLines = () => this.formatDiagnostics(themeDiagnostics, sourceInfos);
			this.loadedResourcesContainer.addChild(
				new ThemedText(() => `${theme.fg("warning", "[Theme conflicts]")}\n${warningLines()}`, 0, 0),
			);
			this.loadedResourcesContainer.addChild(new Spacer(1));
		}
	}
}

/**
 * Initialize the extension system with TUI-based UI context.
 */
export async function bindCurrentSessionExtensions(this: InteractiveMode): Promise<void> {
	const uiContext = this.createExtensionUIContext();
	await this.session.bindExtensions({
		uiContext,
		mode: "tui",
		abortHandler: () => {
			this.restoreQueuedMessagesToEditor({ abort: true });
		},
		commandContextActions: createModeCommandActions(this.runtimeHost, {
			newSession: async (options) => {
				this.clearStatusIndicator();
				try {
					return await this.runtimeHost.newSession(options);
				} catch (error: unknown) {
					return this.handleFatalRuntimeError("Failed to create session", error);
				}
			},
			fork: async (entryId, options) => {
				try {
					const result = await this.runtimeHost.fork(entryId, options);
					if (!result.cancelled) {
						this.editor.setText(result.selectedText ?? "");
						this.showStatus("Forked to new session");
					}
					return { cancelled: result.cancelled };
				} catch (error: unknown) {
					return this.handleFatalRuntimeError("Failed to fork session", error);
				}
			},
			navigateTree: async (targetId, options) => {
				const result = await this.session.navigateTree(targetId, {
					summarize: options?.summarize,
					customInstructions: options?.customInstructions,
					replaceInstructions: options?.replaceInstructions,
					label: options?.label,
				});
				if (result.cancelled) {
					return { cancelled: true };
				}

				this.chatContainer.clear();
				this.renderInitialMessages();
				if (result.editorText && !this.editor.getText().trim()) {
					this.editor.setText(result.editorText);
				}
				this.showStatus("Navigated to selected point");
				void this.flushCompactionQueue({ willRetry: false });
				return { cancelled: false };
			},
			switchSession: async (sessionPath, options) => {
				return this.handleResumeSession(sessionPath, options);
			},
			reload: async () => {
				await this.handleReloadCommand();
			},
		}),
		shutdownHandler: () => {
			this.shutdownRequested = true;
			if (this.session.isIdle) {
				void this.shutdown();
			}
		},
		onError: (error) => {
			this.showExtensionError(error.extensionPath, error.error, error.stack);
		},
	});

	setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
	this.setupAutocompleteProvider();

	const extensionRunner = this.session.extensionRunner;
	this.setupExtensionShortcuts(extensionRunner);
	this.showLoadedResources({ force: false, showDiagnosticsWhenQuiet: true });
}

export function applyFullscreenScrollbarSetting(this: InteractiveMode): void {
	this.transcriptScrollView?.setScrollbar(this.settingsManager.getFullscreenScrollbar());
}

/** Lets extension images use the PNG transcoder; tool results register it themselves. */
export function ensurePngTranscoder(this: InteractiveMode): void {
	ensurePngTranscoderUtil(() => {
		this.ui.invalidate();
		this.ui.requestRender();
	});
}

export function applyRuntimeSettings(this: InteractiveMode): void {
	setCapabilityOverrides(this.settingsManager.getTerminalCapabilityOverrides());
	this.ensurePngTranscoder();
	configureHttpDispatcher(this.settingsManager.getHttpIdleTimeoutMs());
	this.applyFullscreenScrollbarSetting();
	if (this.renderer instanceof TuiAltScreen) {
		this.renderer.setCopyOnSelect(this.settingsManager.getFullscreenCopyOnSelect());
		this.renderer.setWheelScrollLines(this.settingsManager.getFullscreenWheelScrollLines());
	}
	this.footer.setSession(this.session);
	this.footer.setAutoCompactEnabled(this.session.autoCompactionEnabled);
	this.footerDataProvider.setCwd(this.sessionManager.getCwd());
	this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
	this.outputPad = this.settingsManager.getOutputPad();
	this.ui.setShowHardwareCursor(this.settingsManager.getShowHardwareCursor());
	const clearOnShrink = this.settingsManager.getClearOnShrink();
	this.ui.setClearOnShrink(clearOnShrink);
	if (!clearOnShrink && !this.activeStatusIndicator) {
		this.statusContainer.clear();
	}
	const editorPaddingX = this.settingsManager.getEditorPaddingX();
	const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
	this.defaultEditor.setPaddingX(editorPaddingX);
	this.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
	if (this.editor !== this.defaultEditor) {
		this.editor.setPaddingX?.(editorPaddingX);
		this.editor.setAutocompleteMaxVisible?.(autocompleteMaxVisible);
	}
}

export async function rebindCurrentSession(this: InteractiveMode, options: { renderBeforeBind?: boolean } = {}): Promise<void> {
	const session = this.session;

	this.unsubscribe?.();
	this.unsubscribe = undefined;
	this.programStatus.reset();
	this.applyRuntimeSettings();

	if (options.renderBeforeBind) {
		this.renderCurrentSessionState();
		this.subscribeToAgent();
		// Flush so history is on screen while bind / session_start still run.
		this.ui?.renderNow();
	}

	await this.bindCurrentSessionExtensions();

	if (this.session !== session) {
		return;
	}

	if (!options.renderBeforeBind) {
		this.subscribeToAgent();
	}

	await this.updateAvailableProviderCount();
	this.updateEditorBorderColor();
	this.updateTerminalTitle();
}

export async function handleFatalRuntimeError(this: InteractiveMode, prefix: string, error: unknown): Promise<never> {
	const message = error instanceof Error ? error.message : String(error);
	this.showError(`${prefix}: ${message}`);
	const extensionHint = this.getCrashExtensionHint(error);
	if (extensionHint) {
		this.chatContainer.addChild(new ThemedText(() => theme.fg("warning", extensionHint), this.outputPad, 0));
	}
	this.recordCrash("fatal_error", error);
	stopThemeWatcher();
	this.stop("transcript");
	process.exit(1);
}

export function getCrashExtensionHint(this: InteractiveMode, error: unknown): string | undefined {
	try {
		return formatCrashExtensionHint(
			findExtensionStackMatches(
				error instanceof Error ? error.stack : undefined,
				this.session.resourceLoader.getExtensions().extensions,
			),
		);
	} catch {
		return undefined;
	}
}

/** Persist a crash so the next start can mention it. Returns false when nothing was written. */
export function recordCrash(this: InteractiveMode, kind: "uncaught_exception" | "fatal_error", error: unknown): boolean {
	try {
		return (
			recordCrashToLog({
				kind,
				error,
				sessionFile: this.session.sessionFile,
				cwd: this.session.sessionManager.getCwd(),
			}) !== undefined
		);
	} catch {
		return false;
	}
}

/** Provider and cancellation errors are not a sign that this install was replaced mid-session. */
export function maybeWarnInstallChanged(this: InteractiveMode, message: AssistantMessage): void {
	if (message.stopReason !== "error" || isRetryableAssistantError(message)) return;
	if (/\b(?:abort(?:ed)?|cancel(?:l?ed)?)\b/i.test(message.errorMessage ?? "")) return;
	this.maybeShowInstallChangeWarning();
}

/**
 * After an error, check whether an update replaced or removed this install while the session ran.
 * Code loaded on demand then fails with missing modules until restart (#10439). Returns true when
 * the install changed.
 */
export function maybeShowInstallChangeWarning(this: InteractiveMode): boolean {
	if (this.installChangeWarningShown) return true;
	const change = detectInstallChange();
	if (!change) return false;
	this.installChangeWarningShown = true;
	const cause =
		change.kind === "updated"
			? `${APP_NAME} was updated to ${change.version} while this session was running (${VERSION})`
			: `The ${APP_NAME} installation this session runs from was removed or replaced`;
	const resumeCommand = formatResumeCommand(this.sessionManager);
	const restart = resumeCommand
		? `Restart with \`${resumeCommand}\` to continue this session.`
		: `Restart ${APP_NAME}.`;
	this.showWarning(`${cause}. Features that load code on demand can fail until restart. ${restart}`);
	return true;
}

/**
 * Rebuild the in-progress assistant message. Scheduled from message_update so a token
 * burst does not re-lex the whole message on the event-handler path. message_end paints
 * the finished message itself.
 */
export function applyScheduledStreamingContent(this: InteractiveMode): void {
	if (!this.streamingComponent || !this.streamingMessage) return;
	this.streamingComponent.updateContent(this.streamingMessage, true);
	this.ui.requestRender();
}

export function settleStreamingOutputPaints(this: InteractiveMode): void {
	this.bashComponent?.flushPendingPaint();
	for (const component of this.pendingTools.values()) component.flushPendingPaint();
	for (const component of this.pendingBashComponents) component.flushPendingPaint();
}

export function dropStreamingOutputPaints(this: InteractiveMode): void {
	this.bashComponent?.cancelPendingPaint();
	for (const component of this.pendingTools.values()) component.cancelPendingPaint();
	for (const component of this.pendingBashComponents) component.cancelPendingPaint();
}

export function renderCurrentSessionState(this: InteractiveMode): void {
	this.streamingContentCoalescer.cancel();
	this.dropStreamingOutputPaints();
	this.loadedResourcesContainer.clear();
	this.chatContainer.clear();
	this.pendingMessagesContainer.clear();
	this.compactionQueuedMessages = [];
	this.streamingComponent = undefined;
	this.streamingMessage = undefined;
	this.pendingTools.clear();
	this.renderInitialMessages();
}

/**
 * Get a registered tool definition by name (for custom rendering).
 */
/**
 * Extension-registered definition, falling back to the built-in one. The renderer components take
 * whatever this returns, so they never reach into the tool registry themselves.
 */
export function getRegisteredToolDefinition(this: InteractiveMode, toolName: string) {
	return this.session.extensionRunner.resolveToolRenderers(toolName, () =>
		withBuiltInRenderers(toolName, this.session.getToolDefinition(toolName)),
	);
}

export function getMarkdownTransformers(this: InteractiveMode): MarkdownTransformer[] {
	return [this.mermaidMarkdownTransformer, ...this.session.extensionRunner.getMarkdownTransformers()];
}

/**
 * Set up keyboard shortcuts registered by extensions.
 */
export function setupExtensionShortcuts(this: InteractiveMode, extensionRunner: ExtensionRunner): void {
	const shortcuts = extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig());
	if (shortcuts.size === 0) return;

	// Create a context for shortcut handlers
	const createContext = (): ExtensionContext => ({
		ui: this.createExtensionUIContext(),
		mode: "tui",
		hasUI: true,
		cwd: this.sessionManager.getCwd(),
		sessionManager: this.sessionManager,
		modelRegistry: extensionRunner.getModelRegistry(),
		model: this.session.model,
		scopedModels: this.session.scopedModels,
		thinkingLevel: this.session.thinkingLevel,
		isIdle: () => this.session.isIdle,
		isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
		signal: this.session.agent.signal,
		abort: () => {
			this.restoreQueuedMessagesToEditor({ abort: true });
		},
		hasPendingMessages: () => this.session.pendingMessageCount > 0,
		shutdown: () => {
			this.shutdownRequested = true;
		},
		getContextUsage: () => this.session.getContextUsage(),
		compact: (options) => {
			void (async () => {
				try {
					const result = await this.session.compact(options?.customInstructions);
					options?.onComplete?.(result);
				} catch (error) {
					const err = error instanceof Error ? error : new Error(String(error));
					options?.onError?.(err);
				}
			})();
		},
		getSystemPrompt: () => this.session.systemPrompt,
	});

	// Set up the extension shortcut handler on the default editor
	this.defaultEditor.onExtensionShortcut = (data: string) => {
		for (const [shortcutStr, shortcut] of shortcuts) {
			// Cast to KeyId - extension shortcuts use the same format
			if (matchesKey(data, shortcutStr as KeyId)) {
				// Run handler async, don't block input
				Promise.resolve(shortcut.handler(createContext())).catch((err) => {
					this.showError(`Shortcut handler error: ${err instanceof Error ? err.message : String(err)}`);
				});
				return true;
			}
		}
		return false;
	};
}

/** Dirty the footer currently mounted (built-in or extension custom). */
export function invalidateActiveFooter(this: InteractiveMode): void {
	if (this.customFooter) {
		this.customFooter.invalidate();
	} else {
		this.footer.invalidate();
	}
	// Always dirty the dock slot itself: leaf invalidate is a silent no-op when the
	// parent chain is broken, and retained cache on footerContainer would keep stale
	// model / context lines even after setModel.
	markComponentDirty(this.footerContainer);
	this.ui.requestRender();
}

/**
 * Set extension status text in the footer.
 */
export function setExtensionStatus(this: InteractiveMode, key: string, text: string | undefined): void {
	this.footerDataProvider.setExtensionStatus(key, text);
	this.invalidateActiveFooter();
	this.ui.requestRender();
}

export function setEditorWorkingStatusIndicator(this: InteractiveMode, indicator: StatusIndicator | undefined): boolean {
	this.defaultEditor.setWorkingStatusIndicator(undefined);
	if (!isEmbeddedStatus(this.editor)) return false;
	this.editor.setWorkingStatusIndicator(indicator);
	return true;
}

export function showStatusIndicator(this: InteractiveMode, indicator: StatusIndicator): void {
	this.activeStatusIndicator?.dispose();
	this.activeStatusIndicator = indicator;
	this.activeWorkingIndicatorEmbedded = false;
	this.statusContainer.clear();
	this.setEditorWorkingStatusIndicator(undefined);
	if (this.setEditorWorkingStatusIndicator(indicator)) {
		this.activeWorkingIndicatorEmbedded = true;
		return;
	}
	this.statusContainer.addChild(indicator);
}

export function clearStatusIndicator(this: InteractiveMode, kind?: StatusIndicator["kind"]): void {
	if (kind && this.activeStatusIndicator?.kind !== kind) {
		return;
	}
	const clearedIndicator = this.activeStatusIndicator;
	const clearedIndicatorWasEmbedded = this.activeWorkingIndicatorEmbedded;
	clearedIndicator?.dispose();
	this.activeStatusIndicator = undefined;
	this.activeWorkingIndicatorEmbedded = false;
	this.statusContainer.clear();
	this.setEditorWorkingStatusIndicator(undefined);
	if (
		clearedIndicator &&
		!clearedIndicatorWasEmbedded &&
		this.options.tuiMode === "regular" &&
		this.ui.getClearOnShrink()
	) {
		this.statusContainer.addChild(this.idleStatus);
	}
}

export function showWorkingStatusIndicator(this: InteractiveMode): void {
	const colorFn = isEmbeddedStatus(this.editor)
		? (text: string) =>
				(this.editor.borderColor ?? theme.getThinkingBorderColor(this.session.thinkingLevel || "off"))(text)
		: undefined;
	this.showStatusIndicator(
		new WorkingStatusIndicator(
			this.ui,
			this.workingMessage ?? this.defaultWorkingMessage,
			this.workingIndicatorOptions,
			colorFn,
		),
	);
}

export function setWorkingVisible(this: InteractiveMode, visible: boolean): void {
	this.workingVisible = visible;
	if (!visible) {
		this.clearStatusIndicator("working");
		this.ui.requestRender();
		return;
	}
	if (this.session.isStreaming && this.activeStatusIndicator?.kind !== "working") {
		this.showWorkingStatusIndicator();
	}
	this.ui.requestRender();
}

export function setWorkingIndicator(this: InteractiveMode, options?: WorkingIndicatorOptions): void {
	this.workingIndicatorOptions = options;
	if (this.activeStatusIndicator?.kind === "working") {
		this.activeStatusIndicator.setIndicator(options);
	}
	this.ui.requestRender();
}

export function setHiddenThinkingLabel(this: InteractiveMode, label?: string): void {
	this.hiddenThinkingLabel = label ?? this.defaultHiddenThinkingLabel;
	for (const child of this.chatContainer.children) {
		if (child instanceof AssistantMessageComponent) {
			child.setHiddenThinkingLabel(this.hiddenThinkingLabel);
		}
	}
	if (this.streamingComponent) {
		this.streamingComponent.setHiddenThinkingLabel(this.hiddenThinkingLabel);
	}
	this.ui.requestRender();
}

/**
 * Set an extension widget (string array or custom component).
 */
export function setExtensionWidget(this: InteractiveMode, 
	key: string,
	content: string[] | ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined,
	options?: ExtensionWidgetOptions,
): void {
	const placement = options?.placement ?? "aboveEditor";
	const removeExisting = (map: Map<string, Component & { dispose?(): void }>) => {
		const existing = map.get(key);
		if (existing?.dispose) existing.dispose();
		map.delete(key);
	};

	removeExisting(this.extensionWidgetsAbove);
	removeExisting(this.extensionWidgetsBelow);

	if (content === undefined) {
		this.renderWidgets();
		return;
	}

	let component: Component & { dispose?(): void };

	if (Array.isArray(content)) {
		// Wrap string array in a Container with Text components
		const container = new Container();
		for (const line of content.slice(0, MAX_WIDGET_LINES)) {
			container.addChild(new Text(line, 1, 0));
		}
		if (content.length > MAX_WIDGET_LINES) {
			container.addChild(new ThemedText(() => theme.fg("muted", "... (widget truncated)"), 1, 0));
		}
		component = container;
	} else {
		// Factory function - create component
		component = content(this.ui, theme);
	}

	const targetMap = placement === "belowEditor" ? this.extensionWidgetsBelow : this.extensionWidgetsAbove;
	targetMap.set(key, component);
	this.renderWidgets();
}

export function clearExtensionWidgets(this: InteractiveMode): void {
	for (const widget of this.extensionWidgetsAbove.values()) {
		widget.dispose?.();
	}
	for (const widget of this.extensionWidgetsBelow.values()) {
		widget.dispose?.();
	}
	this.extensionWidgetsAbove.clear();
	this.extensionWidgetsBelow.clear();
	this.renderWidgets();
}

export function resetExtensionUI(this: InteractiveMode): void {
	if (this.extensionDialogs.length > 0) {
		for (const dialog of this.extensionDialogs) {
			dialog.dispose?.();
			dialog.component.dispose?.();
		}
		this.extensionDialogs = [];
		this.showTopExtensionDialog();
	}
	this.ui.hideOverlay();
	this.clearExtensionTerminalInputListeners();
	this.setExtensionFooter(undefined);
	this.setExtensionHeader(undefined);
	this.clearExtensionWidgets();
	this.footerDataProvider.clearExtensionStatuses();
	this.invalidateActiveFooter();
	this.autocompleteProviderWrappers = [];
	this.setCustomEditorComponent(undefined);
	this.setupAutocompleteProvider();
	this.defaultEditor.onExtensionShortcut = undefined;
	this.updateTerminalTitle();
	this.workingMessage = undefined;
	this.workingVisible = true;
	this.setWorkingIndicator();
	if (this.activeStatusIndicator?.kind === "working") {
		this.activeStatusIndicator.setMessage(
			`${this.defaultWorkingMessage} (${keyText("app.interrupt")} to interrupt)`,
		);
	}
	this.setHiddenThinkingLabel();
}

// Maximum total widget lines to prevent viewport overflow
export const MAX_WIDGET_LINES = 10;

/**
 * Render all extension widgets to the widget container.
 */
export function renderWidgets(this: InteractiveMode): void {
	if (!this.widgetContainerAbove || !this.widgetContainerBelow) return;
	this.renderWidgetContainer(this.widgetContainerAbove, this.extensionWidgetsAbove, true, true);
	this.renderWidgetContainer(this.widgetContainerBelow, this.extensionWidgetsBelow, false, false);
	this.ui.requestRender();
}

export function renderWidgetContainer(this: InteractiveMode, 
	container: Container,
	widgets: Map<string, Component & { dispose?(): void }>,
	spacerWhenEmpty: boolean,
	leadingSpacer: boolean,
): void {
	container.clear();

	if (widgets.size === 0) {
		if (spacerWhenEmpty) {
			container.addChild(new Spacer(1));
		}
		return;
	}

	if (leadingSpacer) {
		container.addChild(new Spacer(1));
	}
	for (const component of widgets.values()) {
		container.addChild(component);
	}
}

/**
 * Set a custom footer component, or restore the built-in footer.
 */
export function setExtensionFooter(this: InteractiveMode, 
	factory:
		| ((tui: TUI, thm: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose?(): void })
		| undefined,
): void {
	// Dispose existing custom footer
	if (this.customFooter?.dispose) {
		this.customFooter.dispose();
	}

	this.footerContainer.clear();
	if (factory) {
		// Create and add custom footer, passing the data provider
		this.customFooter = factory(this.ui, theme, this.footerDataProvider);
		this.footerContainer.addChild(this.customFooter);
	} else {
		// Restore built-in footer
		this.customFooter = undefined;
		this.footerContainer.addChild(this.footer);
	}

	this.ui.requestRender();
}

/**
 * Set a custom header component, or restore the built-in header.
 */
export function setExtensionHeader(this: InteractiveMode, factory: ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined): void {
	// Header may not be initialized yet if called during early initialization
	if (!this.builtInHeader) {
		return;
	}

	// Dispose existing custom header
	if (this.customHeader?.dispose) {
		this.customHeader.dispose();
	}

	// Find the index of the current header in the header container
	const currentHeader = this.customHeader || this.builtInHeader;
	const index = this.headerContainer.children.indexOf(currentHeader);

	if (factory) {
		// Create and add custom header
		this.customHeader = factory(this.ui, theme);
		if (isExpandable(this.customHeader)) {
			this.customHeader.setExpanded(this.toolOutputExpanded);
		}
		if (index !== -1) {
			this.headerContainer.replaceChild(index, this.customHeader);
		} else {
			// If not found (e.g. builtInHeader was never added), add at the top
			this.headerContainer.insertChild(0, this.customHeader);
		}
	} else {
		// Restore built-in header
		this.customHeader = undefined;
		if (isExpandable(this.builtInHeader)) {
			this.builtInHeader.setExpanded(this.toolOutputExpanded);
		}
		if (index !== -1) {
			this.headerContainer.replaceChild(index, this.builtInHeader);
		}
	}

	this.ui.requestRender();
}

export function addExtensionTerminalInputListener(this: InteractiveMode, 
	handler: (data: string) => { consume?: boolean; data?: string } | undefined,
): () => void {
	const subscription = { handler, unsubscribe: this.ui.addInputListener(handler) };
	this.extensionTerminalInputSubscriptions.add(subscription);
	return () => {
		subscription.unsubscribe();
		this.extensionTerminalInputSubscriptions.delete(subscription);
	};
}

export function rebindExtensionTerminalInputListeners(this: InteractiveMode): void {
	for (const subscription of this.extensionTerminalInputSubscriptions) {
		subscription.unsubscribe();
		subscription.unsubscribe = this.ui.addInputListener(subscription.handler);
	}
}

export function clearExtensionTerminalInputListeners(this: InteractiveMode): void {
	for (const subscription of this.extensionTerminalInputSubscriptions) subscription.unsubscribe();
	this.extensionTerminalInputSubscriptions.clear();
}

/**
 * Create the ExtensionUIContext for extensions.
 */
export function createProjectTrustContext(this: InteractiveMode, cwd: string): ProjectTrustContext {
	const ui = this.createExtensionUIContext();
	return {
		cwd,
		mode: "tui",
		hasUI: true,
		ui: {
			select: ui.select,
			confirm: ui.confirm,
			input: ui.input,
			notify: ui.notify,
		},
	};
}

export function createExtensionUIContext(this: InteractiveMode): ExtensionUIContext {
	return {
		select: (title, options, opts) => this.showExtensionSelector(title, options, opts),
		confirm: (title, message, opts) => this.showExtensionConfirm(title, message, opts),
		input: (title, placeholder, opts) => this.showExtensionInput(title, placeholder, opts),
		notify: (message, type) => this.showExtensionNotify(message, type),
		onTerminalInput: (handler) => this.addExtensionTerminalInputListener(handler),
		setStatus: (key, text) => this.setExtensionStatus(key, text),
		setWorkingMessage: (message) => {
			this.workingMessage = message;
			if (this.activeStatusIndicator?.kind === "working") {
				this.activeStatusIndicator.setMessage(message ?? this.defaultWorkingMessage);
			}
		},
		setWorkingVisible: (visible) => this.setWorkingVisible(visible),
		setWorkingIndicator: (options) => this.setWorkingIndicator(options),
		setHiddenThinkingLabel: (label) => this.setHiddenThinkingLabel(label),
		setWidget: (key, content, options) => this.setExtensionWidget(key, content, options),
		setFooter: (factory) => this.setExtensionFooter(factory),
		setHeader: (factory) => this.setExtensionHeader(factory),
		setTitle: (title) => this.ui.terminal.setTitle(title),
		custom: (factory, options) => this.showExtensionCustom(factory, options),
		pasteToEditor: (text) => this.editor.handleInput(`\x1b[200~${text}\x1b[201~`),
		setEditorText: (text) => this.editor.setText(text),
		getEditorText: () => this.editor.getExpandedText?.() ?? this.editor.getText(),
		editor: (title, prefill) => this.showExtensionEditor(title, prefill),
		addAutocompleteProvider: (factory) => {
			this.autocompleteProviderWrappers.push(factory);
			this.setupAutocompleteProvider();
		},
		setEditorComponent: (factory) => this.setCustomEditorComponent(factory),
		getEditorComponent: () => this.editorComponentFactory,
		get theme() {
			return theme;
		},
		getAllThemes: () => getAvailableThemesWithPaths(),
		getTheme: (name) => getThemeByName(name),
		setTheme: (themeOrName) => {
			if (themeOrName instanceof Theme) {
				return this.themeController.setThemeInstance(themeOrName);
			}
			const result = this.themeController.setThemeName(themeOrName);
			if (result.success) {
				if (this.settingsManager.getTheme() !== themeOrName) {
					this.settingsManager.setTheme(themeOrName);
				}
			}
			return result;
		},
		getToolsExpanded: () => this.toolOutputExpanded,
		setToolsExpanded: (expanded) => this.setToolsExpanded(expanded),
	};
}

/**
 * Move keyboard focus for an editor-slot dialog and keep the stack entry in sync.
 * showTop restores from entry.focus; a live-only ui.setFocus leaves a stale target after overlay pop
 * (e.g. rename focuses the shell, then an extension dialog stacks and closes).
 */
export function setEditorSlotDialogFocus(this: InteractiveMode, dialog: ExtensionDialogComponent, focus: Component): void {
	const entry = this.extensionDialogs.find((d) => d.component === dialog);
	if (entry) entry.focus = focus;
	this.ui.setFocus(focus);
}

/**
 * Show an extension dialog in the editor slot.
 * Dialogs form a stack: a new dialog hides the visible one, and closing the visible dialog shows
 * the previous one again. Every dialog stays answerable, so no dialog promise is left pending,
 * and dialogs opened from inside another dialog (for example a confirm from a custom component) work.
 */
export function pushExtensionDialog(this: InteractiveMode, 
	component: ExtensionDialogComponent,
	blocked?: BlockedStatus,
	focus?: Component,
	dispose?: () => void,
): void {
	// Built-in selectors and extension dialogs share one editor-slot stack (no parallel path).
	this.extensionDialogs.push({ component, blocked, focus, dispose });
	this.showTopExtensionDialog();
}

/** Remove an editor-slot dialog. If it was visible, show the previous dialog or the editor. */
export function removeExtensionDialog(this: InteractiveMode, component: ExtensionDialogComponent): void {
	const index = this.extensionDialogs.findIndex((dialog) => dialog.component === component);
	if (index === -1) return;
	const [removed] = this.extensionDialogs.splice(index, 1);
	removed?.dispose?.();
	if (index === this.extensionDialogs.length) this.showTopExtensionDialog();
}

export function showTopExtensionDialog(this: InteractiveMode): void {
	const top = this.extensionDialogs.at(-1);
	const component = top?.component ?? this.editor;
	// Prefer an explicit focus target that can receive keys; never leave the editor focused
	// while a dialog is mounted in the slot (that reads as "no cursor move / select").
	const requested = top?.focus ?? component;
	const focus = requested.handleInput ? requested : component.handleInput ? component : requested;
	this.editorContainer.clear();
	this.editorContainer.addChild(component);
	this.ui.setFocus(focus);
	this.programStatus.setBlocked("extension-dialog", top?.blocked);
	this.ui.requestRender();
}

/**
 * Show a selector for extensions.
 */
export function showExtensionSelector(this: InteractiveMode, 
	title: string,
	options: string[],
	opts?: ExtensionUIDialogOptions,
	blocked: BlockedStatus = { kind: "question", message: title },
): Promise<string | undefined> {
	return new Promise((resolve) => {
		if (opts?.signal?.aborted) {
			resolve(undefined);
			return;
		}

		const finish = (option: string | undefined) => {
			opts?.signal?.removeEventListener("abort", onAbort);
			selector.dispose();
			this.removeExtensionDialog(selector);
			resolve(option);
		};
		const onAbort = () => finish(undefined);
		opts?.signal?.addEventListener("abort", onAbort, { once: true });

		const selector = new ExtensionSelectorComponent(
			title,
			options,
			(option) => finish(option),
			() => finish(undefined),
			{ tui: this.ui, timeout: opts?.timeout, onToggleToolsExpanded: () => this.toggleToolOutputExpansion() },
		);
		// Explicit focus = the component that owns handleInput (ExtensionSelector is the list).
		this.pushExtensionDialog(selector, blocked, selector);
	});
}

/**
 * Show a confirmation dialog for extensions.
 */
export async function showExtensionConfirm(this: InteractiveMode, 
	title: string,
	message: string,
	opts?: ExtensionUIDialogOptions,
): Promise<boolean> {
	const result = await this.showExtensionSelector(`${title}\n${message}`, ["Yes", "No"], opts, {
		kind: "permission",
		message: title,
	});
	return result === "Yes";
}

export async function promptForMissingSessionCwd(this: InteractiveMode, error: MissingSessionCwdError): Promise<string | undefined> {
	const confirmed = await this.showExtensionConfirm(
		"Session cwd not found",
		formatMissingSessionCwdPrompt(error.issue),
	);
	return confirmed ? error.issue.fallbackCwd : undefined;
}

/**
 * Show a text input for extensions.
 */
export function showExtensionInput(this: InteractiveMode, 
	title: string,
	placeholder?: string,
	opts?: ExtensionUIDialogOptions,
): Promise<string | undefined> {
	return new Promise((resolve) => {
		if (opts?.signal?.aborted) {
			resolve(undefined);
			return;
		}

		const finish = (value: string | undefined) => {
			opts?.signal?.removeEventListener("abort", onAbort);
			input.dispose();
			this.removeExtensionDialog(input);
			resolve(value);
		};
		const onAbort = () => finish(undefined);
		opts?.signal?.addEventListener("abort", onAbort, { once: true });

		const input = new ExtensionInputComponent(
			title,
			placeholder,
			(value) => finish(value),
			() => finish(undefined),
			{ tui: this.ui, timeout: opts?.timeout },
		);
		this.pushExtensionDialog(input, { kind: "question", message: title });
	});
}

/**
 * Show a multi-line editor for extensions (with Ctrl+G support).
 */
export function showExtensionEditor(this: InteractiveMode, title: string, prefill?: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		const finish = (value: string | undefined) => {
			this.removeExtensionDialog(editor);
			resolve(value);
		};
		const editor = new ExtensionEditorComponent(
			this.ui,
			this.keybindings,
			title,
			prefill,
			(value) => finish(value),
			() => finish(undefined),
			undefined,
			this.settingsManager.getExternalEditorCommand(),
		);
		this.pushExtensionDialog(editor, { kind: "question", message: title });
	});
}

/**
 * Set a custom editor component from an extension.
 * Pass undefined to restore the default editor.
 */
export function setCustomEditorComponent(this: InteractiveMode, factory: EditorFactory | undefined): void {
	this.editorComponentFactory = factory;

	// Save text from current editor before switching
	const currentText = this.editor.getText();

	this.clearEditorSlotDialogs();
	this.editorContainer.clear();

	if (factory) {
		// Create the custom editor with tui, theme, and keybindings
		const newEditor = factory(this.ui, getEditorTheme(), this.keybindings);

		// Wire up callbacks from the default editor
		newEditor.onSubmit = this.defaultEditor.onSubmit;
		newEditor.onChange = this.defaultEditor.onChange;

		// Copy text from previous editor
		newEditor.setText(currentText);

		// Copy appearance settings if supported
		if (newEditor.borderColor !== undefined) {
			newEditor.borderColor = this.defaultEditor.borderColor;
		}
		if (newEditor.setPaddingX !== undefined) {
			newEditor.setPaddingX(this.defaultEditor.getPaddingX());
		}
		if (newEditor.setAutocompleteMaxVisible !== undefined) {
			newEditor.setAutocompleteMaxVisible(this.defaultEditor.getAutocompleteMaxVisible());
		}

		// Set autocomplete if supported
		if (newEditor.setAutocompleteProvider && this.autocompleteProvider) {
			newEditor.setAutocompleteProvider(this.autocompleteProvider);
		}

		// If extending CustomEditor, copy app-level handlers
		// Use duck typing since instanceof fails across jiti module boundaries
		const customEditor = newEditor as unknown as Record<string, unknown>;
		if ("actionHandlers" in customEditor && customEditor.actionHandlers instanceof Map) {
			if (!customEditor.onEscape) {
				customEditor.onEscape = () => this.defaultEditor.onEscape?.();
			}
			if (!customEditor.onCtrlD) {
				customEditor.onCtrlD = () => this.defaultEditor.onCtrlD?.();
			}
			if (!customEditor.onPasteImage) {
				customEditor.onPasteImage = () => this.defaultEditor.onPasteImage?.();
			}
			if (!customEditor.onExtensionShortcut) {
				customEditor.onExtensionShortcut = (data: string) => this.defaultEditor.onExtensionShortcut?.(data);
			}
			// Copy action handlers (clear, suspend, model switching, etc.)
			for (const [action, handler] of this.defaultEditor.actionHandlers) {
				(customEditor.actionHandlers as Map<string, () => void>).set(action, handler);
			}
		}

		this.editor = newEditor;
	} else {
		// Restore default editor with text from custom editor
		this.defaultEditor.setText(currentText);
		this.editor = this.defaultEditor;
	}

	this.editorContainer.addChild(this.editor as Component);
	if (this.activeStatusIndicator) {
		this.statusContainer.clear();
		this.activeWorkingIndicatorEmbedded = this.setEditorWorkingStatusIndicator(this.activeStatusIndicator);
		if (!this.activeWorkingIndicatorEmbedded) {
			this.statusContainer.addChild(this.activeStatusIndicator);
		}
	}
	this.ui.setFocus(this.editor as Component);
	this.ui.requestRender();
}

/**
 * Show a notification for extensions.
 */
export function showExtensionNotify(this: InteractiveMode, message: string, type?: "info" | "warning" | "error"): void {
	if (type === "error") {
		this.showError(message);
	} else if (type === "warning") {
		this.showWarning(message);
	} else {
		this.showStatus(message);
	}
}

/** Show a custom component with keyboard focus. Overlay mode renders on top of existing content. */
export async function showExtensionCustom<T>(this: InteractiveMode, 
	factory: (
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		done: (result: T) => void,
	) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
	options?: {
		overlay?: boolean;
		overlayOptions?: OverlayOptions | (() => OverlayOptions);
		onHandle?: (handle: OverlayHandle) => void;
	},
): Promise<T> {
	const savedText = this.editor.getText();
	const isOverlay = options?.overlay ?? false;

	return new Promise((resolve, reject) => {
		let component: ExtensionDialogComponent | undefined;
		let overlayHandle: OverlayHandle | undefined;
		let closed = false;

		const restoreEditor = () => {
			if (component) this.removeExtensionDialog(component);
			this.editor.setText(savedText);
			this.ui.requestRender();
		};

		const close = (result: T) => {
			if (closed) return;
			closed = true;
			// Remove this overlay, not the topmost one: another overlay may have opened above it.
			if (isOverlay) overlayHandle?.hide();
			else restoreEditor();
			// Note: both branches above already call requestRender
			resolve(result);
			try {
				component?.dispose?.();
			} catch {
				/* ignore dispose errors */
			}
		};

		Promise.resolve(factory(this.ui, theme, this.keybindings, close))
			.then((c) => {
				if (closed) return;
				// Plain {render,invalidate,handleInput} shells (legacy extension pattern) do not
				// adopt their inner SelectList/Container into the host parent map. Retained cache
				// then freezes them after keys unless every paint skips cache. Tree-shaped returns
				// (Container with children, same as ThemeSelector) stay on the normal dirty path.
				const treeShaped =
					typeof (c as Container).addChild === "function" && Array.isArray((c as Container).children);
				if (!treeShaped) {
					markAlwaysDirty(c);
				}
				component = c;
				if (isOverlay) {
					// Resolve overlay options - can be static or dynamic function
					const resolveOptions = (): OverlayOptions | undefined => {
						if (options?.overlayOptions) {
							const opts =
								typeof options.overlayOptions === "function"
									? options.overlayOptions()
									: options.overlayOptions;
							return opts;
						}
						// Fallback: use component's width property if available
						const w = (c as { width?: number }).width;
						return w ? { width: w } : undefined;
					};
					overlayHandle = this.ui.showOverlay(c, resolveOptions());
					// Expose handle to caller for visibility control
					options?.onHandle?.(overlayHandle);
				} else {
					this.pushExtensionDialog(c);
				}
			})
			.catch((err) => {
				if (closed) return;
				if (!isOverlay) restoreEditor();
				reject(err);
			});
	});
}

/**
 * Show an extension error in the UI.
 */
export function showExtensionError(this: InteractiveMode, extensionPath: string, error: string, stack?: string): void {
	const errorMsg = `Extension "${extensionPath}" error: ${error}`;
	const errorText = new ThemedText(() => theme.fg("error", errorMsg), 1, 0);
	this.chatContainer.addChild(errorText);
	if (stack) {
		// Show stack trace in dim color, indented
		const stackLines = stack.split("\n").slice(1); // Skip first line (duplicates error message)
		if (stackLines.length > 0) {
			const renderStack = () => stackLines.map((line) => theme.fg("dim", `  ${line.trim()}`)).join("\n");
			this.chatContainer.addChild(new ThemedText(renderStack, 1, 0));
		}
	}
	this.ui.requestRender();
}
