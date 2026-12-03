import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createCliGitHubAdapter, type GitHubAdapter, type PrDiffResult } from "../src/git.ts";
import { PrShepherd } from "../src/shepherd.ts";
import { createTempGitRepo, execFileAsync, waitUntil } from "./helpers.ts";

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

		// pushPrChanges must REFUSE to silently force-push rewritten/rebased history when forceWithLease is not explicitly true
		await assert.rejects(
			() =>
				realAdapter.pushPrChanges({
					worktreePath: cloneDir,
					headRef: "feat/rebase-me",
					baseHeadSha: featSha1,
					commitMessage: "chore: rebase onto main",
				}),
			/Refusing to force-push rewritten\/amended history/,
		);

		// With explicit forceWithLease: true, pushPrChanges succeeds cleanly after rebase
		const pushRes = await realAdapter.pushPrChanges({
			worktreePath: cloneDir,
			headRef: "feat/rebase-me",
			baseHeadSha: featSha1,
			commitMessage: "chore: rebase onto main",
			forceWithLease: true,
		});
		assert.equal(pushRes.pushedSha, localRebase.headSha);
		assert.equal(pushRes.forcePushed, true);
		const remoteAfter1 = (
			await execFileAsync("git", ["rev-parse", "refs/heads/feat/rebase-me"], { cwd: bareOrigin })
		).stdout.trim();
		assert.equal(remoteAfter1, localRebase.headSha);

		// Normal follow-up edits via pushPrChanges create a NEW fast-forward commit on top of HEAD (never amending!)
		await fs.writeFile(path.join(cloneDir, "followup-fix.txt"), "new commit fix\n", "utf8");
		const normalPush = await realAdapter.pushPrChanges({
			worktreePath: cloneDir,
			headRef: "feat/rebase-me",
			baseHeadSha: localRebase.headSha,
			commitMessage: "fix: add follow-up fix commit",
		});
		assert.equal(normalPush.committed, true);
		assert.equal(normalPush.forcePushed, false);
		assert.notEqual(normalPush.pushedSha, localRebase.headSha);
		const parentOfNormalPush = (
			await execFileAsync("git", ["rev-parse", `${normalPush.pushedSha}^`], { cwd: cloneDir })
		).stdout.trim();
		assert.equal(parentOfNormalPush, localRebase.headSha);

		// Advance origin/main a second time and test rebasePrBranch({ push: true })
		await execFileAsync("git", ["checkout", "main"], { cwd: cloneDir });
		await fs.writeFile(path.join(cloneDir, "main-only-2.txt"), "main update 2\n", "utf8");
		await execFileAsync("git", ["add", "."], { cwd: cloneDir });
		await execFileAsync("git", ["commit", "-m", "chore: advance main 2"], { cwd: cloneDir });
		await execFileAsync("git", ["push", "origin", "main"], { cwd: cloneDir });
		await execFileAsync("git", ["checkout", "--detach", normalPush.pushedSha], { cwd: cloneDir });

		const pushedRebase = await realAdapter.rebasePrBranch!({
			worktreePath: cloneDir,
			baseRef: "main",
			headRef: "feat/rebase-me",
			expectedHeadSha: normalPush.pushedSha,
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
