import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { LiveState, UsageState } from "@earendil-works/pi-durable";
import {
	collectAvailableModels,
	createConfiguredModels,
	defaultUserConfigPath,
	detectModelFromEnv,
	loadConfigFile,
	loadShepherdRuntimeConfig,
	parseCliConfig,
	writeStarterConfig,
	type ShepherdConfig,
} from "../src/config.ts";
import { checkBlockedBashCommand, isDirectGitPushCommand, shouldAutoReviewPr } from "../src/extension.ts";
import {
	createCliGitHubAdapter,
	extractFailureLogSnippet,
	loadRepoGuidelines,
	parseActionsRunAndJob,
	runCmd,
	summarizeStatusCheckRollup,
	type GitHubAdapter,
	type GitHubPrSummary,
	type PrDiffResult,
} from "../src/git.ts";
import { inferModelPricing } from "../src/pi-models.ts";
import { resetNotificationDedupeCache, sendDesktopNotification } from "../src/notify.ts";
import {
	compactUserPrompt,
	extractFindingAgentReplies,
	extractLiveDetail,
	PrShepherd,
	resolvePrUrl,
	summarizeUsageState,
} from "../src/shepherd.ts";
import { PrStateDoc, ShepherdRegistryDoc, type InlineReviewComment, type MergeMethod, type ReviewEvent } from "../src/state.ts";

const execFileAsync = promisify(execFile);

async function createTempGitRepo(rootDir: string): Promise<{ repoPath: string; initialSha: string; prSha: string }> {
	const repoPath = path.join(rootDir, "sample-repo");
	await fs.mkdir(repoPath, { recursive: true });
	await execFileAsync("git", ["init", "-b", "main"], { cwd: repoPath });
	await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoPath });
	await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoPath });

	await fs.writeFile(path.join(repoPath, "auth.ts"), "export function isAdmin(role: string) {\n  return role === 'admin';\n}\n");
	await execFileAsync("git", ["add", "."], { cwd: repoPath });
	await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repoPath });
	const initialSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoPath })).stdout.trim();

	await fs.writeFile(
		path.join(repoPath, "auth.ts"),
		"export function isAdmin(role: string) {\n  return role === 'admin' || role === 'debug';\n}\n",
	);
	await execFileAsync("git", ["add", "."], { cwd: repoPath });
	await execFileAsync("git", ["commit", "-m", "allow debug role"], { cwd: repoPath });
	const prSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoPath })).stdout.trim();

	return { repoPath, initialSha, prSha };
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 10_000, intervalMs = 50): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test("PR Shepherd: durable review, crash/restart across approval gate, approval signal, and fork", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-test-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		const postedReviews: Array<{ prNumber: number; event: ReviewEvent; body: string }> = [];
		let openPrs: GitHubPrSummary[] = [
			{
				number: 42,
				title: "Add debug admin bypass",
				author: "alice",
				url: "https://github.com/acme/demo/pull/42",
				baseRefName: "main",
				headRefName: "feat/debug-role",
				headRefOid: prSha,
				isDraft: false,
				updatedAt: "2026-11-28T12:00:00Z",
			},
		];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return openPrs;
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff({ sinceSha }): Promise<PrDiffResult> {
				return {
					mode: sinceSha ? "incremental" : "full",
					range: `${sinceSha ?? initialSha}..${prSha}`,
					changedFiles: " auth.ts | 2 +-",
					diff: "- return role === 'admin';\n+ return role === 'admin' || role === 'debug';",
					truncated: false,
				};
			},
			async getPrChecksAndComments() {
				return "CI Checks: all green";
			},
			async postReview({ prNumber, event, body }) {
				postedReviews.push({ prNumber, event, body });
				return `Posted ${event} on #${prNumber}`;
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		const config: ShepherdConfig = {
			dbPath,
			worktreesDir,
			pollIntervalMs: 60 * 60 * 1000,
			approvalTtlMs: 24 * 60 * 60 * 1000,
			includeDrafts: false,
			model: { provider: "faux", modelId: "reviewer-1" },
			initialRepos: [repoPath],
		};

		// Turn 1: agent inspects diff & reads file from worktree
		// Turn 2: agent records durable findings and requests to post GitHub review (which parks on approval gate!)
		// Turn 3 (after restart + approval): agent finishes cleanly
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("get_pr_diff", {}, { id: "call-diff" }),
					fauxToolCall("read", { path: "auth.ts" }, { id: "call-read" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"record_findings",
						{
							summary: "PR introduces an unguarded debug admin bypass in auth.ts.",
							findings: [
								{
									id: "f-1",
									severity: "critical",
									file: "auth.ts",
									line: 2,
									title: "Debug role grants admin access",
									details: "role === 'debug' bypasses admin check in production.",
									status: "open",
								},
							],
						},
						{ id: "call-record" },
					),
					fauxToolCall(
						"post_github_review",
						{
							event: "REQUEST_CHANGES",
							body: "Please remove the `debug` role bypass from `isAdmin` before merging.",
						},
						{ id: "call-post" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Review posted to GitHub and findings recorded."),
		]);

		// 1. Open Shepherd #1: poller discovers PR #42, submits review, parks on post_github_review approval gate.
		let activeShepherd: PrShepherd | undefined;
		try {
			const shepherd1 = await PrShepherd.open({ config, models, adapter }, BACKGROUND_CONTEXT);
			activeShepherd = shepherd1;

			await waitUntil(async () => (await shepherd1.listPendingApprovals(BACKGROUND_CONTEXT)).length === 1);

			// Verify findings were durably recorded, but review has NOT been posted yet!
			const prsBeforeRestart = await shepherd1.listPrs(BACKGROUND_CONTEXT);
			assert.equal(prsBeforeRestart.length, 1);
			assert.equal(prsBeforeRestart[0]!.awaitingApproval, true);
			assert.equal(prsBeforeRestart[0]!.state?.findings.length, 1);
			assert.equal(prsBeforeRestart[0]!.state?.lastReviewedSha, prSha);
			assert.equal(postedReviews.length, 0);

			// Toggle finding status durably (as the interactive TUI 'd' key does)
			const dismissedState = await shepherd1.updateFindingStatus("42", "f-1", "dismissed", BACKGROUND_CONTEXT);
			assert.equal(dismissedState.findings[0]?.status, "dismissed");
			await shepherd1.updateFindingStatus("42", "f-1", "open", BACKGROUND_CONTEXT);

			// 2. Simulate process restart: close Harness #1 completely!
			await shepherd1.close(BACKGROUND_CONTEXT);
			activeShepherd = undefined;

			// 3. Reopen Harness #2 over the exact same SQLite file.
			const shepherd2 = await PrShepherd.open({ config: { ...config, initialRepos: [] }, models, adapter }, BACKGROUND_CONTEXT);
			activeShepherd = shepherd2;

			// Reopening wakes parked gates so currently installed hooks re-evaluate and re-park on the same key.
			await waitUntil(async () => (await shepherd2.listPendingApprovals(BACKGROUND_CONTEXT)).length === 1);
			const approvalsAfterRestart = await shepherd2.listPendingApprovals(BACKGROUND_CONTEXT);
			assert.equal(approvalsAfterRestart.length, 1);
			assert.equal(approvalsAfterRestart[0]!.prNumber, 42);
			assert.equal(approvalsAfterRestart[0]!.event, "REQUEST_CHANGES");
			assert.match(approvalsAfterRestart[0]!.body, /debug/);
			assert.equal(postedReviews.length, 0);

			// 4. Human approves via durable signal -> post_github_review wakes up and executes once!
			const decision = await shepherd2.decideApproval("42", { allow: true }, BACKGROUND_CONTEXT);
			assert.equal(decision.result, "delivered");

			await waitUntil(async () => postedReviews.length === 1);
			assert.equal(postedReviews[0]!.prNumber, 42);
			assert.equal(postedReviews[0]!.event, "REQUEST_CHANGES");

			await shepherd2.harness.waitForIdle(BACKGROUND_CONTEXT);

			// Verify postedReviews was recorded in PrStateDoc
			const details = await shepherd2.getPrDetails("42", BACKGROUND_CONTEXT);
			assert.equal(details.state?.postedReviews.length, 1);
			assert.equal(details.pendingApproval, undefined);

			// 5. New commit arrives on PR #42 -> wake sleeping poller via PollNowSignal -> incremental review in SAME conversation
			const nextSha = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
			openPrs = [{ ...openPrs[0]!, headRefOid: nextSha }];
			faux.appendResponses([
				fauxAssistantMessage([fauxToolCall("get_pr_diff", {}, { id: "call-inc-diff" })], { stopReason: "toolUse" }),
				fauxAssistantMessage(
					[
						fauxToolCall(
							"record_findings",
							{
								summary: "Debug bypass removed; PR looks clean now.",
								findings: [
									{
										id: "f-1",
										severity: "critical",
										file: "auth.ts",
										line: 2,
										title: "Debug role grants admin access",
										details: "Resolved in follow-up commit.",
										status: "resolved",
									},
								],
							},
							{ id: "call-inc-record" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Follow-up commit verified; finding f-1 is resolved."),
			]);

			const wakeRes = await shepherd2.triggerPoll("test-push", BACKGROUND_CONTEXT);
			assert.equal(wakeRes, "delivered");

			await waitUntil(async () => {
				const d = await shepherd2.getPrDetails("42", BACKGROUND_CONTEXT);
				return d.state?.lastReviewedSha === nextSha;
			});
			await shepherd2.harness.waitForIdle(BACKGROUND_CONTEXT);

			const afterInc = await shepherd2.getPrDetails("42", BACKGROUND_CONTEXT);
			assert.equal(afterInc.ref.conversationId, prsBeforeRestart[0]!.ref.conversationId);
			assert.equal(afterInc.state?.findings[0]?.status, "resolved");

			// 6. Fork the PR conversation for a side investigation without polluting main PR thread
			faux.appendResponses([fauxAssistantMessage("Fork answer: no other callers rely on the debug role.")]);
			const forked = await shepherd2.forkPr("42", "Do any callers rely on debug role?", BACKGROUND_CONTEXT);
			assert.match(forked.answer, /no other callers/);
			const forkState = await shepherd2.harness.snapshot(PrStateDoc, forked.forkConversationId, BACKGROUND_CONTEXT);
			assert.equal(forkState?.forkedFromPrKey, "acme/demo#42");
			assert.equal(forkState?.findings.length, 1);
		} finally {
			await activeShepherd?.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd: rejecting an approval blocks posting and sends feedback back to the model", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-reject-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let postCount = 0;
		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 7,
						title: "Test rejection flow",
						author: "bob",
						url: "https://github.com/acme/demo/pull/7",
						baseRefName: "main",
						headRefName: "feat/reject",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-11-28T12:00:00Z",
					},
				];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff() {
				return { mode: "full", range: `${initialSha}..${prSha}`, changedFiles: "auth.ts", diff: "+debug", truncated: false };
			},
			async getPrChecksAndComments() {
				return "OK";
			},
			async postReview() {
				postCount += 1;
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		let sawRejectionInToolResult = false;
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("post_github_review", { event: "COMMENT", body: "Initial noisy draft" }, { id: "call-post-1" })],
				{ stopReason: "toolUse" },
			),
			(transcript) => {
				const serialized = JSON.stringify(transcript.messages);
				sawRejectionInToolResult = serialized.includes("Skip style nits");
				return fauxAssistantMessage("Understood, I will not post that draft.");
			},
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => (await shepherd.listPendingApprovals(BACKGROUND_CONTEXT)).length === 1);

			const res = await shepherd.decideApproval("7", { allow: false, note: "Skip style nits" }, BACKGROUND_CONTEXT);
			assert.equal(res.result, "delivered");

			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);
			assert.equal(postCount, 0);
			assert.equal(sawRejectionInToolResult, true);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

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
							{ id: "anthropic--claude-4.6-sonnet", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 64000 },
						],
					},
					"hai-proxy-openai": {
						baseUrl: "http://localhost:6655/openai/v1",
						apiKey: "test-proxy-key",
						api: "openai-completions",
						models: [
							{ id: "gpt-5.6-luna", input: ["text", "image"], maxTokensField: "max_completion_tokens" },
							{ id: "gpt-6-astra", api: "openai-responses", reasoning: true, input: ["text", "image"], contextWindow: 200000, maxTokens: 100000 },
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
		assert.deepEqual(piConfig.enabledModels, ["hai-proxy/anthropic--claude-4.6-sonnet", "hai-proxy-openai/gpt-6-astra"]);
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

test("PR Shepherd: answering a finding wakes parked approval, preserves userResponse, and redrafts review", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-answer-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 9,
						title: "Bump Go version",
						author: "renovate",
						url: "https://github.com/acme/demo/pull/9",
						baseRefName: "main",
						headRefName: "renovate/go",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-11-28T12:00:00Z",
					},
				];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff() {
				return { mode: "full", range: `${initialSha}..${prSha}`, changedFiles: "go.mod", diff: "+go 1.26.0", truncated: false };
			},
			async getPrChecksAndComments() {
				return "CI green";
			},
			async postReview() {
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		let sawAnswer = false;
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"record_findings",
						{
							summary: "Go version bumped to 1.26.0.",
							findings: [
								{
									id: "f-2",
									severity: "question",
									file: "go.mod",
									line: 3,
									title: "go directive bumped to 1.26.0",
									details: "Was this intentional?",
									status: "open",
								},
							],
						},
						{ id: "call-rec-1" },
					),
					fauxToolCall("post_github_review", { event: "COMMENT", body: "Question: is Go 1.26.0 intentional?" }, { id: "call-post-1" }),
				],
				{ stopReason: "toolUse" },
			),
			(transcript) => {
				sawAnswer = JSON.stringify(transcript.messages).includes("Go 1.26 is intentional");
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"record_findings",
							{
								summary: "Go 1.26.0 confirmed intentional; ready to approve.",
								findings: [
									{
										id: "f-2",
										severity: "question",
										file: "go.mod",
										line: 3,
										title: "go directive bumped to 1.26.0",
										details: "Confirmed intentional by reviewer.",
										status: "resolved",
									},
								],
							},
							{ id: "call-rec-2" },
						),
						fauxToolCall("post_github_review", { event: "APPROVE", body: "LGTM — Go 1.26.0 bump confirmed." }, { id: "call-post-2" }),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("Updated review draft is ready for approval."),
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => (await shepherd.listPendingApprovals(BACKGROUND_CONTEXT)).length === 1);

			const answerRes = await shepherd.answerFinding("9", "f-2", "Go 1.26 is intentional", BACKGROUND_CONTEXT);
			assert.equal(answerRes.delivery, "woke_approval");

			// Wait until the new APPROVE draft parks for approval
			await waitUntil(async () => {
				const pending = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
				return pending.length === 1 && pending[0]!.event === "APPROVE";
			});

			assert.equal(sawAnswer, true);
			const details = await shepherd.getPrDetails("9", BACKGROUND_CONTEXT);
			assert.equal(details.state?.findings[0]?.status, "resolved");
			assert.equal(details.state?.findings[0]?.userResponse, "Go 1.26 is intentional");
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd: answering a finding with a fix request edits worktree, blocks direct git push, and gates push_pr_changes", async () => {
	assert.equal(isDirectGitPushCommand("git push origin main"), true);
	assert.equal(isDirectGitPushCommand("git add -A && git commit -m 'fix' && git push"), true);
	assert.equal(isDirectGitPushCommand("git -C /tmp push"), true);
	assert.equal(isDirectGitPushCommand("git commit -m 'do not push yet'"), false);
	assert.equal(isDirectGitPushCommand("go test ./..."), false);

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-fix-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		const pushedCalls: Array<{ headRef: string; commitMessage: string; pushedSha: string }> = [];
		const newSha = "feedfacefeedfacefeedfacefeedfacefeedface";

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 15,
						title: "Remove debug bypass",
						author: "alice",
						url: "https://github.com/acme/demo/pull/15",
						baseRefName: "main",
						headRefName: "feat/fix-auth",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-11-30T08:00:00Z",
					},
				];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff() {
				return {
					mode: "full",
					range: `${initialSha}..${prSha}`,
					changedFiles: "auth.ts",
					diff: "- return role === 'admin';\n+ return role === 'admin' || role === 'debug';",
					truncated: false,
				};
			},
			async getPrChecksAndComments() {
				return "CI green";
			},
			async postReview() {
				return "posted";
			},
			async pushPrChanges({ headRef, commitMessage }) {
				pushedCalls.push({ headRef, commitMessage, pushedSha: newSha });
				return { pushedSha: newSha, committed: true, output: `Pushed ${newSha.slice(0, 8)} to origin/${headRef}` };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "fixer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		let sawGitPushBlocked = false;
		faux.setResponses([
			// Initial review records finding and finishes (no parked review)
			fauxAssistantMessage(
				[
					fauxToolCall(
						"record_findings",
						{
							summary: "Found debug admin bypass in auth.ts.",
							findings: [
								{
									id: "f-1",
									severity: "critical",
									file: "auth.ts",
									line: 2,
									title: "Debug role grants admin access",
									details: "Remove debug role check.",
									status: "open",
								},
							],
						},
						{ id: "call-rec-init" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Recorded initial finding f-1."),
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "fixer-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => {
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 1 && rows[0]!.state?.findings.length === 1 && !rows[0]!.busy;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			// Queue agent actions when the human answers "we need to fix it":
			// 1. Edit auth.ts + attempt direct git push via bash (which must be blocked!)
			// 2. Record resolved finding + call push_pr_changes (which parks for approval!)
			// 3. Final message after approval
			faux.appendResponses([
				fauxAssistantMessage(
					[
						fauxToolCall(
							"edit",
							{
								path: "auth.ts",
								edits: [
									{
										oldText: "return role === 'admin' || role === 'debug';",
										newText: "return role === 'admin';",
									},
								],
							},
							{ id: "call-edit-1" },
						),
						fauxToolCall("bash", { command: "git push origin HEAD:feat/fix-auth" }, { id: "call-bad-push" }),
					],
					{ stopReason: "toolUse" },
				),
				(transcript) => {
					sawGitPushBlocked = JSON.stringify(transcript.messages).includes("Direct `git push` via `bash` is blocked");
					return fauxAssistantMessage(
						[
							fauxToolCall(
								"record_findings",
								{
									summary: "Removed debug admin bypass from auth.ts.",
									findings: [
										{
											id: "f-1",
											severity: "critical",
											file: "auth.ts",
											line: 2,
											title: "Debug role grants admin access",
											details: "Removed debug role check in auth.ts.",
											status: "resolved",
										},
									],
								},
								{ id: "call-rec-fixed" },
							),
							fauxToolCall(
								"push_pr_changes",
								{
									commitMessage: "fix: remove debug role admin bypass",
									summary: "Removed `role === 'debug'` from `isAdmin` in `auth.ts`.",
								},
								{ id: "call-push-1" },
							),
						],
						{ stopReason: "toolUse" },
					);
				},
				fauxAssistantMessage("Fix pushed to feat/fix-auth."),
			]);

			const answerRes = await shepherd.answerFinding("15", "f-1", "we need to fix it", BACKGROUND_CONTEXT);
			assert.equal(answerRes.delivery, "followUp");

			// Wait for record_findings to finish and push_pr_changes to park on PushChangesApproval
			await waitUntil(async () => {
				const [pending, details] = await Promise.all([
					shepherd.listPendingApprovals(BACKGROUND_CONTEXT),
					shepherd.getPrDetails("15", BACKGROUND_CONTEXT),
				]);
				return (
					pending.length === 1 &&
					pending[0]!.kind === "push" &&
					details.state?.findings[0]?.status === "resolved"
				);
			});

			// Verify file was actually edited on disk and direct git push was blocked
			const editedContent = await fs.readFile(path.join(repoPath, "auth.ts"), "utf8");
			assert.equal(editedContent.includes("debug"), false);
			assert.equal(sawGitPushBlocked, true);
			assert.equal(pushedCalls.length, 0);

			// Verify shepherd.getAgentChanges() exposes the agent's exact unpushed diff (and any untracked files)
			await fs.writeFile(path.join(repoPath, "auth.test.ts"), "export const ok = true;\n");
			const changesBeforePush = await shepherd.getAgentChanges("15", BACKGROUND_CONTEXT);
			assert.equal(changesBeforePush.changes.hasChanges, true);
			assert.equal(changesBeforePush.changes.source, "worktree");
			assert.ok(changesBeforePush.changes.diff.includes("-  return role === 'admin' || role === 'debug';"));
			assert.ok(changesBeforePush.changes.diff.includes("+  return role === 'admin';"));
			assert.ok(changesBeforePush.changes.untrackedFiles.includes("auth.test.ts"));
			assert.ok(changesBeforePush.changes.diff.includes("+export const ok = true;"));
			await fs.rm(path.join(repoPath, "auth.test.ts"), { force: true });

			// While parked on push approval, workingCount must be 0 and awaitingApprovalCount must be 1
			const parkedActivity = await shepherd.getAgentActivity(BACKGROUND_CONTEXT);
			assert.equal(parkedActivity.workingCount, 0);
			assert.equal(parkedActivity.awaitingApprovalCount, 1);

			const rowsWhileParked = await shepherd.listPrs(BACKGROUND_CONTEXT);
			assert.equal(rowsWhileParked[0]!.busy, false);
			assert.equal(rowsWhileParked[0]!.awaitingApproval, true);
			assert.equal(rowsWhileParked[0]!.approvalKind, "push");

			// Approve the git push -> pushPrChanges executes once and updates SHA durably
			const decision = await shepherd.decideApproval("15", { allow: true }, BACKGROUND_CONTEXT);
			assert.equal(decision.result, "delivered");
			assert.equal(decision.approval.kind, "push");

			await waitUntil(async () => pushedCalls.length === 1);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			assert.equal(pushedCalls[0]!.headRef, "feat/fix-auth");
			assert.equal(pushedCalls[0]!.commitMessage, "fix: remove debug role admin bypass");

			const details = await shepherd.getPrDetails("15", BACKGROUND_CONTEXT);
			assert.equal(details.state?.headSha, newSha);
			assert.equal(details.state?.lastReviewedSha, newSha);
			assert.equal(details.state?.pushedCommits?.length, 1);
			assert.equal(details.state?.findings[0]?.status, "resolved");
			assert.ok(
				details.recentMessages.some((m) => m.role === "assistant" && m.text.includes("→ edit: auth.ts")),
				"expected tool call summary with file path in transcript",
			);
			assert.ok(
				details.recentMessages.some((m) => m.role === "tool" && m.toolName === "bash" && m.isError === true),
				"expected blocked git push error toolResult in transcript",
			);

			const reg = await shepherd.harness.snapshot(ShepherdRegistryDoc, BACKGROUND_CONTEXT);
			assert.equal(reg?.prs["acme/demo#15"]?.headSha, newSha);
			assert.equal(reg?.prs["acme/demo#15"]?.lastSubmittedSha, newSha);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd: getAgentActivity accurately counts concurrent working agents and excludes parked approvals", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-activity-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let releaseSlowWork!: () => void;
		const slowWorkGate = new Promise<void>((resolve) => {
			releaseSlowWork = resolve;
		});
		let inFlightDiffCalls = 0;
		const postedDirectReviews: Array<{ prNumber: number; event: ReviewEvent; body: string }> = [];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 101,
						title: "PR one",
						author: "alice",
						url: "https://github.com/acme/demo/pull/101",
						baseRefName: "main",
						headRefName: "feat/one",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-11-30T08:00:00Z",
					},
					{
						number: 102,
						title: "PR two",
						author: "bob",
						url: "https://github.com/acme/demo/pull/102",
						baseRefName: "main",
						headRefName: "feat/two",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-11-30T08:01:00Z",
					},
				];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff() {
				inFlightDiffCalls += 1;
				await slowWorkGate;
				return { mode: "full", range: `${initialSha}..${prSha}`, changedFiles: "auth.ts", diff: "+ok", truncated: false };
			},
			async getPrChecksAndComments() {
				return "OK";
			},
			async postReview({ prNumber, event, body }) {
				postedDirectReviews.push({ prNumber, event, body });
				return `Posted ${event} review to PR #${prNumber}`;
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "worker-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		// Each PR calls get_pr_diff (which blocks on slowWorkGate), then finishes.
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("get_pr_diff", {}, { id: "call-diff-a" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("get_pr_diff", {}, { id: "call-diff-b" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done A"),
			fauxAssistantMessage("Done B"),
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "worker-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => inFlightDiffCalls === 2);

			const busyActivity = await shepherd.getAgentActivity(BACKGROUND_CONTEXT);
			assert.equal(busyActivity.workingCount, 2);
			assert.equal(busyActivity.awaitingApprovalCount, 0);
			assert.equal(busyActivity.workingAgents.length, 2);
			for (const agent of busyActivity.workingAgents) {
				assert.equal(typeof agent.startedAt, "number");
				assert.ok(agent.activity.includes("get_pr_diff"), `expected get_pr_diff in "${agent.activity}"`);
			}

			const rowsWhileBusy = await shepherd.listPrs(BACKGROUND_CONTEXT);
			assert.equal(rowsWhileBusy.filter((r) => r.busy).length, 2);
			for (const row of rowsWhileBusy) {
				assert.equal(typeof row.startedAt, "number");
			}

			// Agents overview shows both running agents with their models and usage
			const busyOverview = await shepherd.getAgentsOverview(BACKGROUND_CONTEXT);
			assert.equal(busyOverview.workingCount, 2);
			assert.equal(busyOverview.agents.length, 2);
			for (const ag of busyOverview.agents) {
				assert.equal(ag.status, "working");
				assert.deepEqual(ag.model, { provider: "faux", modelId: "worker-1" });
				assert.equal(typeof ag.startedAt, "number");
				assert.equal(typeof ag.usage.totalCost, "number");
			}

			// Opening a PR resolves its GitHub URL and invokes the configured opener
			const openedUrls: string[] = [];
			const openRes = await shepherd.openPr("101", BACKGROUND_CONTEXT, async (url) => {
				openedUrls.push(url);
			});
			assert.equal(openRes.ref.number, 101);
			assert.equal(openRes.url, "https://github.com/acme/demo/pull/101");
			assert.deepEqual(openedUrls, ["https://github.com/acme/demo/pull/101"]);

			releaseSlowWork();
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			const idleActivity = await shepherd.getAgentActivity(BACKGROUND_CONTEXT);
			assert.equal(idleActivity.workingCount, 0);
			assert.equal(idleActivity.workingAgents.length, 0);

			// Directly approving a PR without a parked approval posts APPROVE and records it durably
			const approved = await shepherd.approvePr("101", "LGTM!", BACKGROUND_CONTEXT);
			assert.equal(approved.ref.number, 101);
			assert.deepEqual(postedDirectReviews, [{ prNumber: 101, event: "APPROVE", body: "LGTM!" }]);
			const approvedDetails = await shepherd.getPrDetails("101", BACKGROUND_CONTEXT);
			assert.equal(approvedDetails.state?.postedReviews.length, 1);
			assert.equal(approvedDetails.state?.postedReviews[0]?.event, "APPROVE");
			assert.equal(approvedDetails.state?.postedReviews[0]?.body, "LGTM!");
		} finally {
			releaseSlowWork();
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd: model selection persists across restart, applies to newly polled PRs, and supports per-PR overrides", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-models-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let openPrs: GitHubPrSummary[] = [
			{
				number: 201,
				title: "First PR",
				author: "alice",
				url: "https://github.com/acme/demo/pull/201",
				baseRefName: "main",
				headRefName: "feat/first",
				headRefOid: prSha,
				isDraft: false,
				updatedAt: "2026-11-30T09:00:00Z",
			},
		];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return openPrs;
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff() {
				return { mode: "full", range: `${initialSha}..${prSha}`, changedFiles: "auth.ts", diff: "+ok", truncated: false };
			},
			async getPrChecksAndComments() {
				return "OK";
			},
			async postReview() {
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({
			provider: "faux",
			models: [{ id: "model-a" }, { id: "model-b", reasoning: true }, { id: "model-c" }],
		});
		const models = createModels();
		models.setProvider(faux.provider);

		const available = await collectAvailableModels(
			models,
			{
				agentDir: tmpDir,
				loadedProviders: ["faux"],
				authProviders: [],
				enabledModels: ["faux/model-b"],
			},
			{ provider: "faux", modelId: "model-a" },
		);
		assert.deepEqual(
			available.map((m) => `${m.provider}/${m.modelId}`),
			["faux/model-b", "faux/model-a", "faux/model-c"],
		);

		faux.setResponses([fauxAssistantMessage("Reviewed PR 201."), fauxAssistantMessage("Reviewed PR 202.")]);

		const baseConfig: ShepherdConfig = {
			dbPath,
			worktreesDir,
			pollIntervalMs: 60 * 60 * 1000,
			approvalTtlMs: 24 * 60 * 60 * 1000,
			includeDrafts: false,
			model: { provider: "faux", modelId: "model-a" },
			initialRepos: [repoPath],
		};

		let activeShepherd: PrShepherd | undefined;
		try {
			const s1 = await PrShepherd.open({ config: baseConfig, models, adapter }, BACKGROUND_CONTEXT);
			activeShepherd = s1;

			await waitUntil(async () => (await s1.listPrs(BACKGROUND_CONTEXT)).length === 1);
			await s1.harness.waitForIdle(BACKGROUND_CONTEXT);

			// Initially PR #201 uses model-a
			const pr201Before = await s1.getPrDetails("201", BACKGROUND_CONTEXT);
			assert.deepEqual(pr201Before.model, { provider: "faux", modelId: "model-a" });

			// Switch global default model to model-b
			await s1.setModel({ provider: "faux", modelId: "model-b" }, BACKGROUND_CONTEXT);
			assert.deepEqual(s1.getDefaultModel(), { provider: "faux", modelId: "model-b" });

			// Override PR #201 specifically to model-c without changing global default
			await s1.setPrModel("201", { provider: "faux", modelId: "model-c" }, BACKGROUND_CONTEXT);
			assert.deepEqual(s1.getDefaultModel(), { provider: "faux", modelId: "model-b" });
			assert.deepEqual((await s1.getPrDetails("201", BACKGROUND_CONTEXT)).model, {
				provider: "faux",
				modelId: "model-c",
			});

			// Restart shepherd without --model -> must restore persisted default model (model-b)!
			await s1.close(BACKGROUND_CONTEXT);
			activeShepherd = undefined;

			const s2 = await PrShepherd.open(
				{ config: { ...baseConfig, initialRepos: [] }, models, adapter },
				BACKGROUND_CONTEXT,
			);
			activeShepherd = s2;

			assert.deepEqual(s2.getDefaultModel(), { provider: "faux", modelId: "model-b" });

			// Poll a newly discovered PR #202 -> must automatically use persisted default model (model-b)!
			openPrs = [
				...openPrs,
				{
					number: 202,
					title: "Second PR",
					author: "bob",
					url: "https://github.com/acme/demo/pull/202",
					baseRefName: "main",
					headRefName: "feat/second",
					headRefOid: prSha,
					isDraft: false,
					updatedAt: "2026-11-30T09:05:00Z",
				},
			];
			await s2.triggerPoll("new-pr", BACKGROUND_CONTEXT);
			await waitUntil(async () => (await s2.listPrs(BACKGROUND_CONTEXT)).length === 2);
			await s2.harness.waitForIdle(BACKGROUND_CONTEXT);

			const pr201After = await s2.getPrDetails("201", BACKGROUND_CONTEXT);
			const pr202After = await s2.getPrDetails("202", BACKGROUND_CONTEXT);
			assert.deepEqual(pr201After.model, { provider: "faux", modelId: "model-c" });
			assert.deepEqual(pr202After.model, { provider: "faux", modelId: "model-b" });
		} finally {
			await activeShepherd?.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd helpers: extractLiveDetail and resolvePrUrl", () => {
	assert.equal(extractLiveDetail(undefined), undefined);
	assert.equal(
		extractLiveDetail({
			tools: [{ callId: "c0", name: "bash", status: "running", output: "stale" }],
		} as unknown as LiveState),
		undefined,
	);

	const activeRun = { taskId: 1, inputs: [], turns: 1 };

	// Prefers running tool output
	const withToolOutput = {
		run: activeRun,
		tools: [
			{ callId: "c1", name: "bash", status: "running", output: "line 1\nRunning go test ./...\nPASS ok pkg/auth\n\n" },
		],
	} as unknown as LiveState;
	assert.equal(extractLiveDetail(withToolOutput), "bash: PASS ok pkg/auth");

	// Falls back to streaming assistant text
	const withStreamingText = {
		run: activeRun,
		generation: {
			attempt: 1,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Checking diff...\nFound potential race condition in worker loop." }],
			},
		},
	} as unknown as LiveState;
	assert.equal(extractLiveDetail(withStreamingText), "Found potential race condition in worker loop.");

	// Falls back to streaming thinking block
	const withThinking = {
		run: activeRun,
		generation: {
			attempt: 1,
			message: {
				role: "assistant",
				content: [{ type: "thinking", thinking: "Need to verify mutex lock order\nin shutdown handler" }],
			},
		},
	} as unknown as LiveState;
	assert.equal(extractLiveDetail(withThinking), "thinking: in shutdown handler");

	// Falls back to retry error
	const withRetry = {
		run: activeRun,
		generation: {
			attempt: 2,
			retry: { at: Date.now() + 5000, error: "429 rate limited" },
		},
	} as unknown as LiveState;
	assert.equal(extractLiveDetail(withRetry), "retry: 429 rate limited");

	// resolvePrUrl uses explicit URL or falls back to canonical GitHub PR URL
	assert.equal(
		resolvePrUrl({ ownerRepo: "acme/demo", number: 42, url: "https://github.com/acme/demo/pull/42" }),
		"https://github.com/acme/demo/pull/42",
	);
	assert.equal(
		resolvePrUrl({ ownerRepo: "acme/demo", number: 42, url: "" }),
		"https://github.com/acme/demo/pull/42",
	);

	// summarizeUsageState aggregates models + tools and sorts by cost desc
	const usageSummary = summarizeUsageState({
		models: {
			"anthropic/claude-sonnet": {
				input: 1000,
				output: 500,
				cacheRead: 200,
				cacheWrite: 0,
				totalTokens: 1700,
				cost: { input: 0.003, output: 0.0075, cacheRead: 0.0001, cacheWrite: 0, total: 0.0106 },
			},
			"openai/gpt-5": {
				input: 2000,
				output: 1000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 3000,
				cost: { input: 0.01, output: 0.03, cacheRead: 0, cacheWrite: 0, total: 0.04 },
			},
		},
		tools: {},
	} as unknown as UsageState);
	assert.equal(usageSummary.inputTokens, 3000);
	assert.equal(usageSummary.outputTokens, 1500);
	assert.equal(usageSummary.cacheReadTokens, 200);
	assert.equal(usageSummary.totalTokens, 4700);
	assert.ok(Math.abs(usageSummary.totalCost - 0.0506) < 1e-9);
	assert.deepEqual(
		usageSummary.byModel.map((m) => m.model),
		["openai/gpt-5", "anthropic/claude-sonnet"],
	);
});

test("PR Shepherd: poller removes closed/merged PRs, aborts parked approvals, and updates open PR metadata", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-closed-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let openPrs: GitHubPrSummary[] = [
			{
				number: 209,
				title: "Will be closed",
				author: "alice",
				url: "https://github.com/acme/demo/pull/209",
				baseRefName: "main",
				headRefName: "feat/closed-soon",
				headRefOid: prSha,
				isDraft: false,
				updatedAt: "2026-11-30T11:00:00Z",
			},
			{
				number: 210,
				title: "Stays open",
				author: "bob",
				url: "https://github.com/acme/demo/pull/210",
				baseRefName: "main",
				headRefName: "feat/stays-open",
				headRefOid: prSha,
				isDraft: false,
				updatedAt: "2026-11-30T11:05:00Z",
			},
		];

		const closedPrCalls: Array<{ prNumber: number; comment?: string; deleteBranch?: boolean }> = [];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return openPrs;
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff() {
				return { mode: "full", range: `${initialSha}..${prSha}`, changedFiles: "auth.ts", diff: "+ok", truncated: false };
			},
			async getPrChecksAndComments() {
				return "OK";
			},
			async postReview() {
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
			async closePr({ prNumber, comment, deleteBranch }) {
				closedPrCalls.push({ prNumber, comment, deleteBranch });
				openPrs = openPrs.filter((p) => p.number !== prNumber);
				return `Closed PR #${prNumber}`;
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		// PR #209 parks on post_github_review; PR #210 finishes normally
		faux.setResponses([
			(transcript) => {
				const text = JSON.stringify(transcript.messages);
				if (text.includes("#209")) {
					return fauxAssistantMessage(
						[fauxToolCall("post_github_review", { event: "COMMENT", body: "Draft for #209" }, { id: "call-209" })],
						{ stopReason: "toolUse" },
					);
				}
				return fauxAssistantMessage("Reviewed PR #210.");
			},
			(transcript) => {
				const text = JSON.stringify(transcript.messages);
				if (text.includes("#209")) {
					return fauxAssistantMessage(
						[fauxToolCall("post_github_review", { event: "COMMENT", body: "Draft for #209" }, { id: "call-209-b" })],
						{ stopReason: "toolUse" },
					);
				}
				return fauxAssistantMessage("Reviewed PR #210.");
			},
		]);

		const events: string[] = [];
		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
				onEvent: (msg) => events.push(msg),
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => {
				const [rows, approvals] = await Promise.all([
					shepherd.listPrs(BACKGROUND_CONTEXT),
					shepherd.listPendingApprovals(BACKGROUND_CONTEXT),
				]);
				return rows.length === 2 && approvals.length === 1 && approvals[0]!.prNumber === 209;
			});

			const pr209Before = (await shepherd.listPrs(BACKGROUND_CONTEXT)).find((r) => r.ref.number === 209)!;

			// Close PR #209 on GitHub and rename PR #210
			openPrs = [
				{
					number: 210,
					title: "Stays open (renamed)",
					author: "bob",
					url: "https://github.com/acme/demo/pull/210",
					baseRefName: "main",
					headRefName: "feat/stays-open",
					headRefOid: prSha,
					isDraft: false,
					updatedAt: "2026-11-30T11:15:00Z",
				},
			];

			await shepherd.triggerPoll("pr-209-closed", BACKGROUND_CONTEXT);

			await waitUntil(async () => {
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 1 && rows[0]!.ref.number === 210 && rows[0]!.ref.title === "Stays open (renamed)";
			});

			const [rowsAfter, approvalsAfter, overviewAfter, closedPrDoc] = await Promise.all([
				shepherd.listPrs(BACKGROUND_CONTEXT),
				shepherd.listPendingApprovals(BACKGROUND_CONTEXT),
				shepherd.getAgentsOverview(BACKGROUND_CONTEXT),
				shepherd.harness.snapshot(PrStateDoc, pr209Before.ref.conversationId, BACKGROUND_CONTEXT),
			]);

			assert.equal(rowsAfter.length, 1);
			assert.equal(rowsAfter[0]!.ref.number, 210);
			assert.equal(rowsAfter[0]!.ref.title, "Stays open (renamed)");
			assert.equal(approvalsAfter.length, 0);
			assert.equal(overviewAfter.agents.length, 1);
			assert.equal(overviewAfter.agents[0]!.prNumber, 210);
			assert.equal(closedPrDoc?.status, "closed");
			assert.ok(events.some((e) => e.includes("Removed closed/merged PR acme/demo#209")));

			// Directly close PR #210 via shepherd.closePr()
			const pr210ConvId = rowsAfter[0]!.ref.conversationId;
			const closeRes = await shepherd.closePr("210", { comment: "Superseded" }, BACKGROUND_CONTEXT);
			assert.equal(closeRes.ref.number, 210);
			assert.deepEqual(closedPrCalls, [{ prNumber: 210, comment: "Superseded", deleteBranch: undefined }]);

			const [rowsFinal, overviewFinal, pr210Doc] = await Promise.all([
				shepherd.listPrs(BACKGROUND_CONTEXT),
				shepherd.getAgentsOverview(BACKGROUND_CONTEXT),
				shepherd.harness.snapshot(PrStateDoc, pr210ConvId, BACKGROUND_CONTEXT),
			]);
			assert.equal(rowsFinal.length, 0);
			assert.equal(overviewFinal.agents.length, 0);
			assert.equal(pr210Doc?.status, "closed");
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd CI helpers & failure investigation: rollup parsing, log extraction, and getPrCiStatus", async () => {
	const rollupFail = summarizeStatusCheckRollup([
		{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
		{ __typename: "CheckRun", name: "unit-tests", status: "COMPLETED", conclusion: "FAILURE" },
		{ __typename: "StatusContext", context: "deploy-preview", state: "PENDING" },
	]);
	assert.equal(rollupFail.ciOverall, "fail");
	assert.equal(rollupFail.ciFailedCount, 1);
	assert.deepEqual(rollupFail.ciFailedNames, ["unit-tests"]);

	const rollupPending = summarizeStatusCheckRollup([
		{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
		{ __typename: "CheckRun", name: "build", status: "IN_PROGRESS", conclusion: "" },
	]);
	assert.equal(rollupPending.ciOverall, "pending");

	const rollupPass = summarizeStatusCheckRollup([
		{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
	]);
	assert.equal(rollupPass.ciOverall, "pass");

	assert.deepEqual(
		parseActionsRunAndJob("https://github.com/acme/demo/actions/runs/987654/job/123456"),
		{ runId: "987654", jobId: "123456" },
	);
	assert.deepEqual(parseActionsRunAndJob("https://github.com/acme/demo/actions/runs/987654"), {
		runId: "987654",
	});

	const cleanedLog = extractFailureLogSnippet(
		[
			"test-job\tRun tests\t2026-11-30T12:00:01.000Z \x1b[32mPASS\x1b[0m src/a.test.ts",
			"test-job\tRun tests\t2026-11-30T12:00:02.000Z \x1b[31mFAIL\x1b[0m src/auth.test.ts",
			"test-job\tRun tests\t2026-11-30T12:00:02.100Z AssertionError: expected false to equal true",
			"test-job\tRun tests\t2026-11-30T12:00:02.200Z ##[error]Process completed with exit code 1.",
		].join("\n"),
	);
	assert.equal(cleanedLog.includes("\x1b["), false);
	assert.equal(cleanedLog.includes("2026-11-30T"), false);
	assert.ok(cleanedLog.includes("FAIL src/auth.test.ts"));
	assert.ok(cleanedLog.includes("AssertionError: expected false to equal true"));

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-ci-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 305,
						title: "Failing CI PR",
						author: "alice",
						url: "https://github.com/acme/demo/pull/305",
						baseRefName: "main",
						headRefName: "feat/ci-break",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-11-30T13:00:00Z",
						ciOverall: "fail",
						ciFailedCount: 1,
						ciFailedNames: ["unit-tests"],
					},
				];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff() {
				return { mode: "full", range: `${initialSha}..${prSha}`, changedFiles: "auth.ts", diff: "+ok", truncated: false };
			},
			async getPrChecksAndComments() {
				return "unit-tests FAIL";
			},
			async getPrCiStatus() {
				return {
					overall: "fail",
					total: 2,
					passed: 1,
					failed: 1,
					pending: 0,
					fetchedAt: Date.now(),
					checks: [
						{
							name: "unit-tests",
							bucket: "fail",
							state: "FAILURE",
							workflow: "CI",
							link: "https://github.com/acme/demo/actions/runs/987654/job/123456",
							runId: "987654",
							jobId: "123456",
							failureLog: "FAIL src/auth.test.ts\nAssertionError: debug bypass still active",
						},
						{
							name: "lint",
							bucket: "pass",
							state: "SUCCESS",
							workflow: "CI",
						},
					],
				};
			},
			async postReview() {
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "ci-fixer" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		let sawCiFailureLogInAgentPrompt = false;
		faux.setResponses([
			fauxAssistantMessage("Initial review complete."),
			(transcript) => {
				sawCiFailureLogInAgentPrompt = JSON.stringify(transcript.messages).includes(
					"AssertionError: debug bypass still active",
				);
				return fauxAssistantMessage("Found root cause of CI failure.");
			},
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "ci-fixer" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => (await shepherd.listPrs(BACKGROUND_CONTEXT)).length === 1);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
			assert.equal(rows[0]!.ref.ciOverall, "fail");
			assert.equal(rows[0]!.ref.ciFailedCount, 1);

			const { ciStatus } = await shepherd.getPrCiStatus("305", { refresh: true, includeLogs: true }, BACKGROUND_CONTEXT);
			assert.equal(ciStatus.overall, "fail");
			assert.equal(ciStatus.checks[0]!.name, "unit-tests");
			assert.ok(ciStatus.checks[0]!.failureLog?.includes("debug bypass still active"));

			// Persisted in PrStateDoc so getPrDetails immediately includes it
			const details = await shepherd.getPrDetails("305", BACKGROUND_CONTEXT);
			assert.equal(details.ciStatus?.failed, 1);
			assert.ok(details.ciStatus?.checks[0]!.failureLog?.includes("debug bypass still active"));

			// investigateCiFailure sends the failure log to the agent
			await shepherd.investigateCiFailure("305", BACKGROUND_CONTEXT);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);
			assert.equal(sawCiFailureLogInAgentPrompt, true);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd: stale approval auto-dismisses on new commit, steer wakes parked approval, and proxy pricing fallback works", async () => {
	// compactUserPrompt collapses buildReviewPrompt boilerplate
	assert.equal(
		compactUserPrompt("Please review PR #42 (acme/demo): \"Test\" by @alice\n1. Call get_pr_diff"),
		"[Auto review trigger] Please review PR #42 (acme/demo): \"Test\" by @alice",
	);
	assert.equal(
		compactUserPrompt("New commits arrived on PR #42 (acme/demo): \"Test\".\nHEAD moved..."),
		"[Auto review trigger] New commits arrived on PR #42 (acme/demo): \"Test\".",
	);

	// inferModelPricing & summarizeUsageState estimate cost for zero-cost proxy models
	const sonnetRates = inferModelPricing("hai-proxy/anthropic--claude-4.6-sonnet");
	assert.ok(sonnetRates.input > 0 && sonnetRates.output > 0);
	const estimated = summarizeUsageState({
		models: {
			"hai-proxy/anthropic--claude-4.6-sonnet": {
				input: 100_000,
				output: 10_000,
				cacheRead: 100_000,
				cacheWrite: 0,
				totalTokens: 210_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
		tools: {},
	} as unknown as UsageState);
	assert.ok(estimated.totalCost > 0.1, `expected non-zero estimated proxy cost, got ${estimated.totalCost}`);

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-unpark-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let openPrs: GitHubPrSummary[] = [
			{
				number: 401,
				title: "Stale approval test",
				author: "renovate",
				url: "https://github.com/acme/demo/pull/401",
				baseRefName: "main",
				headRefName: "renovate/node",
				headRefOid: prSha,
				isDraft: false,
				updatedAt: "2026-11-30T14:00:00Z",
				mergeable: "MERGEABLE",
				mergeStateStatus: "BLOCKED",
				reviewDecision: "APPROVED",
			},
		];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return openPrs;
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff({ headSha }) {
				return { mode: "full", range: `${initialSha}..${headSha}`, changedFiles: "auth.ts", diff: "+ok", truncated: false };
			},
			async getPrChecksAndComments() {
				return "OK";
			},
			async postReview() {
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		let sawSteerInstruction = false;
		let sawNewCommitReview = false;
		faux.setResponses([
			// Turn 1: initial review parks on post_github_review
			fauxAssistantMessage(
				[fauxToolCall("post_github_review", { event: "COMMENT", body: "Initial draft v1" }, { id: "call-v1" })],
				{ stopReason: "toolUse" },
			),
			// Turn 2: woken by steerPr -> parks a revised draft v2
			(transcript) => {
				sawSteerInstruction = JSON.stringify(transcript.messages).includes("Check error handling");
				return fauxAssistantMessage(
					[fauxToolCall("post_github_review", { event: "COMMENT", body: "Revised draft v2" }, { id: "call-v2" })],
					{ stopReason: "toolUse" },
				);
			},
			// Turn 3: woken by poller auto-dismissing stale approval when new SHA arrives
			(transcript) => {
				sawNewCommitReview = JSON.stringify(transcript.messages).includes("Superseded: PR HEAD moved");
				return fauxAssistantMessage("Acknowledged superseded draft.");
			},
			// Turn 4: new commit review runs immediately
			fauxAssistantMessage(
				[
					fauxToolCall(
						"record_findings",
						{ summary: "Reviewed new commit cleanly.", findings: [] },
						{ id: "call-rec-new" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done reviewing new commit."),
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => (await shepherd.listPendingApprovals(BACKGROUND_CONTEXT)).length === 1);

			// Verify mergeability metadata is persisted
			const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
			assert.equal(rows[0]!.ref.mergeStateStatus, "BLOCKED");
			assert.equal(rows[0]!.ref.reviewDecision, "APPROVED");

			// 1. Steer while parked on approval -> immediately unparks instead of stalling in queue
			const steerRes = await shepherd.steerPr("401", "Check error handling", BACKGROUND_CONTEXT);
			assert.equal(steerRes.mode, "woke_approval");

			await waitUntil(async () => {
				const pending = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
				return pending.length === 1 && pending[0]!.body.includes("Revised draft v2");
			});
			assert.equal(sawSteerInstruction, true);

			// 2. New commit arrives -> poller auto-dismisses stale v2 approval and immediately reviews new SHA
			const newSha = "11223344556677889900aabbccddeeff00112233";
			openPrs = [{ ...openPrs[0]!, headRefOid: newSha }];
			await shepherd.triggerPoll("new-commit", BACKGROUND_CONTEXT);

			await waitUntil(async () => {
				const d = await shepherd.getPrDetails("401", BACKGROUND_CONTEXT);
				return d.state?.lastReviewedSha === newSha;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);
			assert.equal(sawNewCommitReview, true);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd: inline comments, edited approval overrides, repo AGENTS.md, rebase, merge, abort, reset, and concurrency cap", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-lifecycle-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		await fs.writeFile(path.join(repoPath, "AGENTS.md"), "Always verify TypeScript strict mode.\n");
		const loadedGuide = await loadRepoGuidelines(repoPath);
		assert.ok(loadedGuide?.includes("Always verify TypeScript strict mode."));

		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		const postedReviews: Array<{
			prNumber: number;
			event: ReviewEvent;
			body: string;
			comments?: readonly InlineReviewComment[];
		}> = [];
		const mergedCalls: Array<{ prNumber: number; method: MergeMethod; auto?: boolean }> = [];
		const removedWorktrees: string[] = [];
		const resetWorktrees: string[] = [];
		let rebaseCalls = 0;

		const rebasedSha = "99887766554433221100ffeeddccbbaa99887766";
		let openPrs: GitHubPrSummary[] = [
			{
				number: 501,
				title: "PR with inline comments & lifecycle",
				author: "alice",
				url: "https://github.com/acme/demo/pull/501",
				baseRefName: "main",
				headRefName: "feat/lifecycle",
				headRefOid: prSha,
				isDraft: false,
				updatedAt: "2026-11-30T14:10:00Z",
				ciOverall: "pass",
				mergeable: "MERGEABLE",
				mergeStateStatus: "BEHIND",
				reviewDecision: "APPROVED",
			},
			{
				number: 502,
				title: "Second PR (deferred by concurrency cap)",
				author: "bob",
				url: "https://github.com/acme/demo/pull/502",
				baseRefName: "main",
				headRefName: "feat/second",
				headRefOid: prSha,
				isDraft: false,
				updatedAt: "2026-11-30T14:11:00Z",
			},
		];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return openPrs;
			},
			async ensureWorktree({ prNumber }) {
				return prNumber === 501 ? repoPath : path.join(worktreesDir, `wt-${prNumber}`);
			},
			async getPrDiff() {
				return { mode: "full", range: `${initialSha}..${prSha}`, changedFiles: "auth.ts", diff: "+ok", truncated: false };
			},
			async getPrChecksAndComments() {
				return "CI green";
			},
			async postReview({ prNumber, event, body, comments }) {
				postedReviews.push({ prNumber, event, body, comments });
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
			async rebasePrBranch() {
				rebaseCalls += 1;
				return { status: "rebased", headSha: rebasedSha, output: "Rebased cleanly" };
			},
			async mergePr({ prNumber, method, auto }) {
				mergedCalls.push({ prNumber, method, auto });
				openPrs = openPrs.filter((p) => p.number !== prNumber);
				return `Merged #${prNumber}`;
			},
			async resetWorktree({ worktreePath }) {
				resetWorktrees.push(worktreePath);
			},
			async removeWorktree({ worktreePath }) {
				removedWorktrees.push(worktreePath);
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		let sawRepoGuidelinesInSystem = false;
		faux.setResponses([
			(transcript) => {
				sawRepoGuidelinesInSystem = JSON.stringify(transcript).includes("Always verify TypeScript strict mode.");
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"post_github_review",
							{
								event: "COMMENT",
								body: "Original AI draft",
								comments: [{ path: "auth.ts", line: 2, body: "Check debug role" }],
							},
							{ id: "call-inline" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("Posted review with inline comments."),
			fauxAssistantMessage("Reviewed PR 502."),
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					maxConcurrentReviews: 1,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			// With maxConcurrentReviews=1, PR #501 runs first and parks with inline comments
			await waitUntil(async () => (await shepherd.listPendingApprovals(BACKGROUND_CONTEXT)).length === 1);
			assert.equal(sawRepoGuidelinesInSystem, true);

			const pending = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
			assert.equal(pending[0]!.prNumber, 501);
			assert.equal(pending[0]!.inlineComments?.length, 1);
			assert.equal(pending[0]!.inlineComments?.[0]?.path, "auth.ts");

			// Approve with edited overrideEvent + overrideBody (as $EDITOR flow does!)
			await shepherd.decideApproval(
				"501",
				{ allow: true, overrideEvent: "APPROVE", overrideBody: "Human-edited LGTM!" },
				BACKGROUND_CONTEXT,
			);
			await waitUntil(async () => postedReviews.length === 1);
			assert.equal(postedReviews[0]!.event, "APPROVE");
			assert.equal(postedReviews[0]!.body, "Human-edited LGTM!");
			assert.equal(postedReviews[0]!.comments?.length, 1);

			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			// Reset worktree & Rebase PR #501
			await shepherd.resetPrWorktree("501", BACKGROUND_CONTEXT);
			assert.deepEqual(resetWorktrees, [repoPath]);

			const rebaseRes = await shepherd.rebasePr("501", { askAgentOnConflict: true }, BACKGROUND_CONTEXT);
			assert.equal(rebaseCalls, 1);
			assert.equal(rebaseRes.result.status, "rebased");
			assert.equal((await shepherd.getPrDetails("501", BACKGROUND_CONTEXT)).state?.headSha, rebasedSha);

			// Abort PR #501 (safe no-op when idle) & Merge PR #501 -> cleans up registry & worktree
			await shepherd.abortPr("501", BACKGROUND_CONTEXT);
			const mergeRes = await shepherd.mergePr("501", { method: "squash", auto: false }, BACKGROUND_CONTEXT);
			assert.equal(mergeRes.mergedImmediately, true);
			assert.deepEqual(mergedCalls, [{ prNumber: 501, method: "squash", auto: false }]);
			assert.deepEqual(removedWorktrees, [repoPath]);

			const remainingPrs = await shepherd.listPrs(BACKGROUND_CONTEXT);
			assert.equal(remainingPrs.some((r) => r.ref.number === 501), false);

			// Remove watched repo
			const removedRepo = await shepherd.removeRepo("acme/demo", BACKGROUND_CONTEXT);
			assert.equal(removedRepo.ownerRepo, "acme/demo");
			assert.equal((await shepherd.listRepos(BACKGROUND_CONTEXT)).length, 0);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd: answering one question resolves another open question when addressed, reassigns userResponse, and preserves settled findings", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-cross-finding-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 601,
						title: "Cross-finding resolution PR",
						author: "alice",
						url: "https://github.com/acme/demo/pull/601",
						baseRefName: "main",
						headRefName: "feat/cross-finding",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-11-30T14:30:00Z",
					},
				];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff() {
				return { mode: "full", range: `${initialSha}..${prSha}`, changedFiles: "Dockerfile", diff: "+node:26", truncated: false };
			},
			async getPrChecksAndComments() {
				return "CI pending";
			},
			async postReview() {
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		let sawOtherOpenFindingInPrompt = false;
		faux.setResponses([
			// Initial review records two open findings: f-1 and f-2
			fauxAssistantMessage(
				[
					fauxToolCall(
						"record_findings",
						{
							summary: "Two open questions remain.",
							findings: [
								{
									id: "f-1",
									severity: "question",
									file: "Dockerfile",
									line: 1,
									title: "Pin node:26 minor tag?",
									details: "Should node:26-alpine3.24 be pinned to a specific patch?",
									status: "open",
								},
								{
									id: "f-2",
									severity: "question",
									title: "CI checks still pending",
									details: "Waiting for CI checks to finish.",
									status: "open",
								},
							],
						},
						{ id: "call-rec-init" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Recorded f-1 and f-2."),
			// When human answers under f-2 addressing f-1, agent sees f-1 in prompt, resolves f-1, moves userResponse, keeps f-2 open
			(transcript) => {
				const serialized = JSON.stringify(transcript.messages);
				sawOtherOpenFindingInPrompt =
					serialized.includes("Other currently open findings/questions") &&
					serialized.includes("f-1 [question]") &&
					serialized.includes("Pin node:26 minor tag?");
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"record_findings",
							{
								summary: "f-1 resolved by human reply; f-2 still open.",
								findings: [
									{
										id: "f-1",
										severity: "question",
										file: "Dockerfile",
										line: 1,
										title: "Pin node:26 minor tag?",
										details: "Human confirmed floating node:26-alpine3.24 is intentional.",
										status: "resolved",
										userResponse: "Keep node:26-alpine3.24 floating, that is intentional",
									},
									{
										id: "f-2",
										severity: "question",
										title: "CI checks still pending",
										details: "Waiting for CI checks to finish.",
										status: "open",
										userResponse: "",
									},
								],
							},
							{ id: "call-rec-cross" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("Marked f-1 resolved; f-2 remains open."),
			// Follow-up steer resolves f-2 and omits f-1 — record_findings must preserve resolved f-1!
			fauxAssistantMessage(
				[
					fauxToolCall(
						"record_findings",
						{
							summary: "All findings settled.",
							findings: [
								{
									id: "f-2",
									severity: "question",
									title: "CI checks still pending",
									details: "CI is green now.",
									status: "dismissed",
								},
							],
						},
						{ id: "call-rec-f2" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Dismissed f-2."),
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => {
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 1 && (rows[0]!.state?.findings.length ?? 0) === 2 && !rows[0]!.busy;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			// Human answers under f-2 while actually addressing f-1
			await shepherd.answerFinding("601", "f-2", "Keep node:26-alpine3.24 floating, that is intentional", BACKGROUND_CONTEXT);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			assert.equal(sawOtherOpenFindingInPrompt, true);
			const afterFirst = await shepherd.getPrDetails("601", BACKGROUND_CONTEXT);
			const f1 = afterFirst.state?.findings.find((f) => f.id === "f-1");
			const f2 = afterFirst.state?.findings.find((f) => f.id === "f-2");
			assert.equal(f1?.status, "resolved");
			assert.equal(f1?.userResponse, "Keep node:26-alpine3.24 floating, that is intentional");
			assert.equal(f2?.status, "open");
			assert.equal(f2?.userResponse, undefined);

			// Steer resolves f-2 while omitting f-1 -> resolved f-1 must still be retained!
			await shepherd.steerPr("601", "CI is green now", BACKGROUND_CONTEXT);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			const afterSecond = await shepherd.getPrDetails("601", BACKGROUND_CONTEXT);
			assert.equal(afterSecond.state?.findings.length, 2);
			assert.equal(afterSecond.state?.findings.find((f) => f.id === "f-1")?.status, "resolved");
			assert.equal(afterSecond.state?.findings.find((f) => f.id === "f-2")?.status, "dismissed");
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd: finding agentResponse is populated from record_findings and falls back to transcript reply", async () => {
	// 1. Direct helper test: transcript extraction resets on new question and ignores empty assistant turns
	const replies = extractFindingAgentReplies([
		{
			model: [
				{
					role: "user",
					content: 'Human response submitted under finding f-2 [minor] "Docker tag":\nwhat is a floating minor/patch?\n\nStart working on this response immediately:\n- ...',
				},
			],
		},
		{
			model: [
				{
					role: "assistant",
					content: [
						{ type: "text", text: "A floating tag means minor/patch is not pinned (e.g. node:26 vs node:26.14.1)." },
						{ type: "toolCall", id: "tc-1", name: "record_findings", arguments: {} },
					],
				},
			],
		},
		{
			model: [{ role: "assistant", content: [] }],
		},
	]);
	assert.equal(
		replies.get("f-2"),
		"A floating tag means minor/patch is not pinned (e.g. node:26 vs node:26.14.1).",
	);

	// compactUserPrompt strips internal boilerplate instructions for clean transcript display
	const compacted = compactUserPrompt(
		'Human response submitted under finding f-2 [minor] "Docker tag":\nwhat is a floating minor/patch?\n\nStart working on this response immediately:\n- Evaluate all open findings',
	);
	assert.equal(compacted, 'Human response submitted under finding f-2 [minor] "Docker tag":\nwhat is a floating minor/patch?');
});

test("PR Shepherd: rebase_pr tool, forceWithLease push approval, targetBranch override, and real git rebase+force-with-lease", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-rebase-test-"));
	try {
		// Part 1: Real git rebasePrBranch (push: false & push: true) + pushPrChanges (--force-with-lease)
		const bareOrigin = path.join(tmpDir, "origin.git");
		const cloneDir = path.join(tmpDir, "work");
		await execFileAsync("git", ["init", "--bare", "-b", "main", bareOrigin]);
		await execFileAsync("git", ["config", "receive.denyNonFastForwards", "false"], { cwd: bareOrigin });
		await execFileAsync("git", ["clone", bareOrigin, cloneDir]);
		await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: cloneDir });
		await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: cloneDir });

		await fs.writeFile(path.join(cloneDir, "base.txt"), "v1\n", "utf8");
		await execFileAsync("git", ["add", "."], { cwd: cloneDir });
		await execFileAsync("git", ["commit", "-m", "initial"], { cwd: cloneDir });
		await execFileAsync("git", ["push", "-u", "origin", "main"], { cwd: cloneDir });

		// Create feature branch
		await execFileAsync("git", ["checkout", "-b", "feat/rebase-me"], { cwd: cloneDir });
		await fs.writeFile(path.join(cloneDir, "feat.txt"), "feature work\n", "utf8");
		await execFileAsync("git", ["add", "."], { cwd: cloneDir });
		await execFileAsync("git", ["commit", "-m", "feat: add feat.txt"], { cwd: cloneDir });
		await execFileAsync("git", ["push", "-u", "origin", "feat/rebase-me"], { cwd: cloneDir });
		const featSha1 = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: cloneDir })).stdout.trim();

		// Advance origin/main with a non-conflicting commit
		await execFileAsync("git", ["checkout", "main"], { cwd: cloneDir });
		await fs.writeFile(path.join(cloneDir, "main-only.txt"), "main update 1\n", "utf8");
		await execFileAsync("git", ["add", "."], { cwd: cloneDir });
		await execFileAsync("git", ["commit", "-m", "chore: advance main 1"], { cwd: cloneDir });
		await execFileAsync("git", ["push", "origin", "main"], { cwd: cloneDir });

		// Detach on feat/rebase-me like a PR worktree
		await execFileAsync("git", ["checkout", "--detach", featSha1], { cwd: cloneDir });

		const realAdapter = createCliGitHubAdapter();
		// Local rebase (push: false) — must rebase HEAD without pushing to origin
		const localRebase = await realAdapter.rebasePrBranch!({
			worktreePath: cloneDir,
			baseRef: "main",
			headRef: "feat/rebase-me",
			expectedHeadSha: featSha1,
			push: false,
		});
		assert.equal(localRebase.status, "rebased");
		assert.equal(localRebase.pushed, false);
		assert.notEqual(localRebase.headSha, featSha1);

		// Remote should still be at featSha1 before pushPrChanges
		const remoteBefore = (
			await execFileAsync("git", ["rev-parse", "refs/heads/feat/rebase-me"], { cwd: bareOrigin })
		).stdout.trim();
		assert.equal(remoteBefore, featSha1);

		// pushPrChanges must succeed with --force-with-lease after rebase (even if forceWithLease omitted, auto-detects divergence!)
		const pushRes = await realAdapter.pushPrChanges({
			worktreePath: cloneDir,
			headRef: "feat/rebase-me",
			baseHeadSha: featSha1,
			commitMessage: "chore: rebase onto main",
		});
		assert.equal(pushRes.pushedSha, localRebase.headSha);
		assert.equal(pushRes.forcePushed, true);
		const remoteAfter1 = (
			await execFileAsync("git", ["rev-parse", "refs/heads/feat/rebase-me"], { cwd: bareOrigin })
		).stdout.trim();
		assert.equal(remoteAfter1, localRebase.headSha);

		// Advance origin/main a second time and test rebasePrBranch({ push: true })
		await execFileAsync("git", ["checkout", "main"], { cwd: cloneDir });
		await fs.writeFile(path.join(cloneDir, "main-only-2.txt"), "main update 2\n", "utf8");
		await execFileAsync("git", ["add", "."], { cwd: cloneDir });
		await execFileAsync("git", ["commit", "-m", "chore: advance main 2"], { cwd: cloneDir });
		await execFileAsync("git", ["push", "origin", "main"], { cwd: cloneDir });
		await execFileAsync("git", ["checkout", "--detach", localRebase.headSha], { cwd: cloneDir });

		const pushedRebase = await realAdapter.rebasePrBranch!({
			worktreePath: cloneDir,
			baseRef: "main",
			headRef: "feat/rebase-me",
			expectedHeadSha: localRebase.headSha,
			push: true,
		});
		assert.equal(pushedRebase.status, "rebased");
		assert.equal(pushedRebase.pushed, true);
		const remoteAfter2 = (
			await execFileAsync("git", ["rev-parse", "refs/heads/feat/rebase-me"], { cwd: bareOrigin })
		).stdout.trim();
		assert.equal(remoteAfter2, pushedRebase.headSha);

		// Part 2: End-to-end shepherd test for rebase_pr tool -> forceWithLease approval -> pushPrChanges + targetBranch override
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		const rebaseCalls: Array<{ baseRef: string; push?: boolean }> = [];
		const pushCalls: Array<{ forceWithLease?: boolean; commitMessage: string }> = [];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/rebase-app";
			},
			async listOpenPrs() {
				return [
					{
						number: 701,
						title: "feat: behind main",
						author: "alice",
						url: "https://github.com/acme/rebase-app/pull/701",
						baseRefName: "main",
						headRefName: "feat/behind",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-11-30T14:00:00Z",
						mergeStateStatus: "BEHIND",
					},
				];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff(): Promise<PrDiffResult> {
				return { mode: "full", range: "origin/main...HEAD", changedFiles: "M src/app.ts", diff: "+ok", truncated: false };
			},
			async getPrChecksAndComments() {
				return "CI Checks: passed";
			},
			async postReview() {
				return "Posted";
			},
			async pushPrChanges(opts) {
				pushCalls.push({ forceWithLease: opts.forceWithLease, commitMessage: opts.commitMessage });
				return {
					pushedSha: "rebasedpushed77777777",
					committed: false,
					forcePushed: Boolean(opts.forceWithLease),
					output: "Pushed with --force-with-lease",
				};
			},
			async rebasePrBranch(opts) {
				rebaseCalls.push({ baseRef: opts.baseRef, push: opts.push });
				return {
					status: "rebased",
					headSha: opts.push ? "directrebase88888888" : "localrebase66666666",
					pushed: Boolean(opts.push),
					output: `Rebased onto origin/${opts.baseRef}`,
				};
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		let turn = 0;
		faux.setResponses([
			() => {
				turn++;
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"record_findings",
							{
								summary: "Branch is behind main.",
								findings: [],
							},
							{ id: "call-rec-701" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => {
				turn++;
				return fauxAssistantMessage("Initial review done.");
			},
			// After steer "Please rebase onto main": call rebase_pr
			() => {
				turn++;
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"rebase_pr",
							{
								targetBranch: "main",
							},
							{ id: "call-rebase-701" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			// Then call push_pr_changes with forceWithLease: true
			() => {
				turn++;
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"push_pr_changes",
							{
								commitMessage: "chore: rebase onto main",
								summary: "Rebased feat/behind onto origin/main and verified checks.",
								forceWithLease: true,
							},
							{ id: "call-push-701" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => {
				turn++;
				return fauxAssistantMessage("Rebased and pushed with --force-with-lease.");
			},
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => {
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 1 && rows[0]!.state?.status === "reviewed" && !rows[0]!.busy;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			// 1. Steer agent to rebase onto main
			await shepherd.steerPr("701", "Please rebase onto main", BACKGROUND_CONTEXT);

			// Wait for push_pr_changes approval gate to park
			await waitUntil(async () => {
				const approvals = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
				return approvals.length === 1 && approvals[0]!.kind === "push";
			});

			assert.equal(rebaseCalls.length, 1);
			assert.deepEqual(rebaseCalls[0], { baseRef: "main", push: false });

			const approvals = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
			assert.equal(approvals[0]!.forceWithLease, true);
			assert.match(approvals[0]!.body, /FORCE PUSH \(--force-with-lease\)/);

			// Approve force-with-lease push
			await shepherd.decideApproval("701", { allow: true }, BACKGROUND_CONTEXT);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			assert.equal(pushCalls.length, 1);
			assert.equal(pushCalls[0]!.forceWithLease, true);
			const afterPush = await shepherd.getPrDetails("701", BACKGROUND_CONTEXT);
			assert.equal(afterPush.ref.headSha, "rebasedpushed77777777");

			// 2. User-triggered rebasePr with explicit targetBranch override ("master")
			const directRes = await shepherd.rebasePr("701", { targetBranch: "master" }, BACKGROUND_CONTEXT);
			assert.equal(directRes.targetBase, "master");
			assert.equal(directRes.result.status, "rebased");
			assert.deepEqual(rebaseCalls[1], { baseRef: "master", push: true });
			assert.equal(turn >= 5, true);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd: XDG TOML config (db_path, post_comments) and local-only mode blocking post_github_review", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-config-toml-"));
	try {
		const xdgDir = path.join(tmpDir, "xdg");
		const cfgPath = defaultUserConfigPath({ XDG_CONFIG_HOME: xdgDir });
		assert.equal(cfgPath, path.join(xdgDir, "pr-shepherd", "config.toml"));

		const customDb = path.join(tmpDir, "state", "custom.sqlite");
		const written = writeStarterConfig(cfgPath, {
			dbPath: customDb,
			worktreesDir: path.join(tmpDir, "state", "worktrees"),
			postComments: false,
			pollIntervalMs: 45_000,
			maxConcurrentReviews: 5,
			notify: true,
			model: { provider: "faux", modelId: "reviewer-1" },
			initialRepos: [],
		});
		assert.equal(written, cfgPath);

		const loaded = loadConfigFile({ env: { XDG_CONFIG_HOME: xdgDir }, cwd: tmpDir });
		assert.equal(loaded.path, cfgPath);
		assert.equal(loaded.data.dbPath, customDb);
		assert.equal(loaded.data.postComments, false);
		assert.equal(loaded.data.pollIntervalMs, 45_000);
		assert.equal(loaded.data.maxConcurrentReviews, 5);
		assert.equal(loaded.data.notify, true);

		// parseCliConfig loads XDG config.toml and lets CLI flags override it
		const parsedFromToml = parseCliConfig([], { XDG_CONFIG_HOME: xdgDir }, undefined, undefined, { cwd: tmpDir });
		assert.equal(parsedFromToml.config.configPath, cfgPath);
		assert.equal(parsedFromToml.config.dbPath, customDb);
		assert.equal(parsedFromToml.config.postComments, false);
		assert.equal(parsedFromToml.config.explicitPostComments, true);

		const parsedOverride = parseCliConfig(["--comment"], { XDG_CONFIG_HOME: xdgDir }, undefined, undefined, {
			cwd: tmpDir,
		});
		assert.equal(parsedOverride.config.postComments, true);

		// Also verify db_path without worktrees_dir places worktrees alongside DB
		const minimalToml = path.join(tmpDir, "minimal.toml");
		await fs.writeFile(minimalToml, 'db_path = "./data/my.sqlite"\npost_comments = false\n', "utf8");
		const parsedMinimal = parseCliConfig(["--config", minimalToml], {}, undefined, undefined, { cwd: tmpDir });
		assert.equal(parsedMinimal.config.dbPath, path.join(tmpDir, "data", "my.sqlite"));
		assert.equal(parsedMinimal.config.worktreesDir, path.join(tmpDir, "data", "worktrees"));
		assert.equal(parsedMinimal.config.postComments, false);

		// End-to-end: when postComments is false, post_github_review is blocked cleanly and never parks/posts
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		let postedCount = 0;
		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/local-only";
			},
			async listOpenPrs() {
				return [
					{
						number: 801,
						title: "Local only review",
						author: "bob",
						url: "https://github.com/acme/local-only/pull/801",
						baseRefName: "main",
						headRefName: "feat/local-only",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-11-30T15:00:00Z",
					},
				];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff(): Promise<PrDiffResult> {
				return { mode: "full", range: "origin/main...HEAD", changedFiles: "a.ts", diff: "+1", truncated: false };
			},
			async getPrChecksAndComments() {
				return "CI Checks: passed";
			},
			async postReview() {
				postedCount++;
				return "Posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		let sawDisabledPrompt = false;
		let sawBlockedToolResult = false;
		faux.setResponses([
			(transcript) => {
				const serialized = JSON.stringify(transcript.messages);
				sawDisabledPrompt = serialized.includes("postComments: false");
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"record_findings",
							{ summary: "Local review complete.", findings: [] },
							{ id: "call-rec-801" },
						),
						fauxToolCall(
							"post_github_review",
							{ event: "COMMENT", body: "Should be blocked" },
							{ id: "call-post-801" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			(transcript) => {
				const serialized = JSON.stringify(transcript.messages);
				sawBlockedToolResult = serialized.includes("Posting GitHub PR review comments is disabled");
				return fauxAssistantMessage("Kept findings local.");
			},
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath: customDb,
					worktreesDir: path.join(tmpDir, "state", "worktrees"),
					postComments: false,
					explicitPostComments: true,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => {
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 1 && rows[0]!.state?.status === "reviewed" && !rows[0]!.busy;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			assert.equal(shepherd.getPostComments(), false);
			assert.equal(sawDisabledPrompt, true);
			assert.equal(sawBlockedToolResult, true);
			assert.equal(postedCount, 0);
			assert.equal((await shepherd.listPendingApprovals(BACKGROUND_CONTEXT)).length, 0);

			// Toggle on and verify durability across close/reopen
			await shepherd.setPostComments(true, BACKGROUND_CONTEXT);
			assert.equal(shepherd.getPostComments(), true);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}

		// Reopen without explicitPostComments -> restores persisted `true` from SQLite
		const reopened = await PrShepherd.open(
			{
				config: {
					dbPath: customDb,
					worktreesDir: path.join(tmpDir, "state", "worktrees"),
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [],
				},
				models,
				adapter,
				startPoller: false,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			assert.equal(reopened.getPostComments(), true);
		} finally {
			await reopened.close(BACKGROUND_CONTEXT);
		}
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

		const cliOverride = loadShepherdRuntimeConfig(
			["--thinking", "high", "--model", "shorthand/fast-model"],
			{ ...env, PR_SHEPHERD_THINKING_LEVEL: "xhigh" },
		);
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

test("PR Shepherd poller: pagination limit protects open PRs from false eviction and verifies via getPrState", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-limit-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let listedPrs: GitHubPrSummary[] = [
			{
				number: 10,
				title: "Older open PR",
				author: "alice",
				url: "https://github.com/acme/demo/pull/10",
				baseRefName: "main",
				headRefName: "feat/old",
				headRefOid: prSha,
				isDraft: false,
				updatedAt: "2026-12-01T08:00:00Z",
			},
			{
				number: 11,
				title: "Second open PR",
				author: "bob",
				url: "https://github.com/acme/demo/pull/11",
				baseRefName: "main",
				headRefName: "feat/second",
				headRefOid: prSha,
				isDraft: false,
				updatedAt: "2026-12-01T08:01:00Z",
			},
		];
		const prStateByNumber = new Map<number, "OPEN" | "CLOSED" | "MERGED" | "UNKNOWN">([
			[10, "OPEN"],
			[11, "OPEN"],
		]);
		const removedWorktrees: string[] = [];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs(_localRepoPath, opts) {
				const limit = opts?.limit ?? 200;
				return listedPrs.slice(0, limit);
			},
			async getPrState(_localRepoPath, prNumber) {
				return prStateByNumber.get(prNumber) ?? "UNKNOWN";
			},
			async ensureWorktree({ prNumber }) {
				return path.join(worktreesDir, `pr-${prNumber}`);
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
			async removeWorktree({ worktreePath }) {
				removedWorktrees.push(worktreePath);
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage("Reviewed #10"),
			fauxAssistantMessage("Reviewed #11"),
			fauxAssistantMessage("Reviewed #12"),
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					postComments: false,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					maxOpenPrs: 2,
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => (await shepherd.listPrs(BACKGROUND_CONTEXT)).length === 2);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			// Now a 3rd PR arrives; listOpenPrs(limit=2) returns [#12, #11] — truncating #10.
			// Because getPrState(10) === "OPEN", #10 MUST remain tracked and its worktree untouched!
			listedPrs = [
				{
					number: 12,
					title: "Newest open PR",
					author: "carol",
					url: "https://github.com/acme/demo/pull/12",
					baseRefName: "main",
					headRefName: "feat/newest",
					headRefOid: prSha,
					isDraft: false,
					updatedAt: "2026-12-01T08:05:00Z",
				},
				listedPrs[1]!,
				listedPrs[0]!,
			];
			await shepherd.triggerPoll("truncated-still-open", BACKGROUND_CONTEXT);
			await waitUntil(async () => (await shepherd.listPrs(BACKGROUND_CONTEXT)).length === 3);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			const numbersAfterTrunc = (await shepherd.listPrs(BACKGROUND_CONTEXT))
				.map((r) => r.ref.number)
				.sort((a, b) => a - b);
			assert.deepEqual(numbersAfterTrunc, [10, 11, 12]);
			assert.equal(removedWorktrees.length, 0);

			// Now PR #10 is actually MERGED -> getPrState(10) === "MERGED" -> MUST be evicted!
			prStateByNumber.set(10, "MERGED");
			await shepherd.triggerPoll("truncated-now-merged", BACKGROUND_CONTEXT);
			await waitUntil(async () => (await shepherd.listPrs(BACKGROUND_CONTEXT)).length === 2);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			const numbersAfterMerge = (await shepherd.listPrs(BACKGROUND_CONTEXT))
				.map((r) => r.ref.number)
				.sort((a, b) => a - b);
			assert.deepEqual(numbersAfterMerge, [11, 12]);
			assert.equal(removedWorktrees.length, 1);
			assert.ok(removedWorktrees.some((p) => p.endsWith("pr-10")));
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("runCmd enforces subprocess timeouts and honors AbortSignal", async () => {
	// 1) Normal fast command succeeds
	const ok = await runCmd(process.execPath, ["-e", "console.log('hello')"], process.cwd(), { timeoutMs: 5_000 });
	assert.equal(ok.exitCode, 0);
	assert.equal(ok.stdout.trim(), "hello");

	// 2) Timeout kills stalled subprocess and reports clear timeout message (even with allowExitCodes)
	await assert.rejects(
		() =>
			runCmd(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], process.cwd(), {
				timeoutMs: 120,
				allowExitCodes: [0, 1],
			}),
		/timed out after \d+s/,
	);

	// 3) Pre-aborted signal immediately aborts without spawning
	const preAborted = new AbortController();
	preAborted.abort();
	await assert.rejects(
		() => runCmd(process.execPath, ["-e", "console.log('never')"], process.cwd(), { signal: preAborted.signal }),
		/aborted/,
	);

	// 4) In-flight abort terminates running subprocess
	const inflight = new AbortController();
	setTimeout(() => inflight.abort(), 80);
	await assert.rejects(
		() =>
			runCmd(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], process.cwd(), {
				timeoutMs: 10_000,
				signal: inflight.signal,
			}),
		/aborted/,
	);
});

test("checkBlockedBashCommand blocks direct/wrapped git push and mutating gh commands while allowing safe reads", () => {
	// Direct & wrapped git push -> blocked
	assert.equal(isDirectGitPushCommand("git push origin main"), true);
	assert.equal(isDirectGitPushCommand("git -C /tmp/repo push --force-with-lease"), true);
	assert.equal(isDirectGitPushCommand("FOO=1 env git push"), true);
	assert.equal(isDirectGitPushCommand('sh -c "git push origin feat/x"'), true);
	assert.equal(isDirectGitPushCommand("bash -lc 'npm test && git push'"), true);
	assert.equal(isDirectGitPushCommand("echo $(git push origin HEAD)"), true);
	assert.equal(isDirectGitPushCommand("/usr/bin/git push"), true);

	// Safe git & shell commands mentioning "push" in strings -> allowed
	assert.equal(checkBlockedBashCommand('git commit -m "avoid direct git push"'), undefined);
	assert.equal(checkBlockedBashCommand('echo "do not run git push"'), undefined);
	assert.equal(checkBlockedBashCommand("git status && git diff"), undefined);
	assert.equal(checkBlockedBashCommand("npm test"), undefined);

	// Mutating gh commands -> blocked
	assert.ok(checkBlockedBashCommand("gh pr review 42 --approve"));
	assert.ok(checkBlockedBashCommand("gh pr comment 42 --body 'LGTM'"));
	assert.ok(checkBlockedBashCommand("gh pr merge 42 --squash"));
	assert.ok(checkBlockedBashCommand("gh pr close 42"));
	assert.ok(checkBlockedBashCommand("gh pr edit 42 --title foo"));
	assert.ok(checkBlockedBashCommand("gh issue comment 10 --body hi"));
	assert.ok(checkBlockedBashCommand("gh api repos/acme/demo/pulls/42/reviews -X POST"));
	assert.ok(checkBlockedBashCommand("gh api repos/acme/demo/pulls/42/comments -f body=hi"));
	assert.ok(checkBlockedBashCommand('bash -c "gh pr review 42 --comment -b hi"'));

	// Read-only gh commands -> allowed
	assert.equal(checkBlockedBashCommand("gh pr view 42 --json title"), undefined);
	assert.equal(checkBlockedBashCommand("gh pr checks 42"), undefined);
	assert.equal(checkBlockedBashCommand("gh pr diff 42"), undefined);
	assert.equal(checkBlockedBashCommand("gh run view 12345 --log-failed"), undefined);
	assert.equal(checkBlockedBashCommand("gh api repos/acme/demo/pulls/42"), undefined);
	assert.equal(checkBlockedBashCommand("gh api repos/acme/demo/pulls/42 -X GET"), undefined);
});

test("PR Shepherd: pruneOrphanWorktrees removes untracked worktrees while preserving active and unrelated dirs", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-gc-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");
		await fs.mkdir(worktreesDir, { recursive: true });

		const activeWt = path.join(worktreesDir, "acme_demo-pr-50");
		await runCmd("git", ["worktree", "add", "--detach", activeWt, prSha], repoPath);

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 50,
						title: "Active PR",
						author: "alice",
						url: "https://github.com/acme/demo/pull/50",
						baseRefName: "main",
						headRefName: "feat/active",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-12-01T09:00:00Z",
					},
				];
			},
			async ensureWorktree() {
				return activeWt;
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

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("Reviewed #50")]);

		const shepherd = await PrShepherd.open(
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
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => (await shepherd.listPrs(BACKGROUND_CONTEXT)).length === 1);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			// Create orphan real git worktree, orphan stale PR dir, and an unrelated non-worktree dir
			const orphanGitWt = path.join(worktreesDir, "acme_demo-pr-999");
			await runCmd("git", ["worktree", "add", "--detach", orphanGitWt, prSha], repoPath);
			const orphanStaleDir = path.join(worktreesDir, "acme_demo-pr-888");
			await fs.mkdir(orphanStaleDir, { recursive: true });
			const unrelatedDir = path.join(worktreesDir, "keep-unrelated");
			await fs.mkdir(unrelatedDir, { recursive: true });

			const gc = await shepherd.pruneOrphanWorktrees(BACKGROUND_CONTEXT);
			assert.equal(gc.errors.length, 0);
			assert.equal(gc.removedPaths.length, 2);
			assert.ok(gc.removedPaths.includes(path.resolve(orphanGitWt)));
			assert.ok(gc.removedPaths.includes(path.resolve(orphanStaleDir)));
			assert.ok(gc.prunedRepos.includes(path.resolve(repoPath)));

			// Active tracked worktree and unrelated dir must remain intact
			await fs.access(activeWt);
			await fs.access(unrelatedDir);
			await assert.rejects(() => fs.access(orphanGitWt));
			await assert.rejects(() => fs.access(orphanStaleDir));

			const wtList = (await runCmd("git", ["worktree", "list"], repoPath)).stdout;
			assert.ok(wtList.includes("acme_demo-pr-50"));
			assert.ok(!wtList.includes("acme_demo-pr-999"));
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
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
		assert.equal(
			shouldAutoReviewPr({ author: "charlie" }, { includeAuthors: ["alice", "bob"] }).autoReview,
			false,
		);
		assert.equal(
			shouldAutoReviewPr({ author: "Alice" }, { includeAuthors: ["alice", "bob"] }).autoReview,
			true,
		);
		assert.equal(
			shouldAutoReviewPr({ author: "alice", labels: ["bug", "WIP"] }, { ignoreLabels: ["wip"] }).autoReview,
			false,
		);
		assert.equal(
			shouldAutoReviewPr({ author: "alice", labels: ["bug"] }, { includeLabels: ["needs-review"] }).autoReview,
			false,
		);
		assert.equal(
			shouldAutoReviewPr({ author: "alice", labels: ["Needs-Review"] }, { includeLabels: ["needs-review"] })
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

test("PR Shepherd: filter rules (ignore_authors, ignore_labels, auto_review=false) queue PRs and allow on-demand reviewPr", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-filters-int-"));
	try {
		const repoPath = path.join(tmpDir, "repo");
		await fs.mkdir(repoPath, { recursive: true });
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");
		const ensuredPrNumbers: number[] = [];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 1,
						title: "Human PR ready for review",
						author: "alice",
						url: "https://github.com/acme/demo/pull/1",
						baseRefName: "main",
						headRefName: "feat/one",
						headRefOid: "sha-pr-1",
						isDraft: false,
						updatedAt: "2026-12-01T10:00:00Z",
						labels: ["backend"],
					},
					{
						number: 2,
						title: "Bump deps",
						author: "dependabot[bot]",
						url: "https://github.com/acme/demo/pull/2",
						baseRefName: "main",
						headRefName: "dependabot/npm",
						headRefOid: "sha-pr-2",
						isDraft: false,
						updatedAt: "2026-12-01T10:01:00Z",
					},
					{
						number: 3,
						title: "Experimental refactor",
						author: "bob",
						url: "https://github.com/acme/demo/pull/3",
						baseRefName: "main",
						headRefName: "feat/wip",
						headRefOid: "sha-pr-3",
						isDraft: false,
						updatedAt: "2026-12-01T10:02:00Z",
						labels: ["WIP"],
					},
				];
			},
			async ensureWorktree({ prNumber }) {
				ensuredPrNumbers.push(prNumber);
				const wt = path.join(worktreesDir, `acme_demo-pr-${prNumber}`);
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

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"record_findings",
						{
							summary: "PR #1 looks good",
							findings: [],
						},
						{ id: "call-rec-pr1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done with PR #1"),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"record_findings",
						{
							summary: "PR #3 reviewed on demand",
							findings: [],
						},
						{ id: "call-rec-pr3" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done with PR #3"),
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					postComments: false,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					filters: {
						ignoreAuthors: ["dependabot[bot]"],
						ignoreLabels: ["wip"],
					},
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => (await shepherd.listPrs(BACKGROUND_CONTEXT)).length === 3);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
			const byNum = new Map(rows.map((r) => [r.ref.number, r]));
			assert.equal(byNum.get(1)?.state?.status, "reviewed");
			assert.equal(byNum.get(2)?.state?.status, "queued");
			assert.equal(byNum.get(2)?.ref.worktreePath, "");
			assert.equal(byNum.get(3)?.state?.status, "queued");
			assert.deepEqual(byNum.get(3)?.ref.labels, ["WIP"]);
			assert.deepEqual(ensuredPrNumbers, [1]);

			// On-demand reviewPr() lazily creates the worktree and reviews the queued PR
			await shepherd.reviewPr("3", BACKGROUND_CONTEXT);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);
			const rowsAfter = await shepherd.listPrs(BACKGROUND_CONTEXT);
			const pr3 = rowsAfter.find((r) => r.ref.number === 3);
			assert.equal(pr3?.state?.status, "reviewed");
			assert.ok(pr3?.ref.worktreePath.endsWith("pr-3"));
			assert.deepEqual(ensuredPrNumbers, [1, 3]);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}

		// Verify auto_review = false queues all PRs without creating any worktrees
		const dbPath2 = path.join(tmpDir, "shepherd-manual.sqlite");
		const ensuredManual: number[] = [];
		const manualAdapter: GitHubAdapter = {
			...adapter,
			async ensureWorktree({ prNumber }) {
				ensuredManual.push(prNumber);
				const wt = path.join(worktreesDir, `manual-pr-${prNumber}`);
				await fs.mkdir(wt, { recursive: true });
				return wt;
			},
		};
		const faux2 = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models2 = createModels();
		models2.setProvider(faux2.provider);
		const shepherd2 = await PrShepherd.open(
			{
				config: {
					dbPath: dbPath2,
					worktreesDir,
					postComments: false,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					filters: { autoReview: false },
					model: { provider: "faux", modelId: "reviewer-1" },
					initialRepos: [repoPath],
				},
				models: models2,
				adapter: manualAdapter,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			await waitUntil(async () => (await shepherd2.listPrs(BACKGROUND_CONTEXT)).length === 3);
			await shepherd2.harness.waitForIdle(BACKGROUND_CONTEXT);
			const rows2 = await shepherd2.listPrs(BACKGROUND_CONTEXT);
			assert.ok(rows2.every((r) => r.state?.status === "queued"));
			assert.deepEqual(ensuredManual, []);
		} finally {
			await shepherd2.close(BACKGROUND_CONTEXT);
		}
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

test("PR Shepherd poller: detects new GitHub comment/review count on unchanged SHA and clears via markCommentsSeen/reviewPr", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-comments-"));
	try {
		const repoPath = path.join(tmpDir, "repo");
		await fs.mkdir(repoPath, { recursive: true });
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");
		const events: string[] = [];

		let commentCount = 2;
		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 77,
						title: "Comment delta PR",
						author: "alice",
						url: "https://github.com/acme/demo/pull/77",
						baseRefName: "main",
						headRefName: "feat/comments",
						headRefOid: "sha-comments-1",
						isDraft: false,
						updatedAt: `2026-12-01T10:0${commentCount}:00Z`,
						commentCount,
					},
				];
			},
			async ensureWorktree() {
				const wt = path.join(worktreesDir, "acme_demo-pr-77");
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

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("Initial review of #77")]);

		const shepherd = await PrShepherd.open(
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
				models,
				adapter,
				onEvent: (msg) => events.push(msg),
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => (await shepherd.listPrs(BACKGROUND_CONTEXT)).length === 1);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			let pr = (await shepherd.listPrs(BACKGROUND_CONTEXT))[0]!;
			assert.equal(pr.ref.commentCount, 2);
			assert.equal(pr.ref.hasUnreadComments, false);

			// Teammate posts 2 new comments without pushing a new commit
			commentCount = 4;
			await shepherd.triggerPoll("check-comments", BACKGROUND_CONTEXT);
			await waitUntil(async () => Boolean((await shepherd.listPrs(BACKGROUND_CONTEXT))[0]?.ref.hasUnreadComments));

			pr = (await shepherd.listPrs(BACKGROUND_CONTEXT))[0]!;
			assert.equal(pr.ref.commentCount, 4);
			assert.equal(pr.ref.hasUnreadComments, true);
			assert.equal(pr.state?.hasUnreadComments, true);
			assert.ok(events.some((e) => e.includes("New GitHub comment(s) on acme/demo#77 (+2")));

			// Opening/acknowledging clears the unread flag
			const cleared = await shepherd.markCommentsSeen("77", BACKGROUND_CONTEXT);
			assert.equal(cleared, true);
			pr = (await shepherd.listPrs(BACKGROUND_CONTEXT))[0]!;
			assert.equal(pr.ref.hasUnreadComments, false);
			assert.equal(pr.state?.hasUnreadComments, false);
			assert.equal(pr.ref.lastSeenCommentCount, 4);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("sendDesktopNotification supports macOS osascript, Linux notify-send, deduping, and error swallowing", () => {
	resetNotificationDedupeCache();
	const calls: Array<{ file: string; args: readonly string[] }> = [];
	let bells = 0;
	let fakeNow = 10_000;

	// 1) macOS passes title/message safely via argv (no shell/AppleScript injection even with quotes/backticks/$())
	const sentDarwin = sendDesktopNotification({
		title: 'PR "Shepherd" $(whoami)',
		message: 'Approval on #42: fix `auth`\nline 2',
		platform: "darwin",
		bell: true,
		writeBell: () => {
			bells += 1;
		},
		now: () => fakeNow,
		runner: (file, args) => {
			calls.push({ file, args });
		},
	});
	assert.equal(sentDarwin, true);
	assert.equal(bells, 1);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.file, "osascript");
	assert.equal(calls[0]!.args[calls[0]!.args.length - 2], "Approval on #42: fix `auth` line 2");
	assert.equal(calls[0]!.args[calls[0]!.args.length - 1], 'PR "Shepherd" $(whoami)');

	// 2) Duplicate notification within dedupeWindowMs is suppressed
	fakeNow += 1_000;
	const deduped = sendDesktopNotification({
		title: 'PR "Shepherd" $(whoami)',
		message: 'Approval on #42: fix `auth`\nline 2',
		platform: "darwin",
		bell: true,
		writeBell: () => {
			bells += 1;
		},
		now: () => fakeNow,
		runner: (file, args) => {
			calls.push({ file, args });
		},
	});
	assert.equal(deduped, false);
	assert.equal(bells, 1);
	assert.equal(calls.length, 1);

	// 3) Linux uses notify-send with `--` separator
	fakeNow += 10_000;
	const sentLinux = sendDesktopNotification({
		title: "PR Shepherd",
		message: "-dangerous-flag-looking-message",
		platform: "linux",
		bell: false,
		writeBell: () => {
			bells += 1;
		},
		now: () => fakeNow,
		runner: (file, args) => {
			calls.push({ file, args });
		},
	});
	assert.equal(sentLinux, true);
	assert.equal(bells, 1);
	assert.equal(calls.length, 2);
	assert.equal(calls[1]!.file, "notify-send");
	assert.deepEqual(calls[1]!.args, ["--", "PR Shepherd", "-dangerous-flag-looking-message"]);

	// 4) Sync throws and rejected promises from runner are swallowed safely
	fakeNow += 10_000;
	assert.doesNotThrow(() => {
		sendDesktopNotification({
			title: "PR Shepherd",
			message: "sync error test",
			platform: "darwin",
			bell: false,
			now: () => fakeNow,
			runner: () => {
				throw new Error("osascript missing");
			},
		});
		sendDesktopNotification({
			title: "PR Shepherd",
			message: "async error test",
			platform: "linux",
			bell: false,
			now: () => fakeNow,
			runner: () => Promise.reject(new Error("notify-send missing")),
		});
	});
});
