import os from "node:os";
import {
	defineExtension,
	hook,
	section,
	ToolTask,
	type JsonObject,
} from "@earendil-works/pi-durable";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import {
	approvalSignalKey,
	CreatePrApproval,
	PostReviewApproval,
	PrStateDoc,
	PushChangesApproval,
	RepoRunDoc,
} from "../state.ts";
import { checkBudgetExceeded } from "./budget.ts";
import { checkBlockedBashCommand } from "./guards.ts";
import { consumeSandboxWarning, decideSandbox, planAgentShell } from "./sandbox.ts";
import { blockedAgentFilePath } from "./workspace-path.ts";
import { createPollerTask } from "./poller.ts";
import { buildPrContextSection, buildReviewRubric } from "./prompts.ts";
import { buildRepoAgentRubric, buildRepoContextSection, buildRepoSkillsSection } from "./repo-prompts.ts";
import { createRepoAgentTools } from "./repo-tools.ts";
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
export {
	buildRepoAgentRubric,
	buildRepoContextSection,
	buildRepoRunInitialPrompt,
	buildRepoSkillsSection,
} from "./repo-prompts.ts";
export type { PollerCheckpoint, PollerInput, PrShepherdExtensionOptions } from "./types.ts";

const PR_ONLY_TOOLS = new Set([
	"get_pr_diff",
	"get_pr_checks",
	"record_findings",
	"post_github_review",
	"push_pr_changes",
	"rebase_pr",
]);

const REPO_ONLY_TOOLS = new Set(["record_repo_report", "create_github_pr"]);

export function createPrShepherdExtension(options: PrShepherdExtensionOptions) {
	const pollerTask = createPollerTask(options);
	const prTools = createPrShepherdTools(options);
	const repoTools = createRepoAgentTools(options);
	const sandboxMode = options.sandbox ?? "auto";

	const extension = defineExtension({
		name: "pr-shepherd",
		sections: [
			section("review_rubric", async (input, context) => {
				const repoRun = await input.read.snapshot(RepoRunDoc, input.conversationId, context);
				if (repoRun?.id) return undefined;
				const state = await input.read.snapshot(PrStateDoc, input.conversationId, context);
				const allowPost =
					(options.postComments ? options.postComments(state?.ownerRepo) : false) ||
					Boolean(state?.allowOneTimePostReview);
				return buildReviewRubric(allowPost);
			}),
			section("repo_agent_rubric", async (input, context) => {
				const repoRun = await input.read.snapshot(RepoRunDoc, input.conversationId, context);
				if (!repoRun?.id) return undefined;
				return buildRepoAgentRubric();
			}),
			section("custom_review_instructions", async (input, context) => {
				const repoRun = await input.read.snapshot(RepoRunDoc, input.conversationId, context);
				if (repoRun?.id) return undefined;
				const state = await input.read.snapshot(PrStateDoc, input.conversationId, context);
				return options.reviewPrompt?.(state?.ownerRepo) || undefined;
			}),
			section("style_guidelines", () => options.appendSystem || undefined),
			section("pr_context", async (input, context) => {
				const state = await input.read.snapshot(PrStateDoc, input.conversationId, context);
				if (!state?.key) return undefined;
				return await buildPrContextSection(state);
			}),
			section("repo_context", async (input, context) => {
				const repoRun = await input.read.snapshot(RepoRunDoc, input.conversationId, context);
				if (!repoRun?.id) return undefined;
				return await buildRepoContextSection(repoRun);
			}),
			section("repo_skills", async (input, context) => {
				const repoRun = await input.read.snapshot(RepoRunDoc, input.conversationId, context);
				if (!repoRun?.id) return undefined;
				return buildRepoSkillsSection(repoRun.loadedSkills);
			}),
		],
		tools: [
			createReadTool(),
			createEditTool(),
			createWriteTool(),
			createBashTool({
				prepare(execution) {
					const plan = planAgentShell({
						command: execution.command,
						cwd: execution.cwd,
						mode: sandboxMode,
					});
					const warning = consumeSandboxWarning(plan.warning);
					if (warning) options.onEvent?.(warning);
					if (plan.refusal) throw new Error(plan.refusal);
					execution.inheritEnv = false;
					execution.env = plan.env;
					execution.command = plan.command;
				},
			}),
			...prTools,
			...repoTools,
		],
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					const activeBudget = typeof options.budget === "function" ? options.budget() : options.budget;
					const isReportTool = call.name === "record_findings" || call.name === "record_repo_report";
					if (
						!isReportTool &&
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
								block: `${budgetCheck.reason}. Stop running further tools, save any findings/report you already have via \`record_findings\` or \`record_repo_report\`, and wrap up concisely.`,
							};
						}
					}

					if (PR_ONLY_TOOLS.has(call.name)) {
						const repoRun = await api.snapshot(RepoRunDoc, api.conversationId, context);
						if (repoRun?.id) {
							return {
								block: `Tool \`${call.name}\` is for PR review conversations only. In a repository run, use \`record_repo_report\` and \`create_github_pr\` instead.`,
							};
						}
					}

					if (REPO_ONLY_TOOLS.has(call.name)) {
						const repoRun = await api.snapshot(RepoRunDoc, api.conversationId, context);
						if (!repoRun?.id) {
							return {
								block: `Tool \`${call.name}\` is for repository-level runs only. In a PR review conversation, use \`record_findings\`, \`post_github_review\`, or \`push_pr_changes\` instead.`,
							};
						}
					}

					if (call.name === "read" || call.name === "edit" || call.name === "write") {
						if (sandboxMode !== "off") {
							const requested =
								typeof (call.arguments as { path?: unknown }).path === "string"
									? (call.arguments as { path: string }).path
									: "";
							const repoRun = await api.snapshot(RepoRunDoc, api.conversationId, context);
							const pr = repoRun?.id ? undefined : await api.snapshot(PrStateDoc, api.conversationId, context);
							const worktree = repoRun?.worktreePath || pr?.worktreePath;
							const blocked = blockedAgentFilePath({
								requested,
								base: worktree || process.cwd(),
								...(worktree ? { worktree } : {}),
								realHome: os.homedir(),
							});
							if (blocked) return { block: blocked };
						}
					}

					if (call.name === "bash") {
						const cmd =
							typeof (call.arguments as { command?: unknown }).command === "string"
								? (call.arguments as { command: string }).command
								: "";
						const blockReason = checkBlockedBashCommand(cmd);
						if (blockReason) return { block: blockReason };
						const decision = decideSandbox(sandboxMode);
						if (decision.refusal) return { block: decision.refusal };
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

					if (call.name === "create_github_pr") {
						const repoRun = await api.snapshot(RepoRunDoc, api.conversationId, context);
						if (!repoRun?.id || !repoRun.worktreePath) {
							return { block: "Cannot create PR: this conversation is not bound to a repository run." };
						}
						const key = approvalSignalKey(call.arguments as JsonObject);
						const signalState = await api.readSignal(CreatePrApproval, key, context);
						const until = await api.memo(`create-pr.approval.until.${key}`, api.now() + options.approvalTtlMs, context);

						if (signalState === undefined) {
							const branchArg =
								typeof (call.arguments as { branchName?: unknown }).branchName === "string"
									? (call.arguments as { branchName: string }).branchName
									: "new-branch";
							options.onEvent?.(
								`Approval required to create PR on ${repoRun.ownerRepo} (${branchArg}) from run ${repoRun.id} — press 'a' to approve`,
							);
							return { sleep: { signals: [CreatePrApproval.key(key)], until } };
						}
						if (signalState.kind === "expired") {
							return {
								block: "PR creation approval request expired without a decision. Ask the user if they still want to open the PR.",
							};
						}
						if (!signalState.value.allow) {
							const reason = signalState.value.note?.trim();
							return {
								block: reason
									? `Human reviewer rejected creating this PR: ${reason}`
									: "Human reviewer rejected creating this PR on GitHub. Keep the changes local unless asked.",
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
