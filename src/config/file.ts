import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { parse as parseToml } from "smol-toml";
import { VALID_THINKING_LEVELS } from "../pi-models.ts";
import type { SandboxNetwork } from "../sandbox/argv.ts";
import { type SkillSource, VALID_SKILL_SOURCES } from "../skills.ts";
import { normalizeProvidersTable } from "./models.ts";
import type { BudgetConfig, PrFilterConfig, RepoOverrideConfig, ShepherdConfigFile } from "./types.ts";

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

export function pickString(...vals: unknown[]): string | undefined {
	for (const v of vals) {
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return undefined;
}

export function pickBool(...vals: unknown[]): boolean | undefined {
	for (const v of vals) {
		if (typeof v === "boolean") return v;
	}
	return undefined;
}

export function pickNumber(...vals: unknown[]): number | undefined {
	for (const v of vals) {
		if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
	}
	return undefined;
}

export function pickStringArray(...vals: unknown[]): readonly string[] | undefined {
	for (const v of vals) {
		if (Array.isArray(v)) {
			return v.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
		}
	}
	return undefined;
}

export function normalizeConfigObject(raw: Record<string, unknown>): ShepherdConfigFile {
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

export function parseSandboxMode(value: string | undefined): "sbx" | "off" | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "sbx" || normalized === "off") return normalized;
	throw new Error(`Invalid sandbox mode "${value}". Expected "sbx" or "off".`);
}

export function parseSandboxNetwork(value: string | undefined): SandboxNetwork | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "deny" || normalized === "off" || normalized === "none") return "deny";
	if (normalized === "registries") return "registries";
	throw new Error(`Invalid sandbox network "${value}". Expected "deny" or "registries".`);
}

export function normalizeRepoOverridesTable(raw: unknown): Record<string, RepoOverrideConfig> | undefined {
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
