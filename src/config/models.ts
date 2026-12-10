import type { Models, MutableModels } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { ModelRef } from "@earendil-works/pi-durable";
import { createEnvAuthContext } from "../pi-config-value.ts";
import {
	createPiCredentialStore,
	type LoadedPiConfig,
	loadPiCustomProviders,
	type PiModelConfig,
	type PiModelOverrideConfig,
	type PiProviderConfig,
	registerCustomProviders,
	resolvePiAgentDir,
} from "../pi-models.ts";
import type { ProviderDetection, SelectableModel } from "./types.ts";

export const DEFAULT_PROVIDER_MODELS: readonly {
	readonly envVars: readonly string[];
	readonly provider: string;
	readonly modelId: string;
}[] = [
	{ envVars: ["ANTHROPIC_API_KEY"], provider: "anthropic", modelId: "claude-sonnet-5-5" },
	{ envVars: ["OPENAI_API_KEY"], provider: "openai", modelId: "gpt-6.2-sol" },
	{ envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], provider: "google", modelId: "gemini-4-neon" },
	{ envVars: ["OPENROUTER_API_KEY"], provider: "openrouter", modelId: "anthropic/claude-sonnet-5-5" },
	{ envVars: ["DEEPSEEK_API_KEY"], provider: "deepseek", modelId: "deepseek-chat" },
];

export function createConfiguredModels(options?: {
	readonly piAgentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly extraProviders?: Record<string, PiProviderConfig>;
	readonly extraProvidersSource?: string;
	readonly extraEnabledModels?: readonly string[];
}): { readonly models: MutableModels; readonly piConfig: LoadedPiConfig } {
	const agentDir = options?.piAgentDir ?? resolvePiAgentDir(options?.env);
	const credentials = createPiCredentialStore(agentDir);
	const authContext = options?.env ? createEnvAuthContext(options.env) : undefined;
	const models = builtinModels(
		credentials || authContext
			? {
					...(credentials ? { credentials } : {}),
					...(authContext ? { authContext } : {}),
				}
			: undefined,
	);
	const basePiConfig = loadPiCustomProviders(models, {
		agentDir,
		env: options?.env,
	});

	const configProviders =
		options?.extraProviders && Object.keys(options.extraProviders).length > 0
			? registerCustomProviders(models, options.extraProviders, options.extraProvidersSource ?? "config.toml", {
					env: options?.env,
				})
			: [];

	const mergedLoadedProviders = [...new Set([...basePiConfig.loadedProviders, ...configProviders])];
	const mergedEnabledModels = [...new Set([...(options?.extraEnabledModels ?? []), ...basePiConfig.enabledModels])];

	const piConfig: LoadedPiConfig = {
		...basePiConfig,
		loadedProviders: mergedLoadedProviders,
		...(configProviders.length > 0 ? { configProviders } : {}),
		enabledModels: mergedEnabledModels,
	};
	return { models, piConfig };
}

export function detectModelFromEnv(
	env: NodeJS.ProcessEnv = process.env,
	piConfig?: LoadedPiConfig,
	models?: MutableModels,
): ProviderDetection {
	const explicitProvider = env.PR_SHEPHERD_PROVIDER?.trim();
	const explicitModel = env.PR_SHEPHERD_MODEL?.trim();

	if (explicitProvider && explicitModel) {
		return {
			model: { provider: explicitProvider, modelId: explicitModel },
			configured: true,
			source: "PR_SHEPHERD_PROVIDER / PR_SHEPHERD_MODEL",
		};
	}

	if (explicitProvider) {
		const firstCatalogModel = models?.getModels(explicitProvider)[0]?.id;
		const preset = DEFAULT_PROVIDER_MODELS.find((entry) => entry.provider === explicitProvider);
		return {
			model: { provider: explicitProvider, modelId: firstCatalogModel ?? preset?.modelId ?? "claude-sonnet-5-5" },
			configured: true,
			source: "PR_SHEPHERD_PROVIDER",
		};
	}

	// Prefer Pi's configured default provider/model (e.g. hai-proxy from ~/.pi/agent/settings.json + models.json).
	if (piConfig?.defaultModel) {
		return {
			model: piConfig.defaultModel,
			configured: true,
			source: `${piConfig.agentDir}/settings.json`,
		};
	}

	// Otherwise, if custom proxy providers were loaded from models.json, pick the first one.
	if (piConfig && piConfig.loadedProviders.length > 0 && models) {
		const firstProvider = piConfig.loadedProviders[0]!;
		const preset = DEFAULT_PROVIDER_MODELS.find((entry) => entry.provider === firstProvider);
		const presetModel = preset ? models.getModel(firstProvider, preset.modelId) : undefined;
		const firstModel = presetModel ?? models.getModels(firstProvider)[0];
		if (firstModel) {
			return {
				model: { provider: firstProvider, modelId: firstModel.id },
				configured: true,
				source: piConfig.modelsPath ?? "models.json",
			};
		}
	}

	for (const candidate of DEFAULT_PROVIDER_MODELS) {
		const matched = candidate.envVars.find((key) => Boolean(env[key]?.trim()));
		if (matched) {
			return {
				model: { provider: candidate.provider, modelId: candidate.modelId },
				configured: true,
				source: matched,
			};
		}
	}

	return {
		model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
		configured: false,
		source: "default (no provider API key or ~/.pi/agent/models.json detected)",
	};
}

function normalizeModelOverride(entry: unknown): PiModelOverrideConfig | undefined {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const obj = entry as Record<string, unknown>;
	const rawCost =
		obj.cost && typeof obj.cost === "object" && !Array.isArray(obj.cost)
			? (obj.cost as Record<string, unknown>)
			: undefined;
	const costNum = (a: unknown, b?: unknown): number | undefined => {
		for (const v of [a, b]) {
			if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
		}
		return undefined;
	};
	const cost = rawCost
		? {
				input: costNum(rawCost.input),
				output: costNum(rawCost.output),
				cacheRead: costNum(rawCost.cache_read, rawCost.cacheRead),
				cacheWrite: costNum(rawCost.cache_write, rawCost.cacheWrite),
			}
		: undefined;

	const headers =
		obj.headers && typeof obj.headers === "object" && !Array.isArray(obj.headers)
			? Object.fromEntries(
					Object.entries(obj.headers as Record<string, unknown>).filter(
						(pair): pair is [string, string] => typeof pair[1] === "string",
					),
				)
			: undefined;
	const compat =
		obj.compat && typeof obj.compat === "object" && !Array.isArray(obj.compat)
			? (obj.compat as Record<string, unknown>)
			: undefined;
	const rawInput = Array.isArray(obj.input)
		? obj.input.filter((v): v is "text" | "image" => v === "text" || v === "image")
		: undefined;

	const override: PiModelOverrideConfig = {
		...(typeof obj.name === "string" && obj.name.trim() ? { name: obj.name.trim() } : {}),
		...(typeof obj.reasoning === "boolean" ? { reasoning: obj.reasoning } : {}),
		...(rawInput && rawInput.length > 0 ? { input: rawInput } : {}),
		...(typeof obj.context_window === "number" && obj.context_window > 0
			? { contextWindow: Math.floor(obj.context_window) }
			: typeof obj.contextWindow === "number" && obj.contextWindow > 0
				? { contextWindow: Math.floor(obj.contextWindow) }
				: {}),
		...(typeof obj.max_tokens === "number" && obj.max_tokens > 0
			? { maxTokens: Math.floor(obj.max_tokens) }
			: typeof obj.maxTokens === "number" && obj.maxTokens > 0
				? { maxTokens: Math.floor(obj.maxTokens) }
				: {}),
		...(typeof obj.max_tokens_field === "string" && obj.max_tokens_field.trim()
			? { maxTokensField: obj.max_tokens_field.trim() }
			: typeof obj.maxTokensField === "string" && obj.maxTokensField.trim()
				? { maxTokensField: obj.maxTokensField.trim() }
				: {}),
		...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
		...(compat ? { compat } : {}),
		...(cost ? { cost } : {}),
	};

	return Object.keys(override).length > 0 ? override : undefined;
}

export function normalizeProviderModel(entry: unknown): PiModelConfig | undefined {
	if (typeof entry === "string" && entry.trim()) {
		return { id: entry.trim() };
	}
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const obj = entry as Record<string, unknown>;
	const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : undefined;
	if (!id) return undefined;

	const base = normalizeModelOverride(obj) ?? {};
	return {
		...base,
		id,
		...(typeof obj.api === "string" && obj.api.trim() ? { api: obj.api.trim() } : {}),
		...(typeof obj.base_url === "string" && obj.base_url.trim()
			? { baseUrl: obj.base_url.trim() }
			: typeof obj.baseUrl === "string" && obj.baseUrl.trim()
				? { baseUrl: obj.baseUrl.trim() }
				: {}),
	};
}

export function normalizeProvidersTable(rawProviders: unknown): Record<string, PiProviderConfig> | undefined {
	if (!rawProviders || typeof rawProviders !== "object" || Array.isArray(rawProviders)) return undefined;
	const result: Record<string, PiProviderConfig> = {};

	for (const [providerId, val] of Object.entries(rawProviders as Record<string, unknown>)) {
		if (!val || typeof val !== "object" || Array.isArray(val)) continue;
		const obj = val as Record<string, unknown>;
		const rawModels = Array.isArray(obj.models) ? obj.models : [];
		const models = rawModels.map(normalizeProviderModel).filter((m): m is PiModelConfig => Boolean(m));

		const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : undefined;
		const baseUrl =
			typeof obj.base_url === "string" && obj.base_url.trim()
				? obj.base_url.trim()
				: typeof obj.baseUrl === "string" && obj.baseUrl.trim()
					? obj.baseUrl.trim()
					: undefined;
		const apiKey =
			typeof obj.api_key === "string" && obj.api_key.trim()
				? obj.api_key.trim()
				: typeof obj.apiKey === "string" && obj.apiKey.trim()
					? obj.apiKey.trim()
					: typeof obj.api_key_env === "string" && obj.api_key_env.trim()
						? obj.api_key_env.trim()
						: undefined;
		const api = typeof obj.api === "string" && obj.api.trim() ? obj.api.trim() : undefined;
		const headers =
			obj.headers && typeof obj.headers === "object" && !Array.isArray(obj.headers)
				? Object.fromEntries(
						Object.entries(obj.headers as Record<string, unknown>).filter(
							(pair): pair is [string, string] => typeof pair[1] === "string",
						),
					)
				: undefined;
		const authHeader =
			typeof obj.auth_header === "boolean"
				? obj.auth_header
				: typeof obj.authHeader === "boolean"
					? obj.authHeader
					: undefined;
		const compat =
			obj.compat && typeof obj.compat === "object" && !Array.isArray(obj.compat)
				? (obj.compat as Record<string, unknown>)
				: undefined;
		const rawModelOverrides =
			obj.model_overrides && typeof obj.model_overrides === "object" && !Array.isArray(obj.model_overrides)
				? (obj.model_overrides as Record<string, unknown>)
				: obj.modelOverrides && typeof obj.modelOverrides === "object" && !Array.isArray(obj.modelOverrides)
					? (obj.modelOverrides as Record<string, unknown>)
					: undefined;
		const modelOverrides = rawModelOverrides
			? Object.fromEntries(
					Object.entries(rawModelOverrides)
						.map(([id, entry]) => [id, normalizeModelOverride(entry)] as const)
						.filter((pair): pair is [string, PiModelOverrideConfig] => Boolean(pair[1])),
				)
			: undefined;

		const hasOverride = Boolean(
			name ||
				baseUrl ||
				apiKey ||
				(headers && Object.keys(headers).length > 0) ||
				authHeader !== undefined ||
				compat ||
				(modelOverrides && Object.keys(modelOverrides).length > 0),
		);
		if (models.length === 0 && !hasOverride) continue;

		result[providerId] = {
			...(name ? { name } : {}),
			...(baseUrl ? { baseUrl } : {}),
			...(apiKey ? { apiKey } : {}),
			...(api ? { api } : {}),
			...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
			...(authHeader !== undefined ? { authHeader } : {}),
			...(compat ? { compat } : {}),
			...(models.length > 0 ? { models } : {}),
			...(modelOverrides && Object.keys(modelOverrides).length > 0 ? { modelOverrides } : {}),
		};
	}

	return Object.keys(result).length > 0 ? result : undefined;
}

export async function collectAvailableModels(
	models: Models,
	piConfig: LoadedPiConfig,
	current?: ModelRef,
): Promise<SelectableModel[]> {
	const seen = new Set<string>();
	const items: SelectableModel[] = [];

	const addModel = (provider: string, modelId: string, api: string, reasoning: boolean, tag: string) => {
		const key = `${provider}/${modelId}`;
		if (seen.has(key)) return;
		seen.add(key);
		items.push({ provider, modelId, api, reasoning, tag });
	};

	// 1. Models explicitly enabled in config.toml or ~/.pi/agent/settings.json
	for (const spec of piConfig.enabledModels) {
		const slash = spec.indexOf("/");
		if (slash <= 0) continue;
		const provider = spec.slice(0, slash);
		const modelId = spec.slice(slash + 1);
		const found = models.getModel(provider, modelId);
		if (!found) continue;
		addModel(provider, modelId, found.api, Boolean(found.reasoning), `enabled · ${found.api}`);
	}

	// 2. Models from custom providers defined in config.toml or ~/.pi/agent/models.json
	const configProviderSet = new Set(piConfig.configProviders ?? []);
	for (const provider of piConfig.loadedProviders) {
		const sourceTag = configProviderSet.has(provider) ? "config" : "proxy";
		for (const m of models.getModels(provider)) {
			addModel(provider, m.id, m.api, Boolean(m.reasoning), `${sourceTag} · ${m.api}`);
		}
	}

	// 3. All other authenticated providers (auth.json OAuth like github-copilot, env API keys, etc.)
	try {
		const available = await models.getAvailable();
		for (const m of available) {
			addModel(m.provider, m.id, m.api, Boolean(m.reasoning), `auth · ${m.api}`);
		}
	} catch {
		// Fall back to explicit auth providers if dynamic check fails
		for (const provider of piConfig.authProviders) {
			for (const m of models.getModels(provider)) {
				addModel(provider, m.id, m.api, Boolean(m.reasoning), `auth · ${m.api}`);
			}
		}
	}

	// 4. Ensure currently configured model is listed if it exists in catalog
	if (current) {
		const found = models.getModel(current.provider, current.modelId);
		if (found) {
			addModel(current.provider, current.modelId, found.api, Boolean(found.reasoning), found.api);
		}
	}

	// 5. Fallback if nothing is configured/authenticated yet
	if (items.length === 0) {
		for (const provider of ["anthropic", "openai", "google"]) {
			for (const m of models.getModels(provider).slice(0, 8)) {
				addModel(provider, m.id, m.api, Boolean(m.reasoning), `catalog · ${m.api}`);
			}
		}
	}

	return items;
}
