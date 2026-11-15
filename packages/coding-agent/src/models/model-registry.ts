import type {
	Api,
	AssistantImages,
	AssistantMessage,
	AssistantMessageEventStream,
	AuthOperationOptions,
	AuthResult,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierResult,
	Context,
	ImageApi,
	ImageModel,
	ImagesContext,
	Model,
	ModelsApiStreamOptions,
	ModelsClassifierOptions,
	ModelsImagesOptions,
	ModelsRefreshOptions,
	ModelsRefreshResult,
	ModelsSimpleStreamOptions,
	ModelType,
	ModelTypeMap,
	Provider,
	ProviderHeaders,
} from "pi-ai";
import type { ModelRuntime } from "./model-runtime.ts";
import type { AuthStatus, ProviderConfigInput } from "./provider-composer.ts";
import type { VirtualModelDefinition } from "./virtual-models.ts";

export type { ProviderConfigInput } from "./provider-composer.ts";
export type ResolvedRequestAuth =
	| {
			ok: true;
			apiKey?: string;
			headers?: ProviderHeaders;
			baseUrl?: string;
			env?: Record<string, string>;
	  }
	| { ok: false; error: string };
export { clearApiKeyCache } from "./provider-composer.ts";

/**
 * Synchronous compatibility facade exposed to extensions.
 * Coding-agent internals use ModelRuntime directly.
 *
 * The constructor signature (`constructor(runtime: ModelRuntime)`) and the set of public methods
 * are ABI: extensions receive this instance as `ctx.modelRegistry` and installed extensions may
 * call any of its methods. Methods with pure pass-through semantics are `declare` fields (no
 * runtime code); the constructor installs a Proxy that forwards them to the runtime, so the class
 * body only carries the methods with real semantics.
 */
export class ModelRegistry {
	private readonly runtime: ModelRuntime;

	constructor(runtime: ModelRuntime) {
		this.runtime = runtime;
		return new Proxy(this, {
			get(target, property, receiver) {
				const own = Reflect.get(target, property, receiver) as unknown;
				if (own !== undefined || typeof property !== "string") return own;
				const forwarded = Reflect.get(target.runtime, property) as unknown;
				return typeof forwarded === "function" ? (forwarded as (...args: unknown[]) => unknown).bind(target.runtime) : forwarded;
			},
		});
	}

	// --- Pass-through methods (forwarded to the runtime by the Proxy) ---
	declare refresh: (options?: ModelsRefreshOptions) => Promise<ModelsRefreshResult>;
	declare getError: () => string | undefined;
	declare getProviderAuthStatus: (provider: string) => AuthStatus;
	declare getProvider: (provider: string) => Provider | undefined;
	declare stream: <TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	) => AssistantMessageEventStream;
	declare streamSimple: (model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions) => AssistantMessageEventStream;
	declare complete: <TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	) => Promise<AssistantMessage>;
	declare getModelsOfType: <TType extends ModelType>(type: TType, provider?: string) => readonly ModelTypeMap[TType][];
	declare getAvailableOfType: <TType extends ModelType>(
		type: TType,
		provider?: string,
		options?: AuthOperationOptions,
	) => Promise<readonly ModelTypeMap[TType][]>;
	declare getModelOfType: <TType extends ModelType>(type: TType, provider: string, modelId: string) => ModelTypeMap[TType] | undefined;
	declare classify: (
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ModelsClassifierOptions,
	) => Promise<ClassifierResult>;
	declare generateImages: (model: ImageModel<ImageApi>, context: ImagesContext, options?: ModelsImagesOptions) => Promise<AssistantImages>;
	declare unregisterProvider: (providerName: string) => void;
	declare unregisterVirtualModel: (providerName: string, id: string) => void;
	declare getRegisteredProviderConfig: (providerName: string) => ProviderConfigInput | undefined;
	declare getRegisteredNativeProvider: (providerName: string) => Provider | undefined;
	declare getRegisteredProviderIds: () => readonly string[];

	// --- Methods with real semantics ---

	getAll(): Model<Api>[] {
		return [...this.runtime.getModels()];
	}

	getAvailable(): Model<Api>[] {
		return [...this.runtime.getAvailableSnapshot()];
	}

	find(provider: string, modelId: string): Model<Api> | undefined {
		return this.runtime.getModel(provider, modelId);
	}

	/** Find a model of a non-chat type, e.g. `findOfType("classifier", "typesafe", "jev-latest")`. */
	findOfType<TType extends ModelType>(type: TType, provider: string, modelId: string): ModelTypeMap[TType] | undefined {
		return this.runtime.getModelOfType(type, provider, modelId);
	}

	hasConfiguredAuth(model: Model<Api>): boolean {
		return this.runtime.hasConfiguredAuth(model.provider);
	}

	async getApiKeyAndHeaders(model: Model<Api>): Promise<ResolvedRequestAuth> {
		try {
			const resolution = await this.runtime.getAuth(model);
			if (!resolution) {
				const compatibility = this.runtime.getCompatibilityRequestConfig(model);
				if (compatibility.authHeader) {
					return { ok: false, error: `No API key found for "${model.provider}"` };
				}
				return { ok: true, headers: compatibility.headers };
			}
			return {
				ok: true,
				apiKey: resolution.auth.apiKey,
				headers: resolution.auth.headers,
				...(resolution.auth.baseUrl ? { baseUrl: resolution.auth.baseUrl } : {}),
				env: resolution.env,
			};
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			const message =
				cause instanceof Error ? cause.message : error instanceof Error ? error.message : String(error);
			return {
				ok: false,
				error:
					message === "authHeader requires a resolved API key"
						? `No API key found for "${model.provider}"`
						: message,
			};
		}
	}

	getProviderDisplayName(provider: string): string {
		return this.runtime.getProvider(provider)?.name ?? provider;
	}

	getProviderAuth(provider: string): Promise<AuthResult | undefined> {
		return this.runtime.getAuth(provider);
	}

	async getApiKeyForProvider(provider: string): Promise<string | undefined> {
		try {
			return (await this.runtime.getAuth(provider))?.auth.apiKey;
		} catch {
			return undefined;
		}
	}

	isUsingOAuth(model: Model<Api>): boolean {
		return this.runtime.isUsingOAuth(model.provider);
	}

	registerProvider(provider: Provider): void;
	registerProvider(providerName: string, config: ProviderConfigInput): void;
	registerProvider(providerOrName: Provider | string, config?: ProviderConfigInput): void {
		if (typeof providerOrName === "string") {
			if (!config) throw new Error("Provider config is required when registering by name");
			this.runtime.registerProvider(providerOrName, config);
			return;
		}
		this.runtime.registerNativeProvider(providerOrName);
	}

	registerVirtualModel(definition: VirtualModelDefinition): void {
		this.runtime.registerVirtualModel(definition);
	}
}
