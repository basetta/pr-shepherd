import fs from "node:fs";
import path from "node:path";
import { expandHomePath } from "./file.ts";
import type { ShepherdConfig } from "./types.ts";

export function tomlQuote(value: string): string {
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
