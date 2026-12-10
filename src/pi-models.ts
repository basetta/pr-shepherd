import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
	AnyModel,
	Api,
	AuthOperationOptions,
	AuthResult,
	Credential,
	CredentialInfo,
	CredentialStore,
	Model,
	ModelThinkingLevel,
	MutableModels,
	Provider,
	ProviderAuth,
	ProviderStreams,
	ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { createProvider, isModelType, ModelsError } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import type { ModelRef } from "@earendil-works/pi-durable";
import {
	type EnvLookup,
	getConfigValueEnvVarNames,
	isCommandConfigValue,
	mergeHeadersCaseInsensitive,
	resolveConfigValueOrThrow,
	resolveHeadersOrThrow,
} from "./pi-config-value.ts";

interface PiModelsFile {
	providers?: Record<string, PiProviderConfig>;
}

export interface PiModelOverrideConfig {
	name?: string;
	reasoning?: boolean;
	input?: ("text" | "image")[];
	contextWindow?: number;
	maxTokens?: number;
	maxTokensField?: string;
	thinkingLevelMap?: ThinkingLevelMap;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	cost?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
}

export interface PiProviderConfig {
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	api?: string;
	headers?: Record<string, string>;
	authHeader?: boolean;
	compat?: Record<string, unknown>;
	models?: PiModelConfig[];
	modelOverrides?: Record<string, PiModelOverrideConfig>;
}

export interface PiModelConfig extends PiModelOverrideConfig {
	id: string;
	api?: string;
	baseUrl?: string;
}

interface PiSettingsFile {
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: ModelThinkingLevel;
	enabledModels?: string[];
}

export interface LoadedPiConfig {
	readonly agentDir: string;
	readonly modelsPath?: string;
	readonly authPath?: string;
	readonly loadedProviders: readonly string[];
	readonly configProviders?: readonly string[];
	readonly authProviders: readonly string[];
	readonly defaultModel?: ModelRef;
	readonly defaultThinkingLevel?: ModelThinkingLevel;
	readonly enabledModels: readonly string[];
	readonly appendSystem?: string;
}

const API_FACTORIES: Partial<Record<Api, () => ProviderStreams>> = {
	"anthropic-messages": anthropicMessagesApi,
	"openai-completions": openAICompletionsApi,
	"openai-responses": openAIResponsesApi,
	"google-generative-ai": googleGenerativeAIApi,
	"mistral-conversations": mistralConversationsApi,
};

export const VALID_THINKING_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

/**
 * File-backed CredentialStore compatible with ~/.pi/agent/auth.json.
 * Reads existing OAuth / API-key entries (e.g. github-copilot) and serializes token refreshes.
 */
export class PiAuthJsonCredentialStore implements CredentialStore {
	readonly #authPath: string;
	#chain: Promise<unknown> = Promise.resolve();

	constructor(authPath: string) {
		this.#authPath = authPath;
	}

	async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		const map = await this.#loadMap();
		return map[providerId];
	}

	async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		options?.signal?.throwIfAborted();
		const map = await this.#loadMap();
		return Object.entries(map)
			.filter(([, cred]) => Boolean(cred && typeof cred === "object" && "type" in cred))
			.map(([providerId, cred]) => ({ providerId, type: cred.type }));
	}

	async modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		return this.#enqueue(async () => {
			options?.signal?.throwIfAborted();
			const map = await this.#loadMap();
			const current = map[providerId];
			const next = await fn(current);
			if (next === undefined) return current;
			map[providerId] = next;
			await this.#saveMap(map);
			return next;
		});
	}

	async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
		await this.#enqueue(async () => {
			options?.signal?.throwIfAborted();
			const map = await this.#loadMap();
			if (!(providerId in map)) return;
			delete map[providerId];
			await this.#saveMap(map);
		});
	}

	#enqueue<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#chain.then(work, work);
		this.#chain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	async #loadMap(): Promise<Record<string, Credential>> {
		try {
			const raw = await fsp.readFile(this.#authPath, "utf8");
			const parsed = JSON.parse(raw) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
			return parsed as Record<string, Credential>;
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
			throw error;
		}
	}

	async #saveMap(map: Record<string, Credential>): Promise<void> {
		await fsp.mkdir(path.dirname(this.#authPath), { recursive: true });
		const tmp = `${this.#authPath}.tmp.${process.pid}.${Date.now()}`;
		await fsp.writeFile(tmp, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
		await fsp.rename(tmp, this.#authPath);
	}
}

export function createPiCredentialStore(agentDir: string): CredentialStore | undefined {
	const authPath = path.join(agentDir, "auth.json");
	return fs.existsSync(authPath) ? new PiAuthJsonCredentialStore(authPath) : undefined;
}

/**
 * Environment variable name for a configured `apiKey`.
 * Pi's `models.json` writes env references as `$NAME` or `${NAME}`; a bare `NAME` also works.
 * Anything else (a literal key) is returned unchanged and is looked up as-is.
 */
export function envReferenceName(configured: string): string {
	const match =
		configured.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/) ?? configured.match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/);
	return match?.[1] ?? configured;
}

export interface RegisterProvidersOptions {
	readonly env?: NodeJS.ProcessEnv;
}

interface ModelHeadersState {
	readonly headersByModel: Map<string, Record<string, string>>;
	env?: NodeJS.ProcessEnv;
}

const MODEL_HEADERS_STATE = new WeakMap<MutableModels, ModelHeadersState>();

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

function nonEmptyEnvValue(
	env: NodeJS.ProcessEnv | Record<string, string> | undefined,
	name: string,
): string | undefined {
	const value = env?.[name];
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function combineCommandEnv(
	...envs: (NodeJS.ProcessEnv | Record<string, string> | undefined)[]
): NodeJS.ProcessEnv | undefined {
	const defined = envs.filter((entry): entry is NodeJS.ProcessEnv | Record<string, string> => entry !== undefined);
	if (defined.length === 0) return undefined;
	return Object.assign({}, ...defined) as NodeJS.ProcessEnv;
}

function getOrInstallModelHeadersState(models: MutableModels, env?: NodeJS.ProcessEnv): ModelHeadersState {
	const existing = MODEL_HEADERS_STATE.get(models);
	if (existing) {
		if (env !== undefined) existing.env = env;
		return existing;
	}

	const state: ModelHeadersState = {
		headersByModel: new Map(),
		env,
	};
	MODEL_HEADERS_STATE.set(models, state);

	type GetAuthOverrides = Parameters<MutableModels["getAuth"]>[1];
	const originalGetAuth = models.getAuth.bind(models) as (
		providerOrModel: string | AnyModel,
		overrides?: GetAuthOverrides,
	) => Promise<AuthResult | undefined>;

	models.getAuth = (async (
		providerOrModel: string | AnyModel,
		overrides?: GetAuthOverrides,
	): Promise<AuthResult | undefined> => {
		const result = await originalGetAuth(providerOrModel, overrides);
		if (!result || typeof providerOrModel === "string") return result;

		const rawHeaders = state.headersByModel.get(`${providerOrModel.provider}\0${providerOrModel.id}`);
		if (!rawHeaders) return result;

		const lookupEnv: EnvLookup = async (name) =>
			nonEmptyEnvValue(overrides?.env, name) ??
			nonEmptyEnvValue(result.env, name) ??
			nonEmptyEnvValue(state.env ?? process.env, name);
		const commandEnv = combineCommandEnv(state.env, result.env, overrides?.env);

		try {
			const resolvedHeaders = await resolveHeadersOrThrow(
				rawHeaders,
				`model "${providerOrModel.provider}/${providerOrModel.id}"`,
				lookupEnv,
				overrides?.signal,
				commandEnv,
			);
			return {
				...result,
				auth: {
					...result.auth,
					headers: mergeHeadersCaseInsensitive(result.auth.headers, resolvedHeaders),
				},
			};
		} catch (error) {
			if (overrides?.signal?.aborted) throw error;
			throw new ModelsError(
				"auth",
				`Header resolution failed for model ${providerOrModel.provider}/${providerOrModel.id}`,
				{
					cause: error,
				},
			);
		}
	}) as MutableModels["getAuth"];

	return state;
}

function recordModelHeaders(
	state: ModelHeadersState,
	providerId: string,
	modelId: string,
	...headerMaps: (Record<string, string> | undefined)[]
): void {
	const merged = mergeHeadersCaseInsensitive(...headerMaps) as Record<string, string> | undefined;
	const key = `${providerId}\0${modelId}`;
	if (merged && Object.keys(merged).length > 0) {
		state.headersByModel.set(key, merged);
	}
}

async function applyProviderHeadersAndAuthHeader(
	result: AuthResult,
	providerId: string,
	cfg: PiProviderConfig,
	lookupEnv: EnvLookup,
	signal: AbortSignal | undefined,
	commandEnv: NodeJS.ProcessEnv | undefined,
): Promise<AuthResult> {
	const resolvedHeaders = await resolveHeadersOrThrow(
		cfg.headers,
		`provider "${providerId}"`,
		lookupEnv,
		signal,
		commandEnv,
	);
	let headers = mergeHeadersCaseInsensitive(result.auth.headers, resolvedHeaders);
	if (cfg.authHeader === true) {
		const apiKey = result.auth.apiKey;
		if (!apiKey) {
			throw new Error(`Provider "${providerId}" has authHeader enabled, which requires a resolved API key`);
		}
		headers = mergeHeadersCaseInsensitive(headers, { Authorization: `Bearer ${apiKey}` });
	}
	return {
		...result,
		auth: {
			...result.auth,
			...(headers ? { headers } : {}),
		},
	};
}

function composeProviderAuth(
	providerId: string,
	cfg: PiProviderConfig,
	sourceLabel: string,
	base: Provider | undefined,
	env: NodeJS.ProcessEnv | undefined,
): ProviderAuth {
	const configuredApiKey = cfg.apiKey?.trim() || undefined;
	const inheritedApiKey = base?.auth.apiKey;
	const inheritedOAuth = base?.auth.oauth;

	const apiKeyAuth: ProviderAuth["apiKey"] = {
		name: inheritedApiKey?.name ?? `${providerId} API key`,
		login:
			inheritedApiKey?.login ??
			(async (interaction) => {
				interaction.signal.throwIfAborted();
				const key = await interaction.prompt({ type: "secret", message: `Enter ${providerId} API key` });
				return { type: "api_key", key };
			}),
		check: async ({ ctx, credential, signal }) => {
			signal.throwIfAborted();
			if (credential) {
				if (inheritedApiKey?.check) {
					return inheritedApiKey.check({ ctx, credential, signal });
				}
				if (credential.key) {
					return { type: "api_key", source: "stored credential" };
				}
				if (inheritedApiKey) {
					const resolved = await inheritedApiKey.resolve({ ctx, credential, signal });
					return resolved ? { type: "api_key", source: resolved.source } : undefined;
				}
				return undefined;
			}
			if (configuredApiKey) {
				if (isCommandConfigValue(configuredApiKey)) {
					return { type: "api_key", source: "configured API key" };
				}
				const envVars = getConfigValueEnvVarNames(configuredApiKey);
				if (envVars.length > 0) {
					for (const name of envVars) {
						const value = await ctx.env(name);
						signal.throwIfAborted();
						if (!value) return undefined;
					}
					return {
						type: "api_key",
						source: envVars.length === 1 ? `env:${envVars[0]}` : "configured API key",
					};
				}
				return { type: "api_key", source: sourceLabel };
			}
			if (inheritedApiKey) {
				if (inheritedApiKey.check) {
					return inheritedApiKey.check({ ctx, credential, signal });
				}
				const resolved = await inheritedApiKey.resolve({ ctx, credential, signal });
				return resolved ? { type: "api_key", source: resolved.source } : undefined;
			}
			return { type: "api_key", source: `${sourceLabel} (keyless)` };
		},
		resolve: async ({ ctx, credential, signal }) => {
			signal.throwIfAborted();
			const lookupEnv: EnvLookup = async (name) => nonEmptyEnvValue(credential?.env, name) ?? (await ctx.env(name));
			const commandEnv = combineCommandEnv(env, credential?.env);

			let resolution: AuthResult | undefined;
			if (credential) {
				if (inheritedApiKey) {
					resolution = await inheritedApiKey.resolve({ ctx, credential, signal });
				} else if (credential.key) {
					resolution = {
						auth: { apiKey: credential.key },
						...(credential.env ? { env: credential.env } : {}),
						source: "stored credential",
					};
				}
			} else if (configuredApiKey) {
				const resolved = await resolveConfigValueOrThrow(
					configuredApiKey,
					`API key for provider "${providerId}"`,
					lookupEnv,
					signal,
					{
						allowBareEnvName: true,
						literalSource: sourceLabel,
						commandEnv,
					},
				);
				if (inheritedApiKey) {
					const inherited = await inheritedApiKey.resolve({
						ctx,
						credential: { type: "api_key", key: resolved.value },
						signal,
					});
					resolution = inherited
						? { ...inherited, source: resolved.source }
						: { auth: { apiKey: resolved.value }, source: resolved.source };
				} else {
					resolution = { auth: { apiKey: resolved.value }, source: resolved.source };
				}
			} else if (inheritedApiKey) {
				resolution = await inheritedApiKey.resolve({ ctx, credential, signal });
			} else {
				resolution = { auth: { apiKey: "dummy" }, source: `${sourceLabel} (keyless)` };
			}

			if (!resolution) return undefined;

			const headerLookupEnv: EnvLookup = async (name) =>
				nonEmptyEnvValue(resolution.env, name) ?? nonEmptyEnvValue(credential?.env, name) ?? (await ctx.env(name));
			const headerCommandEnv = combineCommandEnv(commandEnv, resolution.env);

			return applyProviderHeadersAndAuthHeader(resolution, providerId, cfg, headerLookupEnv, signal, headerCommandEnv);
		},
	};

	const oauthAuth: ProviderAuth["oauth"] =
		inheritedOAuth && (cfg.headers || cfg.authHeader === true)
			? {
					...inheritedOAuth,
					toAuth: async (credential) => {
						const baseAuth = await inheritedOAuth.toAuth(credential);
						const lookupEnv: EnvLookup = async (name) => nonEmptyEnvValue(env ?? process.env, name);
						const wrapped = await applyProviderHeadersAndAuthHeader(
							{ auth: baseAuth, source: "OAuth" },
							providerId,
							cfg,
							lookupEnv,
							undefined,
							env,
						);
						return wrapped.auth;
					},
				}
			: inheritedOAuth;

	return {
		apiKey: apiKeyAuth,
		...(oauthAuth ? { oauth: oauthAuth } : {}),
	};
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

export function loadPiCustomProviders(
	models: MutableModels,
	options?: {
		readonly agentDir?: string;
		readonly modelsJsonPath?: string;
		readonly env?: NodeJS.ProcessEnv;
	},
): LoadedPiConfig {
	const env = options?.env ?? process.env;
	const agentDir = options?.agentDir ?? resolvePiAgentDir(env);
	const modelsPath = options?.modelsJsonPath ?? path.join(agentDir, "models.json");
	const settingsPath = path.join(agentDir, "settings.json");
	const authPath = path.join(agentDir, "auth.json");
	const appendSystemPath = path.join(agentDir, "APPEND_SYSTEM.md");

	const loadedProviders: string[] = [];

	if (fs.existsSync(modelsPath)) {
		const raw = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as PiModelsFile;
		loadedProviders.push(...registerCustomProviders(models, raw.providers ?? {}, modelsPath, { env: options?.env }));
	}

	let authProviders: string[] = [];
	if (fs.existsSync(authPath)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				authProviders = Object.keys(parsed);
			}
		} catch {
			// Ignore malformed auth.json
		}
	}

	let defaultModel: ModelRef | undefined;
	let defaultThinkingLevel: ModelThinkingLevel | undefined;
	let enabledModels: string[] = [];
	if (fs.existsSync(settingsPath)) {
		try {
			const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as PiSettingsFile;
			if (settings.defaultProvider && settings.defaultModel) {
				if (models.getModel(settings.defaultProvider, settings.defaultModel)) {
					defaultModel = {
						provider: settings.defaultProvider,
						modelId: settings.defaultModel,
					};
				}
			}
			if (settings.defaultThinkingLevel && VALID_THINKING_LEVELS.has(settings.defaultThinkingLevel)) {
				defaultThinkingLevel = settings.defaultThinkingLevel;
			}
			if (Array.isArray(settings.enabledModels)) {
				enabledModels = settings.enabledModels.filter((entry): entry is string => typeof entry === "string");
			}
		} catch {
			// Ignore malformed settings.json and fall back to env detection.
		}
	}

	let appendSystem: string | undefined;
	if (fs.existsSync(appendSystemPath)) {
		const text = fs.readFileSync(appendSystemPath, "utf8").trim();
		if (text) appendSystem = text;
	}

	return {
		agentDir,
		modelsPath: fs.existsSync(modelsPath) ? modelsPath : undefined,
		authPath: fs.existsSync(authPath) ? authPath : undefined,
		loadedProviders,
		authProviders,
		defaultModel,
		defaultThinkingLevel,
		enabledModels,
		appendSystem,
	};
}

export interface ModelPricingRates {
	/** USD per 1M tokens */
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

/**
 * Fallback per-million-token pricing for proxy models (e.g. `hai-proxy/anthropic--claude-4.6-sonnet`)
 * when `models.json` does not include explicit `cost` fields.
 * First tries to match an existing builtin model with non-zero cost, then falls back to family rates.
 */
export function inferModelPricing(modelIdOrKey: string, models?: MutableModels): ModelPricingRates {
	const rawId = modelIdOrKey.includes("/") ? modelIdOrKey.slice(modelIdOrKey.indexOf("/") + 1) : modelIdOrKey;
	const normalized = rawId
		.replace(/^[a-z0-9_-]+--/i, "")
		.toLowerCase()
		.trim();

	if (models) {
		for (const prov of ["anthropic", "openai", "google", "deepseek", "mistral"]) {
			for (const candidate of models.getModels(prov)) {
				const cid = candidate.id.toLowerCase();
				if (
					(cid === normalized || cid.startsWith(normalized) || normalized.startsWith(cid)) &&
					candidate.cost.input > 0
				) {
					return {
						input: candidate.cost.input,
						output: candidate.cost.output,
						cacheRead: candidate.cost.cacheRead,
						cacheWrite: candidate.cost.cacheWrite,
					};
				}
			}
		}
	}

	if (normalized.includes("claude")) {
		if (normalized.includes("opus")) return { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 };
		if (normalized.includes("haiku")) return { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1.0 };
		return { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
	}
	if (normalized.includes("gpt-")) {
		if (normalized.includes("mini") || normalized.includes("nano")) {
			return { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 };
		}
		return { input: 2.5, output: 10, cacheRead: 0.625, cacheWrite: 0 };
	}
	if (normalized.includes("gemini")) {
		if (normalized.includes("flash")) return { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0 };
		return { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 0 };
	}
	if (normalized.includes("deepseek")) {
		return { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 };
	}
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}
