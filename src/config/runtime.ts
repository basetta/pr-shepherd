import fs from "node:fs";
import path from "node:path";
import type { ModelThinkingLevel, MutableModels } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { type LoadedPiConfig, VALID_THINKING_LEVELS } from "../pi-models.ts";
import type { SandboxNetwork } from "../sandbox/argv.ts";
import {
	defaultUserPromptPath,
	expandHomePath,
	loadConfigFile,
	parseSandboxMode,
	parseSandboxNetwork,
} from "./file.ts";
import { CLI_BOOLEAN_FLAGS, normalizeCliArgv } from "./flags.ts";
import { createConfiguredModels, detectModelFromEnv } from "./models.ts";
import type {
	BudgetConfig,
	ConfigValueSource,
	PrFilterConfig,
	ProviderDetection,
	RepoOverrideConfig,
	ShepherdConfig,
	ShepherdConfigFile,
} from "./types.ts";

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

export function parsePositiveInt(value: string | undefined, fallback: number): number {
	if (!value) return fallback;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseOptionalPositiveFloat(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Number.parseFloat(value.trim());
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function parseOptionalBool(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	const norm = value.trim().toLowerCase();
	if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
	if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
	return undefined;
}
