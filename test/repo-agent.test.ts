import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { checkBudgetExceeded, formatBudgetInline, parseBudgetInput } from "../src/extension/budget.ts";
import type { CreatePrFromWorktreeResult, GitHubAdapter } from "../src/git.ts";
import { deriveEffectiveRepoRunStatus, PrShepherd } from "../src/shepherd.ts";
import { createTempGitRepo, execFileAsync, waitUntil } from "./helpers.ts";

async function writeSkill(rootDir: string, name: string, description: string, body: string): Promise<string> {
	const dir = path.join(rootDir, ".agents", "skills", name);
	await fs.mkdir(dir, { recursive: true });
	const filePath = path.join(dir, "SKILL.md");
	await fs.writeFile(
		filePath,
		`---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`,
		"utf8",
	);
	return filePath;
}

test("Repo Agent: lazy skill loading, isolated worktree, record_repo_report, export, and GC protection", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-repo-run-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		await execFileAsync("git", ["config", "commit.gpgsign", "false"], { cwd: repoPath });
		await writeSkill(
			repoPath,
			"security-audit",
			"Check authentication logic for backdoors",
			"UNIQUE_SECURITY_BODY_TOKEN: inspect auth.ts for hardcoded debug roles.",
		);
		await writeSkill(
			repoPath,
			"unused-skill",
			"Should never be loaded when not selected",
			"FORBIDDEN_UNSELECTED_BODY_TOKEN: must not appear in system prompt.",
		);

		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");
		const createdWorktrees: string[] = [];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async resolveDefaultBranch() {
				return "main";
			},
			async ensureRepoWorktree({ ownerRepo, runId, worktreesDir: wtDir }) {
				const wtPath = path.join(wtDir, `${ownerRepo.replace("/", "-")}-${runId}`);
				await fs.mkdir(wtDir, { recursive: true });
				await execFileAsync("git", ["worktree", "add", "--detach", wtPath, prSha], { cwd: repoPath });
				createdWorktrees.push(wtPath);
				return { worktreePath: wtPath, baseSha: prSha };
			},
			async removeWorktree({ localRepoPath, worktreePath }) {
				await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], { cwd: localRepoPath }).catch(
					() => fs.rm(worktreePath, { recursive: true, force: true }),
				);
			},
			async getPrDiff() {
				return { mode: "full", range: "HEAD~1..HEAD", changedFiles: "", diff: "", truncated: false };
			},
			async getPrChecksAndComments() {
				return "";
			},
			async postReview() {
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "repo-agent-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		let capturedTranscript = "";
		faux.setResponses([
			(transcript) => {
				capturedTranscript = JSON.stringify(transcript);
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"record_repo_report",
							{
								summary: "Found 1 critical authentication backdoor in auth.ts.",
								reportMarkdown: "# Security Audit\n\n`auth.ts` grants admin access to `debug` role.",
								findings: [
									{
										id: "sec-1",
										severity: "critical",
										file: "auth.ts",
										line: 2,
										title: "Hardcoded debug role grants admin privileges",
										details: "isAdmin returns true for role === 'debug'.",
										status: "open",
									},
								],
							},
							{ id: "call-report-1" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("Audit complete. Recorded 1 critical finding in `auth.ts`.", { stopReason: "stop" }),
		]);

		const shepherd = await PrShepherd.open({
			config: {
				dbPath,
				worktreesDir,
				pollIntervalMs: 60_000,
				approvalTtlMs: 60_000,
				includeDrafts: false,
				model: { provider: "faux", modelId: "repo-agent-1" },
				initialRepos: [repoPath],
				skillSources: ["repo"],
			},
			adapter,
			models,
			startPoller: false,
		});

		try {
			const discovered = await shepherd.listRepoSkills("acme/demo", BACKGROUND_CONTEXT);
			assert.equal(discovered.skills.length, 2);
			assert.deepEqual(
				discovered.skills.map((s) => s.name).sort(),
				["security-audit", "unused-skill"],
			);

			const started = await shepherd.startRepoRun(
				"acme/demo",
				{
					prompt: "Audit authentication logic for privilege escalation",
					skills: ["security-audit"],
				},
				BACKGROUND_CONTEXT,
			);

			assert.equal(started.ref.ownerRepo, "acme/demo");
			assert.equal(started.ref.baseBranch, "main");
			assert.deepEqual(started.ref.skills, ["security-audit"]);
			assert.notEqual(started.ref.worktreePath, repoPath);

			await waitUntil(async () => {
				const d = await shepherd.getRepoRunDetails(started.ref.id, BACKGROUND_CONTEXT);
				return d.state?.status === "completed" && d.state.findings.length === 1;
			});

			// Strictly lazy skill loading: only selected skill body appears in system prompt.
			assert.ok(
				capturedTranscript.includes("UNIQUE_SECURITY_BODY_TOKEN"),
				"selected skill body should be injected into system prompt",
			);
			assert.ok(
				!capturedTranscript.includes("FORBIDDEN_UNSELECTED_BODY_TOKEN"),
				"unselected skill body must NOT be injected into system prompt",
			);

			const details = await shepherd.getRepoRunDetails(started.ref.id, BACKGROUND_CONTEXT);
			assert.equal(details.state?.summary, "Found 1 critical authentication backdoor in auth.ts.");
			assert.equal(details.state?.findings[0]?.id, "sec-1");
			assert.equal(details.state?.findings[0]?.severity, "critical");

			// Snapshot includes repoRuns and [REPO] agent row.
			const snap = await shepherd.getTuiSnapshot(BACKGROUND_CONTEXT);
			assert.equal(snap.repoRuns?.length, 1);
			assert.equal(snap.repoRuns?.[0]?.ref.id, started.ref.id);
			const repoAgentRow = snap.overview.agents.find((a) => a.kind === "repo");
			assert.ok(repoAgentRow, "overview.agents should contain a repo agent row");
			assert.equal(repoAgentRow.runId, started.ref.id);
			assert.deepEqual(repoAgentRow.skills, ["security-audit"]);

			// Markdown export contains summary, report, and findings.
			const exported = await shepherd.exportRepoRunMarkdown(started.ref.id, BACKGROUND_CONTEXT);
			assert.ok(exported.markdown.includes("acme/demo"));
			assert.ok(exported.markdown.includes("Hardcoded debug role grants admin privileges"));
			assert.ok(exported.markdown.includes("Security Audit"));

			// Orphan worktree GC protects active repo-run worktree while cleaning stale -run- dirs.
			const orphanPath = path.join(worktreesDir, "acme-demo-run-deadbeef");
			await fs.mkdir(orphanPath, { recursive: true });
			const gc = await shepherd.pruneOrphanWorktrees(BACKGROUND_CONTEXT);
			assert.ok(gc.removedPaths.includes(orphanPath), "stale orphan repo-run dir should be pruned");
			const activeExists = await fs
				.stat(started.ref.worktreePath)
				.then(() => true)
				.catch(() => false);
			assert.ok(activeExists, "active repo-run worktree must be protected from GC");

			// Delete removes run from registry and deletes worktree.
			await shepherd.deleteRepoRun(started.ref.id, BACKGROUND_CONTEXT);
			const runsAfterDelete = await shepherd.listRepoRuns(undefined, BACKGROUND_CONTEXT);
			assert.equal(runsAfterDelete.length, 0);
			const wtAfterDelete = await fs
				.stat(started.ref.worktreePath)
				.then(() => true)
				.catch(() => false);
			assert.equal(wtAfterDelete, false, "deleted repo run worktree should be removed");
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("Repo Agent: approval-gated create_github_pr, answerRepoFinding wake-up, and PR-only tool guard", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-repo-pr-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		await execFileAsync("git", ["config", "commit.gpgsign", "false"], { cwd: repoPath });

		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		const createPrCalls: Array<{
			branchName: string;
			baseBranch: string;
			commitMessage: string;
			title: string;
			body: string;
			draft?: boolean;
		}> = [];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async resolveDefaultBranch() {
				return "main";
			},
			async ensureRepoWorktree({ ownerRepo, runId, worktreesDir: wtDir }) {
				const wtPath = path.join(wtDir, `${ownerRepo.replace("/", "-")}-${runId}`);
				await fs.mkdir(wtDir, { recursive: true });
				await execFileAsync("git", ["worktree", "add", "--detach", wtPath, prSha], { cwd: repoPath });
				return { worktreePath: wtPath, baseSha: prSha };
			},
			async createPrFromWorktree(params): Promise<CreatePrFromWorktreeResult> {
				createPrCalls.push({
					branchName: params.branchName,
					baseBranch: params.baseBranch,
					commitMessage: params.commitMessage,
					title: params.title,
					body: params.body,
					draft: params.draft,
				});
				return {
					branch: params.branchName,
					pushedSha: "abc1234567890",
					committed: true,
					url: "https://github.com/acme/demo/pull/42",
					number: 42,
					title: params.title,
					draft: Boolean(params.draft),
					output: "https://github.com/acme/demo/pull/42",
				};
			},
			async getPrDiff() {
				return { mode: "full", range: "HEAD~1..HEAD", changedFiles: "", diff: "", truncated: false };
			},
			async getPrChecksAndComments() {
				return "";
			},
			async postReview() {
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "repo-agent-2" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		let sawPrToolBlocked = false;
		let sawHumanFindingAnswer = false;

		faux.setResponses([
			// Turn 1: try a PR-only tool (must be blocked), record finding, and request create_github_pr.
			fauxAssistantMessage(
				[
					fauxToolCall("post_github_review", { event: "COMMENT", body: "should fail" }, { id: "call-pr-only" }),
					fauxToolCall(
						"record_repo_report",
						{
							summary: "Removed debug backdoor in auth.ts.",
							findings: [
								{
									id: "sec-1",
									severity: "major",
									file: "auth.ts",
									line: 2,
									title: "Debug role bypass",
									details: "Should we also add a unit test?",
									status: "open",
								},
							],
						},
						{ id: "call-rep-1" },
					),
					fauxToolCall(
						"create_github_pr",
						{
							branchName: "fix/remove-debug-role",
							commitMessage: "fix: remove debug role backdoor",
							title: "Remove debug role bypass",
							body: "Removes hardcoded debug role check.",
						},
						{ id: "call-pr-1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			// Turn 2: after human answers finding (waking parked create_github_pr), update report and redraft PR.
			(transcript) => {
				const serialized = JSON.stringify(transcript.messages);
				sawPrToolBlocked = serialized.includes("is for PR review conversations only");
				sawHumanFindingAnswer = serialized.includes("Yes, mark resolved and open as draft PR");
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"record_repo_report",
							{
								summary: "Removed debug backdoor and resolved finding.",
								findings: [
									{
										id: "sec-1",
										severity: "major",
										file: "auth.ts",
										line: 2,
										title: "Debug role bypass",
										details: "Resolved per reviewer guidance.",
										status: "resolved",
										agentResponse: "Marked resolved and drafted PR.",
									},
								],
							},
							{ id: "call-rep-2" },
						),
						fauxToolCall(
							"create_github_pr",
							{
								branchName: "fix/remove-debug-role",
								commitMessage: "fix: remove debug role backdoor",
								title: "Remove debug role bypass",
								body: "Removes debug role check per audit.",
								draft: false,
							},
							{ id: "call-pr-2" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("Opened PR #42 on GitHub.", { stopReason: "stop" }),
		]);

		const shepherd = await PrShepherd.open({
			config: {
				dbPath,
				worktreesDir,
				pollIntervalMs: 60_000,
				approvalTtlMs: 60_000,
				includeDrafts: false,
				model: { provider: "faux", modelId: "repo-agent-2" },
				initialRepos: [repoPath],
				skillSources: ["repo"],
			},
			adapter,
			models,
			startPoller: false,
		});

		try {
			const started = await shepherd.startRepoRun(
				"acme/demo",
				{ prompt: "Fix debug role bypass in auth.ts and open a PR" },
				BACKGROUND_CONTEXT,
			);

			// Wait for create_github_pr to park for approval.
			await waitUntil(async () => {
				const approvals = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
				return approvals.some((a) => a.kind === "create_pr" && a.runId === started.ref.id);
			});

			const initialApprovals = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
			const parked1 = initialApprovals.find((a) => a.kind === "create_pr" && a.runId === started.ref.id);
			assert.ok(parked1);
			assert.equal(parked1.event, "CREATE_PR");
			assert.equal(parked1.branchName, "fix/remove-debug-role");
			assert.equal(parked1.baseBranch, "main");
			assert.equal(createPrCalls.length, 0, "PR must NOT be created before approval");

			// Answer finding -> wakes parked create_github_pr approval!
			const answered = await shepherd.answerRepoFinding(
				started.ref.id,
				"sec-1",
				"Yes, mark resolved and open as draft PR",
				BACKGROUND_CONTEXT,
			);
			assert.equal(answered.delivery, "woke_approval");

			// Wait for the second create_github_pr approval to park.
			await waitUntil(async () => {
				const approvals = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
				return approvals.some(
					(a) => a.kind === "create_pr" && a.runId === started.ref.id && a.taskId !== parked1.taskId,
				);
			});

			assert.ok(sawPrToolBlocked, "PR-only tool should be blocked inside a repo run conversation");
			assert.ok(sawHumanFindingAnswer, "agent should receive human finding answer");

			// Approve with title + draft overrides.
			const decided = await shepherd.decideApproval(
				started.ref.id,
				{
					allow: true,
					overrideTitle: "fix(auth): remove debug role backdoor",
					overrideDraft: true,
				},
				BACKGROUND_CONTEXT,
			);
			assert.equal(decided.result, "delivered");

			await waitUntil(async () => {
				const d = await shepherd.getRepoRunDetails(started.ref.id, BACKGROUND_CONTEXT);
				return d.state?.status === "completed" && d.state.createdPr?.url === "https://github.com/acme/demo/pull/42";
			});

			assert.equal(createPrCalls.length, 1);
			assert.equal(createPrCalls[0]?.title, "fix(auth): remove debug role backdoor");
			assert.equal(createPrCalls[0]?.draft, true);
			assert.equal(createPrCalls[0]?.branchName, "fix/remove-debug-role");
			assert.equal(createPrCalls[0]?.baseBranch, "main");

			const details = await shepherd.getRepoRunDetails(started.ref.id, BACKGROUND_CONTEXT);
			assert.equal(details.state?.findings[0]?.status, "resolved");
			assert.equal(details.state?.findings[0]?.userResponse, "Yes, mark resolved and open as draft PR");
			assert.equal(details.state?.createdPr?.number, 42);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("Budget: maxCostPerRun check, fallback to maxCostPerPr, formatting, and parsing", () => {
	// Explicit maxCostPerRun
	const explicit = checkBudgetExceeded(
		{ maxCostPerPr: 2.0, maxCostPerRun: 0.75 },
		{ sessionCostUsd: 0.8, dailyCostUsd: 0.8, prCostUsd: 0, runCostUsd: 0.8 },
	);
	assert.equal(explicit.exceeded, true);
	assert.equal(explicit.scope, "run");
	assert.equal(explicit.limitUsd, 0.75);

	// Falls back to maxCostPerPr when maxCostPerRun is unset
	const fallback = checkBudgetExceeded(
		{ maxCostPerPr: 1.0 },
		{ sessionCostUsd: 1.2, dailyCostUsd: 1.2, prCostUsd: 0, runCostUsd: 1.2 },
	);
	assert.equal(fallback.exceeded, true);
	assert.equal(fallback.scope, "run");
	assert.equal(fallback.limitUsd, 1.0);

	// Under limit
	const under = checkBudgetExceeded(
		{ maxCostPerRun: 1.5 },
		{ sessionCostUsd: 0.5, dailyCostUsd: 0.5, prCostUsd: 0, runCostUsd: 0.5 },
	);
	assert.equal(under.exceeded, false);

	// Inline format & parse round-trip
	const parsed = parseBudgetInput("pr=1.5 run=2.25 day=10 session=25");
	if (!parsed.ok) assert.fail(parsed.error);
	assert.deepEqual(parsed.budget, {
		maxCostPerPr: 1.5,
		maxCostPerRun: 2.25,
		maxDailyCost: 10,
		maxSessionCost: 25,
	});
	assert.equal(formatBudgetInline(parsed.budget), "session=25 daily=10 pr=1.5 run=2.25");
});

test("Repo Agent: deriveEffectiveRepoRunStatus, watchRepoRun, and updateRepoFindingStatus", async () => {
	assert.equal(
		deriveEffectiveRepoRunStatus({ storedStatus: "aborted", busy: true, awaitingApproval: false }),
		"aborted",
	);
	assert.equal(
		deriveEffectiveRepoRunStatus({ storedStatus: "running", busy: true, awaitingApproval: false }),
		"running",
	);
	assert.equal(
		deriveEffectiveRepoRunStatus({ storedStatus: "running", busy: false, awaitingApproval: true }),
		"running",
	);
	assert.equal(
		deriveEffectiveRepoRunStatus({
			storedStatus: "running",
			busy: false,
			awaitingApproval: false,
			live: { runFailure: { reason: "error", detail: "503" } } as never,
		}),
		"failed",
	);
	assert.equal(
		deriveEffectiveRepoRunStatus({
			storedStatus: "running",
			busy: false,
			awaitingApproval: false,
			hasTurnActivity: true,
		}),
		"completed",
	);
	assert.equal(
		deriveEffectiveRepoRunStatus({
			storedStatus: "running",
			busy: false,
			awaitingApproval: false,
			hasTurnActivity: false,
		}),
		"running",
	);

	// Real PrShepherd test: plain-text completion without record_repo_report -> completed, plus watchRepoRun & updateRepoFindingStatus
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-repo-parity-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");
		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async resolveDefaultBranch() {
				return "main";
			},
			async ensureRepoWorktree({ ownerRepo, runId, worktreesDir: wtDir }) {
				const wtPath = path.join(wtDir, `${ownerRepo.replace("/", "-")}-${runId}`);
				await fs.mkdir(wtDir, { recursive: true });
				await execFileAsync("git", ["worktree", "add", "--detach", wtPath, prSha], { cwd: repoPath });
				return { worktreePath: wtPath, baseSha: prSha };
			},
			async removeWorktree({ localRepoPath, worktreePath }) {
				await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], { cwd: localRepoPath }).catch(() =>
					fs.rm(worktreePath, { recursive: true, force: true }),
				);
			},
			async getPrDiff() {
				return { mode: "full", range: "a..b", changedFiles: "", diff: "", truncated: false };
			},
			async getPrChecksAndComments() {
				return "";
			},
			async postReview() {
				return "";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "" };
			},
		};
		const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			// Run 1: plain text reply without record_repo_report
			fauxAssistantMessage("All good, no issues found."),
			// Run 2: records a finding so we can toggle status
			fauxAssistantMessage(
				[
					fauxToolCall(
						"record_repo_report",
						{
							summary: "One finding",
							findings: [
								{
									id: "f-1",
									severity: "major",
									file: "auth.ts",
									line: 1,
									title: "Test finding",
									details: "Check this.",
									status: "open",
								},
							],
						},
						{ id: "call-rep" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done."),
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					postComments: false,
					model: { provider: "faux", modelId: "m1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			const run1 = await shepherd.startRepoRun("acme/demo", { prompt: "Quick check" }, BACKGROUND_CONTEXT);
			await waitUntil(async () => {
				const details = await shepherd.getRepoRunDetails(run1.ref.id, BACKGROUND_CONTEXT, {
					includeWorktreeChanges: false,
				});
				return details.recentMessages.some((m) => m.role === "assistant");
			});
			const details1 = await shepherd.getRepoRunDetails(run1.ref.id, BACKGROUND_CONTEXT, {
				includeWorktreeChanges: false,
			});
			assert.equal(details1.state?.status, "completed");

			const { watch } = await shepherd.watchRepoRun(run1.ref.id, BACKGROUND_CONTEXT);
			await watch.stop();

			const run2 = await shepherd.startRepoRun("acme/demo", { prompt: "Audit" }, BACKGROUND_CONTEXT);
			await waitUntil(async () => {
				const d = await shepherd.getRepoRunDetails(run2.ref.id, BACKGROUND_CONTEXT, {
					includeWorktreeChanges: false,
				});
				return (d.state?.findings.length ?? 0) === 1;
			});
			const updated = await shepherd.updateRepoFindingStatus(run2.ref.id, "f-1", "resolved", BACKGROUND_CONTEXT);
			assert.equal(updated.findings[0]?.status, "resolved");
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
