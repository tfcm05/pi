/**
 * Model resolution, scoping, and initial selection
 */

import type { ThinkingLevel } from "pi-agent-core";
import { type Api, type AuthOperationOptions, getModelType, type KnownProvider, type Model } from "pi-ai";
import chalk from "chalk";
import { DEFAULT_THINKING_LEVEL } from "../../shared/settings/defaults.ts";
import { compileGlob } from "../../utils/lazy.ts";
import type { ModelRuntime } from "../routing/model-runtime.ts";
import { isValidThinkingLevel } from "../routing/thinking-level.ts";

/** Default chat model IDs for providers with built-in chat models. */
export const defaultModelPerProvider: Partial<Record<KnownProvider, string>> = {
	anthropic: "claude-opus-4-8",
	openai: "gpt-6.1-sol",
	"qwen-token-plan-cn": "qwen3.7-max",
	"xiaomi-token-plan-cn": "mimo-v2.6-pro",
};

export interface ScopedModel {
	model: Model<Api>;
	/** Thinking level if explicitly specified in pattern (e.g., "model:high"), undefined otherwise */
	thinkingLevel?: ThinkingLevel;
}

/*
 * Model reference resolution. Candidates are collected before a provider is chosen, so catalog order
 * never decides the provider and an ambiguous match is reported instead of falling through to a
 * weaker one.
 */

export interface ModelReferenceRequest {
	/** Bare model id or `provider/id`, optionally followed by `:<thinking>`. */
	text: string;
	/** Only consider models from this provider. */
	provider?: string;
	/**
	 * A trailing `:<suffix>` is only considered when the full text matches no model, since ids such as
	 * OpenRouter's `qwen/qwen3-coder:exacto` contain colons.
	 * - `none`: the suffix stays part of the id
	 * - `strict`: a valid thinking level is parsed; any other suffix stays part of the id
	 * - `lenient`: like `strict`, but an invalid suffix is dropped with a warning
	 */
	thinkingSuffix: "none" | "strict" | "lenient";
	/** Match id and name substrings when no exact match exists. */
	fuzzy: boolean;
}

export type ModelReferenceResult =
	| { status: "resolved"; model: Model<Api>; thinkingLevel?: ThinkingLevel; warning?: string }
	| {
			status: "ambiguous";
			candidates: Model<Api>[];
			usableCount: number;
			thinkingLevel?: ThinkingLevel;
			warning?: string;
	  }
	| {
			status: "not-found";
			/** Set when a provider is explicit or named by a `provider/` prefix, for building a custom model id. */
			target?: ModelReferenceTarget;
	  };

export interface ModelReferenceTarget {
	provider: string;
	providerModels: [Model<Api>, ...Model<Api>[]];
	/** Text after the provider prefix as typed, including any `:<suffix>`. */
	modelText: string;
	/** `modelText` without a valid thinking suffix (unless `thinkingSuffix` is `none`). */
	modelId: string;
	thinkingLevel?: ThinkingLevel;
}

type ResolvedOrAmbiguous = Exclude<ModelReferenceResult, { status: "not-found" }>;

interface ModelPool {
	models: readonly Model<Api>[];
	byId?: Map<string, Model<Api>[]>;
	byProvider?: Map<string, Model<Api>[]>;
}

function splitThinkingSuffix(text: string, mode: ModelReferenceRequest["thinkingSuffix"] = "strict") {
	if (mode === "none") return undefined;
	const colonIndex = text.lastIndexOf(":");
	if (colonIndex === -1) return undefined;
	const suffix = text.substring(colonIndex + 1);
	const thinkingLevel = isValidThinkingLevel(suffix) ? suffix : undefined;
	if (!thinkingLevel && mode === "strict") return undefined;
	return { base: text.substring(0, colonIndex), suffix, thinkingLevel };
}

function splitProviderPrefix(
	text: string,
	{ models, byProvider }: ModelPool,
): { provider: string; modelText: string } | undefined {
	const slashIndex = text.indexOf("/");
	if (slashIndex === -1) return undefined;
	const prefix = text.substring(0, slashIndex).trim().toLowerCase();
	const modelText = text.substring(slashIndex + 1).trim();
	if (!prefix || !modelText) return undefined;
	const provider = byProvider
		? byProvider.get(prefix)?.[0].provider
		: models.find((model) => model.provider.toLowerCase() === prefix)?.provider;
	return provider ? { provider, modelText } : undefined;
}

/**
 * `usable` only breaks ties between providers, so a unique match resolves even without credentials
 * (`--api-key` first-time setup).
 */
export function resolveModelReference(
	request: ModelReferenceRequest,
	models: readonly Model<Api>[],
	usable: (provider: string) => boolean,
): ModelReferenceResult {
	const text = request.text.trim();
	if (!text) return { status: "not-found" };
	const constraint = request.provider?.toLowerCase();
	const pool = { models: constraint ? models.filter((model) => model.provider.toLowerCase() === constraint) : models };
	const result = resolveText(text, request, pool, usable);
	if (result) return result;

	const split = splitProviderPrefix(text, pool);
	const anchor = constraint ? pool.models[0] : pool.models.find((model) => model.provider === split?.provider);
	if (!anchor) return { status: "not-found" };
	const modelText = split?.modelText ?? text;
	const suffix = request.thinkingSuffix === "none" ? undefined : splitThinkingSuffix(modelText);
	return {
		status: "not-found",
		target: {
			provider: anchor.provider,
			providerModels: [anchor, ...pool.models.filter((model) => model.provider === anchor.provider && model !== anchor)],
			modelText,
			modelId: suffix?.base ?? modelText,
			thinkingLevel: suffix?.thinkingLevel,
		},
	};
}

/** Exact `provider/id` or bare id lookup without thinking suffixes or fuzzy matching. */
export function findExactModelReferenceMatch(
	modelReference: string,
	models: readonly Model<Api>[],
): Model<Api> | undefined {
	const text = modelReference.trim();
	const result = text ? selectReference(text, { models }, false, () => true) : undefined;
	return result?.status === "resolved" ? result.model : undefined;
}

function resolveText(
	text: string,
	request: Pick<ModelReferenceRequest, "fuzzy" | "thinkingSuffix">,
	pool: ModelPool,
	usable: (provider: string) => boolean,
): ResolvedOrAmbiguous | undefined {
	const reference = selectReference(text, pool, request.fuzzy, usable);
	if (reference) return reference;

	if (request.fuzzy) {
		const fuzzy = selectFuzzy(fuzzyMatches(text, pool.models), usable);
		if (fuzzy) return fuzzy;
	}

	const split = splitThinkingSuffix(text, request.thinkingSuffix);
	if (!split) return undefined;
	const inner = resolveText(split.base, request, pool, usable);
	if (!inner) return undefined;
	if (split.thinkingLevel) return { ...inner, thinkingLevel: inner.warning ? undefined : split.thinkingLevel };
	return {
		...inner,
		thinkingLevel: undefined,
		warning: `Invalid thinking level "${split.suffix}" in pattern "${text}". Using default instead.`,
	};
}

/**
 * `provider/rest` is only a hint: the whole text may also be a model id on another provider, such as
 * gateway id `zai/glm-5` or commandcode id `xiaomi/mimo-v2.6-pro`. The named provider wins when usable,
 * since that is what the syntax usually means; otherwise a sole usable raw match wins, since the named
 * provider could not serve the request. An unusable named match is still preferred over unusable raw
 * matches, so `--api-key` can set up the named provider.
 */
function selectReference(
	text: string,
	pool: ModelPool,
	fuzzy: boolean,
	usable: (provider: string) => boolean,
): ResolvedOrAmbiguous | undefined {
	const lowerText = text.toLowerCase();
	const raw = pool.byId
		? pool.byId.get(lowerText) ?? []
		: pool.models.filter((model) => model.id.toLowerCase() === lowerText);
	const split = splitProviderPrefix(text, pool);
	let named: Model<Api> | undefined;
	if (split) {
		const id = split.modelText.toLowerCase();
		const candidates = pool.byId ? pool.byId.get(id) : pool.models;
		// The provider's own literal id (OpenRouter's `openrouter/free`) beats its fuzzy matches.
		named =
			candidates?.find((model) => model.provider === split.provider && model.id.toLowerCase() === id) ??
			raw.find((model) => model.provider === split.provider);
		if (!named && fuzzy) {
			const group = pool.byProvider?.get(split.provider.toLowerCase()) ?? pool.models;
			named = bestFuzzyMatch(fuzzyMatches(split.modelText, group, split.provider));
		}
	}

	const first = named ?? raw[0];
	if (!first) return undefined;
	if (raw.every((model) => model.provider === first.provider) || (named && usable(named.provider))) {
		return { status: "resolved", model: first };
	}
	const others = named ? raw.filter((model) => model !== named) : raw;
	const usableOthers = others.filter((model) => usable(model.provider));
	if (usableOthers.length === 1) return { status: "resolved", model: usableOthers[0] };
	if (usableOthers.length === 0 && named) return { status: "resolved", model: named };
	return { status: "ambiguous", candidates: named ? [named, ...others] : others, usableCount: usableOthers.length };
}

function fuzzyMatches(text: string, models: readonly Model<Api>[], provider?: string): Model<Api>[] {
	const lowerText = text.toLowerCase();
	return models.filter(
		(model) =>
			(provider === undefined || model.provider === provider) &&
			(model.id.toLowerCase().includes(lowerText) || model.name?.toLowerCase().includes(lowerText)),
	);
}

function selectFuzzy(matches: Model<Api>[], usable: (provider: string) => boolean): ResolvedOrAmbiguous | undefined {
	if (matches.length === 0) return undefined;
	const multipleProviders = matches.some((model) => model.provider !== matches[0].provider);
	const usableMatches = multipleProviders ? matches.filter((model) => usable(model.provider)) : [];
	const pool = usableMatches.length > 0 ? usableMatches : matches;
	const best = bestFuzzyMatch(pool);
	if (!best) return undefined;
	// The same id on several providers would otherwise be decided by catalog order
	const tied = pool.filter((model) => model.id === best.id);
	if (tied.every((model) => model.provider === best.provider)) return { status: "resolved", model: best };
	return {
		status: "ambiguous",
		candidates: tied,
		usableCount: usableMatches.length > 0 ? tied.length : 0,
	};
}

/** Prefer aliases (`claude-sonnet-4-5`) over dated versions (`claude-sonnet-4-5-20250929`), then the latest. */
function bestFuzzyMatch(matches: readonly Model<Api>[]): Model<Api> | undefined {
	let best: Model<Api> | undefined;
	let bestDated = false;
	for (const model of matches) {
		const dated = /-\d{8}$/.test(model.id);
		if (!best || (dated === bestDated ? model.id.localeCompare(best.id) > 0 : !dated)) {
			best = model;
			bestDated = dated;
		}
	}
	return best;
}

function buildFallbackModel(providerModels: [Model<Api>, ...Model<Api>[]], modelId: string): Model<Api> {
	const defaultId = defaultModelPerProvider[providerModels[0].provider as KnownProvider];
	const baseModel = defaultId
		? (providerModels.find((m) => m.id === defaultId) ?? providerModels[0])
		: providerModels[0];

	return {
		...baseModel,
		id: modelId,
		name: modelId,
	};
}

export interface ModelScopeDiagnostic {
	type: "warning";
	code: "no-match" | "invalid-thinking-level" | "ambiguous";
	message: string;
	pattern: string;
}

export interface ResolveModelScopeResult {
	scopedModels: ScopedModel[];
	diagnostics: ModelScopeDiagnostic[];
}

/**
 * Resolve scope patterns (`--models`, `enabledModels`) to models with optional thinking levels.
 *
 * Every model in `models` is usable, so credentials cannot choose between providers offering the same
 * id. All of them are added, with a warning so the user can pick one with `provider/id`.
 */
export function resolveModelScopeFromModels(
	patterns: string[],
	models: readonly Model<Api>[],
): ResolveModelScopeResult {
	const scopedModels: ScopedModel[] = [];
	const diagnostics: ModelScopeDiagnostic[] = [];
	const pool: ModelPool = { models };
	// Short scopes are cheaper to scan. Never share indexes across catalog refreshes.
	if (patterns.length >= 8) {
		pool.byId = Map.groupBy(models, (model) => model.id.toLowerCase());
		pool.byProvider = Map.groupBy(models, (model) => model.provider.toLowerCase());
	}
	const seen = new Map<string, Set<string>>();
	for (const pattern of patterns) {
		// A literal id such as `model[1m]` wins over interpreting it as a glob.
		const glob = pattern.includes("*") || pattern.includes("?") || pattern.includes("[");
		const thinking = glob ? splitThinkingSuffix(pattern) : undefined;
		const base = thinking?.base ?? pattern;
		const text = base.trim();
		const result = text
			? resolveText(text, { fuzzy: !glob, thinkingSuffix: glob ? "none" : "lenient" }, pool, () => true)
			: undefined;
		if (result?.warning) {
			diagnostics.push({ type: "warning", code: "invalid-thinking-level", message: result.warning, pattern });
		}
		let matches: Model<Api>[] = [];
		if (result?.status === "resolved") matches = [result.model];
		else if (result?.status === "ambiguous") {
			matches = result.candidates;
			const providers = [...new Set(matches.map((m) => m.provider))].sort((a, b) => a.localeCompare(b));
			diagnostics.push({
				type: "warning",
				code: "ambiguous",
				message: `Pattern "${pattern}" matches several providers: ${providers.join(", ")}. Use provider/id to choose one.`,
				pattern,
			});
		} else if (glob && models.length) {
			const matcher = compileGlob(base, { nocase: true });
			matches = models.filter((m) => matcher.match(`${m.provider}/${m.id}`) || matcher.match(m.id));
		}
		if (!matches.length) {
			diagnostics.push({ type: "warning", code: "no-match", message: `No models match pattern "${pattern}"`, pattern });
		}
		for (const model of matches) {
			// First match fixes order and thinking level. Both provider and id can contain slashes.
			const key = `${getModelType(model)}:${model.provider}`;
			let ids = seen.get(key);
			if (!ids) {
				ids = new Set();
				seen.set(key, ids);
			}
			if (ids.has(model.id)) continue;
			ids.add(model.id);
			scopedModels.push({ model, thinkingLevel: thinking?.thinkingLevel ?? result?.thinkingLevel });
		}
	}

	return { scopedModels, diagnostics };
}

export async function resolveModelScopeWithDiagnostics(
	patterns: string[],
	modelRuntime: ModelRuntime,
	options?: AuthOperationOptions,
): Promise<ResolveModelScopeResult> {
	return resolveModelScopeFromModels(patterns, await modelRuntime.getAvailable(undefined, options));
}

export async function resolveModelScope(
	patterns: string[],
	modelRuntime: ModelRuntime,
	options?: AuthOperationOptions,
): Promise<ScopedModel[]> {
	const { scopedModels, diagnostics } = await resolveModelScopeWithDiagnostics(patterns, modelRuntime, options);
	for (const diagnostic of diagnostics) {
		console.warn(chalk.yellow(`Warning: ${diagnostic.message}`));
	}
	return scopedModels;
}

export interface ResolveCliModelResult {
	model: Model<Api> | undefined;
	thinkingLevel?: ThinkingLevel;
	warning: string | undefined;
	/**
	 * Error message suitable for CLI display.
	 * When set, model will be undefined.
	 */
	error: string | undefined;
}

/**
 * Resolve a single model from CLI flags.
 *
 * Supports:
 * - --provider <provider> --model <pattern>
 * - --model <provider>/<pattern>
 * - Fuzzy matching (same rules as model scoping: exact id, then partial id/name)
 *
 * Note: This does not apply the thinking level by itself, but it may *parse* and
 * return a thinking level from "<pattern>:<thinking>" so the caller can apply it.
 */
export function resolveCliModel(options: {
	cliProvider?: string;
	cliModel?: string;
	cliThinking?: ThinkingLevel;
	/** `--api-key` was supplied for the selected provider. */
	inlineApiKey?: boolean;
	modelRuntime: ModelRuntime;
}): ResolveCliModelResult {
	const { cliProvider, cliModel, cliThinking, inlineApiKey, modelRuntime } = options;

	if (!cliModel) {
		return { model: undefined, warning: undefined, error: undefined };
	}

	// Important: use *all* models here, not just models with pre-configured auth.
	// This allows "--api-key" to be used for first-time setup.
	const models = modelRuntime.getModels();
	if (models.length === 0) {
		return {
			model: undefined,
			warning: undefined,
			error: "No models available. Check your installation or add models to models.json.",
		};
	}

	const providerId = cliProvider?.toLowerCase();
	const provider = providerId ? models.find((model) => model.provider.toLowerCase() === providerId)?.provider : undefined;
	if (cliProvider && !provider) {
		return {
			model: undefined,
			warning: undefined,
			error: `Unknown provider "${cliProvider}". Use --list-models to see available providers/models.`,
		};
	}

	const result = resolveModelReference(
		{ text: cliModel, provider, thinkingSuffix: "strict", fuzzy: true },
		models,
		// An inline key goes to whichever provider is selected, so stored credentials must not choose it
		inlineApiKey ? () => false : (providerId) => modelRuntime.hasConfiguredAuth(providerId),
	);
	if (result.status === "resolved") {
		return { model: result.model, thinkingLevel: result.thinkingLevel, warning: result.warning, error: undefined };
	}
	if (result.status === "ambiguous") {
		const matches = result.candidates
			.map((m) => `${m.provider}/${m.id}`)
			.sort((a, b) => a.localeCompare(b))
			.join(", ");
		const authHint = inlineApiKey
			? "--api-key does not choose a provider."
			: result.usableCount === 0
				? "No matching provider is authenticated."
				: "More than one matching provider is authenticated.";
		return {
			model: undefined,
			warning: undefined,
			error: `Model "${cliModel}" is ambiguous across providers: ${matches}. ${authHint} Use --provider or provider/model.`,
		};
	}

	const { target } = result;
	if (!target) {
		return {
			model: undefined,
			warning: undefined,
			error: `Model "${cliModel}" not found. Use --list-models to see available models.`,
		};
	}

	// Use the thinking level suffix only when --thinking is not explicitly provided; otherwise it
	// stays part of the custom model id.
	// e.g. "zai-org/GLM-5.1-FP8:high" → modelId="zai-org/GLM-5.1-FP8", fallbackThinking="high"
	const modelId = cliThinking ? target.modelText : target.modelId;
	const fallbackThinking = cliThinking ? undefined : target.thinkingLevel;
	const fallbackModel = buildFallbackModel(target.providerModels, modelId);
	const requestedThinking = cliThinking ?? fallbackThinking;
	return {
		model: requestedThinking && requestedThinking !== "off" ? { ...fallbackModel, reasoning: true } : fallbackModel,
		thinkingLevel: fallbackThinking,
		warning: `Model "${modelId}" not found for provider "${target.provider}". Using custom model id.`,
		error: undefined,
	};
}

export interface InitialModelResult {
	model: Model<Api> | undefined;
	thinkingLevel: ThinkingLevel;
	fallbackMessage: string | undefined;
}

/**
 * Find the initial model to use based on priority:
 * 1. First model from scoped models (if not continuing/resuming)
 * 2. Saved default from settings
 * 3. First available model with valid API key
 */
export async function findInitialModel(options: {
	scopedModels: ScopedModel[];
	isContinuing: boolean;
	defaultProvider?: string;
	defaultModelId?: string;
	defaultThinkingLevel?: ThinkingLevel;
	modelThinkingLevels?: Record<string, ThinkingLevel>;
	modelRuntime: ModelRuntime;
}): Promise<InitialModelResult> {
	const {
		scopedModels,
		isContinuing,
		defaultProvider,
		defaultModelId,
		defaultThinkingLevel,
		modelThinkingLevels,
		modelRuntime,
	} = options;

	const scoped = !isContinuing ? scopedModels[0] : undefined;
	if (scoped) {
		const { model } = scoped;
		const perModel = modelThinkingLevels?.[`${model.provider}/${model.id}`];
		return {
			model,
			thinkingLevel: scoped.thinkingLevel ?? perModel ?? defaultThinkingLevel ?? DEFAULT_THINKING_LEVEL,
			fallbackMessage: undefined,
		};
	}

	if (defaultProvider && defaultModelId) {
		const model = modelRuntime.getModel(defaultProvider, defaultModelId);
		if (model && modelRuntime.hasConfiguredAuth(model.provider)) {
			const perModel = modelThinkingLevels?.[`${defaultProvider}/${defaultModelId}`];
			return { model, thinkingLevel: perModel || defaultThinkingLevel || DEFAULT_THINKING_LEVEL, fallbackMessage: undefined };
		}
	}

	const available = modelRuntime.getAvailableSnapshot();
	for (const [provider, id] of Object.entries(defaultModelPerProvider)) {
		const model = available.find((m) => m.provider === provider && m.id === id);
		if (model) return { model, thinkingLevel: DEFAULT_THINKING_LEVEL, fallbackMessage: undefined };
	}
	return { model: available[0], thinkingLevel: DEFAULT_THINKING_LEVEL, fallbackMessage: undefined };
}

