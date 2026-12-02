import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	buildPrContextSection,
	buildReviewPrompt,
	buildReviewRubric,
	isDirectGitPushCommand,
} from "../src/extension.ts";
import type { GitHubAdapter, } from "../src/git.ts";
import { compactUserPrompt, extractFindingAgentReplies, PrShepherd } from "../src/shepherd.ts";
import { ShepherdRegistryDoc, } from "../src/state.ts";
import { createTempGitRepo, waitUntil } from "./helpers.ts";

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
					postComments: true,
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

test("review rubric, review prompt, and PR context provide thorough guidance and metadata", async () => {
	const localRubric = buildReviewRubric(false);
	assert.match(localRubric, /Investigation Discipline/);
	assert.match(localRubric, /Verify before claiming/);
	assert.match(localRubric, /Zero findings is a great result/);
	assert.match(localRubric, /Dependency \/ bot PRs/);
	assert.match(localRubric, /postComments: false/);

	const gatedRubric = buildReviewRubric(true);
	assert.match(gatedRubric, /post_github_review/);
	assert.doesNotMatch(gatedRubric, /postComments: false/);

	const botPrompt = buildReviewPrompt({
		ownerRepo: "acme/api",
		number: 77,
		title: "chore(deps): bump bullmq to 6.0.0",
		author: "renovate[bot]",
		baseRef: "main",
		headRef: "renovate/bullmq-6.x",
		headSha: "1234567890abcdef",
		postComments: false,
	});
	assert.match(botPrompt, /^Please review PR #77/);
	assert.match(botPrompt, /dependency\/bot PR/i);
	assert.match(botPrompt, /postComments: false/);
	assert.match(compactUserPrompt(botPrompt), /^\[Auto review trigger\] Please review PR #77/);

	const ctxSection = await buildPrContextSection({
		key: "acme/api#77",
		ownerRepo: "acme/api",
		localRepoPath: "/tmp/nonexistent-repo",
		number: 77,
		title: "chore(deps): bump bullmq to 6.0.0",
		author: "renovate[bot]",
		url: "https://github.com/acme/api/pull/77",
		baseRef: "main",
		headRef: "renovate/bullmq-6.x",
		headSha: "1234567890abcdef",
		isDraft: true,
		labels: ["dependencies", "backend"],
		worktreePath: "/tmp/nonexistent-wt",
		status: "reviewed",
		findings: [
			{
				id: "f-1",
				severity: "major",
				title: "Removed option",
				details: "maxStalledCount was removed",
				status: "resolved",
				userResponse: "Checked, not used",
				agentResponse: "Confirmed via grep across src/.",
			},
		],
		postedReviews: [],
	});
	assert.match(ctxSection, /\[DRAFT\]/);
	assert.match(ctxSection, /bot \/ dependency PR/);
	assert.match(ctxSection, /Labels: dependencies, backend/);
	assert.match(ctxSection, /Human: Checked, not used/);
	assert.match(ctxSection, /Agent: Confirmed via grep across src\/\./);
});
