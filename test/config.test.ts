import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	collectAvailableModels,
	createConfiguredModels,
	detectModelFromEnv,
	extractPositionalArgs,
	loadConfigFile,
	loadShepherdRuntimeConfig,
	mergePrFilters,
	normalizeCliArgv,
	parseCliConfig,
	resolveRepoOverride,
	writeStarterConfig,
} from "../src/config.ts";
import {
	buildReviewPrompt,
	checkBudgetExceeded,
	formatBudgetInline,
	parseBudgetInput,
	shouldAutoReviewPr,
} from "../src/extension.ts";
import type { GitHubAdapter } from "../src/git.ts";
import { envReferenceName } from "../src/pi-models.ts";
import { runStartupPreflight } from "../src/preflight.ts";
import { PrShepherd } from "../src/shepherd.ts";
import { createTempGitRepo, execFileAsync, waitUntil } from "./helpers.ts";

test("Pi models.json loader: registers hai-proxy and hai-proxy-openai with mixed APIs and default model", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-pi-config-"));
	try {
		await fs.writeFile(
			path.join(tmpDir, "models.json"),
			JSON.stringify({
				providers: {
					"hai-proxy": {
						baseUrl: "http://localhost:6655/anthropic",
						apiKey: "test-proxy-key",
						api: "anthropic-messages",
						compat: { supportsEagerToolInputStreaming: false },
						models: [
							{
								id: "anthropic--claude-4.6-sonnet",
								reasoning: true,
								input: ["text", "image"],
								contextWindow: 1000000,
								maxTokens: 64000,
							},
						],
					},
					"hai-proxy-openai": {
						baseUrl: "http://localhost:6655/openai/v1",
						apiKey: "test-proxy-key",
						api: "openai-completions",
						models: [
							{ id: "gpt-5.6-luna", input: ["text", "image"], maxTokensField: "max_completion_tokens" },
							{
								id: "gpt-6-astra",
								api: "openai-responses",
								reasoning: true,
								input: ["text", "image"],
								contextWindow: 200000,
								maxTokens: 100000,
							},
						],
					},
				},
			}),
		);
		await fs.writeFile(
			path.join(tmpDir, "settings.json"),
			JSON.stringify({
				defaultProvider: "hai-proxy",
				defaultModel: "anthropic--claude-4.6-sonnet",
				defaultThinkingLevel: "medium",
				enabledModels: ["hai-proxy/anthropic--claude-4.6-sonnet", "hai-proxy-openai/gpt-6-astra"],
			}),
		);
		await fs.writeFile(
			path.join(tmpDir, "auth.json"),
			JSON.stringify({
				"github-copilot": { type: "oauth", refresh: "r", access: "a", expires: Date.now() + 60_000 },
			}),
		);
		await fs.writeFile(path.join(tmpDir, "APPEND_SYSTEM.md"), "Use short sentences and active voice.\n");

		const { models, piConfig } = createConfiguredModels({ piAgentDir: tmpDir, env: {} });
		assert.deepEqual(piConfig.loadedProviders, ["hai-proxy", "hai-proxy-openai"]);
		assert.deepEqual(piConfig.authProviders, ["github-copilot"]);
		assert.deepEqual(piConfig.defaultModel, { provider: "hai-proxy", modelId: "anthropic--claude-4.6-sonnet" });
		assert.equal(piConfig.defaultThinkingLevel, "medium");
		assert.deepEqual(piConfig.enabledModels, [
			"hai-proxy/anthropic--claude-4.6-sonnet",
			"hai-proxy-openai/gpt-6-astra",
		]);
		assert.equal(piConfig.appendSystem, "Use short sentences and active voice.");

		const sonnet = models.getModel("hai-proxy", "anthropic--claude-4.6-sonnet");
		assert.ok(sonnet);
		assert.equal(sonnet.api, "anthropic-messages");
		assert.equal(sonnet.baseUrl, "http://localhost:6655/anthropic");
		assert.equal((sonnet.compat as Record<string, unknown> | undefined)?.supportsEagerToolInputStreaming, false);

		const luna = models.getModel("hai-proxy-openai", "gpt-5.6-luna");
		assert.equal(luna?.api, "openai-completions");
		assert.equal((luna?.compat as Record<string, unknown> | undefined)?.maxTokensField, "max_completion_tokens");

		const astra = models.getModel("hai-proxy-openai", "gpt-6-astra");
		assert.equal(astra?.api, "openai-responses");

		const auth = await models.getAuth("hai-proxy");
		assert.equal(auth?.auth.apiKey, "test-proxy-key");

		const detected = detectModelFromEnv({}, piConfig, models);
		assert.equal(detected.configured, true);
		assert.deepEqual(detected.model, { provider: "hai-proxy", modelId: "anthropic--claude-4.6-sonnet" });
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
test("config.toml full model config: [providers.*], thinking_level, enabled_models, and pi_agent_dir boot order", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-model-cfg-"));
	try {
		const fakePiDir = path.join(tmpDir, "custom-pi-agent");
		await fs.mkdir(fakePiDir, { recursive: true });
		await fs.writeFile(
			path.join(fakePiDir, "models.json"),
			JSON.stringify({
				providers: {
					"pi-proxy": {
						baseUrl: "https://pi-proxy.example/v1",
						apiKey: "PI_PROXY_KEY",
						api: "openai-completions",
						models: [{ id: "pi-model-1", name: "Pi Model 1", reasoning: true }],
					},
				},
			}),
			"utf8",
		);
		await fs.writeFile(
			path.join(fakePiDir, "settings.json"),
			JSON.stringify({
				defaultProvider: "pi-proxy",
				defaultModel: "pi-model-1",
				defaultThinkingLevel: "low",
				enabledModels: ["pi-proxy/pi-model-1"],
			}),
			"utf8",
		);

		const xdgConfigHome = path.join(tmpDir, "xdg-config");
		const cfgDir = path.join(xdgConfigHome, "pr-shepherd");
		await fs.mkdir(cfgDir, { recursive: true });
		const cfgPath = path.join(cfgDir, "config.toml");
		await fs.writeFile(
			cfgPath,
			[
				`pi_agent_dir = ${JSON.stringify(fakePiDir)}`,
				`model = "my-proxy/claude-sonnet-4-6"`,
				`thinking_level = "medium"`,
				`enabled_models = ["my-proxy/claude-sonnet-4-6", "shorthand/fast-model"]`,
				``,
				`[providers.my-proxy]`,
				`base_url = "https://my-proxy.example/v1"`,
				`api_key = "MY_PROXY_API_KEY"`,
				`api = "anthropic-messages"`,
				``,
				`[[providers.my-proxy.models]]`,
				`id = "claude-sonnet-4-6"`,
				`name = "Claude 4.6 Sonnet"`,
				`reasoning = true`,
				`context_window = 200000`,
				`max_tokens = 16384`,
				`cost = { input = 3, output = 15, cache_read = 0.3, cache_write = 3.75 }`,
				``,
				`[providers.shorthand]`,
				`base_url = "https://shorthand.example/v1"`,
				`api_key = "SHORTHAND_KEY"`,
				`models = ["fast-model"]`,
			].join("\n"),
			"utf8",
		);

		const env: NodeJS.ProcessEnv = {
			XDG_CONFIG_HOME: xdgConfigHome,
			HOME: tmpDir,
			MY_PROXY_API_KEY: "secret-proxy-token",
			SHORTHAND_KEY: "secret-shorthand-token",
		};

		// 1) loadShepherdRuntimeConfig loads config.toml first -> picks up pi_agent_dir AND [providers.*]
		const rt = loadShepherdRuntimeConfig([], env);
		assert.equal(rt.piConfig.agentDir, fakePiDir);
		assert.ok(rt.piConfig.loadedProviders.includes("pi-proxy"), "loads pi_agent_dir providers");
		assert.ok(rt.piConfig.loadedProviders.includes("my-proxy"), "loads config.toml providers");
		assert.ok(rt.piConfig.loadedProviders.includes("shorthand"), "loads shorthand provider");
		assert.deepEqual(rt.piConfig.configProviders, ["my-proxy", "shorthand"]);

		assert.deepEqual(rt.config.model, { provider: "my-proxy", modelId: "claude-sonnet-4-6" });
		assert.equal(rt.config.explicitModel, true);
		assert.equal(rt.config.thinkingLevel, "medium");
		assert.deepEqual(rt.config.enabledModels, [
			"my-proxy/claude-sonnet-4-6",
			"shorthand/fast-model",
			"pi-proxy/pi-model-1",
		]);
		assert.deepEqual(rt.config.customProviders, ["my-proxy", "shorthand"]);
		assert.equal(rt.detection.configured, true);

		// Verify registered model metadata from [providers.my-proxy]
		const registered = rt.models.getModel("my-proxy", "claude-sonnet-4-6");
		assert.ok(registered, "custom provider model should be registered in Models registry");
		assert.equal(registered.api, "anthropic-messages");
		assert.equal(registered.reasoning, true);
		assert.equal(registered.contextWindow, 200000);
		assert.equal(registered.maxTokens, 16384);
		assert.equal(registered.cost.input, 3);
		assert.equal(registered.cost.cacheRead, 0.3);

		// Verify string shorthand provider model
		const shorthandModel = rt.models.getModel("shorthand", "fast-model");
		assert.ok(shorthandModel, "shorthand model should be registered");
		assert.equal(shorthandModel.api, "openai-completions");

		// 2) collectAvailableModels pins enabled_models first and tags config.toml providers
		const available = await collectAvailableModels(rt.models, rt.piConfig, rt.config.model);
		assert.equal(available[0]?.provider, "my-proxy");
		assert.equal(available[0]?.modelId, "claude-sonnet-4-6");
		assert.ok(available[0]?.tag.startsWith("enabled · "), `expected enabled tag, got: ${available[0]?.tag}`);
		assert.equal(available[1]?.provider, "shorthand");
		assert.equal(available[1]?.modelId, "fast-model");
		// pi-proxy/pi-model-1 from pi_agent_dir's settings.json enabledModels should also be present
		assert.ok(available.some((m) => m.provider === "pi-proxy" && m.modelId === "pi-model-1"));

		// 3) Env and CLI overrides for thinking_level and model
		const envOverride = loadShepherdRuntimeConfig([], {
			...env,
			PR_SHEPHERD_THINKING_LEVEL: "xhigh",
		});
		assert.equal(envOverride.config.thinkingLevel, "xhigh");

		const cliOverride = loadShepherdRuntimeConfig(["--thinking", "high", "--model", "shorthand/fast-model"], {
			...env,
			PR_SHEPHERD_THINKING_LEVEL: "xhigh",
		});
		assert.equal(cliOverride.config.thinkingLevel, "high");
		assert.deepEqual(cliOverride.config.model, { provider: "shorthand", modelId: "fast-model" });

		// 4) writeStarterConfig round-trips model, thinking_level, enabled_models
		const starterPath = path.join(tmpDir, "starter.toml");
		writeStarterConfig(starterPath, rt.config);
		const reloaded = loadConfigFile({ configPath: starterPath }).data;
		assert.equal(reloaded.model, "my-proxy/claude-sonnet-4-6");
		assert.equal(reloaded.thinkingLevel, "medium");
		assert.deepEqual(reloaded.enabledModels, [
			"my-proxy/claude-sonnet-4-6",
			"shorthand/fast-model",
			"pi-proxy/pi-model-1",
		]);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
test("config.toml parses [filters] and shouldAutoReviewPr evaluates author/label/auto_review rules", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-filters-cfg-"));
	try {
		const cfgPath = path.join(tmpDir, "config.toml");
		await fs.writeFile(
			cfgPath,
			[
				"[filters]",
				"auto_review = false",
				'ignore_authors = ["dependabot[bot]", "Renovate[bot]"]',
				'include_authors = ["alice", "bob"]',
				'include_labels = ["needs-review"]',
				'ignore_labels = ["wip", "do-not-review"]',
			].join("\n"),
			"utf8",
		);

		const loaded = loadConfigFile({ configPath: cfgPath, env: {} });
		assert.deepEqual(loaded.data.filters, {
			autoReview: false,
			ignoreAuthors: ["dependabot[bot]", "Renovate[bot]"],
			includeAuthors: ["alice", "bob"],
			includeLabels: ["needs-review"],
			ignoreLabels: ["wip", "do-not-review"],
		});

		const parsedOverride = parseCliConfig(["--config", cfgPath, "--auto-review"], {});
		assert.equal(parsedOverride.config.filters?.autoReview, true);
		assert.deepEqual(parsedOverride.config.filters?.ignoreAuthors, ["dependabot[bot]", "Renovate[bot]"]);

		// Unit checks on shouldAutoReviewPr
		assert.equal(shouldAutoReviewPr({ author: "alice" }, { autoReview: false }).autoReview, false);
		assert.equal(
			shouldAutoReviewPr({ author: "Dependabot[bot]" }, { ignoreAuthors: ["dependabot[bot]"] }).autoReview,
			false,
		);
		assert.equal(shouldAutoReviewPr({ author: "charlie" }, { includeAuthors: ["alice", "bob"] }).autoReview, false);
		assert.equal(shouldAutoReviewPr({ author: "Alice" }, { includeAuthors: ["alice", "bob"] }).autoReview, true);
		assert.equal(
			shouldAutoReviewPr({ author: "alice", labels: ["bug", "WIP"] }, { ignoreLabels: ["wip"] }).autoReview,
			false,
		);
		assert.equal(
			shouldAutoReviewPr({ author: "alice", labels: ["bug"] }, { includeLabels: ["needs-review"] }).autoReview,
			false,
		);
		assert.equal(
			shouldAutoReviewPr({ author: "alice", labels: ["Needs-Review"] }, { includeLabels: ["needs-review"] }).autoReview,
			true,
		);
		// Approved on GitHub by another reviewer skips auto-review by default, unless skipApproved: false
		const peerApproved = shouldAutoReviewPr({
			author: "alice",
			approvedBy: ["bob"],
		});
		assert.equal(peerApproved.autoReview, false);
		assert.match(peerApproved.reason ?? "", /approved on GitHub by @bob/);
		assert.equal(shouldAutoReviewPr({ author: "alice", reviewDecision: "APPROVED" }).autoReview, false);
		assert.equal(
			shouldAutoReviewPr({ author: "alice", approvedBy: ["bob"], reviewDecision: "APPROVED" }, { skipApproved: false })
				.autoReview,
			true,
		);

		// Starter config writes [filters] cleanly and round-trips through loadConfigFile
		const starterPath = path.join(tmpDir, "starter.toml");
		writeStarterConfig(starterPath, parsedOverride.config);
		const roundTripped = loadConfigFile({ configPath: starterPath, env: {} });
		assert.equal(roundTripped.data.filters?.autoReview, true);
		assert.deepEqual(roundTripped.data.filters?.ignoreLabels, ["wip", "do-not-review"]);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
test("PR Shepherd: setThinkingLevel persists to SQLite, updates conversations, and reports configSources with override precedence", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-thinking-"));
	try {
		const repoPath = path.join(tmpDir, "repo");
		await fs.mkdir(repoPath, { recursive: true });
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		// 1) Check parseCliConfig configSources tracking across config.toml, env, and cli
		const cfgPath = path.join(tmpDir, "config.toml");
		await fs.writeFile(
			cfgPath,
			['model = "faux/reviewer-1"', 'thinking_level = "low"', "post_comments = false"].join("\n"),
			"utf8",
		);
		const fromToml = parseCliConfig(["--config", cfgPath], {});
		assert.equal(fromToml.config.configSources?.model, "config.toml");
		assert.equal(fromToml.config.configSources?.thinkingLevel, "config.toml");
		assert.equal(fromToml.config.configSources?.postComments, "config.toml");
		assert.equal(fromToml.config.explicitThinkingLevel, true);

		const fromEnv = parseCliConfig(["--config", cfgPath], {
			PR_SHEPHERD_THINKING_LEVEL: "high",
			PR_SHEPHERD_POST_COMMENTS: "1",
		});
		assert.equal(fromEnv.config.thinkingLevel, "high");
		assert.equal(fromEnv.config.configSources?.thinkingLevel, "env");
		assert.equal(fromEnv.config.configSources?.postComments, "env");

		const fromCli = parseCliConfig(
			["--config", cfgPath, "--thinking", "xhigh", "--model", "faux/reviewer-1", "--no-comment"],
			{ PR_SHEPHERD_THINKING_LEVEL: "high" },
		);
		assert.equal(fromCli.config.thinkingLevel, "xhigh");
		assert.equal(fromCli.config.configSources?.thinkingLevel, "cli");
		assert.equal(fromCli.config.configSources?.model, "cli");
		assert.equal(fromCli.config.configSources?.postComments, "cli");

		// 2) Runtime setThinkingLevel persists across restart and updates PR conversations
		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 11,
						title: "Thinking test PR",
						author: "alice",
						url: "https://github.com/acme/demo/pull/11",
						baseRefName: "main",
						headRefName: "feat/think",
						headRefOid: "sha-think-1",
						isDraft: false,
						updatedAt: "2026-12-01T10:00:00Z",
					},
				];
			},
			async ensureWorktree() {
				const wt = path.join(worktreesDir, "acme_demo-pr-11");
				await fs.mkdir(wt, { recursive: true });
				return wt;
			},
			async getPrDiff({ baseRef, headSha }) {
				return { mode: "full", range: `${baseRef}..${headSha}`, changedFiles: "M a.ts", diff: "+ok", truncated: false };
			},
			async getPrChecksAndComments() {
				return "All green";
			},
			async postReview() {
				return "Posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const makeModels = () => {
			const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
			const models = createModels();
			models.setProvider(faux.provider);
			faux.setResponses([fauxAssistantMessage("Reviewed #11")]);
			return models;
		};

		const s1 = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					postComments: false,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models: makeModels(),
				adapter,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			await waitUntil(async () => (await s1.listPrs(BACKGROUND_CONTEXT)).length === 1);
			await s1.harness.waitForIdle(BACKGROUND_CONTEXT);

			assert.equal(s1.getThinkingLevel(), undefined);
			assert.equal(s1.getConfigSources().thinkingLevel, "auto");

			await s1.setThinkingLevel("high", BACKGROUND_CONTEXT);
			assert.equal(s1.getThinkingLevel(), "high");
			assert.equal(s1.getConfigSources().thinkingLevel, "sqlite (persisted override)");
		} finally {
			await s1.close(BACKGROUND_CONTEXT);
		}

		// 3) Restart without explicit thinkingLevel -> restores "high" from SQLite
		const s2 = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					postComments: false,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [],
				},
				models: makeModels(),
				adapter,
				startPoller: false,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			assert.equal(s2.getThinkingLevel(), "high");
			assert.equal(s2.getConfigSources().thinkingLevel, "sqlite (persisted override)");
		} finally {
			await s2.close(BACKGROUND_CONTEXT);
		}

		// 4) Restart with explicit CLI thinkingLevel -> overrides SQLite
		const s3 = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					postComments: false,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "reviewer-1" },
					thinkingLevel: "minimal",
					explicitThinkingLevel: true,
					configSources: { model: "auto", thinkingLevel: "cli", postComments: "auto" },
					initialRepos: [],
				},
				models: makeModels(),
				adapter,
				startPoller: false,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			assert.equal(s3.getThinkingLevel(), "minimal");
			assert.equal(s3.getConfigSources().thinkingLevel, "cli");

			// Clearing thinking level resets it back to undefined
			await s3.setThinkingLevel(undefined, BACKGROUND_CONTEXT);
			assert.equal(s3.getThinkingLevel(), undefined);
		} finally {
			await s3.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("CLI binary executes directly via shebang and handles --help and --version", async () => {
	const cliPath = path.resolve(import.meta.dirname, "../src/cli.ts");
	const { stdout } = await execFileAsync(cliPath, ["--help"]);
	assert.match(stdout, /Usage:\s+pr-shepherd \[options\]/);
	assert.match(stdout, /--init-config/);
	assert.match(stdout, /--thinking <level>/);
	assert.match(stdout, /-v, --version/);

	const { stdout: verOut } = await execFileAsync(cliPath, ["--version"]);
	assert.match(verOut.trim(), /^pr-shepherd \d+\.\d+\.\d+/);
});

test('config.toml parses [repo."owner/repo"] overrides and merges per-repo filters', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-repo-overrides-"));
	try {
		const cfgPath = path.join(tmpDir, "config.toml");
		await fs.writeFile(
			cfgPath,
			[
				'model = "faux/base-model"',
				'thinking_level = "low"',
				"post_comments = true",
				"",
				"[filters]",
				"auto_review = true",
				'ignore_authors = ["dependabot[bot]"]',
				"",
				'[repo."Acme/Critical-API"]',
				'model = "faux/opus-model"',
				'thinking_level = "high"',
				"post_comments = false",
				'[repo."Acme/Critical-API".filters]',
				'include_labels = ["needs-review"]',
				"",
				'[repo."acme/queued-repo"]',
				"auto_review = false",
			].join("\n"),
			"utf8",
		);

		const loaded = loadConfigFile({ configPath: cfgPath, env: {} });
		const crit = resolveRepoOverride(loaded.data.repoOverrides, "acme/critical-api");
		assert.deepEqual(crit?.model, { provider: "faux", modelId: "opus-model" });
		assert.equal(crit?.thinkingLevel, "high");
		assert.equal(crit?.postComments, false);
		assert.deepEqual(crit?.filters?.includeLabels, ["needs-review"]);

		const queued = resolveRepoOverride(loaded.data.repoOverrides, "ACME/QUEUED-REPO");
		assert.equal(queued?.filters?.autoReview, false);

		const merged = mergePrFilters(loaded.data.filters, crit?.filters);
		assert.equal(merged?.autoReview, true);
		assert.deepEqual(merged?.ignoreAuthors, ["dependabot[bot]"]);
		assert.deepEqual(merged?.includeLabels, ["needs-review"]);

		// Integration check: two repos watched simultaneously with distinct per-repo overrides
		const { repoPath: repoA, prSha: shaA } = await createTempGitRepo(path.join(tmpDir, "a"));
		const { repoPath: repoB, prSha: shaB } = await createTempGitRepo(path.join(tmpDir, "b"));
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let postedCount = 0;
		const adapter: GitHubAdapter = {
			async resolveOwnerRepo(localPath) {
				return path.resolve(localPath) === path.resolve(repoA) ? "acme/critical-api" : "acme/queued-repo";
			},
			async listOpenPrs(localPath) {
				if (path.resolve(localPath) === path.resolve(repoA)) {
					return [
						{
							number: 101,
							title: "Critical API change",
							author: "alice",
							url: "https://github.com/acme/critical-api/pull/101",
							baseRefName: "main",
							headRefName: "feat/crit",
							headRefOid: shaA,
							isDraft: false,
							updatedAt: "2026-12-01T12:00:00Z",
							labels: ["needs-review"],
						},
					];
				}
				return [
					{
						number: 202,
						title: "Queued repo change",
						author: "bob",
						url: "https://github.com/acme/queued-repo/pull/202",
						baseRefName: "main",
						headRefName: "feat/queued",
						headRefOid: shaB,
						isDraft: false,
						updatedAt: "2026-12-01T12:00:00Z",
					},
				];
			},
			async ensureWorktree({ localRepoPath }) {
				return localRepoPath;
			},
			async getPrDiff() {
				return { mode: "full", range: "a..b", changedFiles: "auth.ts", diff: "+ok", truncated: false };
			},
			async getPrChecksAndComments() {
				return "all green";
			},
			async postReview() {
				postedCount += 1;
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "base-model" }, { id: "opus-model" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		// For repo A (post_comments = false), attempting post_github_review should be blocked by the hook
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"post_github_review",
						{ event: "COMMENT", body: "Should be blocked for local-only repo" },
						{ id: "call-post-blocked" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Kept findings local for critical-api."),
		]);

		const parsed = parseCliConfig(["--config", cfgPath, "--db", dbPath, "--worktrees", worktreesDir], {});
		const shepherd = await PrShepherd.open(
			{
				config: {
					...parsed.config,
					pollIntervalMs: 60 * 60 * 1000,
					initialRepos: [repoA, repoB],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			await waitUntil(async () => {
				const prs = await shepherd.listPrs(BACKGROUND_CONTEXT);
				const critPr = prs.find((p) => p.ref.ownerRepo === "acme/critical-api");
				const queuedPr = prs.find((p) => p.ref.ownerRepo === "acme/queued-repo");
				return Boolean(critPr && !critPr.busy && queuedPr);
			});

			const prs = await shepherd.listPrs(BACKGROUND_CONTEXT);
			const critPr = prs.find((p) => p.ref.ownerRepo === "acme/critical-api")!;
			const queuedPr = prs.find((p) => p.ref.ownerRepo === "acme/queued-repo")!;

			// Repo A received overridden model and blocked post_github_review (0 approvals, 0 posts)
			assert.deepEqual(critPr.model, { provider: "faux", modelId: "opus-model" });
			assert.equal(shepherd.getThinkingLevel("acme/critical-api"), "high");
			assert.equal(shepherd.getPostComments("acme/critical-api"), false);
			assert.equal(shepherd.getPostComments("acme/queued-repo"), true);
			assert.equal(postedCount, 0);
			assert.equal((await shepherd.listPendingApprovals(BACKGROUND_CONTEXT)).length, 0);

			// Repo B was tracked as queued due to per-repo auto_review = false
			assert.equal(queuedPr.state?.status, "queued");
			assert.deepEqual(queuedPr.model, { provider: "faux", modelId: "base-model" });
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("custom ~/.config/pr-shepherd/prompt.md and per-repo review_prompt are loaded and injected", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-custom-prompt-"));
	try {
		const xdgDir = path.join(tmpDir, "xdg");
		const cfgDir = path.join(xdgDir, "pr-shepherd");
		await fs.mkdir(cfgDir, { recursive: true });
		const promptPath = path.join(cfgDir, "prompt.md");
		await fs.writeFile(promptPath, "Always verify database migrations are backwards-compatible.", "utf8");
		const repoPromptFile = path.join(cfgDir, "payments-prompt.md");
		await fs.writeFile(repoPromptFile, "Verify Stripe idempotency keys on all webhook handlers.", "utf8");
		const cfgPath = path.join(cfgDir, "config.toml");
		await fs.writeFile(
			cfgPath,
			[
				'review_prompt = "Prefer concise bullet explanations."',
				'[repo."acme/payments"]',
				'review_prompt_file = "./payments-prompt.md"',
				'review_prompt = "Flag any unauthenticated endpoints as critical."',
			].join("\n"),
			"utf8",
		);

		const parsed = parseCliConfig([], { XDG_CONFIG_HOME: xdgDir }, undefined, undefined, { cwd: tmpDir });
		assert.equal(parsed.config.reviewPromptPath, promptPath);
		assert.match(parsed.config.reviewPrompt ?? "", /backwards-compatible/);
		assert.match(parsed.config.reviewPrompt ?? "", /Prefer concise bullet explanations/);

		const { resolveRepoReviewPrompt } = await import("../src/config.ts");
		const otherRepoPrompt = resolveRepoReviewPrompt(parsed.config, "acme/other");
		assert.match(otherRepoPrompt ?? "", /backwards-compatible/);
		assert.doesNotMatch(otherRepoPrompt ?? "", /Stripe idempotency/);

		const paymentsPrompt = resolveRepoReviewPrompt(parsed.config, "acme/payments");
		assert.match(paymentsPrompt ?? "", /backwards-compatible/);
		assert.match(paymentsPrompt ?? "", /Stripe idempotency keys/);
		assert.match(paymentsPrompt ?? "", /unauthenticated endpoints as critical/);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("skip_own_prs config parsing, shouldAutoReviewPr with viewerLogin, and self-check buildReviewPrompt", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-skip-own-"));
	try {
		const cfgPath = path.join(tmpDir, "config.toml");
		await fs.writeFile(
			cfgPath,
			["[filters]", "skip_own_prs = true", "", '[repo."acme/self-check".filters]', "skip_own_prs = false"].join("\n"),
			"utf8",
		);
		const { data: loaded } = loadConfigFile({ configPath: cfgPath });
		assert.equal(loaded.filters?.skipOwnPrs, true);
		const override = resolveRepoOverride(loaded.repoOverrides, "acme/self-check");
		const merged = mergePrFilters(loaded.filters, override?.filters);
		assert.equal(merged?.skipOwnPrs, false);

		// Skips viewer's own PR (case-insensitive) when skipOwnPrs = true
		const ownSkip = shouldAutoReviewPr({ author: "Alice" }, { skipOwnPrs: true }, { viewerLogin: "alice" });
		assert.equal(ownSkip.autoReview, false);
		assert.match(ownSkip.reason ?? "", /own PR \(@Alice\)/);

		// Does not skip teammate's PR or when viewerLogin is unknown
		assert.equal(
			shouldAutoReviewPr({ author: "bob" }, { skipOwnPrs: true }, { viewerLogin: "alice" }).autoReview,
			true,
		);
		assert.equal(shouldAutoReviewPr({ author: "alice" }, { skipOwnPrs: true }).autoReview, true);
		assert.equal(
			shouldAutoReviewPr({ author: "alice" }, { skipOwnPrs: false }, { viewerLogin: "alice" }).autoReview,
			true,
		);

		// Self-check hint included in review prompt only when author matches viewerLogin
		const ownPrompt = buildReviewPrompt({
			ownerRepo: "acme/demo",
			number: 7,
			title: "My PR",
			author: "Alice",
			baseRef: "main",
			headRef: "feat/my-pr",
			headSha: "1234567890abcdef",
			viewerLogin: "alice",
		});
		assert.match(ownPrompt, /pre-merge self-check and CI-fix partner/);

		const peerPrompt = buildReviewPrompt({
			ownerRepo: "acme/demo",
			number: 8,
			title: "Peer PR",
			author: "bob",
			baseRef: "main",
			headRef: "feat/peer-pr",
			headSha: "abcdef1234567890",
			viewerLogin: "alice",
		});
		assert.doesNotMatch(peerPrompt, /pre-merge self-check/);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("[budget] config parsing (TOML, env, CLI), writeStarterConfig, and checkBudgetExceeded", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-budget-cfg-"));
	try {
		const cfgPath = path.join(tmpDir, "config.toml");
		await fs.writeFile(cfgPath, ["[budget]", "max_cost_per_pr = 0.75", "max_session_cost = 4.50"].join("\n"), "utf8");

		const { data: loaded } = loadConfigFile({ configPath: cfgPath });
		assert.deepEqual(loaded.budget, { maxCostPerPr: 0.75, maxSessionCost: 4.5 });

		// Env overrides TOML, CLI overrides env
		const fromEnv = parseCliConfig(["--config", cfgPath], {
			PR_SHEPHERD_MAX_COST_PER_PR: "1.25",
		});
		assert.deepEqual(fromEnv.config.budget, { maxCostPerPr: 1.25, maxSessionCost: 4.5 });

		const fromCli = parseCliConfig(["--config", cfgPath, "--max-cost-per-pr", "0.40", "--max-session-cost", "2.00"], {
			PR_SHEPHERD_MAX_COST_PER_PR: "1.25",
			PR_SHEPHERD_MAX_SESSION_COST: "10.0",
		});
		assert.deepEqual(fromCli.config.budget, { maxCostPerPr: 0.4, maxSessionCost: 2.0 });

		// writeStarterConfig writes [budget] section
		const starterPath = path.join(tmpDir, "starter.toml");
		writeStarterConfig(starterPath, fromCli.config, { force: true });
		const starterText = await fs.readFile(starterPath, "utf8");
		assert.match(starterText, /\[budget\]/);
		assert.match(starterText, /max_cost_per_pr = 0\.4/);
		assert.match(starterText, /max_session_cost = 2/);

		// checkBudgetExceeded logic
		assert.equal(checkBudgetExceeded(undefined, { prCostUsd: 99, sessionCostUsd: 99 }).exceeded, false);
		assert.equal(
			checkBudgetExceeded({ maxCostPerPr: 0.5, maxSessionCost: 2.0 }, { prCostUsd: 0.49, sessionCostUsd: 1.99 })
				.exceeded,
			false,
		);

		const prExceeded = checkBudgetExceeded(
			{ maxCostPerPr: 0.5, maxSessionCost: 2.0 },
			{ prCostUsd: 0.5, sessionCostUsd: 1.2 },
		);
		assert.equal(prExceeded.exceeded, true);
		assert.equal(prExceeded.scope, "pr");
		assert.match(prExceeded.reason ?? "", /PR budget reached \(\$0\.50 \/ \$0\.50 max_cost_per_pr\)/);

		const sessExceeded = checkBudgetExceeded(
			{ maxCostPerPr: 0.5, maxSessionCost: 2.0 },
			{ prCostUsd: 0.6, sessionCostUsd: 2.1 },
		);
		assert.equal(sessExceeded.exceeded, true);
		assert.equal(sessExceeded.scope, "session");
		assert.match(sessExceeded.reason ?? "", /Session budget reached \(\$2\.10 \/ \$2\.00 max_session_cost\)/);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("auto_investigate_ci config parsing (TOML, per-repo override, env, CLI) and draftPromotedToReady prompt", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-autoci-cfg-"));
	try {
		const cfgPath = path.join(tmpDir, "config.toml");
		await fs.writeFile(
			cfgPath,
			["auto_investigate_ci = false", "", '[repo."acme/flaky"]', "auto_investigate_ci = true"].join("\n"),
			"utf8",
		);
		const { data: loaded } = loadConfigFile({ configPath: cfgPath });
		assert.equal(loaded.autoInvestigateCi, false);
		assert.equal(resolveRepoOverride(loaded.repoOverrides, "acme/flaky")?.autoInvestigateCi, true);

		const envEnabled = parseCliConfig(["--config", cfgPath], { PR_SHEPHERD_AUTO_INVESTIGATE_CI: "true" });
		assert.equal(envEnabled.config.autoInvestigateCi, true);

		const cliDisabled = parseCliConfig(["--config", cfgPath, "--no-auto-investigate-ci"], {
			PR_SHEPHERD_AUTO_INVESTIGATE_CI: "true",
		});
		assert.equal(cliDisabled.config.autoInvestigateCi, undefined);

		const cliEnabled = parseCliConfig(["--config", cfgPath, "--auto-investigate-ci"], {});
		assert.equal(cliEnabled.config.autoInvestigateCi, true);

		const readyPrompt = buildReviewPrompt({
			ownerRepo: "acme/web",
			number: 42,
			title: "Draft becomes ready",
			author: "alice",
			baseRef: "main",
			headRef: "feat/ready",
			headSha: "1111222233334444",
			previousSha: "1111222233334444",
			draftPromotedToReady: true,
		});
		assert.match(readyPrompt, /promoted from Draft to Ready for Review/);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("max_daily_cost parsing (TOML, env, CLI), checkBudgetExceeded daily scope, and parseBudgetInput", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-daily-budget-"));
	try {
		const cfgPath = path.join(tmpDir, "config.toml");
		await fs.writeFile(
			cfgPath,
			["[budget]", "max_cost_per_pr = 0.50", "max_daily_cost = 2.25", "max_session_cost = 10.00"].join("\n"),
			"utf8",
		);
		const { data: loaded } = loadConfigFile({ configPath: cfgPath });
		assert.deepEqual(loaded.budget, { maxCostPerPr: 0.5, maxDailyCost: 2.25, maxSessionCost: 10.0 });

		const fromEnv = parseCliConfig(["--config", cfgPath], { PR_SHEPHERD_MAX_DAILY_COST: "3.5" });
		assert.equal(fromEnv.config.budget?.maxDailyCost, 3.5);

		const fromCli = parseCliConfig(["--config", cfgPath, "--max-daily-cost", "1.75"], {
			PR_SHEPHERD_MAX_DAILY_COST: "3.5",
		});
		assert.equal(fromCli.config.budget?.maxDailyCost, 1.75);

		const starterPath = path.join(tmpDir, "starter.toml");
		writeStarterConfig(starterPath, fromCli.config, { force: true });
		const starterText = await fs.readFile(starterPath, "utf8");
		assert.match(starterText, /max_daily_cost = 1\.75/);

		// Daily scope triggers before PR scope and after session scope
		const dailyExceeded = checkBudgetExceeded(
			{ maxSessionCost: 10, maxDailyCost: 2, maxCostPerPr: 0.5 },
			{ sessionCostUsd: 5, dailyCostUsd: 2.05, prCostUsd: 0.8 },
		);
		assert.equal(dailyExceeded.exceeded, true);
		assert.equal(dailyExceeded.scope, "daily");
		assert.match(dailyExceeded.reason ?? "", /Daily budget reached \(\$2\.05 \/ \$2\.00 max_daily_cost\)/);

		// parseBudgetInput + formatBudgetInline
		const parsed = parseBudgetInput("session=$10 daily=2.5 pr=0.5");
		assert.equal(parsed.ok, true);
		if (parsed.ok) {
			assert.deepEqual(parsed.budget, { maxSessionCost: 10, maxDailyCost: 2.5, maxCostPerPr: 0.5 });
			assert.equal(formatBudgetInline(parsed.budget), "session=10 daily=2.5 pr=0.5");
		}
		const cleared = parseBudgetInput("clear");
		assert.equal(cleared.ok, true);
		if (cleared.ok) assert.equal(cleared.budget, undefined);

		const invalid = parseBudgetInput("bogus=5");
		assert.equal(invalid.ok, false);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("CLI flag normalization supports --flag=value and rejects unknown or malformed flags", () => {
	const parsed = parseCliConfig(
		[
			"--sandbox=off",
			"--sandbox-network=registries",
			"--model=faux/fast-1",
			"--thinking=high",
			"--max-cost-per-pr=1.25",
		],
		{},
		undefined,
		undefined,
		{ cwd: process.cwd(), preloadedFile: { data: {} } },
	);
	assert.equal(parsed.config.sandbox, "off");
	assert.equal(parsed.config.sandboxNetwork, "registries");
	assert.deepEqual(parsed.config.model, { provider: "faux", modelId: "fast-1" });
	assert.equal(parsed.config.thinkingLevel, "high");
	assert.equal(parsed.config.budget?.maxCostPerPr, 1.25);

	assert.deepEqual(extractPositionalArgs(["--sandbox=off", "status", "--json"]), ["status"]);
	assert.deepEqual(extractPositionalArgs(["--model=faux/m1", "--", "--literal"]), ["--literal"]);
	assert.deepEqual(normalizeCliArgv(["-c=/tmp/cfg.toml", "--", "--foo=bar"]), [
		"-c",
		"/tmp/cfg.toml",
		"--",
		"--foo=bar",
	]);

	assert.throws(
		() => parseCliConfig(["--sandbx", "off"], {}, undefined, undefined, { preloadedFile: { data: {} } }),
		/Unknown option: --sandbx/,
	);
	assert.throws(
		() => parseCliConfig(["--notify=true"], {}, undefined, undefined, { preloadedFile: { data: {} } }),
		/does not accept a value/,
	);
	assert.throws(
		() => parseCliConfig(["--model"], {}, undefined, undefined, { preloadedFile: { data: {} } }),
		/Missing value for --model/,
	);
	assert.throws(
		() => parseCliConfig(["--model", "no-slash"], {}, undefined, undefined, { preloadedFile: { data: {} } }),
		/Invalid value for --model/,
	);
	assert.throws(
		() => parseCliConfig(["--thinking", "turbo"], {}, undefined, undefined, { preloadedFile: { data: {} } }),
		/Invalid value for --thinking/,
	);
});

// Built with join() so the linter does not flag the pi-style brace reference.
const BRACED_REF = ["$", "{PROXY_KEY}"].join("");
const BRACED_TAG = ["$", "{TAG}"].join("");
const BRACED_MISSING = ["$", "{MISSING_HDR}"].join("");

test("Pi models.json apiKey resolves $NAME, braces, bare env, literals, escapes, !command, and rejects unset env refs", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-pi-apikey-"));
	try {
		const provider = (apiKey: string) => ({
			baseUrl: "http://localhost:6655/anthropic",
			apiKey,
			api: "anthropic-messages",
			models: [{ id: "m", input: ["text"] }],
		});
		await fs.writeFile(
			path.join(tmpDir, "models.json"),
			JSON.stringify({
				providers: {
					dollar: provider("$PROXY_KEY"),
					braces: provider(BRACED_REF),
					embedded: provider(`tok-$PROXY_KEY-${BRACED_TAG}`),
					bare: provider("PROXY_KEY"),
					bareUnset: provider("ollama"),
					literal: provider("sk-literal-value"),
					escapedDollar: provider("$$LITERAL_KEY"),
					escapedBang: provider("$!not-a-command"),
					cmd: provider("!printf cmd-secret-key"),
					cmdFail: provider("!exit 1"),
					unset: provider("$MISSING_KEY"),
				},
			}),
		);
		const { models } = createConfiguredModels({
			piAgentDir: tmpDir,
			env: { PROXY_KEY: "from-env", TAG: "prod" },
		});
		assert.equal((await models.getAuth("dollar"))?.auth.apiKey, "from-env");
		assert.equal((await models.getAuth("braces"))?.auth.apiKey, "from-env");
		assert.equal((await models.getAuth("embedded"))?.auth.apiKey, "tok-from-env-prod");
		assert.equal((await models.getAuth("bare"))?.auth.apiKey, "from-env");
		assert.equal((await models.getAuth("bareUnset"))?.auth.apiKey, "ollama");
		assert.equal((await models.getAuth("literal"))?.auth.apiKey, "sk-literal-value");
		assert.equal((await models.getAuth("escapedDollar"))?.auth.apiKey, "$LITERAL_KEY");
		assert.equal((await models.getAuth("escapedBang"))?.auth.apiKey, "!not-a-command");
		assert.equal((await models.getAuth("cmd"))?.auth.apiKey, "cmd-secret-key");

		await assert.rejects(
			() => models.getAuth("unset"),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				const cause = err.cause instanceof Error ? err.cause.message : "";
				assert.match(cause, /MISSING_KEY/);
				return true;
			},
		);
		await assert.rejects(
			() => models.getAuth("cmdFail"),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				const cause = err.cause instanceof Error ? err.cause.message : "";
				assert.match(cause, /shell command: exit 1/);
				return true;
			},
		);

		// checkAuth() and getAvailable() skip unset env providers cleanly without crashing or running commands.
		assert.equal(await models.checkAuth("unset"), undefined);
		assert.ok(await models.checkAuth("dollar"));
		assert.ok(await models.checkAuth("cmdFail"));
		const available = await models.getAvailable();
		assert.ok(available.some((m) => m.provider === "dollar"));
		assert.ok(!available.some((m) => m.provider === "unset"));

		assert.equal(envReferenceName("$A_1"), "A_1");
		assert.equal(envReferenceName(["$", "{A_1}"].join("")), "A_1");
		assert.equal(envReferenceName("$1BAD"), "$1BAD");
		assert.equal(envReferenceName("plain"), "plain");
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("Pi models.json resolves provider/model headers, authHeader, built-in overrides, and isolates options.env", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-pi-overrides-"));
	const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
	try {
		process.env.ANTHROPIC_API_KEY = "host-process-env-key";
		await fs.writeFile(
			path.join(tmpDir, "models.json"),
			JSON.stringify({
				providers: {
					anthropic: {
						baseUrl: "https://proxy.example.com/anthropic",
						apiKey: "$CUSTOM_ANTHROPIC_KEY",
						authHeader: true,
						headers: {
							"X-Team": `team-${BRACED_TAG}`,
							"X-Cmd": "!printf from-cmd",
							"X-Literal": "$$100",
						},
						compat: {
							supportsEagerToolInputStreaming: false,
						},
						modelOverrides: {
							"claude-sonnet-5-5": {
								name: "Sonnet via Proxy",
								contextWindow: 500_000,
								headers: {
									"X-Model-Token": "Bearer $MODEL_TOKEN",
								},
							},
						},
					},
					"broken-hdr": {
						baseUrl: "https://proxy.example.com/broken",
						apiKey: "literal-key",
						api: "anthropic-messages",
						models: [
							{
								id: "m",
								headers: { "X-Missing": BRACED_MISSING },
							},
						],
					},
				},
			}),
		);

		const { models, piConfig } = createConfiguredModels({
			piAgentDir: tmpDir,
			env: {
				CUSTOM_ANTHROPIC_KEY: "proxy-secret",
				TAG: "platform",
				MODEL_TOKEN: "model-tok",
			},
		});

		assert.ok(piConfig.loadedProviders.includes("anthropic"));
		const sonnet = models.getModel("anthropic", "claude-sonnet-5-5");
		assert.ok(sonnet, "built-in anthropic model preserved without requiring models array");
		assert.equal(sonnet.baseUrl, "https://proxy.example.com/anthropic");
		assert.equal(sonnet.name, "Sonnet via Proxy");
		assert.equal(sonnet.contextWindow, 500_000);
		assert.equal((sonnet.compat as Record<string, unknown> | undefined)?.supportsEagerToolInputStreaming, false);

		const auth = await models.getAuth(sonnet);
		assert.ok(auth);
		assert.equal(auth.auth.apiKey, "proxy-secret");
		assert.equal(auth.auth.headers?.Authorization, "Bearer proxy-secret");
		assert.equal(auth.auth.headers?.["X-Team"], "team-platform");
		assert.equal(auth.auth.headers?.["X-Cmd"], "from-cmd");
		assert.equal(auth.auth.headers?.["X-Literal"], "$100");
		assert.equal(auth.auth.headers?.["X-Model-Token"], "Bearer model-tok");

		// Model header with unset env var throws clear error on getAuth(model).
		const brokenModel = models.getModel("broken-hdr", "m")!;
		await assert.rejects(
			() => models.getAuth(brokenModel),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				const cause = err.cause instanceof Error ? err.cause.message : "";
				assert.match(cause, /MISSING_HDR/);
				return true;
			},
		);

		// options.env isolates builtinModels() from global process.env.
		const isolatedDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-env-iso-"));
		try {
			const { models: emptyEnvModels } = createConfiguredModels({ piAgentDir: isolatedDir, env: {} });
			assert.equal(await emptyEnvModels.getAuth("anthropic"), undefined, "empty options.env does not leak process.env");

			const { models: explicitEnvModels } = createConfiguredModels({
				piAgentDir: isolatedDir,
				env: { ANTHROPIC_API_KEY: "from-options-env" },
			});
			assert.equal((await explicitEnvModels.getAuth("anthropic"))?.auth.apiKey, "from-options-env");
		} finally {
			await fs.rm(isolatedDir, { recursive: true, force: true });
		}

		// config.toml [providers.anthropic] override without models array also applies.
		const cfgDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-toml-override-"));
		try {
			const cfgPath = path.join(cfgDir, "config.toml");
			await fs.writeFile(
				cfgPath,
				[
					"[providers.anthropic]",
					'base_url = "https://toml-proxy.example.com/v1"',
					'api_key = "$TOML_PROXY_KEY"',
					"auth_header = true",
					"[providers.anthropic.headers]",
					'X-Env = "$TOML_ENV"',
					'[providers.anthropic.model_overrides."claude-sonnet-5-5"]',
					'name = "TOML Sonnet"',
				].join("\n"),
			);
			const parsed = loadConfigFile({ configPath: cfgPath });
			const { models: tomlModels } = createConfiguredModels({
				piAgentDir: cfgDir,
				env: { TOML_PROXY_KEY: "toml-secret", TOML_ENV: "staging" },
				extraProviders: parsed.data.providers,
			});
			const tomlSonnet = tomlModels.getModel("anthropic", "claude-sonnet-5-5")!;
			assert.equal(tomlSonnet.baseUrl, "https://toml-proxy.example.com/v1");
			assert.equal(tomlSonnet.name, "TOML Sonnet");
			const tomlAuth = await tomlModels.getAuth(tomlSonnet);
			assert.equal(tomlAuth?.auth.apiKey, "toml-secret");
			assert.equal(tomlAuth?.auth.headers?.Authorization, "Bearer toml-secret");
			assert.equal(tomlAuth?.auth.headers?.["X-Env"], "staging");

			// Preflight surfaces the underlying missing env var name in its error detail.
			const { models: missingModels } = createConfiguredModels({
				piAgentDir: cfgDir,
				env: {},
				extraProviders: parsed.data.providers,
			});
			const report = await runStartupPreflight({
				repos: [],
				modelConfigured: true,
				modelRef: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
				models: missingModels,
				runner: async () => ({ stdout: "ok\n", stderr: "", exitCode: 0 }),
				pathExists: async () => true,
			});
			const verifyCheck = report.checks.find((c) => c.id === "model-verify");
			assert.equal(verifyCheck?.status, "fail");
			assert.match(verifyCheck?.detail ?? "", /TOML_PROXY_KEY/);
		} finally {
			await fs.rm(cfgDir, { recursive: true, force: true });
		}
	} finally {
		if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
		else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
