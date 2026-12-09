import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { inspectWorktreeChanges, type PrDiffResult, type RerunCiResult, type WorktreeChangesResult } from "../git.ts";
import {
	type PrCiStatus,
	type PrCommentsSnapshot,
	PrStateDoc,
	ShepherdRegistryDoc,
	type TrackedPrRef,
} from "../state.ts";
import type { ShepherdCore } from "./core.ts";

export async function getAgentChanges(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedPrRef; readonly changes: WorktreeChangesResult }> {
	const ref = await core.self.resolvePr(identifier, context);
	const state = await core.harness.snapshot(PrStateDoc, ref.conversationId, context);
	const lastPushedSha = state?.pushedCommits?.[state.pushedCommits.length - 1]?.sha;
	const changes = await inspectWorktreeChanges({
		worktreePath: ref.worktreePath,
		baseHeadSha: state?.headSha || ref.headSha,
		...(lastPushedSha ? { lastPushedSha } : {}),
	});
	return { ref, changes };
}

export async function getPrDiff(
	core: ShepherdCore,
	identifier: string,
	options?: { readonly path?: string; readonly includeLockfiles?: boolean; readonly maxBytes?: number },
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedPrRef; readonly diff: PrDiffResult }> {
	const ref = await core.self.resolvePr(identifier, context);
	const state = await core.harness.snapshot(PrStateDoc, ref.conversationId, context);
	const worktreePath = state?.worktreePath || ref.worktreePath;
	const headSha = state?.headSha || ref.headSha;
	if (!worktreePath) {
		return {
			ref,
			diff: {
				mode: "full",
				range: `origin/${ref.baseRef}...${headSha.slice(0, 8)}`,
				changedFiles: "",
				diff: "",
				truncated: false,
			},
		};
	}
	const diff = await core.adapter.getPrDiff({
		worktreePath,
		baseRef: state?.baseRef || ref.baseRef,
		headSha,
		maxBytes: options?.maxBytes ?? 180_000,
		...(options?.path ? { path: options.path } : {}),
		...(options?.includeLockfiles !== undefined ? { includeLockfiles: options.includeLockfiles } : {}),
	});
	return { ref, diff };
}

export async function getPrCiStatus(
	core: ShepherdCore,
	identifier: string,
	options?: { readonly refresh?: boolean; readonly includeLogs?: boolean },
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedPrRef; readonly ciStatus: PrCiStatus }> {
	const ref = await core.self.resolvePr(identifier, context);
	const state = await core.harness.snapshot(PrStateDoc, ref.conversationId, context);
	if (!options?.refresh && state?.ciStatus) {
		return { ref, ciStatus: state.ciStatus };
	}

	let ciStatus: PrCiStatus;
	if (core.adapter.getPrCiStatus) {
		ciStatus = await core.adapter.getPrCiStatus(ref.localRepoPath, ref.number, {
			includeLogs: options?.includeLogs ?? true,
		});
	} else {
		const raw = await core.adapter.getPrChecksAndComments(ref.localRepoPath, ref.number);
		ciStatus = {
			overall: ref.ciOverall ?? "unknown",
			total: 0,
			passed: 0,
			failed: ref.ciFailedCount ?? 0,
			pending: 0,
			checks: [],
			fetchedAt: Date.now(),
			error: raw.slice(0, 600),
		};
	}

	const failedNames = ciStatus.checks.filter((c) => c.bucket === "fail").map((c) => c.name);
	await core.root.commit(async (tx) => {
		const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
		prDoc.ciStatus = ciStatus;
		const reg = await tx.doc(ShepherdRegistryDoc);
		const tracked = reg.prs[ref.key];
		if (tracked) {
			tracked.ciOverall = ciStatus.overall;
			tracked.ciFailedCount = ciStatus.failed;
			tracked.ciFailedNames = failedNames;
		}
	}, context);

	return { ref, ciStatus };
}

export async function investigateCiFailure(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedPrRef; readonly mode: "woke_approval" | "steer" | "followUp" }> {
	const { ref, ciStatus } = await core.self.getPrCiStatus(identifier, { refresh: true, includeLogs: true }, context);
	const failed = ciStatus.checks.filter((c) => c.bucket === "fail");
	const failureDetails =
		failed.length > 0
			? failed
					.map((c) => {
						const wf = c.workflow ? ` (${c.workflow})` : "";
						const log = c.failureLog
							? `\n\`\`\`\n${c.failureLog.slice(0, 3500)}\n\`\`\``
							: c.description
								? `\n${c.description}`
								: "";
						return `- **${c.name}${wf}**${c.link ? ` (${c.link})` : ""}${log}`;
					})
					.join("\n\n")
			: "No specific failing checks were returned by `gh pr checks`; inspect CI status with `get_pr_checks`.";

	const prompt = [
		`The human asked you to investigate why CI is failing on ${ref.key} and fix it if it's a code/test issue in this PR.`,
		"",
		"Failing CI checks and log excerpts:",
		failureDetails,
		"",
		"Instructions:",
		"1. Identify the exact root cause of each failing CI check.",
		"2. Record a clear finding via `record_findings` explaining why CI is failing.",
		"3. If the failure is fixable in the PR worktree, reproduce it locally with `bash`, fix the code/tests with `edit`/`write`, verify locally, and call `push_pr_changes` (adding a new commit on top of HEAD — do not amend existing commits) so the human can approve pushing the fix.",
	].join("\n");

	return core.self.steerPr(ref.key, prompt, context);
}

export async function rerunFailedCi(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{
	readonly ref: TrackedPrRef;
	readonly result: RerunCiResult;
	readonly checkNames: readonly string[];
}> {
	if (!core.adapter.rerunFailedCiJobs) {
		throw new Error("Current GitHub adapter does not support re-running CI jobs.");
	}
	const { ref, ciStatus } = await core.self.getPrCiStatus(identifier, { refresh: true, includeLogs: false }, context);
	const failedChecks = ciStatus.checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel");
	if (failedChecks.length === 0) {
		throw new Error(`No failed or cancelled CI checks on ${ref.key}.`);
	}
	const runIds = [
		...new Set(failedChecks.map((c) => c.runId?.trim()).filter((id): id is string => Boolean(id && /^\d+$/.test(id)))),
	];
	if (runIds.length === 0) {
		throw new Error(
			`No re-runnable GitHub Actions workflow runs found among failing checks on ${ref.key} (external checks cannot be re-run via gh).`,
		);
	}
	const checkNames = failedChecks.filter((c) => c.runId && runIds.includes(c.runId)).map((c) => c.name);
	const result = await core.adapter.rerunFailedCiJobs({
		localRepoPath: ref.localRepoPath,
		runIds,
	});
	if (result.rerunIds.length > 0) {
		await core.root.commit(async (tx) => {
			const reg = await tx.doc(ShepherdRegistryDoc);
			const tracked = reg.prs[ref.key];
			if (tracked) {
				tracked.ciOverall = "pending";
				tracked.ciFailedCount = result.failed.length;
			}
			const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
			if (prDoc.ciStatus) {
				prDoc.ciStatus = {
					...prDoc.ciStatus,
					overall: "pending",
				};
			}
			return undefined;
		}, context);
		core.onEvent?.(
			`Re-ran ${result.rerunIds.length} failed GitHub Actions workflow run(s) on ${ref.key} (${checkNames.slice(0, 3).join(", ")})`,
		);
	}
	return { ref, result, checkNames };
}

export async function getPrComments(
	core: ShepherdCore,
	identifier: string,
	options?: { readonly refresh?: boolean },
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedPrRef; readonly comments: PrCommentsSnapshot }> {
	const ref = await core.self.resolvePr(identifier, context);
	const state = await core.harness.snapshot(PrStateDoc, ref.conversationId, context);
	if (!options?.refresh && state?.commentsSnapshot) {
		if (ref.hasUnreadComments || state.hasUnreadComments) {
			await core.self.markCommentsSeen(ref.key, context);
		}
		return { ref, comments: state.commentsSnapshot };
	}

	let snapshot: PrCommentsSnapshot;
	if (core.adapter.getPrComments) {
		snapshot = await core.adapter.getPrComments(ref.localRepoPath, ref.ownerRepo, ref.number);
	} else {
		snapshot = {
			fetchedAt: Date.now(),
			comments: [],
			error: "GitHub adapter does not support structured comment fetching.",
		};
	}

	await core.root.commit(async (tx) => {
		const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
		prDoc.commentsSnapshot = snapshot;
		prDoc.hasUnreadComments = false;
		const reg = await tx.doc(ShepherdRegistryDoc);
		const tracked = reg.prs[ref.key];
		if (tracked) {
			tracked.hasUnreadComments = false;
			if (typeof tracked.commentCount === "number") {
				tracked.lastSeenCommentCount = tracked.commentCount;
			}
		}
	}, context);

	return { ref, comments: snapshot };
}

export async function addressPrComment(
	core: ShepherdCore,
	identifier: string,
	commentId: string,
	instruction?: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{
	readonly ref: TrackedPrRef;
	readonly mode: "woke_approval" | "steer" | "followUp";
}> {
	const { ref, comments } = await core.self.getPrComments(identifier, { refresh: false }, context);
	const comment = comments.comments.find((c) => c.id === commentId);
	if (!comment) {
		throw new Error(`Comment ${commentId} not found on ${ref.key}. Refresh comments and try again.`);
	}
	const loc = comment.path
		? `${comment.path}${comment.line ? `:${comment.line}` : ""}`
		: comment.kind === "review"
			? `review (${comment.state ?? "REVIEW"})`
			: "PR conversation";
	const resolvedNote = comment.isResolved ? " [currently resolved on GitHub]" : "";
	const extra = instruction?.trim();
	const prompt = [
		`Please address this GitHub ${comment.kind === "review_comment" ? "inline review comment" : "comment"} on PR #${ref.number} (${ref.ownerRepo}):`,
		`- Author: @${comment.author}`,
		`- Location: ${loc}${resolvedNote}`,
		`- Comment:`,
		comment.body,
		"",
		extra
			? `User instruction: ${extra}`
			: "Investigate the comment in the PR worktree. If a code or test change is warranted, implement the fix cleanly, run relevant checks/tests, and use `push_pr_changes` (approval-gated) to propose pushing. Also draft a concise reply explaining what was changed (or why no change is needed).",
	].join("\n");
	return core.self.steerPr(ref.key, prompt, context);
}

export async function replyToPrComment(
	core: ShepherdCore,
	identifier: string,
	commentId: string,
	body: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{
	readonly ref: TrackedPrRef;
	readonly output: string;
	readonly comments: PrCommentsSnapshot;
}> {
	const cleanBody = body.trim();
	if (!cleanBody) {
		throw new Error("Reply body cannot be empty.");
	}
	if (!core.adapter.replyToPrComment) {
		throw new Error("GitHub adapter does not support replying to PR comments.");
	}
	const { ref, comments } = await core.self.getPrComments(identifier, { refresh: false }, context);
	const target = comments.comments.find((c) => c.id === commentId);
	if (!target) {
		throw new Error(`Comment ${commentId} not found on ${ref.key}.`);
	}
	let numericReplyTarget: number | undefined;
	if (target.kind === "review_comment") {
		if (target.inReplyToId && /^\d+$/.test(target.inReplyToId)) {
			numericReplyTarget = Number(target.inReplyToId);
		} else if (typeof target.databaseId === "number") {
			numericReplyTarget = target.databaseId;
		} else if (/^\d+$/.test(target.id)) {
			numericReplyTarget = Number(target.id);
		}
	}
	const output = await core.adapter.replyToPrComment({
		localRepoPath: ref.localRepoPath,
		ownerRepo: ref.ownerRepo,
		prNumber: ref.number,
		...(numericReplyTarget !== undefined ? { commentId: numericReplyTarget } : {}),
		body: cleanBody,
	});
	const refreshed = await core.self.getPrComments(ref.key, { refresh: true }, context);
	return { ref, output, comments: refreshed.comments };
}

export async function toggleReviewThreadResolved(
	core: ShepherdCore,
	identifier: string,
	commentId: string,
	resolved?: boolean,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{
	readonly ref: TrackedPrRef;
	readonly threadId: string;
	readonly isResolved: boolean;
	readonly comments: PrCommentsSnapshot;
}> {
	if (!core.adapter.setReviewThreadResolved) {
		throw new Error("GitHub adapter does not support resolving review threads.");
	}
	const { ref, comments } = await core.self.getPrComments(identifier, { refresh: false }, context);
	const target = comments.comments.find((c) => c.id === commentId);
	if (!target) {
		throw new Error(`Comment ${commentId} not found on ${ref.key}.`);
	}
	if (!target.threadId) {
		throw new Error("Only inline GitHub review threads can be resolved or unresolved.");
	}
	const nextResolved = resolved ?? !target.isResolved;
	const result = await core.adapter.setReviewThreadResolved({
		localRepoPath: ref.localRepoPath,
		threadId: target.threadId,
		resolved: nextResolved,
	});
	const updatedComments: PrCommentsSnapshot = {
		...comments,
		comments: comments.comments.map((c) =>
			c.threadId === result.threadId ? { ...c, isResolved: result.isResolved } : c,
		),
	};
	await core.root.commit(async (tx) => {
		const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
		prDoc.commentsSnapshot = updatedComments;
		return undefined;
	}, context);
	return { ref, threadId: result.threadId, isResolved: result.isResolved, comments: updatedComments };
}
