import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	type ConversationId,
	type ConversationWatch,
	LiveDoc,
	type ModelRef,
} from "@earendil-works/pi-durable";
import { formatPrReviewMarkdown } from "../export.ts";
import { BudgetExceededError, buildReviewPrompt, checkBudgetExceeded } from "../extension.ts";
import { openExternalUrl, type RebasePrResult } from "../git.ts";
import {
	type FindingStatus,
	type MergeMethod,
	PostReviewApproval,
	type PrFinding,
	type PrState,
	PrStateDoc,
	PushChangesApproval,
	ShepherdRegistryDoc,
	type TrackedPrRef,
} from "../state.ts";
import { resolvePrUrl } from "./activity.ts";
import { dismissParkedApprovalForConv } from "./approvals.ts";
import type { ShepherdCore } from "./core.ts";
import { getBudgetUsageSnapshot } from "./settings.ts";
import { extractAssistantText } from "./transcript.ts";

export async function openPr(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
	opener: (url: string) => Promise<void> = openExternalUrl,
): Promise<{ readonly ref: TrackedPrRef; readonly url: string }> {
	const ref = await core.self.resolvePr(identifier, context);
	const url = resolvePrUrl(ref);
	await opener(url);
	return { ref, url };
}

export async function resolvePr(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<TrackedPrRef> {
	const reg = await core.harness.snapshot(ShepherdRegistryDoc, context);
	const prs = Object.values(reg?.prs ?? {});
	const trimmed = identifier.trim().replace(/^#/, "");

	const exactKey = prs.find((p) => p.key === trimmed);
	if (exactKey) return exactKey;

	const num = Number.parseInt(trimmed, 10);
	if (Number.isFinite(num)) {
		const matches = prs.filter((p) => p.number === num);
		if (matches.length === 1) return matches[0]!;
		if (matches.length > 1) {
			throw new Error(`Ambiguous PR #${num}; specify one of: ${matches.map((m) => m.key).join(", ")}`);
		}
	}

	throw new Error(`No tracked PR matching "${identifier}". Run 'poll' or 'list' first.`);
}

export async function markCommentsSeen(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<boolean> {
	const ref = await core.self.resolvePr(identifier, context);
	let cleared = false;
	await core.root.commit(async (tx) => {
		const reg = await tx.doc(ShepherdRegistryDoc);
		const tracked = reg.prs[ref.key];
		const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
		if (tracked?.hasUnreadComments || prDoc.hasUnreadComments) {
			cleared = true;
		}
		if (tracked) {
			tracked.hasUnreadComments = false;
			if (tracked.commentCount !== undefined) {
				tracked.lastSeenCommentCount = tracked.commentCount;
			}
		}
		prDoc.hasUnreadComments = false;
		return undefined;
	}, context);
	return cleared;
}

export async function reviewPr(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
	options?: { readonly ignoreBudget?: boolean },
): Promise<TrackedPrRef> {
	return await core.self.reviewPrNow(identifier, context, options);
}

export async function reviewPrNow(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
	options?: { readonly ignoreBudget?: boolean },
): Promise<TrackedPrRef> {
	const ref = await core.self.resolvePr(identifier, context);
	const activeBudget = core.budgetRef.current;
	if (options?.ignoreBudget) {
		core.budgetOverrideConversations.add(ref.conversationId);
	} else {
		core.budgetOverrideConversations.delete(ref.conversationId);
		if (activeBudget) {
			const usage = await getBudgetUsageSnapshot(core, ref.conversationId, context);
			const budgetCheck = checkBudgetExceeded(activeBudget, usage);
			if (budgetCheck.exceeded) {
				throw new BudgetExceededError(budgetCheck);
			}
		}
	}
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);

	// Unpark any stale approval gate so the manual re-review executes immediately instead of queuing behind it.
	await dismissParkedApprovalForConv(
		core,
		ref.conversationId,
		"Human requested a fresh review run for this PR.",
		context,
	);

	// Lazily set up the PR worktree if this PR was tracked as queued/filtered without auto-reviewing.
	let effectiveWorktreePath = ref.worktreePath;
	if (!effectiveWorktreePath) {
		effectiveWorktreePath = await core.adapter.ensureWorktree({
			localRepoPath: ref.localRepoPath,
			ownerRepo: ref.ownerRepo,
			prNumber: ref.number,
			headSha: ref.headSha,
			baseRef: ref.baseRef,
			worktreesDir: core.config.worktreesDir,
		});
		await conv.configure({ cwd: effectiveWorktreePath }, context);
	}

	await core.root.commit(async (tx) => {
		const reg = await tx.doc(ShepherdRegistryDoc);
		const tracked = reg.prs[ref.key];
		if (tracked) {
			if (effectiveWorktreePath) tracked.worktreePath = effectiveWorktreePath;
			tracked.lastSubmittedSha = ref.headSha;
			tracked.hasUnreadComments = false;
			if (tracked.commentCount !== undefined) tracked.lastSeenCommentCount = tracked.commentCount;
		}
		const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
		if (effectiveWorktreePath) prDoc.worktreePath = effectiveWorktreePath;
		prDoc.status = "reviewing";
		prDoc.hasUnreadComments = false;
		return undefined;
	}, context);

	const [state, viewerLogin] = await Promise.all([
		core.harness.snapshot(PrStateDoc, ref.conversationId, context),
		core.self.getViewerLogin(context).catch(() => undefined),
	]);
	const prompt = buildReviewPrompt({
		ownerRepo: ref.ownerRepo,
		number: ref.number,
		title: ref.title,
		author: ref.author,
		baseRef: ref.baseRef,
		headRef: ref.headRef,
		headSha: ref.headSha,
		previousSha: state?.lastReviewedSha,
		postComments: core.self.getPostComments(ref.ownerRepo),
		viewerLogin,
	});

	await conv.submit(
		{
			type: "input",
			content: prompt,
			whenBusy: "followUp",
		},
		context,
	);
	return { ...ref, worktreePath: effectiveWorktreePath, lastSubmittedSha: ref.headSha };
}

export async function steerPr(
	core: ShepherdCore,
	identifier: string,
	message: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{
	readonly ref: TrackedPrRef;
	readonly mode: "woke_approval" | "steer" | "followUp";
}> {
	const ref = await core.self.resolvePr(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);
	if (ref.hasUnreadComments) {
		await core.self.markCommentsSeen(ref.key, context);
	}

	const prState = await core.harness.snapshot(PrStateDoc, ref.conversationId, context);
	const openFindings = (prState?.findings ?? []).filter((f) => f.status === "open");
	const openHint =
		openFindings.length > 0
			? `\n\nIf this message answers, resolves, or dismisses any currently open finding/question (${openFindings.map((f) => `${f.id}: "${f.title}"`).join("; ")}), update its status via \`record_findings\`.`
			: "";
	const effectiveMessage = `${message}${openHint}`;

	// If parked on a review/push approval gate, wake it immediately with the human's steering instruction.
	const woke = await dismissParkedApprovalForConv(
		core,
		ref.conversationId,
		`Human steered this PR with new instructions (discard previous pending draft and act on this immediately):\n${effectiveMessage}`,
		context,
	);
	if (woke) {
		return { ref, mode: "woke_approval" };
	}

	const live = await core.harness.snapshot(LiveDoc, ref.conversationId, context);
	const mode = live?.run ? "steer" : "followUp";
	await conv.submit(
		{
			type: "input",
			content: effectiveMessage,
			whenBusy: "steer",
		},
		context,
	);
	return { ref, mode };
}

/** Abort any in-flight run or parked approval on a tracked PR conversation. */
export async function abortPr(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<TrackedPrRef> {
	const ref = await core.self.resolvePr(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);
	await conv.abort(context);
	return ref;
}

/** Discard local uncommitted edits and untracked files in a PR worktree back to its tracked HEAD SHA. */
export async function resetPrWorktree(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<TrackedPrRef> {
	if (!core.adapter.resetWorktree) {
		throw new Error("Configured GitHub adapter does not support resetting worktrees.");
	}
	const ref = await core.self.resolvePr(identifier, context);
	const state = await core.harness.snapshot(PrStateDoc, ref.conversationId, context);
	const targetSha = state?.headSha || ref.headSha;
	await core.adapter.resetWorktree({
		worktreePath: ref.worktreePath,
		targetSha,
	});
	await core.self.releasePrSandbox(ref.key);
	return ref;
}

/** Rebase a PR branch onto its base branch (or a specified target branch like main/master) and force-push with lease. */
export async function rebasePr(
	core: ShepherdCore,
	identifier: string,
	options?: { readonly targetBranch?: string; readonly askAgentOnConflict?: boolean },
	context: Context = BACKGROUND_CONTEXT,
): Promise<{
	readonly ref: TrackedPrRef;
	readonly targetBase: string;
	readonly result: RebasePrResult;
	readonly handedToAgent?: boolean;
}> {
	if (!core.adapter.rebasePrBranch) {
		throw new Error("Configured GitHub adapter does not support rebasing PR branches.");
	}
	const ref = await core.self.resolvePr(identifier, context);
	const state = await core.harness.snapshot(PrStateDoc, ref.conversationId, context);
	const expectedHeadSha = state?.headSha || ref.headSha;
	const targetBase = options?.targetBranch?.trim() || ref.baseRef;
	const result = await core.adapter.rebasePrBranch({
		worktreePath: ref.worktreePath,
		baseRef: targetBase,
		headRef: ref.headRef,
		expectedHeadSha,
		push: true,
	});

	if (result.status === "rebased") {
		await core.root.commit(async (tx) => {
			const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
			prDoc.headSha = result.headSha;
			prDoc.lastReviewedSha = result.headSha;
			const reg = await tx.doc(ShepherdRegistryDoc);
			const tracked = reg.prs[ref.key];
			if (tracked) {
				tracked.headSha = result.headSha;
				tracked.lastSubmittedSha = result.headSha;
			}
		}, context);
		return { ref, targetBase, result };
	}

	if (result.status === "conflict" && options?.askAgentOnConflict) {
		const filesList = result.conflictFiles?.length ? result.conflictFiles.join(", ") : "(see git rebase output)";
		await core.self.steerPr(
			ref.key,
			`Automatic rebase of ${ref.headRef} onto origin/${targetBase} hit merge conflicts in: ${filesList}.\nPlease inspect the conflicts, rebase onto origin/${targetBase} cleanly in the worktree (resolve conflict markers, run \`git add\` + \`git rebase --continue\`), run tests/checks, and call \`push_pr_changes\` with \`forceWithLease: true\` when ready.`,
			context,
		);
		return { ref, targetBase, result, handedToAgent: true };
	}

	return { ref, targetBase, result };
}

/** Merge (or enable auto-merge on) a PR on GitHub, and clean up tracking/worktree on immediate merge. */
export async function mergePr(
	core: ShepherdCore,
	identifier: string,
	options?: { readonly method?: MergeMethod; readonly auto?: boolean; readonly deleteBranch?: boolean },
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedPrRef; readonly output: string; readonly mergedImmediately: boolean }> {
	if (!core.adapter.mergePr) {
		throw new Error("Configured GitHub adapter does not support merging pull requests.");
	}
	const ref = await core.self.resolvePr(identifier, context);
	const method: MergeMethod = options?.method ?? "squash";
	const auto = Boolean(options?.auto);
	const output = await core.adapter.mergePr({
		localRepoPath: ref.localRepoPath,
		prNumber: ref.number,
		method,
		auto,
		deleteBranch: options?.deleteBranch,
	});

	if (!auto) {
		const conv = await core.harness.conversation(ref.conversationId, context);
		if (conv) {
			await conv.abort(context).catch(() => {});
		}
		await core.root.commit(async (tx) => {
			const reg = await tx.doc(ShepherdRegistryDoc);
			const tracked = reg.prs[ref.key];
			if (tracked && tracked.conversationId === ref.conversationId) {
				delete reg.prs[ref.key];
			}
			const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
			prDoc.status = "closed";
		}, context);
		if (core.adapter.removeWorktree && ref.worktreePath) {
			await core.adapter
				.removeWorktree({ localRepoPath: ref.localRepoPath, worktreePath: ref.worktreePath })
				.catch(() => {});
		}
		await core.self.releasePrSandbox(ref.key);
	}

	return { ref, output, mergedImmediately: !auto };
}

export async function forkPr(
	core: ShepherdCore,
	identifier: string,
	question: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{
	readonly ref: TrackedPrRef;
	readonly forkConversationId: ConversationId;
	readonly answer: string;
}> {
	const ref = await core.self.resolvePr(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);

	const latest = (await conv.entries({}, 1, undefined, context)).items[0];
	if (!latest) throw new Error(`PR ${ref.key} has no transcript entries to fork from yet.`);

	const fork = await conv.fork(
		latest.id,
		{
			ownership: { kind: "ownerless" },
			init: async (tx, forkId) => {
				const doc = await tx.doc(PrStateDoc, forkId);
				doc.forkedFromPrKey = ref.key;
			},
		},
		context,
	);

	const sub = await fork.submit({ type: "input", content: question }, context);
	const settled = await sub.wait(context);
	let answer = "(no answer)";
	if (settled.status === "done" && settled.type === "input") {
		const entry = await fork.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
		const msg = entry?.model?.[0] as AssistantMessage | undefined;
		if (msg) {
			answer = extractAssistantText(msg) || "(empty response)";
		}
	} else if (settled.status === "unanswered") {
		answer = `(unanswered: ${settled.reason})`;
	}
	return { ref, forkConversationId: fork.id, answer };
}

export async function setPrModel(
	core: ShepherdCore,
	identifier: string,
	model: ModelRef,
	context: Context = BACKGROUND_CONTEXT,
): Promise<TrackedPrRef> {
	const ref = await core.self.resolvePr(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);
	await conv.configure({ model }, context);
	return ref;
}

/**
 * Ask the PR's agent to draft an approval-gated `post_github_review` for either a single finding
 * or the PR's open findings — even when global `post_comments` is `false`.
 * Nothing is published until the human explicitly approves the parked review.
 */
export async function draftReviewForPr(
	core: ShepherdCore,
	identifier: string,
	options?: { readonly findingId?: string; readonly instruction?: string },
	context: Context = BACKGROUND_CONTEXT,
): Promise<{
	readonly ref: TrackedPrRef;
	readonly findingId?: string;
	readonly mode: "steer" | "followUp";
}> {
	const ref = await core.self.resolvePr(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);

	const findingId = options?.findingId?.trim() || undefined;
	const instruction = options?.instruction?.trim() || undefined;

	const { targetFinding, openCount } = await conv.commit(async (tx) => {
		const doc = await tx.doc(PrStateDoc, ref.conversationId);
		let found: PrFinding | undefined;
		if (findingId) {
			found = doc.findings.find((f) => f.id === findingId);
			if (!found) throw new Error(`Finding "${findingId}" not found on ${ref.key}`);
		}
		doc.allowOneTimePostReview = true;
		return {
			targetFinding: found ? { ...found } : undefined,
			openCount: doc.findings.filter((f) => f.status === "open").length,
		};
	}, context);

	const promptLines: string[] = [];
	if (targetFinding) {
		const loc = targetFinding.file
			? `${targetFinding.file}${targetFinding.line ? `:${targetFinding.line}` : ""}`
			: "(no file/line)";
		promptLines.push(
			`The human reviewer wants to post a focused GitHub review comment for finding \`${targetFinding.id}\` on ${ref.key}.`,
			"",
			`Finding: [${targetFinding.severity}] ${targetFinding.title}`,
			`Location: ${loc}`,
			`Details: ${targetFinding.details}`,
			...(targetFinding.agentResponse ? [`Latest agent explanation: ${targetFinding.agentResponse}`] : []),
			"",
			"Please draft a concise, constructive GitHub review by calling `post_github_review` (this is approval-gated and will park for human review before posting).",
			targetFinding.file && targetFinding.line
				? `- Include an inline comment in \`comments\` at \`${targetFinding.file}:${targetFinding.line}\` (verify the line is on the RIGHT side of the PR diff first; if not, include the location clearly in \`body\`).`
				: "- Put the comment clearly in `body`.",
			'- Use `event: "COMMENT"` unless the finding is a clear blocking bug warranting `REQUEST_CHANGES`.',
			"- Do NOT repeat other unrelated findings in this single-finding review draft.",
		);
	} else {
		promptLines.push(
			`The human reviewer explicitly requested an on-demand GitHub review draft for ${ref.key} (${openCount} open finding(s) currently recorded).`,
			"",
			"Please call `post_github_review` (approval-gated — it will park for human approval before posting) summarizing the actionable open findings and attaching inline `file:line` comments in `comments` for findings anchored to changed diff lines.",
			"Keep the tone concise, objective, and constructive. Do NOT modify files or push commits unless asked.",
		);
	}
	if (instruction) {
		promptLines.push("", `Additional instruction from human: ${instruction}`);
	}

	const live = await core.harness.snapshot(LiveDoc, ref.conversationId, context);
	const mode = live?.run ? "steer" : "followUp";
	await conv.submit(
		{
			type: "input",
			content: promptLines.join("\n"),
			whenBusy: "steer",
		},
		context,
	);
	return {
		ref,
		...(targetFinding ? { findingId: targetFinding.id } : {}),
		mode,
	};
}

/** Directly approve a pull request on GitHub (when no agent review/push approval is parked) and record it durably. */
export async function approvePr(
	core: ShepherdCore,
	identifier: string,
	body = "",
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedPrRef; readonly output: string }> {
	const ref = await core.self.resolvePr(identifier, context);
	const output = await core.adapter.postReview({
		localRepoPath: ref.localRepoPath,
		prNumber: ref.number,
		event: "APPROVE",
		body,
	});

	const conv = await core.harness.conversation(ref.conversationId, context);
	if (conv) {
		const postedAt = Date.now();
		await conv.commit(async (tx) => {
			const doc = await tx.doc(PrStateDoc, ref.conversationId);
			const sha = doc.headSha || ref.headSha;
			doc.postedReviews.push({
				sha,
				event: "APPROVE",
				body,
				postedAt,
			});
			if (!doc.lastReviewedSha) {
				doc.lastReviewedSha = sha;
			}
			if (doc.status === "queued") {
				doc.status = "reviewed";
			}
		}, context);
	}

	return { ref, output };
}

/** Close a pull request on GitHub, abort any in-flight work/parked approvals, and remove it from active tracking. */
export async function closePr(
	core: ShepherdCore,
	identifier: string,
	options?: { readonly comment?: string; readonly deleteBranch?: boolean },
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedPrRef; readonly output: string }> {
	if (!core.adapter.closePr) {
		throw new Error("Configured GitHub adapter does not support closing pull requests.");
	}
	const ref = await core.self.resolvePr(identifier, context);
	const output = await core.adapter.closePr({
		localRepoPath: ref.localRepoPath,
		prNumber: ref.number,
		...(options?.comment ? { comment: options.comment } : {}),
		...(options?.deleteBranch ? { deleteBranch: options.deleteBranch } : {}),
	});

	const conv = await core.harness.conversation(ref.conversationId, context);
	if (conv) {
		await conv.abort(context).catch(() => {});
	}

	await core.root.commit(async (tx) => {
		const reg = await tx.doc(ShepherdRegistryDoc);
		const tracked = reg.prs[ref.key];
		if (tracked && tracked.conversationId === ref.conversationId) {
			delete reg.prs[ref.key];
		}
		const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
		prDoc.status = "closed";
	}, context);

	if (core.adapter.removeWorktree && ref.worktreePath) {
		await core.adapter
			.removeWorktree({ localRepoPath: ref.localRepoPath, worktreePath: ref.worktreePath })
			.catch(() => {});
	}
	await core.self.releasePrSandbox(ref.key);

	return { ref, output };
}

export async function watchPr(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{
	readonly ref: TrackedPrRef;
	readonly watch: ConversationWatch;
}> {
	const ref = await core.self.resolvePr(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);
	const watch = await conv.watch(context);
	return { ref, watch };
}

export async function exportPrMarkdown(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedPrRef; readonly markdown: string }> {
	const details = await core.self.getPrDetails(identifier, context);
	const markdown = formatPrReviewMarkdown({
		ref: details.ref,
		state: details.state,
		pendingApproval: details.pendingApproval,
		ciStatus: details.ciStatus,
	});
	return { ref: details.ref, markdown };
}

export async function updateFindingStatus(
	core: ShepherdCore,
	identifier: string,
	findingId: string,
	status: FindingStatus,
	context: Context = BACKGROUND_CONTEXT,
): Promise<PrState> {
	const ref = await core.self.resolvePr(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);

	await conv.commit(async (tx) => {
		const doc = await tx.doc(PrStateDoc, ref.conversationId);
		const target = doc.findings.find((f) => f.id === findingId);
		if (!target) throw new Error(`Finding "${findingId}" not found on ${ref.key}`);
		target.status = status;
	}, context);

	const updated = await core.harness.snapshot(PrStateDoc, ref.conversationId, context);
	if (!updated) throw new Error(`PR state not found for ${ref.key}`);
	return updated;
}

export async function answerFinding(
	core: ShepherdCore,
	identifier: string,
	findingId: string,
	answer: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{
	readonly ref: TrackedPrRef;
	readonly findingId: string;
	readonly delivery: "woke_approval" | "steer" | "followUp";
}> {
	const ref = await core.self.resolvePr(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);

	const { findingInfo, otherOpen } = await conv.commit(async (tx) => {
		const doc = await tx.doc(PrStateDoc, ref.conversationId);
		const target = doc.findings.find((f) => f.id === findingId);
		if (!target) throw new Error(`Finding "${findingId}" not found on ${ref.key}`);
		target.userResponse = answer;
		delete target.agentResponse;
		const others = doc.findings
			.filter((f) => f.id !== target.id && f.status === "open")
			.map((f) => ({ id: f.id, severity: f.severity, title: f.title, file: f.file, line: f.line }));
		return {
			findingInfo: {
				id: target.id,
				severity: target.severity,
				title: target.title,
				file: target.file,
				line: target.line,
			},
			otherOpen: others,
		};
	}, context);

	const loc = findingInfo.file ? ` (${findingInfo.file}${findingInfo.line ? `:${findingInfo.line}` : ""})` : "";
	const otherOpenBlock =
		otherOpen.length > 0
			? [
					"",
					"Other currently open findings/questions on this PR:",
					...otherOpen.map((f) => {
						const fLoc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
						return `- ${f.id} [${f.severity}] "${f.title}"${fLoc}`;
					}),
				]
			: [];
	const prompt = [
		`Human response submitted under finding ${findingInfo.id} [${findingInfo.severity}] "${findingInfo.title}"${loc}:`,
		answer,
		...otherOpenBlock,
		"",
		"Start working on this response immediately:",
		"- Evaluate the human's response against ALL open findings/questions above — not only " +
			`${findingInfo.id}. If this response actually addresses a different open finding (or resolves/dismisses multiple findings at once), mark EVERY addressed finding as \`resolved\` or \`dismissed\` in \`record_findings\` (moving \`userResponse\` to the right finding and clearing it with \`userResponse: ""\` on ${findingInfo.id} if ${findingInfo.id} itself was not addressed), and leave unaddressed findings \`open\`.`,
		"- If the human is asking a clarifying question (e.g. 'what does X mean?'), put your direct, self-contained answer in `agentResponse` on that finding via `record_findings` (not just 'explanation provided') so it is displayed right under their question in the Findings pane, in addition to answering in your reply.",
		"- If the human is asking to fix, implement, or verify something in the code, make the edits directly in the PR worktree using `edit`, `write`, and `bash`, run relevant builds/tests/linters to verify, update all affected findings via `record_findings` (including a concise `agentResponse`), and call `push_pr_changes` (adding a new commit on top of HEAD — never amend existing commits; pauses for human approval before pushing to the PR branch).",
		core.self.getPostComments(ref.ownerRepo)
			? "- If the human is only answering a review question or clarifying scope without requesting code changes, update the addressed finding(s) via `record_findings` (including `agentResponse`) and revise your review draft via `post_github_review` if needed."
			: "- If the human is only answering a review question or clarifying scope without requesting code changes, update the addressed finding(s) via `record_findings` (including `agentResponse`). GitHub PR commenting is disabled (`postComments: false`) — do NOT call `post_github_review`.",
	].join("\n");

	// If post_github_review or push_pr_changes is currently parked on an approval gate for this PR,
	// unpark it immediately with the human's answer so the agent starts working right away.
	const approvals = await core.self.listPendingApprovals(context);
	const parked = approvals.find((a) => a.conversationId === ref.conversationId);
	if (parked) {
		const signalToken = parked.kind === "push" ? PushChangesApproval : PostReviewApproval;
		const sigResult = await core.harness.signal(
			parked.taskId,
			signalToken,
			parked.signalKey,
			{ allow: false, note: prompt },
			context,
		);
		if (sigResult === "delivered") {
			return { ref, findingId: findingInfo.id, delivery: "woke_approval" };
		}
	}

	const live = await core.harness.snapshot(LiveDoc, ref.conversationId, context);
	const delivery = live?.run ? "steer" : "followUp";
	await conv.submit(
		{
			type: "input",
			content: prompt,
			whenBusy: "steer",
		},
		context,
	);
	return { ref, findingId: findingInfo.id, delivery };
}
