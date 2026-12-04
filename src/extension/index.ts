import {
	defineExtension,
	hook,
	section,
	ToolTask,
	type JsonObject,
} from "@earendil-works/pi-durable";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { approvalSignalKey, PostReviewApproval, PrStateDoc, PushChangesApproval } from "../state.ts";
import { checkBudgetExceeded } from "./budget.ts";
import { checkBlockedBashCommand } from "./guards.ts";
import { createPollerTask } from "./poller.ts";
import { buildPrContextSection, buildReviewRubric } from "./prompts.ts";
import { createPrShepherdTools } from "./tools.ts";
import type { PrShepherdExtensionOptions } from "./types.ts";

export {
	BudgetExceededError,
	checkBudgetExceeded,
	formatBudgetInline,
	isBudgetExceededError,
	parseBudgetInput,
	utcDayKey,
	type BudgetCheckResult,
	type BudgetUsageSnapshot,
} from "./budget.ts";
export { isPrApprovedOnGitHub, shouldAutoReviewPr } from "./filters.ts";
export { checkBlockedBashCommand, isDirectGitPushCommand } from "./guards.ts";
export { buildPrContextSection, buildReviewPrompt, buildReviewRubric } from "./prompts.ts";
export type { PollerCheckpoint, PollerInput, PrShepherdExtensionOptions } from "./types.ts";

export function createPrShepherdExtension(options: PrShepherdExtensionOptions) {
	const pollerTask = createPollerTask(options);
	const customTools = createPrShepherdTools(options);

	const extension = defineExtension({
		name: "pr-shepherd",
		sections: [
			section("review_rubric", async (input, context) => {
				const state = await input.read.snapshot(PrStateDoc, input.conversationId, context);
				const allowPost =
					(options.postComments ? options.postComments(state?.ownerRepo) : false) ||
					Boolean(state?.allowOneTimePostReview);
				return buildReviewRubric(allowPost);
			}),
			section("custom_review_instructions", async (input, context) => {
				const state = await input.read.snapshot(PrStateDoc, input.conversationId, context);
				return options.reviewPrompt?.(state?.ownerRepo) || undefined;
			}),
			section("style_guidelines", () => options.appendSystem || undefined),
			section("pr_context", async (input, context) => {
				const state = await input.read.snapshot(PrStateDoc, input.conversationId, context);
				if (!state?.key) return undefined;
				return await buildPrContextSection(state);
			}),
		],
		tools: [createReadTool(), createEditTool(), createWriteTool(), createBashTool(), ...customTools],
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					const activeBudget = typeof options.budget === "function" ? options.budget() : options.budget;
					if (
						call.name !== "record_findings" &&
						activeBudget &&
						options.getBudgetUsage &&
						!options.isBudgetOverridden?.(api.conversationId)
					) {
						const budgetCheck = checkBudgetExceeded(
							activeBudget,
							await options.getBudgetUsage(api.conversationId, context),
						);
						if (budgetCheck.exceeded) {
							options.onEvent?.(`Budget guardrail blocked ${call.name}: ${budgetCheck.reason}`);
							return {
								block: `${budgetCheck.reason}. Stop running further tools, save any findings you already have via \`record_findings\`, and wrap up concisely.`,
							};
						}
					}

					if (call.name === "bash") {
						const cmd =
							typeof (call.arguments as { command?: unknown }).command === "string"
								? (call.arguments as { command: string }).command
								: "";
						const blockReason = checkBlockedBashCommand(cmd);
						if (blockReason) return { block: blockReason };
						return undefined;
					}

					if (call.name === "post_github_review") {
						const pr = await api.snapshot(PrStateDoc, api.conversationId, context);
						if (options.postComments && !options.postComments(pr?.ownerRepo) && !pr?.allowOneTimePostReview) {
							return {
								block:
									"Posting GitHub PR review comments is disabled (postComments: false). Keep your findings local in record_findings and do not call post_github_review.",
							};
						}
						const key = approvalSignalKey(call.arguments as JsonObject);
						const signalState = await api.readSignal(PostReviewApproval, key, context);
						const until = await api.memo(`approval.until.${key}`, api.now() + options.approvalTtlMs, context);

						if (signalState === undefined) {
							options.onEvent?.(
								`Approval required to post review on ${pr?.key || api.conversationId} (run 'approvals' or 'approve ${pr?.number ?? ""}')`,
							);
							return { sleep: { signals: [PostReviewApproval.key(key)], until } };
						}
						if (signalState.kind === "expired") {
							return { block: "Approval request expired without a decision. Ask the user if they still want to post." };
						}
						if (!signalState.value.allow) {
							const reason = signalState.value.note?.trim();
							return {
								block: reason
									? `Human reviewer rejected posting this review: ${reason}`
									: "Human reviewer rejected posting this review to GitHub. Do not repost unless asked.",
							};
						}
						return undefined;
					}

					if (call.name === "push_pr_changes") {
						const pr = await api.snapshot(PrStateDoc, api.conversationId, context);
						if (!pr?.key || !pr.headRef) {
							return { block: "Cannot push changes: this conversation is not bound to a tracked PR." };
						}
						if (pr.forkedFromPrKey) {
							return { block: "Cannot push changes from a forked side-investigation conversation." };
						}

						const key = approvalSignalKey(call.arguments as JsonObject);
						const signalState = await api.readSignal(PushChangesApproval, key, context);
						const until = await api.memo(`push.approval.until.${key}`, api.now() + options.approvalTtlMs, context);

						if (signalState === undefined) {
							options.onEvent?.(
								`Approval required to push changes to ${pr.key} (${pr.headRef}) — run 'approvals' or press 'a' to approve`,
							);
							return { sleep: { signals: [PushChangesApproval.key(key)], until } };
						}
						if (signalState.kind === "expired") {
							return { block: "Push approval request expired without a decision. Ask the user if they still want to push." };
						}
						if (!signalState.value.allow) {
							const reason = signalState.value.note?.trim();
							return {
								block: reason
									? `Human reviewer rejected pushing these changes: ${reason}`
									: "Human reviewer rejected pushing these changes to the PR branch. Keep them local unless asked.",
							};
						}
						return undefined;
					}

					return undefined;
				},
			}),
		],
		tasks: [pollerTask],
	});

	return { extension, pollerTask };
}
