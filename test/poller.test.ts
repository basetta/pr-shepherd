import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { parsePrCommentsSnapshot, runCmd, type GitHubAdapter, type GitHubPrSummary } from "../src/git.ts";
import { PrShepherd } from "../src/shepherd.ts";
import { PrStateDoc } from "../src/state.ts";
import { createTempGitRepo, waitUntil } from "./helpers.ts";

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
					postComments: true,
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

test("PR Shepherd poller: ready→draft flip pauses an open PR instead of destroying it, then resumes when marked ready", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-draft-flip-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		const makePr = (number: number, title: string, isDraft: boolean, updatedAt: string): GitHubPrSummary => ({
			number,
			title,
			author: "alice",
			url: `https://github.com/acme/demo/pull/${number}`,
			baseRefName: "main",
			headRefName: `feat/pr-${number}`,
			headRefOid: prSha,
			isDraft,
			updatedAt,
		});

		let openPrs: GitHubPrSummary[] = [
			makePr(301, "Will return to draft", false, "2026-12-04T11:00:00Z"),
			makePr(302, "Will be closed", false, "2026-12-04T11:01:00Z"),
		];
		const removedWorktrees: string[] = [];
		const events: string[] = [];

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
			async removeWorktree({ worktreePath }) {
				removedWorktrees.push(worktreePath);
			},
			async getPrDiff() {
				return { mode: "full", range: `main..${prSha}`, changedFiles: "auth.ts", diff: "+ok", truncated: false };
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

		const reply = (transcript: { messages?: unknown }) => {
			const text = JSON.stringify(transcript.messages ?? transcript);
			if (text.includes("promoted from Draft to Ready")) {
				return fauxAssistantMessage("Re-reviewed #301 after it was marked ready.");
			}
			if (text.includes("#302")) return fauxAssistantMessage("Reviewed #302.");
			return fauxAssistantMessage("Reviewed #301.");
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "reviewer-1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([reply, reply, reply, reply]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					postComments: false,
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
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 2 && rows.every((row) => !row.busy);
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			const before = await shepherd.listPrs(BACKGROUND_CONTEXT);
			const pr301Before = before.find((row) => row.ref.number === 301)!;
			const conversationId = pr301Before.ref.conversationId;
			const worktreePath = pr301Before.ref.worktreePath;
			assert.equal(pr301Before.ref.isDraft, false);
			assert.notEqual(pr301Before.state?.status, "closed");

			// #301 is still open, but the author flipped it back to draft.
			// #302 actually closed. A never-tracked draft (#303) must stay untracked.
			openPrs = [
				makePr(301, "Will return to draft", true, "2026-12-04T12:00:00Z"),
				makePr(303, "Brand new draft", true, "2026-12-04T12:00:00Z"),
			];
			await shepherd.triggerPoll("ready-to-draft", BACKGROUND_CONTEXT);
			await waitUntil(async () => {
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 1 && rows[0]!.ref.number === 301 && rows[0]!.ref.isDraft === true;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			const pausedRows = await shepherd.listPrs(BACKGROUND_CONTEXT);
			assert.equal(pausedRows.length, 1);
			const paused = pausedRows[0]!;
			assert.equal(paused.ref.number, 301);
			assert.equal(paused.ref.isDraft, true);
			assert.equal(paused.state?.isDraft, true);
			assert.notEqual(paused.state?.status, "closed");
			assert.equal(paused.ref.conversationId, conversationId);
			assert.equal(paused.ref.worktreePath, worktreePath);
			assert.deepEqual(removedWorktrees, [repoPath]);
			assert.ok(events.some((event) => event.includes("Removed closed/merged PR acme/demo#302")));
			assert.ok(!events.some((event) => event.includes("Removed closed/merged PR acme/demo#301")));
			assert.ok(
				events.some((event) =>
					event.includes("acme/demo#301 returned to draft; pausing review until it is marked ready"),
				),
			);
			assert.ok(!events.some((event) => event.includes("acme/demo#303")));

			const pausedDetails = await shepherd.getPrDetails("301", BACKGROUND_CONTEXT);
			assert.equal(pausedDetails.recentMessages.filter((message) => message.role === "assistant").length, 1);

			openPrs = [makePr(301, "Will return to draft", false, "2026-12-04T12:05:00Z")];
			await shepherd.triggerPoll("draft-to-ready", BACKGROUND_CONTEXT);
			await waitUntil(async () => {
				const details = await shepherd.getPrDetails("301", BACKGROUND_CONTEXT);
				return details.recentMessages.filter((message) => message.role === "assistant").length >= 2;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			const resumedRows = await shepherd.listPrs(BACKGROUND_CONTEXT);
			assert.equal(resumedRows.length, 1);
			assert.equal(resumedRows[0]!.ref.number, 301);
			assert.equal(resumedRows[0]!.ref.isDraft, false);
			assert.equal(resumedRows[0]!.state?.isDraft, false);
			assert.notEqual(resumedRows[0]!.state?.status, "closed");
			assert.equal(resumedRows[0]!.ref.conversationId, conversationId);
			assert.equal(resumedRows[0]!.ref.worktreePath, worktreePath);
			assert.deepEqual(removedWorktrees, [repoPath]);
			assert.ok(events.some((event) => event.includes("acme/demo#301 marked ready for review (draft → ready)")));
			const resumed = await shepherd.getPrDetails("301", BACKGROUND_CONTEXT);
			assert.ok(
				resumed.recentMessages.some(
					(message) => message.role === "user" && message.text.includes("promoted from Draft to Ready for Review"),
				),
			);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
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

test("PR Shepherd: getPrComments fetches, caches, refreshes, and clears unread comments", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-comments-fetch-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let fetchCalls = 0;
		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 80,
						title: "Test comments tab",
						author: "alice",
						url: "https://github.com/acme/demo/pull/80",
						baseRefName: "main",
						headRefName: "feat/comments",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-12-01T12:00:00Z",
						commentCount: 2,
					},
				];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff() {
				return { mode: "full", range: "a..b", changedFiles: "", diff: "", truncated: false };
			},
			async getPrChecksAndComments() {
				return "";
			},
			async getPrComments() {
				fetchCalls += 1;
				return parsePrCommentsSnapshot(
					{
						comments: [
							{
								id: `issue-${fetchCalls}`,
								author: { login: "alice" },
								body: `Issue comment #${fetchCalls}`,
								createdAt: "2026-12-01T12:00:30Z",
							},
						],
					},
					[
						{
							id: fetchCalls,
							user: { login: "bob" },
							body: `Inline comment fetch #${fetchCalls}`,
							created_at: "2026-12-01T12:01:00Z",
							path: "auth.ts",
							line: 2,
							in_reply_to_id: null,
						},
					],
					1_700_000_000_000 + fetchCalls,
				);
			},
			async postReview() {
				return "ok";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 60 * 60 * 1000,
					includeDrafts: false,
					filters: { autoReview: false },
					model: { provider: "faux", modelId: "m1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			await waitUntil(async () => (await shepherd.listPrs(BACKGROUND_CONTEXT)).length === 1);

			// First fetch hits adapter and persists in PrStateDoc (via strict JSON parsePrCommentsSnapshot)
			const first = await shepherd.getPrComments("80", undefined, BACKGROUND_CONTEXT);
			assert.equal(fetchCalls, 1);
			assert.equal(first.comments.comments.length, 2);
			assert.equal(first.comments.comments[1]?.body, "Inline comment fetch #1");

			// Second call without refresh uses cached snapshot
			const cached = await shepherd.getPrComments("80", undefined, BACKGROUND_CONTEXT);
			assert.equal(fetchCalls, 1);
			assert.equal(cached.comments.comments[1]?.body, "Inline comment fetch #1");

			// Explicit refresh re-fetches from adapter
			const refreshed = await shepherd.getPrComments("80", { refresh: true }, BACKGROUND_CONTEXT);
			assert.equal(fetchCalls, 2);
			assert.equal(refreshed.comments.comments[1]?.body, "Inline comment fetch #2");

			const details = await shepherd.getPrDetails("80", BACKGROUND_CONTEXT);
			assert.equal(details.commentsSnapshot?.comments[1]?.body, "Inline comment fetch #2");
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd poller: short-circuits remaining PRs in repo when git remote auth fails", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-poller-auth-"));
	try {
		const { repoPath } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.db");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let ensureCalls = 0;
		const events: string[] = [];

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/private-app";
			},
			async listOpenPrs() {
				return [
					{
						number: 1,
						title: "PR one",
						author: "alice",
						url: "https://github.com/acme/private-app/pull/1",
						baseRefName: "main",
						headRefName: "feat/one",
						headRefOid: "aaaa1111",
						isDraft: false,
						updatedAt: "2026-12-01T12:00:00Z",
					},
					{
						number: 2,
						title: "PR two",
						author: "bob",
						url: "https://github.com/acme/private-app/pull/2",
						baseRefName: "main",
						headRefName: "feat/two",
						headRefOid: "bbbb2222",
						isDraft: false,
						updatedAt: "2026-12-01T12:01:00Z",
					},
					{
						number: 3,
						title: "PR three",
						author: "carol",
						url: "https://github.com/acme/private-app/pull/3",
						baseRefName: "main",
						headRefName: "feat/three",
						headRefOid: "cccc3333",
						isDraft: false,
						updatedAt: "2026-12-01T12:02:00Z",
					},
				];
			},
			async ensureWorktree() {
				ensureCalls += 1;
				throw new Error(
					"git fetch --no-tags --force origin +pull/1/head:refs/remotes/pr-shepherd/pr-1 failed (exit 128): git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
				);
			},
			async getPrDiff() {
				return { mode: "full", range: "a..b", changedFiles: "", diff: "", truncated: false };
			},
			async getPrChecksAndComments() {
				return "";
			},
			async postReview() {
				return "ok";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
		const models = createModels();
		models.setProvider(faux.provider);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "m1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
				onEvent: (msg) => events.push(msg),
			},
			BACKGROUND_CONTEXT,
		);
		try {
			await waitUntil(async () => events.some((e) => e.includes("Git auth failed for acme/private-app")));
			// Give a brief tick to verify no further PRs in the same repo were attempted
			await new Promise((r) => setTimeout(r, 80));
			assert.equal(ensureCalls, 1);
			assert.equal(events.filter((e) => e.includes("Git auth failed")).length, 1);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("PR Shepherd poller: skips auto-reviewing PRs already approved by another person, persists approvedBy, and allows manual reviewPr", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-peer-approved-"));
	try {
		const { repoPath, initialSha, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let ensureWorktreeCalls = 0;
		let openPrs: GitHubPrSummary[] = [
			{
				number: 601,
				title: "Already peer-approved PR",
				author: "alice",
				url: "https://github.com/acme/demo/pull/601",
				baseRefName: "main",
				headRefName: "feat/peer-approved",
				headRefOid: prSha,
				isDraft: false,
				updatedAt: "2026-12-03T10:00:00Z",
				reviewDecision: "APPROVED",
				approvedBy: ["bob"],
			},
			{
				number: 602,
				title: "Unapproved PR",
				author: "alice",
				url: "https://github.com/acme/demo/pull/602",
				baseRefName: "main",
				headRefName: "feat/unapproved",
				headRefOid: prSha,
				isDraft: false,
				updatedAt: "2026-12-03T10:01:00Z",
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
				ensureWorktreeCalls += 1;
				return repoPath;
			},
			async getPrDiff() {
				return { mode: "full", range: `${initialSha}..${prSha}`, changedFiles: "a.ts", diff: "+ok", truncated: false };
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

		const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("record_findings", { summary: "Reviewed #602", findings: [] }, { id: "rec-602" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done #602."),
			fauxAssistantMessage(
				[fauxToolCall("record_findings", { summary: "Manually reviewed #601", findings: [] }, { id: "rec-601" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done #601."),
		]);

		const events: string[] = [];
		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "m1" },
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
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 2 && rows.some((r) => r.ref.number === 602 && r.state?.status === "reviewed");
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
			const pr601 = rows.find((r) => r.ref.number === 601)!;
			const pr602 = rows.find((r) => r.ref.number === 602)!;

			// #601 was NOT auto-reviewed (stayed queued, no worktree created) and recorded @bob as approver
			assert.equal(pr601.state?.status, "queued");
			assert.deepEqual(pr601.ref.approvedBy, ["bob"]);
			assert.deepEqual(pr601.state?.approvedBy, ["bob"]);
			assert.equal(ensureWorktreeCalls, 1); // Only #602 created a worktree
			assert.ok(events.some((e) => e.includes("acme/demo#601") && e.includes("approved on GitHub by @bob")));

			// #602 later gets approved by @carol on GitHub -> metadata syncs & logs event without re-reviewing
			assert.equal(pr602.ref.approvedBy, undefined);
			openPrs = openPrs.map((p) => (p.number === 602 ? { ...p, reviewDecision: "APPROVED", approvedBy: ["carol"] } : p));
			await shepherd.triggerPoll("peer-approved-sync", BACKGROUND_CONTEXT);
			await waitUntil(async () => {
				const updated = (await shepherd.listPrs(BACKGROUND_CONTEXT)).find((r) => r.ref.number === 602);
				return updated?.ref.approvedBy?.[0] === "carol";
			});
			assert.ok(events.some((e) => e.includes("acme/demo#602 approved on GitHub by @carol")));
			assert.equal(ensureWorktreeCalls, 1);

			// User can still explicitly start a manual review on #601 via reviewPr()
			await shepherd.reviewPr("601", BACKGROUND_CONTEXT);
			await waitUntil(async () => {
				const d = await shepherd.getPrDetails("601", BACKGROUND_CONTEXT);
				return d.state?.status === "reviewed";
			});
			assert.equal(ensureWorktreeCalls, 2);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("poller detects viewerLogin, enforces skipOwnPrs, and syncs requestedReviewers with notification event", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-viewer-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.db");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let openPrs: GitHubPrSummary[] = [
			{
				number: 701,
				title: "My own feature PR",
				author: "me-dev",
				baseRefName: "main",
				headRefName: "feat/own",
				headRefOid: prSha,
				url: "https://github.com/acme/demo/pull/701",
				isDraft: false,
				updatedAt: new Date().toISOString(),
			},
			{
				number: 702,
				title: "Teammate PR needing review",
				author: "teammate",
				baseRefName: "main",
				headRefName: "feat/teammate",
				headRefOid: prSha,
				url: "https://github.com/acme/demo/pull/702",
				isDraft: false,
				updatedAt: new Date().toISOString(),
				requestedReviewers: [],
			},
		];

		let ensureWorktreeCalls = 0;
		const adapter: GitHubAdapter = {
			resolveOwnerRepo: async () => "acme/demo",
			getViewerLogin: async () => "me-dev",
			listOpenPrs: async () => openPrs,
			ensureWorktree: async () => {
				ensureWorktreeCalls++;
				return repoPath;
			},
			getPrDiff: async () => ({
				mode: "full",
				range: "main...HEAD",
				changedFiles: "a.ts",
				diff: "+1",
				truncated: false,
			}),
			getPrChecksAndComments: async () => "checks ok",
			postReview: async () => "ok",
			pushPrChanges: async ({ baseHeadSha }) => ({ pushedSha: baseHeadSha, committed: false, output: "noop" }),
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("record_findings", { summary: "Reviewed #702", findings: [] }, { id: "rec-702" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done #702."),
		]);

		const events: string[] = [];
		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "m1" },
					initialRepos: [repoPath],
					filters: { skipOwnPrs: true },
				},
				models,
				adapter,
				onEvent: (msg) => events.push(msg),
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => {
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 2 && rows.some((r) => r.ref.number === 702 && r.state?.status === "reviewed");
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			assert.equal(await shepherd.getViewerLogin(BACKGROUND_CONTEXT), "me-dev");
			const snapshot = await shepherd.getTuiSnapshot(BACKGROUND_CONTEXT);
			assert.equal(snapshot.viewerLogin, "me-dev");

			const pr701 = snapshot.rows.find((r) => r.ref.number === 701)!;
			const pr702 = snapshot.rows.find((r) => r.ref.number === 702)!;
			assert.equal(pr701.state?.status, "queued");
			assert.equal(pr702.state?.status, "reviewed");
			assert.equal(ensureWorktreeCalls, 1);
			assert.ok(events.some((e) => e.includes("acme/demo#701") && e.includes("own PR (@me-dev)")));

			// Later @me-dev is requested as reviewer on #702 -> syncs requestedReviewers & emits event
			openPrs = openPrs.map((p) => (p.number === 702 ? { ...p, requestedReviewers: ["me-dev"] } : p));
			await shepherd.triggerPoll("req-sync", BACKGROUND_CONTEXT);
			await waitUntil(async () => {
				const updated = (await shepherd.listPrs(BACKGROUND_CONTEXT)).find((r) => r.ref.number === 702);
				return updated?.ref.requestedReviewers?.[0] === "me-dev";
			});
			assert.ok(events.some((e) => e.includes("Review requested from @me-dev on acme/demo#702")));
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("actionable review threads: addressPrComment, replyToPrComment, and toggleReviewThreadResolved", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-threads-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.db");
		const worktreesDir = path.join(tmpDir, "worktrees");

		const repliesPosted: Array<{ commentId?: number; body: string }> = [];
		const resolvedCalls: Array<{ threadId: string; resolved: boolean }> = [];
		let commentsState: import("../src/state.ts").PrCommentsSnapshot = {
			fetchedAt: Date.now(),
			comments: [
				{
					id: "9101",
					kind: "review_comment",
					author: "reviewer",
					body: "This can throw when input is empty.",
					createdAt: "2026-12-02T10:00:00Z",
					path: "src/parser.ts",
					line: 25,
					databaseId: 9101,
					threadId: "PRRT_abc123",
					isResolved: false,
				},
				{
					id: "IC_1",
					kind: "issue_comment",
					author: "pm",
					body: "Ship after QA check.",
					createdAt: "2026-12-02T10:05:00Z",
				},
			],
		};

		const adapter: GitHubAdapter = {
			resolveOwnerRepo: async () => "acme/demo",
			listOpenPrs: async () => [
				{
					number: 750,
					title: "Parser refactor",
					author: "alice",
					baseRefName: "main",
					headRefName: "feat/parser",
					headRefOid: prSha,
					url: "https://github.com/acme/demo/pull/750",
					isDraft: false,
					updatedAt: new Date().toISOString(),
				},
			],
			ensureWorktree: async () => repoPath,
			getPrDiff: async () => ({ mode: "full", range: "main...HEAD", changedFiles: "src/parser.ts", diff: "+1", truncated: false }),
			getPrChecksAndComments: async () => "checks ok",
			getPrComments: async () => commentsState,
			replyToPrComment: async ({ commentId, body }) => {
				repliesPosted.push({ commentId, body });
				commentsState = {
					fetchedAt: Date.now(),
					comments: [
						...commentsState.comments,
						{
							id: "9102",
							kind: commentId !== undefined ? "review_comment" : "issue_comment",
							author: "me",
							body,
							createdAt: "2026-12-02T10:10:00Z",
							...(commentId !== undefined
								? { inReplyToId: String(commentId), path: "src/parser.ts", line: 25, threadId: "PRRT_abc123", isResolved: false }
								: {}),
						},
					],
				};
				return "replied";
			},
			setReviewThreadResolved: async ({ threadId, resolved }) => {
				resolvedCalls.push({ threadId, resolved });
				return { threadId, isResolved: resolved };
			},
			postReview: async () => "ok",
			pushPrChanges: async ({ baseHeadSha }) => ({ pushedSha: baseHeadSha, committed: false, output: "noop" }),
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage("Initial review done."),
			fauxAssistantMessage("Addressed the empty input guard in src/parser.ts."),
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 60 * 60 * 1000,
					includeDrafts: false,
					model: { provider: "faux", modelId: "m1" },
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
				return rows.length === 1 && !rows[0]!.busy;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			// Load comments first
			await shepherd.getPrComments("750", { refresh: true }, BACKGROUND_CONTEXT);

			// 1. Reply to inline thread uses numeric commentId 9101 and refreshes snapshot
			const replyRes = await shepherd.replyToPrComment("750", "9101", "Fixed with a null guard!", BACKGROUND_CONTEXT);
			assert.equal(repliesPosted.length, 1);
			assert.equal(repliesPosted[0]!.commentId, 9101);
			assert.equal(replyRes.comments.comments.length, 3);

			// 2. Toggle thread resolved updates both adapter and persisted snapshot for all comments in PRRT_abc123
			const resolvedRes = await shepherd.toggleReviewThreadResolved("750", "9101", undefined, BACKGROUND_CONTEXT);
			assert.deepEqual(resolvedCalls, [{ threadId: "PRRT_abc123", resolved: true }]);
			assert.equal(resolvedRes.isResolved, true);
			assert.equal(resolvedRes.comments.comments.find((c) => c.id === "9101")?.isResolved, true);
			assert.equal(resolvedRes.comments.comments.find((c) => c.id === "9102")?.isResolved, true);

			// Reject resolving a non-thread issue comment
			await assert.rejects(
				() => shepherd.toggleReviewThreadResolved("750", "IC_1", true, BACKGROUND_CONTEXT),
				/Only inline GitHub review threads/,
			);

			// 3. Address comment steers the PR agent with comment context
			const addrRes = await shepherd.addressPrComment("750", "9101", "Add unit test too", BACKGROUND_CONTEXT);
			assert.equal(addrRes.ref.number, 750);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);
			const details = await shepherd.getPrDetails("750", BACKGROUND_CONTEXT);
			assert.ok(
				details.recentMessages.some((m) => m.role === "user" && m.text.includes("This can throw when input is empty.") && m.text.includes("Add unit test too")),
			);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("[budget] guardrails skip auto-review once session/PR cap is reached and block manual review unless overridden", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-budget-poller-"));
	try {
		const repoPath = path.join(tmpDir, "repo");
		const worktreesDir = path.join(tmpDir, "worktrees");
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const { prSha: sha1 } = await createTempGitRepo(repoPath);

		let openPrs = [
			{
				number: 801,
				title: "First PR consumes session budget",
				author: "alice",
				headRefName: "feat/one",
				baseRefName: "main",
				headRefOid: sha1,
				url: "https://github.com/acme/budget/pull/801",
				isDraft: false,
				updatedAt: new Date().toISOString(),
			},
		];

		const adapter: GitHubAdapter = {
			resolveOwnerRepo: async () => "acme/budget",
			listOpenPrs: async () => openPrs,
			ensureWorktree: async () => repoPath,
			getPrDiff: async () => ({
				mode: "full",
				range: "main...HEAD",
				changedFiles: "",
				stat: "",
				diff: "",
				truncated: false,
				totalChars: 0,
			}),
			getPrChecksAndComments: async () => "ok",
			postReview: async () => "ok",
			pushPrChanges: async ({ baseHeadSha }) => ({ pushedSha: baseHeadSha, committed: false, output: "noop" }),
		};

		const faux = fauxProvider({
			provider: "faux",
			models: [{ id: "claude-sonnet-4-6" }],
		});
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage("Reviewed PR #801 in full detail to register real token usage and estimated USD cost."),
			fauxAssistantMessage("Forced override review for PR #802."),
		]);

		const events: string[] = [];
		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 60 * 60 * 1000,
					includeDrafts: false,
					budget: { maxCostPerPr: 0.0005, maxSessionCost: 0.0005 },
					model: { provider: "faux", modelId: "claude-sonnet-4-6" },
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
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 1 && !rows[0]!.busy;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			const statusAfterFirst = await shepherd.getBudgetStatus("801", BACKGROUND_CONTEXT);
			assert.equal(statusAfterFirst.exceeded, true);
			assert.equal(statusAfterFirst.scope, "session");

			// Add PR #802 and trigger a poll — it should be tracked as queued (NOT auto-reviewed)
			openPrs = [
				...openPrs,
				{
					number: 802,
					title: "Second PR blocked by session budget",
					author: "bob",
					headRefName: "feat/two",
					baseRefName: "main",
					headRefOid: sha1,
					url: "https://github.com/acme/budget/pull/802",
					isDraft: false,
					updatedAt: new Date().toISOString(),
				},
			];
			await shepherd.triggerPoll("budget-test", BACKGROUND_CONTEXT);
			await waitUntil(async () => (await shepherd.listPrs(BACKGROUND_CONTEXT)).length === 2);

			const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
			const pr802 = rows.find((r) => r.ref.number === 802);
			assert.ok(pr802);
			assert.equal(pr802.state?.status, "queued");
			assert.ok(events.some((e) => e.includes("Session budget reached")));

			// Manual reviewPrNow rejects when budget exceeded, unless ignoreBudget: true
			await assert.rejects(() => shepherd.reviewPrNow("802", BACKGROUND_CONTEXT), /Session budget reached/);
			await shepherd.reviewPrNow("802", BACKGROUND_CONTEXT, { ignoreBudget: true });
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);
			const snap = await shepherd.getTuiSnapshot(BACKGROUND_CONTEXT);
			assert.deepEqual(snap.overview.budget, { maxCostPerPr: 0.0005, maxSessionCost: 0.0005 });
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("Phase 6: draft-to-ready auto-review trigger, opt-in auto_investigate_ci, and usageByRepo", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-phase6-"));
	try {
		const { repoPath, prSha: sha1 } = await createTempGitRepo(tmpDir);
		const worktreesDir = path.join(tmpDir, "worktrees");
		const dbPath = path.join(tmpDir, "shepherd.sqlite");

		let isDraft = true;
		let ciOverall: "pending" | "fail" = "pending";
		let ciFailedNames: string[] = [];
		let ciStatusFetches = 0;

		const adapter: GitHubAdapter = {
			resolveOwnerRepo: async () => "acme/core",
			listOpenPrs: async () => [
				{
					number: 850,
					title: "Draft PR later promoted and CI fails",
					author: "alice",
					headRefName: "feat/phase6",
					baseRefName: "main",
					headRefOid: sha1,
					url: "https://github.com/acme/core/pull/850",
					isDraft,
					ciOverall,
					ciFailedCount: ciFailedNames.length,
					ciFailedNames,
					updatedAt: new Date().toISOString(),
				},
			],
			ensureWorktree: async () => repoPath,
			getPrDiff: async () => ({
				mode: "full",
				range: "main...HEAD",
				changedFiles: "",
				stat: "",
				diff: "",
				truncated: false,
				totalChars: 0,
			}),
			getPrChecksAndComments: async () => "ok",
			getPrCiStatus: async () => {
				ciStatusFetches++;
				return {
					overall: "fail",
					total: 1,
					passed: 0,
					failed: 1,
					pending: 0,
					checks: [
						{
							name: "unit-tests",
							bucket: "fail",
							state: "FAILURE",
							failureLog: "AssertionError: expected 2 to equal 3 in test/math.test.ts",
						},
					],
					fetchedAt: Date.now(),
				};
			},
			postReview: async () => "ok",
			pushPrChanges: async ({ baseHeadSha }) => ({ pushedSha: baseHeadSha, committed: false, output: "noop" }),
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "claude-sonnet-4-6" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage("Initial draft review done."),
			fauxAssistantMessage("Ready-for-review full pass complete."),
			fauxAssistantMessage("Diagnosed failing unit-tests check in test/math.test.ts."),
		]);

		const events: string[] = [];
		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 60 * 60 * 1000,
					includeDrafts: true,
					autoInvestigateCi: true,
					model: { provider: "faux", modelId: "claude-sonnet-4-6" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
				onEvent: (msg) => events.push(msg),
			},
			BACKGROUND_CONTEXT,
		);

		try {
			// 1. Initial draft review completes
			await waitUntil(async () => {
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 1 && !rows[0]!.busy;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);
			assert.equal((await shepherd.getPrDetails("850", BACKGROUND_CONTEXT)).recentMessages.filter((m) => m.role === "assistant").length, 1);

			// 2. Promote draft -> ready on the SAME headSha -> triggers a full readiness review
			isDraft = false;
			await shepherd.triggerPoll("draft-to-ready", BACKGROUND_CONTEXT);
			await waitUntil(async () => {
				const d = await shepherd.getPrDetails("850", BACKGROUND_CONTEXT);
				return d.recentMessages.filter((m) => m.role === "assistant").length >= 2;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);
			assert.ok(events.some((e) => e.includes("marked ready for review (draft → ready)")));
			const afterReady = await shepherd.getPrDetails("850", BACKGROUND_CONTEXT);
			assert.ok(afterReady.recentMessages.some((m) => m.role === "user" && m.text.includes("promoted from Draft to Ready for Review")));

			// 3. CI flips to fail -> auto_investigate_ci fetches logs & steers agent once (idempotent on repeat poll)
			ciOverall = "fail";
			ciFailedNames = ["unit-tests"];
			await shepherd.triggerPoll("ci-fail", BACKGROUND_CONTEXT);
			await waitUntil(async () => {
				const d = await shepherd.getPrDetails("850", BACKGROUND_CONTEXT);
				return d.recentMessages.filter((m) => m.role === "assistant").length >= 3;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);
			assert.equal(ciStatusFetches, 1);
			assert.ok(events.some((e) => e.includes("Auto-investigating CI failure on acme/core#850")));

			// Polling again with unchanged failed checks does NOT double-trigger
			await shepherd.triggerPoll("ci-fail-repeat", BACKGROUND_CONTEXT);
			await new Promise((r) => setTimeout(r, 80));
			assert.equal(ciStatusFetches, 1);

			// 4. TUI snapshot exposes per-repo spend breakdown
			const snap = await shepherd.getTuiSnapshot(BACKGROUND_CONTEXT);
			assert.ok(snap.overview.usageByRepo && snap.overview.usageByRepo.length === 1);
			assert.equal(snap.overview.usageByRepo[0]!.ownerRepo, "acme/core");
			assert.equal(snap.overview.usageByRepo[0]!.repoShort, "core");
			assert.equal(snap.overview.usageByRepo[0]!.prCount, 1);
			assert.ok(snap.overview.usageByRepo[0]!.totalCost > 0);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("max_daily_cost rollover, live setBudget/override, and rerunFailedCi", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-daily-rerun-"));
	try {
		const { repoPath } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");

		let currentNow = Date.UTC(2026, 11, 4, 10, 0, 0);
		const rerunCalls: string[][] = [];
		let ciMode: "actions-fail" | "external-fail" | "pass" = "actions-fail";

		const adapter: GitHubAdapter = {
			resolveOwnerRepo: async () => "acme/ci-app",
			listOpenPrs: async () => [
				{
					number: 910,
					title: "Flaky CI job",
					author: "dev",
					url: "https://github.com/acme/ci-app/pull/910",
					baseRefName: "main",
					headRefName: "feat/ci",
					headRefOid: "aaaa1111bbbb2222",
					isDraft: false,
					updatedAt: "2026-12-04T10:00:00Z",
					ciOverall: ciMode === "pass" ? "pass" : "fail",
					ciFailedCount: ciMode === "pass" ? 0 : 1,
				},
			],
			ensureWorktree: async () => repoPath,
			getPrDiff: async () => ({ mode: "full", range: "main...HEAD", changedFiles: "README.md", diff: "+ok", truncated: false }),
			getPrChecksAndComments: async () => "checks",
			getPrCiStatus: async () => {
				if (ciMode === "pass") {
					return {
						overall: "pass",
						total: 1,
						passed: 1,
						failed: 0,
						pending: 0,
						checks: [{ name: "test", bucket: "pass", state: "SUCCESS", runId: "111" }],
						fetchedAt: currentNow,
					};
				}
				if (ciMode === "external-fail") {
					return {
						overall: "fail",
						total: 1,
						passed: 0,
						failed: 1,
						pending: 0,
						checks: [{ name: "circleci", bucket: "fail", state: "FAILURE", link: "https://circleci.com/gh/1" }],
						fetchedAt: currentNow,
					};
				}
				return {
					overall: "fail",
					total: 3,
					passed: 1,
					failed: 2,
					pending: 0,
					checks: [
						{ name: "test-linux", bucket: "fail", state: "FAILURE", runId: "99001", jobId: "1" },
						{ name: "test-mac", bucket: "fail", state: "FAILURE", runId: "99001", jobId: "2" },
						{ name: "lint", bucket: "fail", state: "FAILURE", runId: "99002", jobId: "3" },
					],
					fetchedAt: currentNow,
				};
			},
			rerunFailedCiJobs: async ({ runIds }) => {
				rerunCalls.push([...runIds]);
				return { rerunIds: [...runIds], failed: [] };
			},
			postReview: async () => "ok",
			pushPrChanges: async ({ baseHeadSha }) => ({ pushedSha: baseHeadSha, committed: false, output: "noop" }),
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "claude-sonnet-4-6" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage("Initial review complete."),
			fauxAssistantMessage("Forced override review complete."),
			fauxAssistantMessage("Next-day review complete."),
		]);

		const events: string[] = [];
		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 60 * 60 * 1000,
					includeDrafts: false,
					budget: { maxDailyCost: 0.0001 },
					model: { provider: "faux", modelId: "claude-sonnet-4-6" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
				now: () => currentNow,
				onEvent: (msg) => events.push(msg),
			},
			BACKGROUND_CONTEXT,
		);

		try {
			await waitUntil(async () => {
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				return rows.length === 1 && !rows[0]!.busy;
			});
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);

			// 1. Daily budget is now exceeded -> manual reviewPrNow throws BudgetExceededError
			const dailyStatus = await shepherd.getBudgetStatus("910", BACKGROUND_CONTEXT);
			assert.equal(dailyStatus.exceeded, true);
			assert.equal(dailyStatus.scope, "daily");
			await assert.rejects(
				() => shepherd.reviewPrNow("910", BACKGROUND_CONTEXT),
				(err: unknown) => err instanceof Error && err.name === "BudgetExceededError",
			);

			// 2. One-run override succeeds
			await shepherd.reviewPrNow("910", BACKGROUND_CONTEXT, { ignoreBudget: true });
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);
			assert.equal((await shepherd.getPrDetails("910", BACKGROUND_CONTEXT)).recentMessages.filter((m) => m.role === "assistant").length, 2);

			// 3. UTC midnight rollover resets daily spend to $0 -> normal reviewPrNow succeeds again
			currentNow = Date.UTC(2026, 11, 5, 1, 0, 0);
			assert.equal(await shepherd.getDailyCostUsd(BACKGROUND_CONTEXT), 0);
			await shepherd.reviewPrNow("910", BACKGROUND_CONTEXT);
			await shepherd.harness.waitForIdle(BACKGROUND_CONTEXT);
			assert.equal((await shepherd.getPrDetails("910", BACKGROUND_CONTEXT)).recentMessages.filter((m) => m.role === "assistant").length, 3);

			// 4. Live setBudget updates limits and persists
			const updated = await shepherd.setBudget({ maxSessionCost: 12, maxDailyCost: 4 }, BACKGROUND_CONTEXT);
			assert.deepEqual(updated, { maxSessionCost: 12, maxDailyCost: 4 });
			assert.equal((await shepherd.getBudgetStatus("910", BACKGROUND_CONTEXT)).exceeded, false);

			// 5. rerunFailedCi deduplicates GitHub Actions run IDs and marks PR pending
			const rerunRes = await shepherd.rerunFailedCi("910", BACKGROUND_CONTEXT);
			assert.deepEqual(rerunCalls, [["99001", "99002"]]);
			assert.deepEqual(rerunRes.result.rerunIds, ["99001", "99002"]);
			assert.ok(events.some((e) => e.includes("Re-ran 2 failed GitHub Actions workflow run(s)")));
			const rowsAfterRerun = await shepherd.listPrs(BACKGROUND_CONTEXT);
			assert.equal(rowsAfterRerun[0]!.ref.ciOverall, "pending");

			// 6. External-only failed checks & passing checks produce helpful errors
			ciMode = "external-fail";
			await assert.rejects(() => shepherd.rerunFailedCi("910", BACKGROUND_CONTEXT), /external checks cannot be re-run/);
			ciMode = "pass";
			await assert.rejects(() => shepherd.rerunFailedCi("910", BACKGROUND_CONTEXT), /No failed or cancelled CI checks/);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
