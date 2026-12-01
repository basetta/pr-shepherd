import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import type { ModelThinkingLevel, Models, MutableModels } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { ModelRef } from "@earendil-works/pi-durable";
import { createPiCredentialStore, loadPiCustomProviders, resolvePiAgentDir, type LoadedPiConfig } from "./pi-models.ts";

export interface SelectableModel {
	readonly provider: string;
	readonly modelId: string;
	readonly api: string;
	readonly reasoning: boolean;
	readonly tag: string;
}

export interface ShepherdConfigFile {
	readonly dbPath?: string;
	readonly worktreesDir?: string;
	readonly postComments?: boolean;
	readonly pollIntervalMs?: number;
	readonly approvalTtlMs?: number;
	readonly includeDrafts?: boolean;
	readonly maxConcurrentReviews?: number;
	readonly notify?: boolean;
	readonly model?: string;
	readonly piAgentDir?: string;
	readonly repos?: readonly string[];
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
	readonly maxConcurrentReviews?: number;
	readonly notify?: boolean;
	readonly model: ModelRef;
	readonly explicitModel?: boolean;
	readonly thinkingLevel?: ModelThinkingLevel;
	readonly appendSystem?: string;
	readonly initialRepos: readonly string[];
	readonly piAgentDir?: string;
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
}): { readonly models: MutableModels; readonly piConfig: LoadedPiConfig } {
	const agentDir = options?.piAgentDir ?? resolvePiAgentDir(options?.env);
	const credentials = createPiCredentialStore(agentDir);
	const models = builtinModels(credentials ? { credentials } : undefined);
	const piConfig = loadPiCustomProviders(models, {
		agentDir,
		env: options?.env,
	});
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

	const pickString = (...vals: unknown[]): string | undefined => {
		for (const v of vals) {
			if (typeof v === "string" && v.trim()) return v;
		}
		return undefined;
	};
	const pickBool = (...vals: unknown[]): boolean | undefined => {
		for (const v of vals) {
			if (typeof v === "boolean") return v;
		}
		return undefined;
	};
	const pickNumber = (...vals: unknown[]): number | undefined => {
		for (const v of vals) {
			if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
		}
		return undefined;
	};
	const pickStringArray = (...vals: unknown[]): readonly string[] | undefined => {
		for (const v of vals) {
			if (Array.isArray(v)) {
				return v.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
			}
		}
		return undefined;
	};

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
	const maxConcurrentReviews = pickNumber(
		raw.max_concurrent_reviews,
		raw.maxConcurrentReviews,
		review?.max_concurrent_reviews,
		review?.maxConcurrentReviews,
	);
	const notify = pickBool(raw.notify);
	const model = pickString(raw.model, review?.model);
	const piAgentDir = pickString(raw.pi_agent_dir, raw.piAgentDir);
	const repos = pickStringArray(raw.repos);

	return {
		...(dbPath !== undefined ? { dbPath } : {}),
		...(worktreesDir !== undefined ? { worktreesDir } : {}),
		...(postComments !== undefined ? { postComments } : {}),
		...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
		...(approvalTtlMs !== undefined ? { approvalTtlMs } : {}),
		...(includeDrafts !== undefined ? { includeDrafts } : {}),
		...(maxConcurrentReviews !== undefined ? { maxConcurrentReviews } : {}),
		...(notify !== undefined ? { notify } : {}),
		...(model !== undefined ? { model } : {}),
		...(piAgentDir !== undefined ? { piAgentDir } : {}),
		...(repos !== undefined ? { repos } : {}),
	};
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
		throw new Error(
			`Failed to parse config file ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`,
		);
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
	const postComments = current?.postComments ?? true;
	const pollIntervalMs = current?.pollIntervalMs ?? 60_000;
	const approvalTtlMs = current?.approvalTtlMs ?? 24 * 60 * 60 * 1000;
	const includeDrafts = current?.includeDrafts ?? false;
	const maxConcurrentReviews = current?.maxConcurrentReviews ?? 3;
	const notify = current?.notify ?? false;
	const modelLine = current?.model
		? `model = ${tomlQuote(`${current.model.provider}/${current.model.modelId}`)}`
		: `# model = "anthropic/claude-sonnet-5-5"`;
	const repos = current?.initialRepos ? [...current.initialRepos] : [];
	const reposBlock =
		repos.length > 0
			? `repos = [\n${repos.map((r) => `  ${tomlQuote(r)},`).join("\n")}\n]`
			: `repos = [\n  # "/path/to/local/git/repo",\n]`;

	const tomlText = [
		"# PR Shepherd configuration (TOML)",
		"# Default path: $XDG_CONFIG_HOME/pr-shepherd/config.toml (~/.config/pr-shepherd/config.toml)",
		"",
		"# SQLite database and isolated PR worktrees location (supports ~/ and relative paths)",
		`db_path = ${tomlQuote(dbPath)}`,
		`worktrees_dir = ${tomlQuote(worktreesDir)}`,
		"",
		"# Whether the agent should draft/post review comments on GitHub PRs.",
		"# Set to false for local-only reviews (disables post_github_review).",
		`post_comments = ${postComments}`,
		"",
		"# Polling & review execution settings",
		`poll_interval_ms = ${pollIntervalMs}`,
		`approval_ttl_ms = ${approvalTtlMs}`,
		`include_drafts = ${includeDrafts}`,
		`max_concurrent_reviews = ${maxConcurrentReviews}`,
		`notify = ${notify}`,
		"",
		"# Default LLM model (provider/model-id)",
		modelLine,
		"",
		"# Local git repositories to watch automatically on startup",
		reposBlock,
		"",
	].join("\n");

	fs.mkdirSync(path.dirname(resolved), { recursive: true });
	fs.writeFileSync(resolved, tomlText, "utf8");
	return resolved;
}

export function parseCliConfig(
	argv: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	piConfig?: LoadedPiConfig,
	models?: MutableModels,
	options?: { readonly cwd?: string },
): {
	readonly config: ShepherdConfig;
	readonly detection: ProviderDetection;
} {
	const cwd = options?.cwd ?? process.cwd();

	let cliConfigPath: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--config" || argv[i] === "-c") {
			const next = argv[++i];
			if (next) cliConfigPath = next;
		}
	}

	const loadedFile = loadConfigFile({ configPath: cliConfigPath, cwd, env });
	const fileDir = loadedFile.path ? path.dirname(loadedFile.path) : cwd;
	const file = loadedFile.data;

	const repos: string[] = [];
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

	let postComments = true;
	let explicitPostComments = false;
	if (typeof file.postComments === "boolean") {
		postComments = file.postComments;
		explicitPostComments = true;
	}
	const envPostComments = parseOptionalBool(env.PR_SHEPHERD_POST_COMMENTS);
	if (envPostComments !== undefined) {
		postComments = envPostComments;
		explicitPostComments = true;
	}

	let pollIntervalMs = parsePositiveInt(
		env.PR_SHEPHERD_POLL_MS,
		typeof file.pollIntervalMs === "number" && file.pollIntervalMs > 0 ? Math.floor(file.pollIntervalMs) : 60 * 1000,
	);
	let approvalTtlMs = parsePositiveInt(
		env.PR_SHEPHERD_APPROVAL_TTL_MS,
		typeof file.approvalTtlMs === "number" && file.approvalTtlMs > 0
			? Math.floor(file.approvalTtlMs)
			: 24 * 60 * 60 * 1000,
	);
	const envIncludeDrafts = parseOptionalBool(env.PR_SHEPHERD_INCLUDE_DRAFTS);
	let includeDrafts = envIncludeDrafts ?? Boolean(file.includeDrafts);
	let maxConcurrentReviews = parsePositiveInt(
		env.PR_SHEPHERD_MAX_CONCURRENCY,
		typeof file.maxConcurrentReviews === "number" && file.maxConcurrentReviews > 0
			? Math.floor(file.maxConcurrentReviews)
			: 3,
	);
	const envNotify = parseOptionalBool(env.PR_SHEPHERD_NOTIFY);
	let notify = envNotify ?? Boolean(file.notify);
	let piAgentDir: string | undefined =
		typeof file.piAgentDir === "string" && file.piAgentDir.trim() ? expandHomePath(file.piAgentDir, fileDir) : undefined;

	let detection = detectModelFromEnv(env, piConfig, models);
	let model: ModelRef = detection.model;
	let explicitModel = Boolean(env.PR_SHEPHERD_PROVIDER?.trim() || env.PR_SHEPHERD_MODEL?.trim());

	if (!explicitModel && typeof file.model === "string" && file.model.includes("/")) {
		const slash = file.model.indexOf("/");
		model = { provider: file.model.slice(0, slash).trim(), modelId: file.model.slice(slash + 1).trim() };
		detection = { model, configured: true, source: loadedFile.path ?? "config file" };
		explicitModel = true;
	}

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--config" || arg === "-c") {
			i++;
		} else if (arg === "--repo" || arg === "-r") {
			const next = argv[++i];
			if (next) addRepoPath(next, cwd);
		} else if (arg === "--db") {
			const next = argv[++i];
			if (next) {
				dbPath = expandHomePath(next, cwd);
				dbPathExplicit = true;
			}
		} else if (arg === "--worktrees") {
			const next = argv[++i];
			if (next) {
				worktreesDir = expandHomePath(next, cwd);
				worktreesExplicit = true;
			}
		} else if (arg === "--no-comment" || arg === "--no-comments") {
			postComments = false;
			explicitPostComments = true;
		} else if (arg === "--comment" || arg === "--comments") {
			postComments = true;
			explicitPostComments = true;
		} else if (arg === "--poll-ms") {
			const next = argv[++i];
			if (next) pollIntervalMs = parsePositiveInt(next, pollIntervalMs);
		} else if (arg === "--max-concurrency") {
			const next = argv[++i];
			if (next) maxConcurrentReviews = parsePositiveInt(next, maxConcurrentReviews);
		} else if (arg === "--notify") {
			notify = true;
		} else if (arg === "--pi-agent-dir") {
			const next = argv[++i];
			if (next) piAgentDir = expandHomePath(next, cwd);
		} else if (arg === "--model") {
			const next = argv[++i];
			if (next && next.includes("/")) {
				const slash = next.indexOf("/");
				model = { provider: next.slice(0, slash), modelId: next.slice(slash + 1) };
				detection = { model, configured: true, source: "--model flag" };
				explicitModel = true;
			}
		} else if (arg === "--include-drafts") {
			includeDrafts = true;
		}
	}

	// If dbPath was customized without an explicit worktreesDir, place worktrees alongside the DB.
	if (dbPathExplicit && !worktreesExplicit) {
		worktreesDir = path.join(path.dirname(dbPath), "worktrees");
	}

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
			maxConcurrentReviews,
			notify,
			model,
			explicitModel,
			thinkingLevel: piConfig?.defaultThinkingLevel,
			appendSystem: piConfig?.appendSystem,
			initialRepos: repos,
			piAgentDir,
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

	// 1. Models explicitly enabled in ~/.pi/agent/settings.json
	for (const spec of piConfig.enabledModels) {
		const slash = spec.indexOf("/");
		if (slash <= 0) continue;
		const provider = spec.slice(0, slash);
		const modelId = spec.slice(slash + 1);
		const found = models.getModel(provider, modelId);
		if (!found) continue;
		addModel(provider, modelId, found.api, Boolean(found.reasoning), `enabled · ${found.api}`);
	}

	// 2. Models from custom proxy providers in ~/.pi/agent/models.json
	for (const provider of piConfig.loadedProviders) {
		for (const m of models.getModels(provider)) {
			addModel(provider, m.id, m.api, Boolean(m.reasoning), `proxy · ${m.api}`);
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

function parseOptionalBool(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	const norm = value.trim().toLowerCase();
	if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
	if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
	return undefined;
}
