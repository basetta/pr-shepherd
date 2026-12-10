import type { AnyModel, Api, Model, MutableModels, Provider, ProviderStreams } from "@earendil-works/pi-ai";
import { createProvider, isModelType } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
	composeProviderAuth,
	getOrInstallModelHeadersState,
	type ModelHeadersState,
	recordModelHeaders,
} from "./auth.ts";
import { inferModelPricing } from "./pricing.ts";
import type { PiModelConfig, PiModelOverrideConfig, PiProviderConfig, RegisterProvidersOptions } from "./types.ts";

const API_FACTORIES: Partial<Record<Api, () => ProviderStreams>> = {
	"anthropic-messages": anthropicMessagesApi,
	"openai-completions": openAICompletionsApi,
	"openai-responses": openAIResponsesApi,
	"google-generative-ai": googleGenerativeAIApi,
	"mistral-conversations": mistralConversationsApi,
};

const NESTED_COMPAT_KEYS = [
	"openRouterRouting",
	"vercelGatewayRouting",
	"chatTemplateKwargs",
	"chatTemplateArgs",
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function mergeCompat(
	baseCompat: Record<string, unknown> | undefined,
	overrideCompat: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!baseCompat && !overrideCompat) return undefined;
	const merged: Record<string, unknown> = {
		...(baseCompat ?? {}),
		...(overrideCompat ?? {}),
	};
	for (const key of NESTED_COMPAT_KEYS) {
		const baseNested = baseCompat?.[key];
		const overrideNested = overrideCompat?.[key];
		if (isPlainRecord(baseNested) && isPlainRecord(overrideNested)) {
			merged[key] = { ...baseNested, ...overrideNested };
		}
	}
	return Object.keys(merged).length > 0 ? merged : undefined;
}

function buildChatModel(
	providerId: string,
	cfg: PiProviderConfig,
	m: PiModelConfig,
	models: MutableModels,
	fallback?: Model<Api>,
	fallbackBaseUrl?: string,
): Model<Api> {
	const apiName = (m.api ?? cfg.api ?? fallback?.api ?? "openai-completions") as Api;
	const modelCompat = mergeCompat(m.compat, m.maxTokensField ? { maxTokensField: m.maxTokensField } : undefined);
	const mergedCompat = mergeCompat(
		mergeCompat(fallback?.compat as Record<string, unknown> | undefined, cfg.compat),
		modelCompat,
	);

	const explicitCost = m.cost;
	const hasExplicitCost =
		explicitCost !== undefined &&
		((explicitCost.input ?? 0) > 0 ||
			(explicitCost.output ?? 0) > 0 ||
			(explicitCost.cacheRead ?? 0) > 0 ||
			(explicitCost.cacheWrite ?? 0) > 0);
	const resolvedCost = hasExplicitCost
		? {
				input: explicitCost?.input ?? fallback?.cost.input ?? 0,
				output: explicitCost?.output ?? fallback?.cost.output ?? 0,
				cacheRead: explicitCost?.cacheRead ?? fallback?.cost.cacheRead ?? 0,
				cacheWrite: explicitCost?.cacheWrite ?? fallback?.cost.cacheWrite ?? 0,
			}
		: (fallback?.cost ?? inferModelPricing(m.id, models));

	const thinkingLevelMap = m.thinkingLevelMap ?? fallback?.thinkingLevelMap;

	return {
		...(fallback ?? {}),
		id: m.id,
		name: m.name ?? fallback?.name ?? m.id,
		api: apiName,
		provider: providerId,
		baseUrl: m.baseUrl ?? cfg.baseUrl ?? fallback?.baseUrl ?? fallbackBaseUrl ?? "",
		reasoning: m.reasoning ?? fallback?.reasoning ?? false,
		input: m.input ?? fallback?.input ?? ["text"],
		contextWindow: m.contextWindow ?? fallback?.contextWindow ?? 200_000,
		maxTokens: m.maxTokens ?? fallback?.maxTokens ?? 16_384,
		cost: resolvedCost,
		headers: undefined,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		...(mergedCompat ? { compat: mergedCompat as Model<Api>["compat"] } : {}),
	};
}

function applyModelOverride(model: Model<Api>, override: PiModelOverrideConfig): Model<Api> {
	const overrideCompat = mergeCompat(
		override.compat,
		override.maxTokensField ? { maxTokensField: override.maxTokensField } : undefined,
	);
	const mergedCompat = mergeCompat(model.compat as Record<string, unknown> | undefined, overrideCompat);
	const cost = override.cost
		? {
				...model.cost,
				...(override.cost.input !== undefined ? { input: override.cost.input } : {}),
				...(override.cost.output !== undefined ? { output: override.cost.output } : {}),
				...(override.cost.cacheRead !== undefined ? { cacheRead: override.cost.cacheRead } : {}),
				...(override.cost.cacheWrite !== undefined ? { cacheWrite: override.cost.cacheWrite } : {}),
			}
		: model.cost;

	return {
		...model,
		...(override.name !== undefined ? { name: override.name } : {}),
		...(override.reasoning !== undefined ? { reasoning: override.reasoning } : {}),
		...(override.thinkingLevelMap !== undefined ? { thinkingLevelMap: override.thinkingLevelMap } : {}),
		...(override.input !== undefined ? { input: override.input } : {}),
		...(override.contextWindow !== undefined ? { contextWindow: override.contextWindow } : {}),
		...(override.maxTokens !== undefined ? { maxTokens: override.maxTokens } : {}),
		cost,
		...(mergedCompat ? { compat: mergedCompat as Model<Api>["compat"] } : {}),
	};
}

function hasProviderOverrideConfig(cfg: PiProviderConfig): boolean {
	return Boolean(
		cfg.name !== undefined ||
			cfg.baseUrl !== undefined ||
			cfg.apiKey !== undefined ||
			cfg.headers !== undefined ||
			cfg.authHeader !== undefined ||
			cfg.compat !== undefined ||
			(Array.isArray(cfg.models) && cfg.models.length > 0) ||
			(cfg.modelOverrides && Object.keys(cfg.modelOverrides).length > 0),
	);
}

function composeOverriddenProvider(
	base: Provider,
	cfg: PiProviderConfig,
	models: MutableModels,
	sourceLabel: string,
	headersState: ModelHeadersState,
	env: NodeJS.ProcessEnv | undefined,
): Provider {
	const extraApiMap: Partial<Record<Api, ProviderStreams>> = {};
	const baseChatApis = new Set(base.getModels().map((m) => m.api));

	for (const m of cfg.models ?? []) {
		if (!m?.id) continue;
		const apiName = (m.api ?? cfg.api ?? base.getModels()[0]?.api ?? "openai-completions") as Api;
		if (!baseChatApis.has(apiName) && !extraApiMap[apiName]) {
			const factory = API_FACTORIES[apiName];
			if (factory) extraApiMap[apiName] = factory();
		}
		const overrideHeaders = cfg.modelOverrides?.[m.id]?.headers;
		if (overrideHeaders || m.headers) {
			recordModelHeaders(headersState, base.id, m.id, overrideHeaders, m.headers);
		}
	}

	for (const [modelId, override] of Object.entries(cfg.modelOverrides ?? {})) {
		if (override?.headers) {
			const customModelHeaders = cfg.models?.find((m) => m?.id === modelId)?.headers;
			recordModelHeaders(headersState, base.id, modelId, override.headers, customModelHeaders);
		}
	}

	let cachedBaseAll: readonly AnyModel[] | undefined;
	let cachedAll: readonly AnyModel[] = [];
	let cachedChat: readonly Model<Api>[] = [];

	const computeModels = (): { all: readonly AnyModel[]; chat: readonly Model<Api>[] } => {
		const rawBaseAll = base.getAllModels?.() ?? base.getModels();
		if (rawBaseAll === cachedBaseAll) {
			return { all: cachedAll, chat: cachedChat };
		}

		const merged: AnyModel[] = rawBaseAll.map((entry) => {
			if (isModelType(entry, "chat")) {
				const compat = mergeCompat(entry.compat as Record<string, unknown> | undefined, cfg.compat);
				return {
					...entry,
					...(cfg.baseUrl !== undefined ? { baseUrl: cfg.baseUrl } : {}),
					...(compat ? { compat: compat as Model<Api>["compat"] } : {}),
				};
			}
			return cfg.baseUrl !== undefined ? { ...entry, baseUrl: cfg.baseUrl } : entry;
		});

		const chatIndexById = new Map<string, number>();
		merged.forEach((entry, idx) => {
			if (isModelType(entry, "chat") && !chatIndexById.has(entry.id)) {
				chatIndexById.set(entry.id, idx);
			}
		});

		for (const m of cfg.models ?? []) {
			if (!m?.id) continue;
			const existingIdx = chatIndexById.get(m.id);
			const existingChat = existingIdx !== undefined ? (merged[existingIdx] as Model<Api>) : undefined;
			const apiName = (m.api ??
				cfg.api ??
				existingChat?.api ??
				base.getModels()[0]?.api ??
				"openai-completions") as Api;
			if (!baseChatApis.has(apiName) && !extraApiMap[apiName]) continue;
			const built = buildChatModel(base.id, cfg, m, models, existingChat, base.baseUrl);
			if (existingIdx !== undefined) {
				merged[existingIdx] = built;
			} else {
				chatIndexById.set(built.id, merged.length);
				merged.push(built);
			}
		}

		if (cfg.modelOverrides) {
			for (let i = 0; i < merged.length; i++) {
				const entry = merged[i]!;
				if (!isModelType(entry, "chat")) continue;
				const override = cfg.modelOverrides[entry.id];
				if (!override) continue;
				merged[i] = applyModelOverride(entry, override);
			}
		}

		cachedBaseAll = rawBaseAll;
		cachedAll = merged;
		cachedChat = merged.filter((entry): entry is Model<Api> => isModelType(entry, "chat"));
		return { all: cachedAll, chat: cachedChat };
	};

	const composed: Provider = {
		id: base.id,
		name: cfg.name ?? base.name,
		baseUrl: cfg.baseUrl ?? base.baseUrl,
		headers: undefined,
		auth: composeProviderAuth(base.id, cfg, sourceLabel, base, env),
		getModels: () => computeModels().chat,
		getAllModels: () => computeModels().all,
		refreshModels: base.refreshModels?.bind(base),
		refreshModelsAuth: base.refreshModelsAuth,
		filterModels: base.filterModels?.bind(base),
		filterAllModels: base.filterAllModels?.bind(base),
		stream: (model, context, options) => {
			const extra = !baseChatApis.has(model.api) ? extraApiMap[model.api] : undefined;
			return extra ? extra.stream(model, context, options) : base.stream(model, context, options);
		},
		streamSimple: (model, context, options) => {
			const extra = !baseChatApis.has(model.api) ? extraApiMap[model.api] : undefined;
			return extra ? extra.streamSimple(model, context, options) : base.streamSimple(model, context, options);
		},
		...(base.fetchDeferred ? { fetchDeferred: base.fetchDeferred.bind(base) } : {}),
		...(base.cancelDeferred ? { cancelDeferred: base.cancelDeferred.bind(base) } : {}),
		...(base.generateImages ? { generateImages: base.generateImages.bind(base) } : {}),
		...(base.classify ? { classify: base.classify.bind(base) } : {}),
	};

	return composed;
}

export function registerCustomProviders(
	models: MutableModels,
	providers: Record<string, PiProviderConfig>,
	sourceLabel: string,
	options?: RegisterProvidersOptions,
): string[] {
	const registered: string[] = [];
	const headersState = getOrInstallModelHeadersState(models, options?.env);

	for (const [providerId, cfg] of Object.entries(providers)) {
		if (!cfg) continue;

		const existingProvider = models.getProvider(providerId);
		if (existingProvider) {
			if (!hasProviderOverrideConfig(cfg)) continue;
			const composed = composeOverriddenProvider(
				existingProvider,
				cfg,
				models,
				sourceLabel,
				headersState,
				options?.env,
			);
			models.setProvider(composed);
			registered.push(providerId);
			continue;
		}

		if (!Array.isArray(cfg.models) || cfg.models.length === 0) continue;

		const apiMap: Partial<Record<Api, ProviderStreams>> = {};
		const builtModels: Model<Api>[] = [];

		for (const m of cfg.models) {
			if (!m?.id) continue;
			const apiName = (m.api ?? cfg.api ?? "openai-completions") as Api;
			const factory = API_FACTORIES[apiName];
			if (!factory) continue;
			if (!apiMap[apiName]) {
				apiMap[apiName] = factory();
			}

			let modelEntry = buildChatModel(providerId, cfg, m, models);
			const override = cfg.modelOverrides?.[m.id];
			if (override) {
				modelEntry = applyModelOverride(modelEntry, override);
			}
			if (override?.headers || m.headers) {
				recordModelHeaders(headersState, providerId, m.id, override?.headers, m.headers);
			}

			builtModels.push(modelEntry);
		}

		if (builtModels.length === 0 || Object.keys(apiMap).length === 0) continue;

		const provider = createProvider({
			id: providerId,
			name: cfg.name ?? providerId,
			baseUrl: cfg.baseUrl,
			headers: undefined,
			auth: composeProviderAuth(providerId, cfg, sourceLabel, undefined, options?.env),
			models: builtModels,
			api: apiMap,
		});

		models.setProvider(provider);
		registered.push(providerId);
	}

	return registered;
}
