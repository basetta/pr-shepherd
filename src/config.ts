import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Models, ModelThinkingLevel, MutableModels } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { ModelRef } from "@earendil-works/pi-durable";
import { parse as parseToml } from "smol-toml";
import {
	createPiCredentialStore,
	type LoadedPiConfig,
	loadPiCustomProviders,
	type PiModelConfig,
	type PiProviderConfig,
	registerCustomProviders,
	resolvePiAgentDir,
	VALID_THINKING_LEVELS,
} from "./pi-models.ts";
import type { SandboxNetwork } from "./sandbox/argv.ts";
import { type SkillSource, VALID_SKILL_SOURCES } from "./skills.ts";

export interface SelectableModel {
	readonly provider: string;
	readonly modelId: string;
	readonly api: string;
	readonly reasoning: boolean;
	readonly tag: string;
}

export interface BudgetConfig {
	/** Maximum cumulative USD spend allowed for a single PR conversation. */
	readonly maxCostPerPr?: number;
	/** Maximum cumulative USD spend allowed for a single repo-level agent run (defaults to maxCostPerPr if unset). */
	readonly maxCostPerRun?: number;
	/** Maximum cumulative USD spend allowed in a single UTC day. */
	readonly maxDailyCost?: number;
	/** Maximum cumulative USD spend allowed across the entire session/DB. */
	readonly maxSessionCost?: number;
}

export interface PrFilterConfig {
	readonly autoReview?: boolean;
	/** Skip auto-reviewing PRs already approved on GitHub by another reviewer (default: true). */
	readonly skipApproved?: boolean;
	/** Skip auto-reviewing PRs authored by the signed-in GitHub user (default: false). */
	readonly skipOwnPrs?: boolean;
	readonly ignoreAuthors?: readonly string[];
	readonly includeAuthors?: readonly string[];
	readonly includeLabels?: readonly string[];
	readonly ignoreLabels?: readonly string[];
}

export interface RepoOverrideConfig {
	readonly model?: ModelRef;
	readonly thinkingLevel?: ModelThinkingLevel;
	readonly postComments?: boolean;
	readonly autoInvestigateCi?: boolean;
	readonly defaultBranch?: string;
	readonly enabledSkills?: readonly string[];
	readonly defaultSkills?: readonly string[];
	readonly filters?: PrFilterConfig;
	readonly reviewPrompt?: string;
	readonly reviewPromptFile?: string;
	readonly sandboxNetwork?: SandboxNetwork;
	readonly sandboxNetworkAllow?: readonly string[];
}

export function resolveRepoOverride(
	overrides: Readonly<Record<string, RepoOverrideConfig>> | undefined,
	ownerRepo: string | undefined,
): RepoOverrideConfig | undefined {
	if (!overrides || !ownerRepo) return undefined;
	return overrides[ownerRepo.trim().toLowerCase()];
}

export function resolveRepoReviewPrompt(
	config: { readonly reviewPrompt?: string; readonly repoOverrides?: Readonly<Record<string, RepoOverrideConfig>> },
	ownerRepo: string | undefined,
): string | undefined {
	const parts: string[] = [];
	if (config.reviewPrompt?.trim()) parts.push(config.reviewPrompt.trim());
	const ov = resolveRepoOverride(config.repoOverrides, ownerRepo);
	if (ov?.reviewPrompt?.trim()) parts.push(ov.reviewPrompt.trim());
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

export function mergePrFilters(
	base: PrFilterConfig | undefined,
	override: PrFilterConfig | undefined,
): PrFilterConfig | undefined {
	if (!base && !override) return undefined;
	if (!override) return base;
	if (!base) return override;
	return {
		...base,
		...override,
	};
}

export interface ShepherdConfigFile {
	readonly dbPath?: string;
	readonly worktreesDir?: string;
	readonly postComments?: boolean;
	readonly pollIntervalMs?: number;
	readonly approvalTtlMs?: number;
	readonly includeDrafts?: boolean;
	readonly autoInvestigateCi?: boolean;
	readonly maxConcurrentReviews?: number;
	readonly maxOpenPrs?: number;
	readonly budget?: BudgetConfig;
	readonly filters?: PrFilterConfig;
	readonly repoOverrides?: Record<string, RepoOverrideConfig>;
	readonly notify?: boolean;
	readonly model?: string;
	readonly thinkingLevel?: ModelThinkingLevel;
	readonly enabledModels?: readonly string[];
	readonly providers?: Record<string, PiProviderConfig>;
	readonly piAgentDir?: string;
	readonly repos?: readonly string[];
	readonly skillDirs?: readonly string[];
	readonly skillSources?: readonly SkillSource[];
	readonly enabledSkills?: readonly string[];
	readonly disabledSkills?: readonly string[];
	readonly reviewPrompt?: string;
	readonly reviewPromptFile?: string;
	/** `sbx` runs agent code in Docker Sandboxes. `off` is an explicit unsandboxed opt-out. */
	readonly sandbox?: "sbx" | "off";
	readonly sandboxNetwork?: SandboxNetwork;
	readonly sandboxNetworkAllow?: readonly string[];
	readonly sandboxAgent?: string;
	readonly sandboxTemplate?: string;
}

export type ConfigValueSource = "cli" | "env" | "config.toml" | "pi" | "sqlite (persisted override)" | "auto";

export interface ShepherdConfigSources {
	readonly model: ConfigValueSource;
	readonly thinkingLevel: ConfigValueSource;
	readonly postComments: ConfigValueSource;
}

export interface ShepherdConfig {
	readonly configPath?: string;
	readonly dbPath: string;
	readonly worktreesDir: string;
	readonly postComments?: boolean;
	readonly explicitPostComments?: boolean;
	readonly pollIntervalMs: number;
	readonly approvalTtlMs: number;
	readonly includeDrafts: boolean;
	readonly autoInvestigateCi?: boolean;
	readonly maxConcurrentReviews?: number;
	readonly maxOpenPrs?: number;
	readonly budget?: BudgetConfig;
	readonly filters?: PrFilterConfig;
	readonly repoOverrides?: Readonly<Record<string, RepoOverrideConfig>>;
	readonly notify?: boolean;
	readonly model: ModelRef;
	readonly explicitModel?: boolean;
	readonly thinkingLevel?: ModelThinkingLevel;
	readonly explicitThinkingLevel?: boolean;
	readonly configSources?: ShepherdConfigSources;
	readonly enabledModels?: readonly string[];
	readonly customProviders?: readonly string[];
	readonly appendSystem?: string;
	readonly reviewPrompt?: string;
	readonly reviewPromptPath?: string;
	readonly initialRepos: readonly string[];
	readonly skillDirs?: readonly string[];
	readonly skillSources?: readonly SkillSource[];
	readonly enabledSkills?: readonly string[];
	readonly disabledSkills?: readonly string[];
	readonly piAgentDir?: string;
	/** Resolved by the CLI. Omitted by in-process callers that should keep host tools. */
	readonly sandbox?: "sbx" | "off";
	readonly sandboxNetwork?: SandboxNetwork;
	readonly sandboxNetworkAllow?: readonly string[];
	readonly sandboxAgent?: string;
	readonly sandboxTemplate?: string;
}

export interface ProviderDetection {
	readonly model: ModelRef;
	readonly configured: boolean;
	readonly source: string;
}

const DEFAULT_PROVIDER_MODELS: readonly {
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
	const models = builtinModels(credentials ? { credentials } : undefined);
	const basePiConfig = loadPiCustomProviders(models, {
		agentDir,
		env: options?.env,
	});

	const configProviders =
		options?.extraProviders && Object.keys(options.extraProviders).length > 0
			? registerCustomProviders(models, options.extraProviders, options.extraProvidersSource ?? "config.toml")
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
		const firstModel = models.getModels(firstProvider)[0];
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

export function expandHomePath(rawPath: string, baseDir: string = process.cwd()): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return os.homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return path.join(os.homedir(), trimmed.slice(2));
	}
	return path.resolve(baseDir, trimmed);
}

export function defaultUserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
	const base = xdgConfigHome ? expandHomePath(xdgConfigHome) : path.join(os.homedir(), ".config");
	return path.join(base, "pr-shepherd", "config.toml");
}

export function defaultUserPromptPath(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(path.dirname(defaultUserConfigPath(env)), "prompt.md");
}

function normalizeProviderModel(entry: unknown): PiModelConfig | undefined {
	if (typeof entry === "string" && entry.trim()) {
		return { id: entry.trim() };
	}
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const obj = entry as Record<string, unknown>;
	const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : undefined;
	if (!id) return undefined;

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

	return {
		id,
		...(typeof obj.name === "string" && obj.name.trim() ? { name: obj.name.trim() } : {}),
		...(typeof obj.api === "string" && obj.api.trim() ? { api: obj.api.trim() } : {}),
		...(typeof obj.base_url === "string" && obj.base_url.trim()
			? { baseUrl: obj.base_url.trim() }
			: typeof obj.baseUrl === "string" && obj.baseUrl.trim()
				? { baseUrl: obj.baseUrl.trim() }
				: {}),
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
}

function normalizeProvidersTable(rawProviders: unknown): Record<string, PiProviderConfig> | undefined {
	if (!rawProviders || typeof rawProviders !== "object" || Array.isArray(rawProviders)) return undefined;
	const result: Record<string, PiProviderConfig> = {};

	for (const [providerId, val] of Object.entries(rawProviders as Record<string, unknown>)) {
		if (!val || typeof val !== "object" || Array.isArray(val)) continue;
		const obj = val as Record<string, unknown>;
		const rawModels = Array.isArray(obj.models) ? obj.models : [];
		const models = rawModels.map(normalizeProviderModel).filter((m): m is PiModelConfig => Boolean(m));
		if (models.length === 0) continue;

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
		const compat =
			obj.compat && typeof obj.compat === "object" && !Array.isArray(obj.compat)
				? (obj.compat as Record<string, unknown>)
				: undefined;

		result[providerId] = {
			...(baseUrl ? { baseUrl } : {}),
			...(apiKey ? { apiKey } : {}),
			...(api ? { api } : {}),
			...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
			...(compat ? { compat } : {}),
			models,
		};
	}

	return Object.keys(result).length > 0 ? result : undefined;
}

function pickString(...vals: unknown[]): string | undefined {
	for (const v of vals) {
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return undefined;
}

function pickBool(...vals: unknown[]): boolean | undefined {
	for (const v of vals) {
		if (typeof v === "boolean") return v;
	}
	return undefined;
}

function pickNumber(...vals: unknown[]): number | undefined {
	for (const v of vals) {
		if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
	}
	return undefined;
}

function pickStringArray(...vals: unknown[]): readonly string[] | undefined {
	for (const v of vals) {
		if (Array.isArray(v)) {
			return v.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
		}
	}
	return undefined;
}

function normalizeConfigObject(raw: Record<string, unknown>): ShepherdConfigFile {
	const storage =
		raw.storage && typeof raw.storage === "object" && !Array.isArray(raw.storage)
			? (raw.storage as Record<string, unknown>)
			: undefined;
	const review =
		raw.review && typeof raw.review === "object" && !Array.isArray(raw.review)
			? (raw.review as Record<string, unknown>)
			: undefined;
	const poller =
		raw.poller && typeof raw.poller === "object" && !Array.isArray(raw.poller)
			? (raw.poller as Record<string, unknown>)
			: undefined;
	const modelTable =
		raw.model && typeof raw.model === "object" && !Array.isArray(raw.model)
			? (raw.model as Record<string, unknown>)
			: undefined;
	const filtersTable =
		raw.filters && typeof raw.filters === "object" && !Array.isArray(raw.filters)
			? (raw.filters as Record<string, unknown>)
			: undefined;
	const budgetTable =
		raw.budget && typeof raw.budget === "object" && !Array.isArray(raw.budget)
			? (raw.budget as Record<string, unknown>)
			: undefined;
	const skillsTable =
		raw.skills && typeof raw.skills === "object" && !Array.isArray(raw.skills)
			? (raw.skills as Record<string, unknown>)
			: undefined;

	const dbPath = pickString(raw.db_path, raw.dbPath, storage?.db_path, storage?.dbPath);
	const worktreesDir = pickString(raw.worktrees_dir, raw.worktreesDir, storage?.worktrees_dir, storage?.worktreesDir);
	const postComments = pickBool(raw.post_comments, raw.postComments, review?.post_comments, review?.postComments);
	const pollIntervalMs = pickNumber(
		raw.poll_interval_ms,
		raw.pollIntervalMs,
		poller?.poll_interval_ms,
		poller?.pollIntervalMs,
	);
	const approvalTtlMs = pickNumber(
		raw.approval_ttl_ms,
		raw.approvalTtlMs,
		review?.approval_ttl_ms,
		review?.approvalTtlMs,
	);
	const includeDrafts = pickBool(raw.include_drafts, raw.includeDrafts, review?.include_drafts, review?.includeDrafts);
	const autoInvestigateCi = pickBool(
		raw.auto_investigate_ci,
		raw.autoInvestigateCi,
		review?.auto_investigate_ci,
		review?.autoInvestigateCi,
	);
	const maxConcurrentReviews = pickNumber(
		raw.max_concurrent_reviews,
		raw.maxConcurrentReviews,
		review?.max_concurrent_reviews,
		review?.maxConcurrentReviews,
	);
	const maxOpenPrs = pickNumber(raw.max_open_prs, raw.maxOpenPrs, poller?.max_open_prs, poller?.maxOpenPrs);
	const maxCostPerPr = pickNumber(
		budgetTable?.max_cost_per_pr,
		budgetTable?.maxCostPerPr,
		raw.max_cost_per_pr,
		raw.maxCostPerPr,
	);
	const maxCostPerRun = pickNumber(
		budgetTable?.max_cost_per_run,
		budgetTable?.maxCostPerRun,
		raw.max_cost_per_run,
		raw.maxCostPerRun,
	);
	const maxDailyCost = pickNumber(
		budgetTable?.max_daily_cost,
		budgetTable?.maxDailyCost,
		raw.max_daily_cost,
		raw.maxDailyCost,
	);
	const maxSessionCost = pickNumber(
		budgetTable?.max_session_cost,
		budgetTable?.maxSessionCost,
		raw.max_session_cost,
		raw.maxSessionCost,
	);
	const budget: BudgetConfig | undefined =
		maxCostPerPr !== undefined ||
		maxCostPerRun !== undefined ||
		maxDailyCost !== undefined ||
		maxSessionCost !== undefined
			? {
					...(maxCostPerPr !== undefined ? { maxCostPerPr } : {}),
					...(maxCostPerRun !== undefined ? { maxCostPerRun } : {}),
					...(maxDailyCost !== undefined ? { maxDailyCost } : {}),
					...(maxSessionCost !== undefined ? { maxSessionCost } : {}),
				}
			: undefined;
	const autoReview = pickBool(
		filtersTable?.auto_review,
		filtersTable?.autoReview,
		raw.auto_review,
		raw.autoReview,
		review?.auto_review,
		review?.autoReview,
	);
	const skipApproved = pickBool(
		filtersTable?.skip_approved,
		filtersTable?.skipApproved,
		raw.skip_approved,
		raw.skipApproved,
		review?.skip_approved,
		review?.skipApproved,
	);
	const skipOwnPrs = pickBool(
		filtersTable?.skip_own_prs,
		filtersTable?.skipOwnPrs,
		raw.skip_own_prs,
		raw.skipOwnPrs,
		review?.skip_own_prs,
		review?.skipOwnPrs,
	);
	const ignoreAuthors = pickStringArray(
		filtersTable?.ignore_authors,
		filtersTable?.ignoreAuthors,
		raw.ignore_authors,
		raw.ignoreAuthors,
	);
	const includeAuthors = pickStringArray(
		filtersTable?.include_authors,
		filtersTable?.includeAuthors,
		raw.include_authors,
		raw.includeAuthors,
	);
	const includeLabels = pickStringArray(
		filtersTable?.include_labels,
		filtersTable?.includeLabels,
		raw.include_labels,
		raw.includeLabels,
	);
	const ignoreLabels = pickStringArray(
		filtersTable?.ignore_labels,
		filtersTable?.ignoreLabels,
		raw.ignore_labels,
		raw.ignoreLabels,
	);
	const filters: PrFilterConfig | undefined =
		autoReview !== undefined ||
		skipApproved !== undefined ||
		skipOwnPrs !== undefined ||
		ignoreAuthors !== undefined ||
		includeAuthors !== undefined ||
		includeLabels !== undefined ||
		ignoreLabels !== undefined
			? {
					...(autoReview !== undefined ? { autoReview } : {}),
					...(skipApproved !== undefined ? { skipApproved } : {}),
					...(skipOwnPrs !== undefined ? { skipOwnPrs } : {}),
					...(ignoreAuthors !== undefined ? { ignoreAuthors } : {}),
					...(includeAuthors !== undefined ? { includeAuthors } : {}),
					...(includeLabels !== undefined ? { includeLabels } : {}),
					...(ignoreLabels !== undefined ? { ignoreLabels } : {}),
				}
			: undefined;
	const notify = pickBool(raw.notify);

	// Support `model = "provider/id"`, `provider` + `model_id`, or `[model]` table (`provider`, `id`).
	let model = pickString(typeof raw.model === "string" ? raw.model : undefined, review?.model);
	if (!model) {
		const prov = pickString(raw.provider, modelTable?.provider);
		const mid = pickString(raw.model_id, raw.modelId, modelTable?.id, modelTable?.model_id, modelTable?.modelId);
		if (prov && mid) {
			model = `${prov}/${mid}`;
		}
	}

	const rawThinking = pickString(
		raw.thinking_level,
		raw.thinkingLevel,
		modelTable?.thinking_level,
		modelTable?.thinkingLevel,
		review?.thinking_level,
		review?.thinkingLevel,
	);
	const thinkingLevel =
		rawThinking && VALID_THINKING_LEVELS.has(rawThinking) ? (rawThinking as ModelThinkingLevel) : undefined;

	const enabledModels = pickStringArray(
		raw.enabled_models,
		raw.enabledModels,
		modelTable?.enabled_models,
		modelTable?.enabledModels,
	);
	const providers = normalizeProvidersTable(raw.providers);
	const repoOverrides = normalizeRepoOverridesTable(raw.repo);
	const piAgentDir = pickString(raw.pi_agent_dir, raw.piAgentDir);
	const repos = pickStringArray(raw.repos);
	const skillDirs = pickStringArray(
		raw.skill_dirs,
		raw.skillDirs,
		skillsTable?.dirs,
		skillsTable?.skill_dirs,
		skillsTable?.skillDirs,
	);
	const rawSkillSources = pickStringArray(
		raw.skill_sources,
		raw.skillSources,
		skillsTable?.sources,
		skillsTable?.skill_sources,
		skillsTable?.skillSources,
	);
	const skillSources = rawSkillSources
		? rawSkillSources.map((s) => s.trim().toLowerCase()).filter((s): s is SkillSource => VALID_SKILL_SOURCES.has(s))
		: undefined;
	const enabledSkills = pickStringArray(
		raw.enabled_skills,
		raw.enabledSkills,
		skillsTable?.enabled,
		skillsTable?.enabled_skills,
		skillsTable?.enabledSkills,
	);
	const disabledSkills = pickStringArray(
		raw.disabled_skills,
		raw.disabledSkills,
		skillsTable?.disabled,
		skillsTable?.disabled_skills,
		skillsTable?.disabledSkills,
	);
	const sandboxTable =
		raw.sandbox && typeof raw.sandbox === "object" && !Array.isArray(raw.sandbox)
			? (raw.sandbox as Record<string, unknown>)
			: undefined;
	const sandbox = parseSandboxMode(
		pickString(typeof raw.sandbox === "string" ? raw.sandbox : undefined, sandboxTable?.mode, sandboxTable?.sandbox),
	);
	const sandboxNetwork = parseSandboxNetwork(
		pickString(raw.sandbox_network, raw.sandboxNetwork, sandboxTable?.network, sandboxTable?.sandbox_network),
	);
	const sandboxNetworkAllow = pickStringArray(
		raw.sandbox_network_allow,
		raw.sandboxNetworkAllow,
		sandboxTable?.allow,
		sandboxTable?.network_allow,
	);
	const sandboxAgent = pickString(raw.sandbox_agent, raw.sandboxAgent, sandboxTable?.agent);
	const sandboxTemplate = pickString(
		raw.sandbox_template,
		raw.sandboxTemplate,
		sandboxTable?.template,
		sandboxTable?.image,
	);
	const reviewPrompt = pickString(raw.review_prompt, raw.reviewPrompt, review?.review_prompt, review?.reviewPrompt);
	const reviewPromptFile = pickString(
		raw.review_prompt_file,
		raw.reviewPromptFile,
		review?.review_prompt_file,
		review?.reviewPromptFile,
	);

	return {
		...(dbPath !== undefined ? { dbPath } : {}),
		...(worktreesDir !== undefined ? { worktreesDir } : {}),
		...(postComments !== undefined ? { postComments } : {}),
		...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
		...(approvalTtlMs !== undefined ? { approvalTtlMs } : {}),
		...(includeDrafts !== undefined ? { includeDrafts } : {}),
		...(autoInvestigateCi !== undefined ? { autoInvestigateCi } : {}),
		...(maxConcurrentReviews !== undefined ? { maxConcurrentReviews } : {}),
		...(maxOpenPrs !== undefined ? { maxOpenPrs } : {}),
		...(budget !== undefined ? { budget } : {}),
		...(filters !== undefined ? { filters } : {}),
		...(repoOverrides !== undefined ? { repoOverrides } : {}),
		...(notify !== undefined ? { notify } : {}),
		...(model !== undefined ? { model } : {}),
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		...(enabledModels !== undefined ? { enabledModels } : {}),
		...(providers !== undefined ? { providers } : {}),
		...(piAgentDir !== undefined ? { piAgentDir } : {}),
		...(repos !== undefined ? { repos } : {}),
		...(skillDirs !== undefined ? { skillDirs } : {}),
		...(skillSources && skillSources.length > 0 ? { skillSources } : {}),
		...(enabledSkills !== undefined ? { enabledSkills } : {}),
		...(disabledSkills !== undefined ? { disabledSkills } : {}),
		...(reviewPrompt !== undefined ? { reviewPrompt } : {}),
		...(reviewPromptFile !== undefined ? { reviewPromptFile } : {}),
		...(sandbox !== undefined ? { sandbox } : {}),
		...(sandboxNetwork !== undefined ? { sandboxNetwork } : {}),
		...(sandboxNetworkAllow !== undefined ? { sandboxNetworkAllow } : {}),
		...(sandboxAgent !== undefined ? { sandboxAgent } : {}),
		...(sandboxTemplate !== undefined ? { sandboxTemplate } : {}),
	};
}

function parseSandboxMode(value: string | undefined): "sbx" | "off" | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "sbx" || normalized === "off") return normalized;
	throw new Error(`Invalid sandbox mode "${value}". Expected "sbx" or "off".`);
}

function parseSandboxNetwork(value: string | undefined): SandboxNetwork | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "deny" || normalized === "off" || normalized === "none") return "deny";
	if (normalized === "registries") return "registries";
	throw new Error(`Invalid sandbox network "${value}". Expected "deny" or "registries".`);
}

function normalizeRepoOverridesTable(raw: unknown): Record<string, RepoOverrideConfig> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const result: Record<string, RepoOverrideConfig> = {};

	const parseModelRef = (entry: Record<string, unknown>): ModelRef | undefined => {
		const rawModel = pickString(typeof entry.model === "string" ? entry.model : undefined);
		if (rawModel?.includes("/")) {
			const slash = rawModel.indexOf("/");
			return { provider: rawModel.slice(0, slash), modelId: rawModel.slice(slash + 1) };
		}
		const prov = pickString(entry.provider);
		const mid = pickString(entry.model_id, entry.modelId);
		if (prov && mid) return { provider: prov, modelId: mid };
		return undefined;
	};

	const parseEntry = (ownerRepoKey: string, val: unknown): void => {
		if (!val || typeof val !== "object" || Array.isArray(val)) return;
		const entry = val as Record<string, unknown>;
		const filtersTable =
			entry.filters && typeof entry.filters === "object" && !Array.isArray(entry.filters)
				? (entry.filters as Record<string, unknown>)
				: undefined;

		const model = parseModelRef(entry);
		const rawThinking = pickString(entry.thinking_level, entry.thinkingLevel);
		const thinkingLevel =
			rawThinking && VALID_THINKING_LEVELS.has(rawThinking) ? (rawThinking as ModelThinkingLevel) : undefined;
		const postComments = pickBool(entry.post_comments, entry.postComments);
		const autoInvestigateCi = pickBool(entry.auto_investigate_ci, entry.autoInvestigateCi);
		const defaultBranch = pickString(entry.default_branch, entry.defaultBranch);
		const enabledSkills = pickStringArray(entry.enabled_skills, entry.enabledSkills);
		const defaultSkills = pickStringArray(entry.default_skills, entry.defaultSkills);
		const reviewPrompt = pickString(entry.review_prompt, entry.reviewPrompt);
		const reviewPromptFile = pickString(entry.review_prompt_file, entry.reviewPromptFile);
		const sandboxNetwork = parseSandboxNetwork(pickString(entry.sandbox_network, entry.sandboxNetwork));
		const sandboxNetworkAllow = pickStringArray(entry.sandbox_network_allow, entry.sandboxNetworkAllow);

		const autoReview = pickBool(
			filtersTable?.auto_review,
			filtersTable?.autoReview,
			entry.auto_review,
			entry.autoReview,
		);
		const skipApproved = pickBool(
			filtersTable?.skip_approved,
			filtersTable?.skipApproved,
			entry.skip_approved,
			entry.skipApproved,
		);
		const skipOwnPrs = pickBool(
			filtersTable?.skip_own_prs,
			filtersTable?.skipOwnPrs,
			entry.skip_own_prs,
			entry.skipOwnPrs,
		);
		const ignoreAuthors = pickStringArray(
			filtersTable?.ignore_authors,
			filtersTable?.ignoreAuthors,
			entry.ignore_authors,
			entry.ignoreAuthors,
		);
		const includeAuthors = pickStringArray(
			filtersTable?.include_authors,
			filtersTable?.includeAuthors,
			entry.include_authors,
			entry.includeAuthors,
		);
		const includeLabels = pickStringArray(
			filtersTable?.include_labels,
			filtersTable?.includeLabels,
			entry.include_labels,
			entry.includeLabels,
		);
		const ignoreLabels = pickStringArray(
			filtersTable?.ignore_labels,
			filtersTable?.ignoreLabels,
			entry.ignore_labels,
			entry.ignoreLabels,
		);
		const filters: PrFilterConfig | undefined =
			autoReview !== undefined ||
			skipApproved !== undefined ||
			skipOwnPrs !== undefined ||
			ignoreAuthors !== undefined ||
			includeAuthors !== undefined ||
			includeLabels !== undefined ||
			ignoreLabels !== undefined
				? {
						...(autoReview !== undefined ? { autoReview } : {}),
						...(skipApproved !== undefined ? { skipApproved } : {}),
						...(skipOwnPrs !== undefined ? { skipOwnPrs } : {}),
						...(ignoreAuthors !== undefined ? { ignoreAuthors } : {}),
						...(includeAuthors !== undefined ? { includeAuthors } : {}),
						...(includeLabels !== undefined ? { includeLabels } : {}),
						...(ignoreLabels !== undefined ? { ignoreLabels } : {}),
					}
				: undefined;

		if (
			model !== undefined ||
			thinkingLevel !== undefined ||
			postComments !== undefined ||
			autoInvestigateCi !== undefined ||
			defaultBranch !== undefined ||
			enabledSkills !== undefined ||
			defaultSkills !== undefined ||
			filters !== undefined ||
			reviewPrompt !== undefined ||
			reviewPromptFile !== undefined ||
			sandboxNetwork !== undefined ||
			sandboxNetworkAllow !== undefined
		) {
			result[ownerRepoKey.trim().toLowerCase()] = {
				...(model !== undefined ? { model } : {}),
				...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
				...(postComments !== undefined ? { postComments } : {}),
				...(autoInvestigateCi !== undefined ? { autoInvestigateCi } : {}),
				...(defaultBranch !== undefined ? { defaultBranch } : {}),
				...(enabledSkills !== undefined ? { enabledSkills } : {}),
				...(defaultSkills !== undefined ? { defaultSkills } : {}),
				...(filters !== undefined ? { filters } : {}),
				...(reviewPrompt !== undefined ? { reviewPrompt } : {}),
				...(reviewPromptFile !== undefined ? { reviewPromptFile } : {}),
				...(sandboxNetwork !== undefined ? { sandboxNetwork } : {}),
				...(sandboxNetworkAllow !== undefined ? { sandboxNetworkAllow } : {}),
			};
		}
	};

	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (!v || typeof v !== "object" || Array.isArray(v)) continue;
		if (k.includes("/")) {
			// Quoted key syntax: [repo."owner/repo"]
			parseEntry(k, v);
		} else {
			// Nested table syntax: [repo.owner.repo]
			for (const [subKey, subVal] of Object.entries(v as Record<string, unknown>)) {
				parseEntry(`${k}/${subKey}`, subVal);
			}
		}
	}

	return Object.keys(result).length > 0 ? result : undefined;
}

export function loadConfigFile(options?: {
	readonly configPath?: string;
	readonly cwd?: string;
	readonly env?: NodeJS.ProcessEnv;
}): { readonly path?: string; readonly data: ShepherdConfigFile } {
	const cwd = options?.cwd ?? process.cwd();
	const env = options?.env ?? process.env;
	const explicitRaw = options?.configPath?.trim() || env.PR_SHEPHERD_CONFIG?.trim();

	let resolvedPath: string | undefined;
	if (explicitRaw) {
		resolvedPath = expandHomePath(explicitRaw, cwd);
		if (!fs.existsSync(resolvedPath)) {
			throw new Error(`Config file not found: ${resolvedPath}`);
		}
	} else {
		const xdgPath = defaultUserConfigPath(env);
		if (fs.existsSync(xdgPath)) {
			resolvedPath = xdgPath;
		}
	}

	if (!resolvedPath) {
		return { data: {} };
	}

	let parsed: unknown;
	try {
		const rawText = fs.readFileSync(resolvedPath, "utf8");
		parsed = resolvedPath.toLowerCase().endsWith(".json") ? JSON.parse(rawText) : parseToml(rawText);
	} catch (err) {
		throw new Error(`Failed to parse config file ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Config file ${resolvedPath} must contain a TOML table.`);
	}
	return { path: resolvedPath, data: normalizeConfigObject(parsed as Record<string, unknown>) };
}

function tomlQuote(value: string): string {
	return JSON.stringify(value);
}

export function writeStarterConfig(
	targetPath: string,
	current?: Partial<ShepherdConfig>,
	options?: { readonly force?: boolean },
): string {
	const resolved = expandHomePath(targetPath);
	if (fs.existsSync(resolved) && !options?.force) {
		throw new Error(`Config file already exists at ${resolved} (pass --force to overwrite).`);
	}
	const dbPath = current?.dbPath ?? ".pr-shepherd/shepherd.sqlite";
	const worktreesDir = current?.worktreesDir ?? ".pr-shepherd/worktrees";
	const postComments = current?.postComments ?? false;
	const pollIntervalMs = current?.pollIntervalMs ?? 60_000;
	const approvalTtlMs = current?.approvalTtlMs ?? 24 * 60 * 60 * 1000;
	const includeDrafts = current?.includeDrafts ?? false;
	const maxConcurrentReviews = current?.maxConcurrentReviews ?? 3;
	const notify = current?.notify ?? false;
	const modelLine = current?.model
		? `model = ${tomlQuote(`${current.model.provider}/${current.model.modelId}`)}`
		: `# model = "anthropic/claude-sonnet-5-5"`;
	const thinkingLine = current?.thinkingLevel
		? `thinking_level = ${tomlQuote(current.thinkingLevel)}`
		: `# thinking_level = "medium"   # off | minimal | low | medium | high | xhigh | max`;
	const enabledModels = current?.enabledModels ? [...current.enabledModels] : [];
	const enabledModelsBlock =
		enabledModels.length > 0
			? `enabled_models = [\n${enabledModels.map((m) => `  ${tomlQuote(m)},`).join("\n")}\n]`
			: `# enabled_models = [\n#   "anthropic/claude-sonnet-5-5",\n# ]`;
	const repos = current?.initialRepos ? [...current.initialRepos] : [];
	const reposBlock =
		repos.length > 0
			? `repos = [\n${repos.map((r) => `  ${tomlQuote(r)},`).join("\n")}\n]`
			: `repos = [\n  # "/path/to/local/git/repo",\n]`;
	const formatStrArray = (vals: readonly string[]) => `[${vals.map((v) => tomlQuote(v)).join(", ")}]`;
	const filters = current?.filters;
	const filtersLines = [
		"# Optional: selective PR watching & auto-review filter rules",
		filters ? "[filters]" : "# [filters]",
		filters?.autoReview !== undefined
			? `auto_review = ${filters.autoReview}`
			: "# auto_review = true   # set false to track PRs as queued and review on demand (r / review <pr>)",
		filters?.skipApproved !== undefined
			? `skip_approved = ${filters.skipApproved}`
			: "# skip_approved = true # skip auto-reviewing PRs already approved on GitHub (set false to review anyway)",
		filters?.skipOwnPrs !== undefined
			? `skip_own_prs = ${filters.skipOwnPrs}`
			: "# skip_own_prs = false # set true to skip auto-reviewing your own PRs",
		filters?.ignoreAuthors
			? `ignore_authors = ${formatStrArray(filters.ignoreAuthors)}`
			: '# ignore_authors = ["dependabot[bot]", "renovate[bot]"]',
		filters?.includeAuthors ? `include_authors = ${formatStrArray(filters.includeAuthors)}` : "# include_authors = []",
		filters?.includeLabels ? `include_labels = ${formatStrArray(filters.includeLabels)}` : "# include_labels = []",
		filters?.ignoreLabels
			? `ignore_labels = ${formatStrArray(filters.ignoreLabels)}`
			: '# ignore_labels = ["wip", "do-not-review"]',
	];
	const budget = current?.budget;
	const budgetLines = [
		"# Optional: cost guardrails in USD (auto-reviews skip & running agents stop when exceeded)",
		budget ? "[budget]" : "# [budget]",
		budget?.maxCostPerPr !== undefined ? `max_cost_per_pr = ${budget.maxCostPerPr}` : "# max_cost_per_pr = 0.50",
		budget?.maxCostPerRun !== undefined ? `max_cost_per_run = ${budget.maxCostPerRun}` : "# max_cost_per_run = 1.00",
		budget?.maxDailyCost !== undefined ? `max_daily_cost = ${budget.maxDailyCost}` : "# max_daily_cost = 2.50",
		budget?.maxSessionCost !== undefined ? `max_session_cost = ${budget.maxSessionCost}` : "# max_session_cost = 5.00",
	];
	const hasSkillsCfg = Boolean(
		current?.skillDirs?.length ||
			current?.skillSources?.length ||
			current?.enabledSkills?.length ||
			current?.disabledSkills?.length,
	);
	const skillsLines = [
		"# Optional: SKILL.md discovery & filtering for repo-level agents (bodies load lazily only when selected)",
		hasSkillsCfg ? "[skills]" : "# [skills]",
		current?.skillDirs?.length
			? `dirs = ${formatStrArray(current.skillDirs)}`
			: '# dirs = ["~/.config/pr-shepherd/skills"]',
		current?.skillSources?.length
			? `sources = ${formatStrArray(current.skillSources)}`
			: '# sources = ["repo", "config", "user", "pi", "claude"]',
		current?.enabledSkills?.length
			? `enabled = ${formatStrArray(current.enabledSkills)}`
			: "# enabled = []   # optional allowlist of skill names",
		current?.disabledSkills?.length
			? `disabled = ${formatStrArray(current.disabledSkills)}`
			: "# disabled = []  # optional denylist of skill names",
	];

	const tomlText = [
		"# PR Shepherd configuration (TOML)",
		"# Default path: $XDG_CONFIG_HOME/pr-shepherd/config.toml (~/.config/pr-shepherd/config.toml)",
		"",
		"# SQLite database and isolated PR worktrees location (supports ~/ and relative paths)",
		`db_path = ${tomlQuote(dbPath)}`,
		`worktrees_dir = ${tomlQuote(worktreesDir)}`,
		"",
		"# Whether the agent should draft/post review comments on GitHub PRs.",
		"# Default is false (local-only reviews). Set to true to enable approval-gated post_github_review.",
		`post_comments = ${postComments}`,
		"",
		"# Agent code execution. Default sbx runs bash and file tools inside Docker Sandboxes.",
		'# sandbox = "off" keeps unsandboxed host tools and prints a warning.',
		'# sandbox = "sbx"',
		'# sandbox_network = "deny"          # or "registries" to opt into package-registry egress',
		'# sandbox_network_allow = []        # extra allowed hosts when sandbox_network = "registries"',
		'# sandbox_agent = "shell"',
		'# sandbox_template = ""            # optional sbx --template image',
		"",
		"# Polling & review execution settings",
		`poll_interval_ms = ${pollIntervalMs}`,
		`approval_ttl_ms = ${approvalTtlMs}`,
		`include_drafts = ${includeDrafts}`,
		current?.autoInvestigateCi
			? `auto_investigate_ci = true`
			: "# auto_investigate_ci = false # opt-in: auto-steer agent with logs when CI fails",
		`max_concurrent_reviews = ${maxConcurrentReviews}`,
		`notify = ${notify}`,
		"",
		"# Default LLM model & reasoning effort",
		modelLine,
		thinkingLine,
		enabledModelsBlock,
		'# pi_agent_dir = "~/.pi/agent"',
		"",
		"# Local git repositories to watch automatically on startup",
		reposBlock,
		"",
		...filtersLines,
		"",
		...budgetLines,
		"",
		...skillsLines,
		"",
		"# Optional: define custom OpenAI/Anthropic/Gemini-compatible proxy providers directly here",
		"# [providers.my-proxy]",
		'# base_url = "https://llm-proxy.example.com/v1"',
		'# api_key = "MY_PROXY_API_KEY"  # env var name (checked first) or literal key',
		'# api = "openai-completions"    # openai-completions | openai-responses | anthropic-messages | google-generative-ai',
		"# [[providers.my-proxy.models]]",
		'# id = "anthropic--claude-4.6-sonnet"',
		'# api = "anthropic-messages"',
		"# reasoning = true",
		"",
	].join("\n");

	fs.mkdirSync(path.dirname(resolved), { recursive: true });
	fs.writeFileSync(resolved, tomlText, "utf8");
	return resolved;
}

export const CLI_VALUE_FLAGS: ReadonlySet<string> = new Set([
	"--config",
	"-c",
	"--repo",
	"-r",
	"--db",
	"--worktrees",
	"--poll-ms",
	"--max-concurrency",
	"--max-open-prs",
	"--max-cost-per-pr",
	"--max-cost-per-run",
	"--max-daily-cost",
	"--max-session-cost",
	"--sandbox",
	"--sandbox-network",
	"--sandbox-agent",
	"--sandbox-template",
	"--pi-agent-dir",
	"--skill-dir",
	"--thinking",
	"--thinking-level",
	"--model",
]);

export const CLI_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
	"--help",
	"-h",
	"--version",
	"-v",
	"--repl",
	"--json",
	"--force",
	"--skip-preflight",
	"--init-config",
	"--no-comment",
	"--no-comments",
	"--comment",
	"--comments",
	"--notify",
	"--include-drafts",
	"--auto-investigate-ci",
	"--no-auto-investigate-ci",
	"--no-auto-review",
	"--auto-review",
]);

/** Expand `--flag=value` / `-c=value` tokens into separate `[flag, value]` entries (stopping at `--`). */
export function normalizeCliArgv(argv: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") {
			out.push(...argv.slice(i));
			break;
		}
		if (arg.startsWith("-") && arg.length > 2) {
			const eq = arg.indexOf("=");
			if (eq > 0) {
				const flag = arg.slice(0, eq);
				const value = arg.slice(eq + 1);
				if (CLI_BOOLEAN_FLAGS.has(flag) && flag !== "--init-config") {
					throw new Error(`Option ${flag} does not accept a value. Run 'pr-shepherd --help' to see available options.`);
				}
				out.push(flag, value);
				continue;
			}
		}
		out.push(arg);
	}
	return out;
}

export function extractPositionalArgs(rawArgv: readonly string[]): string[] {
	const argv = normalizeCliArgv(rawArgv);
	const out: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") {
			out.push(...argv.slice(i + 1));
			break;
		}
		if (CLI_VALUE_FLAGS.has(arg)) {
			i++;
			continue;
		}
		if (arg === "--init-config") {
			if (argv[i + 1] && !argv[i + 1]!.startsWith("-")) i++;
			continue;
		}
		if (arg.startsWith("-")) continue;
		out.push(arg);
	}
	return out;
}

export function loadShepherdRuntimeConfig(
	rawArgv: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	options?: { readonly cwd?: string },
): {
	readonly config: ShepherdConfig;
	readonly detection: ProviderDetection;
	readonly models: MutableModels;
	readonly piConfig: LoadedPiConfig;
} {
	const argv = normalizeCliArgv(rawArgv);
	const cwd = options?.cwd ?? process.cwd();
	let cliConfigPath: string | undefined;
	let cliPiDir: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--") break;
		if (argv[i] === "--config" || argv[i] === "-c") {
			const next = argv[++i];
			if (next) cliConfigPath = next;
		} else if (argv[i] === "--pi-agent-dir") {
			const next = argv[++i];
			if (next) cliPiDir = expandHomePath(next, cwd);
		}
	}

	const preloadedFile = loadConfigFile({ configPath: cliConfigPath, cwd, env });
	const fileDir = preloadedFile.path ? path.dirname(preloadedFile.path) : cwd;
	const filePiDir = preloadedFile.data.piAgentDir ? expandHomePath(preloadedFile.data.piAgentDir, fileDir) : undefined;
	const effectivePiDir =
		cliPiDir ??
		(env.PI_CODING_AGENT_DIR?.trim() ? expandHomePath(env.PI_CODING_AGENT_DIR, cwd) : undefined) ??
		filePiDir;

	const { models, piConfig } = createConfiguredModels({
		piAgentDir: effectivePiDir,
		env,
		extraProviders: preloadedFile.data.providers,
		extraProvidersSource: preloadedFile.path,
		extraEnabledModels: preloadedFile.data.enabledModels,
	});
	const { config, detection } = parseCliConfig(argv, env, piConfig, models, { cwd, preloadedFile });
	return { config, detection, models, piConfig };
}

export function parseCliConfig(
	rawArgv: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	piConfig?: LoadedPiConfig,
	models?: MutableModels,
	options?: {
		readonly cwd?: string;
		readonly preloadedFile?: { readonly path?: string; readonly data: ShepherdConfigFile };
	},
): {
	readonly config: ShepherdConfig;
	readonly detection: ProviderDetection;
} {
	const argv = normalizeCliArgv(rawArgv);
	const cwd = options?.cwd ?? process.cwd();

	let cliConfigPath: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--") break;
		if (argv[i] === "--config" || argv[i] === "-c") {
			const next = argv[++i];
			if (next) cliConfigPath = next;
		}
	}

	const loadedFile = options?.preloadedFile ?? loadConfigFile({ configPath: cliConfigPath, cwd, env });
	const fileDir = loadedFile.path ? path.dirname(loadedFile.path) : cwd;
	const file = loadedFile.data;

	const repos: string[] = [];
	const cliSkillDirs: string[] = [];
	const seenRepos = new Set<string>();
	const addRepoPath = (raw: string, base: string) => {
		const resolved = expandHomePath(raw, base);
		if (!seenRepos.has(resolved)) {
			seenRepos.add(resolved);
			repos.push(resolved);
		}
	};
	if (Array.isArray(file.repos)) {
		for (const r of file.repos) {
			if (typeof r === "string" && r.trim()) addRepoPath(r, fileDir);
		}
	}

	let dbPathExplicit = false;
	let dbPath = path.resolve(cwd, ".pr-shepherd/shepherd.sqlite");
	if (typeof file.dbPath === "string" && file.dbPath.trim()) {
		dbPath = expandHomePath(file.dbPath, fileDir);
		dbPathExplicit = true;
	}
	if (env.PR_SHEPHERD_DB?.trim()) {
		dbPath = expandHomePath(env.PR_SHEPHERD_DB, cwd);
		dbPathExplicit = true;
	}

	let worktreesExplicit = false;
	let worktreesDir = path.resolve(cwd, ".pr-shepherd/worktrees");
	if (typeof file.worktreesDir === "string" && file.worktreesDir.trim()) {
		worktreesDir = expandHomePath(file.worktreesDir, fileDir);
		worktreesExplicit = true;
	}
	if (env.PR_SHEPHERD_WORKTREES_DIR?.trim()) {
		worktreesDir = expandHomePath(env.PR_SHEPHERD_WORKTREES_DIR, cwd);
		worktreesExplicit = true;
	}

	let postComments = false;
	let explicitPostComments = false;
	let postCommentsSource: ConfigValueSource = "auto";
	if (typeof file.postComments === "boolean") {
		postComments = file.postComments;
		explicitPostComments = true;
		postCommentsSource = "config.toml";
	}
	const envPostComments = parseOptionalBool(env.PR_SHEPHERD_POST_COMMENTS);
	if (envPostComments !== undefined) {
		postComments = envPostComments;
		explicitPostComments = true;
		postCommentsSource = "env";
	}

	let pollIntervalMs = parsePositiveInt(
		env.PR_SHEPHERD_POLL_MS,
		typeof file.pollIntervalMs === "number" && file.pollIntervalMs > 0 ? Math.floor(file.pollIntervalMs) : 60 * 1000,
	);
	const approvalTtlMs = parsePositiveInt(
		env.PR_SHEPHERD_APPROVAL_TTL_MS,
		typeof file.approvalTtlMs === "number" && file.approvalTtlMs > 0
			? Math.floor(file.approvalTtlMs)
			: 24 * 60 * 60 * 1000,
	);
	const envIncludeDrafts = parseOptionalBool(env.PR_SHEPHERD_INCLUDE_DRAFTS);
	let includeDrafts = envIncludeDrafts ?? Boolean(file.includeDrafts);
	const envAutoInvestigateCi = parseOptionalBool(env.PR_SHEPHERD_AUTO_INVESTIGATE_CI);
	let autoInvestigateCi = envAutoInvestigateCi ?? Boolean(file.autoInvestigateCi);
	let maxConcurrentReviews = parsePositiveInt(
		env.PR_SHEPHERD_MAX_CONCURRENCY,
		typeof file.maxConcurrentReviews === "number" && file.maxConcurrentReviews > 0
			? Math.floor(file.maxConcurrentReviews)
			: 3,
	);
	let maxOpenPrs = parsePositiveInt(
		env.PR_SHEPHERD_MAX_OPEN_PRS,
		typeof file.maxOpenPrs === "number" && file.maxOpenPrs > 0 ? Math.floor(file.maxOpenPrs) : 200,
	);
	let maxCostPerPr = parseOptionalPositiveFloat(env.PR_SHEPHERD_MAX_COST_PER_PR) ?? file.budget?.maxCostPerPr;
	let maxCostPerRun = parseOptionalPositiveFloat(env.PR_SHEPHERD_MAX_COST_PER_RUN) ?? file.budget?.maxCostPerRun;
	let maxDailyCost = parseOptionalPositiveFloat(env.PR_SHEPHERD_MAX_DAILY_COST) ?? file.budget?.maxDailyCost;
	let maxSessionCost = parseOptionalPositiveFloat(env.PR_SHEPHERD_MAX_SESSION_COST) ?? file.budget?.maxSessionCost;
	let autoReviewFilter: boolean | undefined = file.filters?.autoReview;
	const envAutoReview = parseOptionalBool(env.PR_SHEPHERD_AUTO_REVIEW);
	if (envAutoReview !== undefined) {
		autoReviewFilter = envAutoReview;
	}
	const envNotify = parseOptionalBool(env.PR_SHEPHERD_NOTIFY);
	let notify = envNotify ?? Boolean(file.notify);
	let piAgentDir: string | undefined =
		typeof file.piAgentDir === "string" && file.piAgentDir.trim()
			? expandHomePath(file.piAgentDir, fileDir)
			: undefined;

	let detection = detectModelFromEnv(env, piConfig, models);
	let model: ModelRef = detection.model;
	let explicitModel = Boolean(env.PR_SHEPHERD_PROVIDER?.trim() || env.PR_SHEPHERD_MODEL?.trim());
	let modelSource: ConfigValueSource = explicitModel
		? "env"
		: piConfig?.defaultModel ||
				(piConfig && piConfig.loadedProviders.length > 0 && models?.getModels(piConfig.loadedProviders[0]!)[0])
			? "pi"
			: "auto";

	if (!explicitModel && typeof file.model === "string" && file.model.includes("/")) {
		const slash = file.model.indexOf("/");
		model = { provider: file.model.slice(0, slash).trim(), modelId: file.model.slice(slash + 1).trim() };
		detection = { model, configured: true, source: loadedFile.path ?? "config file" };
		explicitModel = true;
		modelSource = "config.toml";
	}

	let thinkingLevel: ModelThinkingLevel | undefined = file.thinkingLevel ?? piConfig?.defaultThinkingLevel;
	let explicitThinkingLevel = Boolean(file.thinkingLevel);
	let thinkingLevelSource: ConfigValueSource = file.thinkingLevel
		? "config.toml"
		: piConfig?.defaultThinkingLevel
			? "pi"
			: "auto";
	const envThinking = env.PR_SHEPHERD_THINKING_LEVEL?.trim();
	if (envThinking && VALID_THINKING_LEVELS.has(envThinking)) {
		thinkingLevel = envThinking as ModelThinkingLevel;
		explicitThinkingLevel = true;
		thinkingLevelSource = "env";
	}

	let sandboxMode: "sbx" | "off" = file.sandbox ?? "sbx";
	let sandboxNetwork: SandboxNetwork = file.sandboxNetwork ?? "deny";
	const sandboxNetworkAllow = file.sandboxNetworkAllow ? [...file.sandboxNetworkAllow] : [];
	let sandboxAgent = file.sandboxAgent;
	let sandboxTemplate = file.sandboxTemplate;
	const envSandbox = parseSandboxMode(env.PR_SHEPHERD_SANDBOX);
	if (envSandbox) sandboxMode = envSandbox;
	const envSandboxNetwork = parseSandboxNetwork(env.PR_SHEPHERD_SANDBOX_NETWORK);
	if (envSandboxNetwork) sandboxNetwork = envSandboxNetwork;
	if (env.PR_SHEPHERD_SBX_AGENT?.trim()) sandboxAgent = env.PR_SHEPHERD_SBX_AGENT.trim();
	if (env.PR_SHEPHERD_SBX_TEMPLATE?.trim()) sandboxTemplate = env.PR_SHEPHERD_SBX_TEMPLATE.trim();

	const requireFlagValue = (flag: string, idx: number): string => {
		const next = argv[idx];
		if (next === undefined || next === "") {
			throw new Error(`Missing value for ${flag}.`);
		}
		return next;
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") break;
		if (arg === "--config" || arg === "-c") {
			requireFlagValue(arg, ++i);
		} else if (arg === "--repo" || arg === "-r") {
			addRepoPath(requireFlagValue(arg, ++i), cwd);
		} else if (arg === "--db") {
			dbPath = expandHomePath(requireFlagValue(arg, ++i), cwd);
			dbPathExplicit = true;
		} else if (arg === "--worktrees") {
			worktreesDir = expandHomePath(requireFlagValue(arg, ++i), cwd);
			worktreesExplicit = true;
		} else if (arg === "--no-comment" || arg === "--no-comments") {
			postComments = false;
			explicitPostComments = true;
			postCommentsSource = "cli";
		} else if (arg === "--comment" || arg === "--comments") {
			postComments = true;
			explicitPostComments = true;
			postCommentsSource = "cli";
		} else if (arg === "--poll-ms") {
			pollIntervalMs = parsePositiveInt(requireFlagValue(arg, ++i), pollIntervalMs);
		} else if (arg === "--max-concurrency") {
			maxConcurrentReviews = parsePositiveInt(requireFlagValue(arg, ++i), maxConcurrentReviews);
		} else if (arg === "--max-open-prs") {
			maxOpenPrs = parsePositiveInt(requireFlagValue(arg, ++i), maxOpenPrs);
		} else if (arg === "--max-cost-per-pr") {
			const parsed = parseOptionalPositiveFloat(requireFlagValue(arg, ++i));
			if (parsed !== undefined) maxCostPerPr = parsed;
		} else if (arg === "--max-cost-per-run") {
			const parsed = parseOptionalPositiveFloat(requireFlagValue(arg, ++i));
			if (parsed !== undefined) maxCostPerRun = parsed;
		} else if (arg === "--max-daily-cost") {
			const parsed = parseOptionalPositiveFloat(requireFlagValue(arg, ++i));
			if (parsed !== undefined) maxDailyCost = parsed;
		} else if (arg === "--max-session-cost") {
			const parsed = parseOptionalPositiveFloat(requireFlagValue(arg, ++i));
			if (parsed !== undefined) maxSessionCost = parsed;
		} else if (arg === "--notify") {
			notify = true;
		} else if (arg === "--pi-agent-dir") {
			piAgentDir = expandHomePath(requireFlagValue(arg, ++i), cwd);
		} else if (arg === "--skill-dir") {
			const next = requireFlagValue(arg, ++i).trim();
			if (next) cliSkillDirs.push(expandHomePath(next, cwd));
		} else if (arg === "--thinking" || arg === "--thinking-level") {
			const next = requireFlagValue(arg, ++i).trim();
			if (!VALID_THINKING_LEVELS.has(next)) {
				throw new Error(
					`Invalid value for ${arg}: "${next}". Expected one of: ${[...VALID_THINKING_LEVELS].join(", ")}.`,
				);
			}
			thinkingLevel = next as ModelThinkingLevel;
			explicitThinkingLevel = true;
			thinkingLevelSource = "cli";
		} else if (arg === "--model") {
			const next = requireFlagValue(arg, ++i);
			const slash = next.indexOf("/");
			if (slash <= 0 || slash >= next.length - 1) {
				throw new Error(`Invalid value for --model: "${next}". Expected <provider>/<model-id>.`);
			}
			model = { provider: next.slice(0, slash), modelId: next.slice(slash + 1) };
			detection = { model, configured: true, source: "--model flag" };
			explicitModel = true;
			modelSource = "cli";
		} else if (arg === "--include-drafts") {
			includeDrafts = true;
		} else if (arg === "--auto-investigate-ci") {
			autoInvestigateCi = true;
		} else if (arg === "--no-auto-investigate-ci") {
			autoInvestigateCi = false;
		} else if (arg === "--no-auto-review") {
			autoReviewFilter = false;
		} else if (arg === "--auto-review") {
			autoReviewFilter = true;
		} else if (arg === "--sandbox") {
			const next = argv[++i];
			if (!next) throw new Error('Missing value for --sandbox. Expected "sbx" or "off".');
			const parsed = parseSandboxMode(next);
			if (parsed) sandboxMode = parsed;
		} else if (arg === "--sandbox-network") {
			const next = argv[++i];
			if (!next) throw new Error('Missing value for --sandbox-network. Expected "deny" or "registries".');
			const parsed = parseSandboxNetwork(next);
			if (parsed) sandboxNetwork = parsed;
		} else if (arg === "--sandbox-agent") {
			const next = requireFlagValue(arg, ++i).trim();
			if (next) sandboxAgent = next;
		} else if (arg === "--sandbox-template") {
			const next = requireFlagValue(arg, ++i).trim();
			if (next) sandboxTemplate = next;
		} else if (arg === "--init-config") {
			if (argv[i + 1] && !argv[i + 1]!.startsWith("-")) i++;
		} else if (CLI_BOOLEAN_FLAGS.has(arg)) {
			// CLI-only flags handled by src/cli.ts (e.g. --repl, --json, --force, --skip-preflight).
		} else if (arg.startsWith("-") && arg.length > 1) {
			throw new Error(`Unknown option: ${arg}. Run 'pr-shepherd --help' to see available options.`);
		}
	}

	// If dbPath was customized without an explicit worktreesDir, place worktrees alongside the DB.
	if (dbPathExplicit && !worktreesExplicit) {
		worktreesDir = path.join(path.dirname(dbPath), "worktrees");
	}

	const budget: BudgetConfig | undefined =
		maxCostPerPr !== undefined ||
		maxCostPerRun !== undefined ||
		maxDailyCost !== undefined ||
		maxSessionCost !== undefined
			? {
					...(maxCostPerPr !== undefined ? { maxCostPerPr } : {}),
					...(maxCostPerRun !== undefined ? { maxCostPerRun } : {}),
					...(maxDailyCost !== undefined ? { maxDailyCost } : {}),
					...(maxSessionCost !== undefined ? { maxSessionCost } : {}),
				}
			: undefined;

	const filters: PrFilterConfig | undefined =
		autoReviewFilter !== undefined ||
		file.filters?.skipApproved !== undefined ||
		file.filters?.skipOwnPrs !== undefined ||
		file.filters?.ignoreAuthors !== undefined ||
		file.filters?.includeAuthors !== undefined ||
		file.filters?.includeLabels !== undefined ||
		file.filters?.ignoreLabels !== undefined
			? {
					...(file.filters ?? {}),
					...(autoReviewFilter !== undefined ? { autoReview: autoReviewFilter } : {}),
				}
			: undefined;

	const readPromptFileIfPresent = (candidatePath: string | undefined): string | undefined => {
		if (!candidatePath) return undefined;
		try {
			if (!fs.existsSync(candidatePath)) return undefined;
			const text = fs.readFileSync(candidatePath, "utf8").trim();
			return text || undefined;
		} catch {
			return undefined;
		}
	};

	const resolvedGlobalPromptPath = file.reviewPromptFile
		? expandHomePath(file.reviewPromptFile, fileDir)
		: defaultUserPromptPath(env);
	const globalPromptFromFile = readPromptFileIfPresent(resolvedGlobalPromptPath);
	const globalPromptParts = [globalPromptFromFile, file.reviewPrompt?.trim()].filter((s): s is string => Boolean(s));
	const reviewPrompt = globalPromptParts.length > 0 ? globalPromptParts.join("\n\n") : undefined;
	const reviewPromptPath = globalPromptFromFile ? resolvedGlobalPromptPath : undefined;

	let resolvedRepoOverrides: Record<string, RepoOverrideConfig> | undefined;
	if (file.repoOverrides) {
		resolvedRepoOverrides = {};
		for (const [repoKey, ov] of Object.entries(file.repoOverrides)) {
			const ovFile = ov.reviewPromptFile ? expandHomePath(ov.reviewPromptFile, fileDir) : undefined;
			const ovFileText = readPromptFileIfPresent(ovFile);
			const ovParts = [ovFileText, ov.reviewPrompt?.trim()].filter((s): s is string => Boolean(s));
			const combinedOvPrompt = ovParts.length > 0 ? ovParts.join("\n\n") : undefined;
			resolvedRepoOverrides[repoKey] = {
				...ov,
				...(combinedOvPrompt !== undefined ? { reviewPrompt: combinedOvPrompt } : {}),
			};
		}
	}

	const enabledModels = [...new Set([...(file.enabledModels ?? []), ...(piConfig?.enabledModels ?? [])])];
	const customProviders = piConfig?.configProviders;
	const envSkillDirs = env.PR_SHEPHERD_SKILL_DIRS?.trim()
		? env.PR_SHEPHERD_SKILL_DIRS.split(path.delimiter === ":" ? /[:,]/ : /[;,]/)
				.map((s) => s.trim())
				.filter(Boolean)
				.map((d) => expandHomePath(d, cwd))
		: [];
	const fileSkillDirs = file.skillDirs ? file.skillDirs.map((d) => expandHomePath(d, fileDir)) : [];
	const mergedSkillDirs = [...new Set([...cliSkillDirs, ...envSkillDirs, ...fileSkillDirs])];
	const skillDirs = mergedSkillDirs.length > 0 ? mergedSkillDirs : undefined;

	return {
		config: {
			...(loadedFile.path ? { configPath: loadedFile.path } : {}),
			dbPath,
			worktreesDir,
			postComments,
			explicitPostComments,
			pollIntervalMs,
			approvalTtlMs,
			includeDrafts,
			...(autoInvestigateCi ? { autoInvestigateCi: true } : {}),
			maxConcurrentReviews,
			maxOpenPrs,
			...(budget ? { budget } : {}),
			...(filters ? { filters } : {}),
			...(resolvedRepoOverrides ? { repoOverrides: resolvedRepoOverrides } : {}),
			notify,
			model,
			explicitModel,
			...(thinkingLevel ? { thinkingLevel } : {}),
			...(explicitThinkingLevel ? { explicitThinkingLevel } : {}),
			configSources: {
				model: modelSource,
				thinkingLevel: thinkingLevelSource,
				postComments: postCommentsSource,
			},
			...(enabledModels.length > 0 ? { enabledModels } : {}),
			...(customProviders && customProviders.length > 0 ? { customProviders } : {}),
			appendSystem: piConfig?.appendSystem,
			...(reviewPrompt ? { reviewPrompt } : {}),
			...(reviewPromptPath ? { reviewPromptPath } : {}),
			initialRepos: repos,
			...(skillDirs && skillDirs.length > 0 ? { skillDirs } : {}),
			...(file.skillSources && file.skillSources.length > 0 ? { skillSources: file.skillSources } : {}),
			...(file.enabledSkills && file.enabledSkills.length > 0 ? { enabledSkills: file.enabledSkills } : {}),
			...(file.disabledSkills && file.disabledSkills.length > 0 ? { disabledSkills: file.disabledSkills } : {}),
			piAgentDir,
			sandbox: sandboxMode,
			sandboxNetwork,
			...(sandboxNetworkAllow.length > 0 ? { sandboxNetworkAllow } : {}),
			...(sandboxAgent ? { sandboxAgent } : {}),
			...(sandboxTemplate ? { sandboxTemplate } : {}),
		},
		detection,
	};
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

function parsePositiveInt(value: string | undefined, fallback: number): number {
	if (!value) return fallback;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseOptionalPositiveFloat(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Number.parseFloat(value.trim());
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseOptionalBool(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	const norm = value.trim().toLowerCase();
	if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
	if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
	return undefined;
}
