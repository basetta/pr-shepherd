import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { AssistantEntry, type ConversationId, type Harness, type ToolTaskInput } from "@earendil-works/pi-durable";
import {
	type ApprovalKind,
	CreatePrApproval,
	type InlineReviewComment,
	PostReviewApproval,
	PrStateDoc,
	PushChangesApproval,
	RepoRunDoc,
	type ReviewEvent,
} from "../state.ts";
import type { ShepherdCore } from "./core.ts";
import type { PendingApproval } from "./types.ts";

export async function dismissParkedApprovalForConv(
	core: ShepherdCore,
	conversationId: ConversationId,
	note: string,
	context: Context,
): Promise<boolean> {
	const approvals = await core.self.listPendingApprovals(context);
	const parked = approvals.find((a) => a.conversationId === conversationId);
	if (!parked) return false;
	const signalToken =
		parked.kind === "push" ? PushChangesApproval : parked.kind === "create_pr" ? CreatePrApproval : PostReviewApproval;
	const sigResult = await core.harness.signal(
		parked.taskId,
		signalToken,
		parked.signalKey,
		{ allow: false, note },
		context,
	);
	return sigResult === "delivered";
}

export async function listPendingApprovals(
	core: ShepherdCore,
	context: Context = BACKGROUND_CONTEXT,
): Promise<PendingApproval[]> {
	const inspection = await core.harness.inspect(context);
	return await extractPendingApprovals(core, inspection, context);
}

export async function extractPendingApprovals(
	core: ShepherdCore,
	inspection: Awaited<ReturnType<Harness["inspect"]>>,
	context: Context = BACKGROUND_CONTEXT,
): Promise<PendingApproval[]> {
	const approvals: PendingApproval[] = [];

	for (const item of inspection.tasks) {
		const record = item.record;
		if (record.kind !== "pi.tool" || record.state.status !== "sleeping") continue;

		const matchingSignal = record.state.signals?.find(
			(s) =>
				s.signal === PostReviewApproval.name ||
				s.signal === PushChangesApproval.name ||
				s.signal === CreatePrApproval.name,
		);
		if (!matchingSignal) continue;

		const kind: ApprovalKind =
			matchingSignal.signal === PushChangesApproval.name
				? "push"
				: matchingSignal.signal === CreatePrApproval.name
					? "create_pr"
					: "review";

		const input = record.input as ToolTaskInput | undefined;
		if (input?.kind !== "model") continue;

		const conv = await core.harness.conversation(record.conversationId, context);
		if (!conv) continue;

		const [assistantEntry, prState, repoRunState] = await Promise.all([
			conv.commit((tx) => tx.entry(AssistantEntry, input.assistant), context),
			core.harness.snapshot(PrStateDoc, record.conversationId, context),
			core.harness.snapshot(RepoRunDoc, record.conversationId, context),
		]);
		if (kind !== "create_pr" && prState?.status === "closed") continue;
		if (kind === "create_pr" && repoRunState?.status === "aborted") continue;
		const msg = assistantEntry?.model?.[0] as AssistantMessage | undefined;
		const call = msg?.content.find(
			(block): block is ToolCall => block.type === "toolCall" && block.id === input.callId,
		);

		if (kind === "create_pr") {
			const callArgs = (call?.arguments ?? {}) as {
				title?: string;
				body?: string;
				branchName?: string;
				commitMessage?: string;
				baseBranch?: string;
				draft?: boolean;
			};
			const title = callArgs.title ?? "(untitled PR)";
			const branchName = callArgs.branchName ?? "(no branch)";
			const baseBranch = callArgs.baseBranch ?? repoRunState?.baseBranch ?? "main";
			const commitMessage = callArgs.commitMessage ?? title;
			const prDraft = Boolean(callArgs.draft);
			const ownerRepo = repoRunState?.ownerRepo || "";
			const runId = repoRunState?.id || String(record.conversationId);
			const patchNote = core.sandbox?.snapshotDescription(matchingSignal.key);
			const summaryLines = [
				`Repository: ${ownerRepo || "(unknown)"}`,
				`Branch: ${branchName} -> ${baseBranch}${prDraft ? " (draft)" : ""}`,
				`Title: ${title}`,
				`Commit message: ${commitMessage}`,
				"",
				callArgs.body ?? "(no PR description provided)",
				...(patchNote ? ["", patchNote] : []),
			];
			approvals.push({
				kind,
				taskId: record.id,
				conversationId: record.conversationId,
				prKey: ownerRepo ? `${ownerRepo}#${runId}` : runId,
				runId,
				...(ownerRepo ? { ownerRepo } : {}),
				prNumber: 0,
				prTitle: title,
				signalKey: matchingSignal.key,
				event: "CREATE_PR",
				body: summaryLines.join("\n"),
				commitMessage,
				branchName,
				baseBranch,
				prDraft,
				until: record.state.until,
			});
		} else if (kind === "push") {
			const callArgs = (call?.arguments ?? {}) as {
				commitMessage?: string;
				summary?: string;
				forceWithLease?: boolean;
			};
			const commitMessage = callArgs.commitMessage ?? "(no commit message)";
			const summary = callArgs.summary ?? "(no summary provided)";
			const forceWithLease = Boolean(callArgs.forceWithLease);
			const headRef = prState?.headRef;
			const isBotBranch = Boolean(headRef && /^(renovate|dependabot)\//i.test(headRef));
			const warnings: string[] = [];
			if (forceWithLease) {
				warnings.push("⚠ FORCE PUSH (--force-with-lease): PR branch history was rebased or rewritten.");
			}
			if (isBotBranch) {
				warnings.push(
					"⚠ WARNING: Target branch is managed by a dependency bot — the bot may force-push over these commits if the base branch updates before merge.",
				);
			}
			if (warnings.length > 0) {
				warnings.push("");
			}
			const patchNote = core.sandbox?.snapshotDescription(matchingSignal.key);
			const body = [
				...warnings,
				`Target branch: origin/${headRef ?? "(unknown)"}${forceWithLease ? " (force-with-lease)" : ""}`,
				`Commit message: ${commitMessage}`,
				"",
				summary,
				...(patchNote ? ["", patchNote] : []),
			].join("\n");

			approvals.push({
				kind,
				taskId: record.id,
				conversationId: record.conversationId,
				prKey: prState?.key || String(record.conversationId),
				prNumber: prState?.number ?? 0,
				prTitle: prState?.title ?? "",
				signalKey: matchingSignal.key,
				event: "PUSH",
				body,
				commitMessage,
				...(headRef ? { headRef } : {}),
				...(isBotBranch ? { isBotBranch } : {}),
				...(forceWithLease ? { forceWithLease } : {}),
				until: record.state.until,
			});
		} else {
			const callArgs = (call?.arguments ?? {}) as {
				event?: ReviewEvent;
				body?: string;
				comments?: InlineReviewComment[];
			};
			const inlineComments = Array.isArray(callArgs.comments) ? callArgs.comments : undefined;
			approvals.push({
				kind,
				taskId: record.id,
				conversationId: record.conversationId,
				prKey: prState?.key || String(record.conversationId),
				prNumber: prState?.number ?? 0,
				prTitle: prState?.title ?? "",
				signalKey: matchingSignal.key,
				event: callArgs.event ?? "COMMENT",
				body: callArgs.body ?? "(unable to read drafted body)",
				...(inlineComments && inlineComments.length > 0 ? { inlineComments } : {}),
				until: record.state.until,
			});
		}
	}

	return approvals;
}

export async function decideApproval(
	core: ShepherdCore,
	identifier: string,
	decision: {
		readonly allow: boolean;
		readonly note?: string;
		readonly overrideEvent?: ReviewEvent;
		readonly overrideBody?: string;
		readonly overrideCommitMessage?: string;
		readonly overrideTitle?: string;
		readonly overrideBranchName?: string;
		readonly overrideDraft?: boolean;
	},
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly approval: PendingApproval; readonly result: string }> {
	const approvals = await core.self.listPendingApprovals(context);
	const trimmed = identifier.trim().replace(/^#/, "");
	const num = Number.parseInt(trimmed, 10);

	const match =
		approvals.find((a) => String(a.taskId) === trimmed) ??
		approvals.find((a) => a.runId === trimmed) ??
		approvals.find((a) => a.prKey === trimmed) ??
		(Number.isFinite(num) && num > 0 ? approvals.find((a) => a.prNumber === num) : undefined);

	if (!match) {
		throw new Error(`No pending approval found for "${identifier}".`);
	}

	if (match.kind === "create_pr") {
		const payload: {
			allow: boolean;
			note?: string;
			overrideTitle?: string;
			overrideBody?: string;
			overrideBranch?: string;
			overrideCommitMessage?: string;
			overrideDraft?: boolean;
		} = {
			allow: decision.allow,
			...(decision.note !== undefined ? { note: decision.note } : {}),
			...(decision.overrideTitle !== undefined ? { overrideTitle: decision.overrideTitle } : {}),
			...(decision.overrideBody !== undefined ? { overrideBody: decision.overrideBody } : {}),
			...(decision.overrideBranchName !== undefined ? { overrideBranch: decision.overrideBranchName } : {}),
			...(decision.overrideCommitMessage !== undefined
				? { overrideCommitMessage: decision.overrideCommitMessage }
				: {}),
			...(decision.overrideDraft !== undefined ? { overrideDraft: decision.overrideDraft } : {}),
		};
		const result = await core.harness.signal(match.taskId, CreatePrApproval, match.signalKey, payload, context);
		return { approval: match, result };
	}

	if (match.kind === "push") {
		const payload: { allow: boolean; note?: string; overrideCommitMessage?: string } = {
			allow: decision.allow,
			...(decision.note !== undefined ? { note: decision.note } : {}),
			...(decision.overrideCommitMessage !== undefined
				? { overrideCommitMessage: decision.overrideCommitMessage }
				: {}),
		};
		const result = await core.harness.signal(match.taskId, PushChangesApproval, match.signalKey, payload, context);
		return { approval: match, result };
	}

	const payload: { allow: boolean; note?: string; overrideEvent?: string; overrideBody?: string } = {
		allow: decision.allow,
		...(decision.note !== undefined ? { note: decision.note } : {}),
		...(decision.overrideEvent !== undefined ? { overrideEvent: decision.overrideEvent } : {}),
		...(decision.overrideBody !== undefined ? { overrideBody: decision.overrideBody } : {}),
	};
	if (!decision.allow) {
		const conv = await core.harness.conversation(match.conversationId, context);
		if (conv) {
			await conv
				.commit(async (tx) => {
					const doc = await tx.doc(PrStateDoc, match.conversationId);
					delete doc.allowOneTimePostReview;
				}, context)
				.catch(() => {});
		}
	}
	const result = await core.harness.signal(match.taskId, PostReviewApproval, match.signalKey, payload, context);
	return { approval: match, result };
}
