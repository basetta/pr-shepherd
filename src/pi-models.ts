import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
	Api,
	AuthOperationOptions,
	Credential,
	CredentialInfo,
	CredentialStore,
	Model,
	ModelThinkingLevel,
	MutableModels,
	ProviderStreams,
	ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import type { ModelRef } from "@earendil-works/pi-durable";

interface PiModelsFile {
	providers?: Record<string, PiProviderConfig>;
}

export interface PiProviderConfig {
	baseUrl?: string;
	apiKey?: string;
	api?: string;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	models?: PiModelConfig[];
}

export interface PiModelConfig {
	id: string;
	name?: string;
	api?: string;
	baseUrl?: string;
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

export function registerCustomProviders(
	models: MutableModels,
	providers: Record<string, PiProviderConfig>,
	sourceLabel: string,
): string[] {
	const registered: string[] = [];

	for (const [providerId, cfg] of Object.entries(providers)) {
		if (!cfg || !Array.isArray(cfg.models) || cfg.models.length === 0) continue;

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

			const mergedCompat: Record<string, unknown> = {
				...(cfg.compat ?? {}),
				...(m.compat ?? {}),
				...(m.maxTokensField ? { maxTokensField: m.maxTokensField } : {}),
			};

			const mergedHeaders = cfg.headers || m.headers ? { ...(cfg.headers ?? {}), ...(m.headers ?? {}) } : undefined;

			const explicitCost = m.cost;
			const hasExplicitCost =
				explicitCost !== undefined &&
				((explicitCost.input ?? 0) > 0 ||
					(explicitCost.output ?? 0) > 0 ||
					(explicitCost.cacheRead ?? 0) > 0 ||
					(explicitCost.cacheWrite ?? 0) > 0);
			const resolvedCost = hasExplicitCost
				? {
						input: explicitCost?.input ?? 0,
						output: explicitCost?.output ?? 0,
						cacheRead: explicitCost?.cacheRead ?? 0,
						cacheWrite: explicitCost?.cacheWrite ?? 0,
					}
				: inferModelPricing(m.id, models);

			const modelEntry: Model<Api> = {
				id: m.id,
				name: m.name ?? m.id,
				api: apiName,
				provider: providerId,
				baseUrl: m.baseUrl ?? cfg.baseUrl ?? "",
				reasoning: Boolean(m.reasoning),
				input: m.input ?? ["text"],
				contextWindow: m.contextWindow ?? 200_000,
				maxTokens: m.maxTokens ?? 16_384,
				cost: resolvedCost,
				...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
				...(mergedHeaders ? { headers: mergedHeaders } : {}),
				...(Object.keys(mergedCompat).length > 0 ? { compat: mergedCompat as Model<Api>["compat"] } : {}),
			};

			builtModels.push(modelEntry);
		}

		if (builtModels.length === 0 || Object.keys(apiMap).length === 0) continue;

		const provider = createProvider({
			id: providerId,
			name: providerId,
			baseUrl: cfg.baseUrl,
			headers: cfg.headers,
			auth: {
				apiKey: {
					name: `${providerId} API key`,
					login: async (interaction) => {
						interaction.signal.throwIfAborted();
						const key = await interaction.prompt({ type: "secret", message: `Enter ${providerId} API key` });
						return { type: "api_key", key };
					},
					resolve: async ({ ctx, credential, signal }) => {
						signal.throwIfAborted();
						if (credential?.key) {
							return { auth: { apiKey: credential.key }, source: "stored credential" };
						}
						const configured = cfg.apiKey?.trim();
						if (configured) {
							const envName = envReferenceName(configured);
							const fromEnv = await ctx.env(envName);
							signal.throwIfAborted();
							if (fromEnv) {
								return { auth: { apiKey: fromEnv }, source: `env:${envName}` };
							}
							return { auth: { apiKey: configured }, source: sourceLabel };
						}
						return { auth: { apiKey: "dummy" }, source: `${sourceLabel} (keyless)` };
					},
				},
			},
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
		loadedProviders.push(...registerCustomProviders(models, raw.providers ?? {}, modelsPath));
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
