/** Immutable, credential-blind models.json snapshot. */

import { readFile } from "node:fs/promises";
import { ProviderCompatSchema } from "pi-ai/providers/compat-schema";
import {
	type ModelCost,
	ModelCostSchema,
	ModelInputLimitsSchema,
	type ModelInputModality,
	ModelInputModalitySchema,
	ModelPromptCacheSchema,
	ThinkingLevelMapSchema,
} from "pi-ai/providers/model-schema";
import { openObject, stringRecord } from "pi-ai/providers/schema-builders";
import {
	arr,
	bool,
	compile,
	num,
	opt,
	type Schema,
	type Static,
	str,
	unknown,
	type ValidationError,
	type Validator,
} from "pi-schema";
import { normalizePath } from "../../utils/storage/paths.ts";
import { stripBom } from "../../utils/render/text.ts";

// Use pi-ai's open objects and string records directly. Wrapping the shared compat schema
// in TypeBox optional fields would deep-clone it for each provider, model and override.
const SamplingParamsSchema = stringRecord(unknown());
const SamplingParamsByThinkingLevelSchema = openObject(
	{
		off: opt(SamplingParamsSchema),
		minimal: opt(SamplingParamsSchema),
		low: opt(SamplingParamsSchema),
		medium: opt(SamplingParamsSchema),
		high: opt(SamplingParamsSchema),
		xhigh: opt(SamplingParamsSchema),
		max: opt(SamplingParamsSchema),
	},
	{ description: "samplingParams per thinking level, merged over samplingParams." },
);

const SamplingParamsFieldSchema = stringRecord(unknown(), {
	description: "Fields merged into every request body. Applies only to OpenAI-compatible APIs.",
});
const HeadersSchema = stringRecord(str(), { description: "Request headers. Values resolve like apiKey." });
const requestFields = { headers: opt(HeadersSchema), compat: opt(ProviderCompatSchema) };
const modelRequestFields = {
	samplingParams: opt(SamplingParamsFieldSchema),
	samplingParamsByThinkingLevel: opt(SamplingParamsByThinkingLevelSchema),
	...requestFields,
};

// Overrides can change just one rate, but tiers still require every rate.
const { required: _required, ...partialCost } = ModelCostSchema;
const PartialModelCostSchema: Schema<Partial<ModelCost>> = partialCost;
const modelName = opt(str({ minLength: 1, description: "Display name, also matched by --model patterns." }));
const reasoning = { description: "Whether the model supports thinking." };
const contextWindow = { exclusiveMinimum: 0, description: "Context window in tokens." };
const maxTokens = { exclusiveMinimum: 0, description: "Maximum output tokens." };

const ModelDefinitionSchema = openObject({
	id: str({ minLength: 1, description: "Model ID sent to the API." }),
	name: modelName,
	api: opt(str({ minLength: 1, description: "Overrides the provider api." })),
	baseUrl: opt(str({ minLength: 1, description: "Overrides the provider baseUrl." })),
	reasoning: opt(bool({ ...reasoning, default: false })),
	thinkingLevelMap: opt(ThinkingLevelMapSchema),
	input: opt(arr<ModelInputModality>(ModelInputModalitySchema, { default: ["text"] })),
	inputLimits: opt(ModelInputLimitsSchema),
	cost: opt(ModelCostSchema),
	promptCache: opt(ModelPromptCacheSchema),
	contextWindow: opt(num({ ...contextWindow, default: 128000 })),
	maxTokens: opt(num({ ...maxTokens, default: 16384 })),
	...modelRequestFields,
});

const ModelOverrideSchema = openObject({
	name: modelName,
	reasoning: opt(bool(reasoning)),
	thinkingLevelMap: opt(ThinkingLevelMapSchema),
	input: opt(arr(ModelInputModalitySchema)),
	inputLimits: opt(ModelInputLimitsSchema),
	cost: opt(PartialModelCostSchema),
	promptCache: opt(ModelPromptCacheSchema),
	contextWindow: opt(num(contextWindow)),
	maxTokens: opt(num(maxTokens)),
	...modelRequestFields,
});

const ProviderConfigSchema = openObject({
	name: opt(str({ minLength: 1, description: "Display name." })),
	baseUrl: opt(str({ minLength: 1, description: "API base URL. Also applies to the provider's built-in models." })),
	apiKey: opt(
		str({ minLength: 1, description: 'Literal key, "$NAME" environment interpolation, or "!command" output.' }),
	),
	api: opt(
		str({
			minLength: 1,
			description:
				'API for the provider\'s models, such as "openai-completions", "openai-responses", "anthropic-messages", or "google-generative-ai".',
		}),
	),
	...requestFields,
	authHeader: opt(
		bool({ default: false, description: "Whether to send the resolved API key as Authorization: Bearer." }),
	),
	models: opt(arr(ModelDefinitionSchema)),
	modelOverrides: opt(stringRecord(ModelOverrideSchema)),
});

export const ModelsConfigSchema = openObject({
	$schema: opt(str()),
	providers: stringRecord(ProviderConfigSchema),
});

let validateModelsConfig: Validator<Static<typeof ModelsConfigSchema>> | undefined;

export type ModelsJsonModel = Static<typeof ModelDefinitionSchema>;
export type ModelsJsonModelOverride = Static<typeof ModelOverrideSchema>;
export type ModelsJsonProvider = Static<typeof ProviderConfigSchema>;

function formatValidationPath(error: ValidationError): string {
	if (error.path === "") return "root";
	return error.path
		.slice(1)
		.split("/")
		.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
		.join(".");
}

function deepFreeze<T>(value: T): T {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
	for (const child of Object.values(value)) deepFreeze(child);
	return Object.freeze(value);
}

/** One immutable load of models.json. */
export class ModelConfig {
	private readonly providers: ReadonlyMap<string, ModelsJsonProvider>;
	private readonly error: string | undefined;

	private constructor(providers: ReadonlyMap<string, ModelsJsonProvider>, error?: string) {
		this.providers = providers;
		this.error = error;
	}

	static async load(modelsJsonPath: string | undefined): Promise<ModelConfig> {
		if (!modelsJsonPath) return new ModelConfig(new Map());
		const path = normalizePath(modelsJsonPath);
		let content: string;
		try {
			content = await readFile(path, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return new ModelConfig(new Map());
			return new ModelConfig(
				new Map(),
				`Failed to load models.json: ${error instanceof Error ? error.message : error}\n\nFile: ${path}`,
			);
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(stripJsonComments(stripBom(content)));
		} catch (error) {
			return new ModelConfig(
				new Map(),
				`Failed to parse models.json: ${error instanceof Error ? error.message : error}\n\nFile: ${path}`,
			);
		}

		validateModelsConfig ??= compile(ModelsConfigSchema);
		if (!validateModelsConfig.check(parsed)) {
			const errors =
				validateModelsConfig
					.errors(parsed)
					.map((error) => `  - ${formatValidationPath(error)}: ${error.message}`)
					.join("\n") || "Unknown schema error";
			return new ModelConfig(new Map(), `Invalid models.json schema:\n${errors}\n\nFile: ${path}`);
		}

		const providers = new Map<string, ModelsJsonProvider>();
		for (const [providerId, provider] of Object.entries(parsed.providers)) {
			providers.set(providerId, deepFreeze(structuredClone(provider)));
		}
		return new ModelConfig(providers);
	}

	getProvider(providerId: string): ModelsJsonProvider | undefined {
		return this.providers.get(providerId);
	}

	getProviderIds(): readonly string[] {
		return [...this.providers.keys()];
	}

	getError(): string | undefined {
		return this.error;
	}
}

/** Strip `//` line comments and trailing commas from JSON, leaving string literals untouched. */
function stripJsonComments(input: string): string {
	return input
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail) => tail ?? (m[0] === '"' ? m : ""));
}
