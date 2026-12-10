import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
	ConversationId,
	ConversationWatch,
	Harness,
	ModelRef,
	TaskId,
	UsageState,
} from "@earendil-works/pi-durable";
import type {
	BudgetConfig,
	PrFilterConfig,
	RepoOverrideConfig,
	ShepherdConfig,
	ShepherdConfigSources,
} from "./config.ts";
import type { BudgetCheckResult } from "./extension.ts";
import {
	type GitHubAdapter,
	openExternalUrl,
	type PrDiffResult,
	type RebasePrResult,
	type RerunCiResult,
	type WorktreeChangesResult,
	type WorktreeGcResult,
} from "./git.ts";
import * as approvals from "./shepherd/approvals.ts";
import type { ShepherdCore } from "./shepherd/core.ts";
import * as lifecycle from "./shepherd/lifecycle.ts";
import { openShepherd, type ShepherdCoreInit } from "./shepherd/open.ts";
import * as prGithub from "./shepherd/pr-github.ts";
import * as prOps from "./shepherd/pr-ops.ts";
import * as repoRunOps from "./shepherd/repo-run-ops.ts";
import * as settings from "./shepherd/settings.ts";
import * as snapshots from "./shepherd/snapshots.ts";
import type {
	AgentActivity,
	AgentsOverview,
	ApprovalDecisionInput,
	OpenShepherdOptions,
	PendingApproval,
	PrDetailsResult,
	PrSummaryRow,
	RepoRunDetails,
	RepoRunSummaryRow,
	SandboxStatus,
	StartRepoRunOptions,
	TuiSnapshot,
} from "./shepherd/types.ts";
import type { DiscoveredSkill } from "./skills.ts";
import {
	type FindingStatus,
	type MergeMethod,
	makePrKey,
	type PrCiStatus,
	type PrCommentsSnapshot,
	type PrState,
	type RepoRunState,
	type TrackedPrRef,
	type TrackedRepoRunRef,
	type WatchedRepo,
} from "./state.ts";

export {
	extractLiveDetail,
	extractLiveSteps,
	formatLiveActivity,
	isApprovalParkedTask,
	resolvePrUrl,
	summarizeTaskActivity,
	summarizeUsageState,
} from "./shepherd/activity.ts";
export { deriveEffectiveRepoRunStatus } from "./shepherd/run-state.ts";
export {
	compactUserPrompt,
	extractAssistantText,
	extractFindingAgentReplies,
	formatToolCallSummary,
} from "./shepherd/transcript.ts";
export type {
	AgentActivity,
	AgentRunRow,
	AgentsOverview,
	LiveTaskLike,
	ModelUsageSummary,
	OpenShepherdOptions,
	PendingApproval,
	PrSummaryRow,
	RepoRunDetails,
	RepoRunSummaryRow,
	RepoUsageSummary,
	SandboxStatus,
	TranscriptMessage,
	TuiSnapshot,
	UsageSummary,
	WorkingAgentInfo,
} from "./shepherd/types.ts";

export class PrShepherd {
	readonly harness: Harness;
	readonly config: ShepherdConfig;
	readonly adapter: GitHubAdapter;
	readonly #core: ShepherdCore;

	private constructor(init: ShepherdCoreInit) {
		this.harness = init.harness;
		this.config = init.config;
		this.adapter = init.adapter;
		this.#core = {
			self: this,
			...init,
		};
	}

	static async open(options: OpenShepherdOptions, context: Context = BACKGROUND_CONTEXT): Promise<PrShepherd> {
		return openShepherd(options, context, (init) => {
			const shepherd = new PrShepherd(init);
			return { shepherd, core: shepherd.#core };
		});
	}

	sandboxNotice(): string | undefined {
		return lifecycle.sandboxNotice(this.#core);
	}

	getSandboxStatus(): SandboxStatus {
		return lifecycle.getSandboxStatus(this.#core);
	}

	async start(context: Context = BACKGROUND_CONTEXT): Promise<void> {
		return lifecycle.start(this.#core, context);
	}

	async releasePrSandbox(prKey: string): Promise<void> {
		return lifecycle.releasePrSandbox(this.#core, prKey);
	}

	async releaseRunSandbox(runId: string): Promise<void> {
		return lifecycle.releaseRunSandbox(this.#core, runId);
	}

	async pruneOrphanWorktrees(context: Context = BACKGROUND_CONTEXT): Promise<WorktreeGcResult> {
		return lifecycle.pruneOrphanWorktrees(this.#core, context);
	}

	getDefaultModel(ownerRepo?: string): ModelRef {
		return settings.getDefaultModel(this.#core, ownerRepo);
	}

	getThinkingLevel(ownerRepo?: string): ModelThinkingLevel | undefined {
		return settings.getThinkingLevel(this.#core, ownerRepo);
	}

	getFiltersForRepo(ownerRepo: string): PrFilterConfig | undefined {
		return settings.getFiltersForRepo(this.#core, ownerRepo);
	}

	getRepoOverrides(): Readonly<Record<string, RepoOverrideConfig>> {
		return settings.getRepoOverrides(this.#core);
	}

	async setThinkingLevel(
		level: ModelThinkingLevel | undefined,
		context: Context = BACKGROUND_CONTEXT,
		options?: { readonly applyToExistingPrs?: boolean },
	): Promise<ModelThinkingLevel | undefined> {
		return settings.setThinkingLevel(this.#core, level, context, options);
	}

	getConfigSources(): ShepherdConfigSources {
		return settings.getConfigSources(this.#core);
	}

	getPostComments(ownerRepo?: string): boolean {
		return settings.getPostComments(this.#core, ownerRepo);
	}

	async setPostComments(enabled: boolean, context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
		return settings.setPostComments(this.#core, enabled, context);
	}

	async ensurePollerRunning(context: Context = BACKGROUND_CONTEXT): Promise<TaskId> {
		return lifecycle.ensurePollerRunning(this.#core, context);
	}

	async addRepo(localRepoPath: string, context: Context = BACKGROUND_CONTEXT): Promise<WatchedRepo> {
		return lifecycle.addRepo(this.#core, localRepoPath, context);
	}

	async listRepos(context: Context = BACKGROUND_CONTEXT): Promise<WatchedRepo[]> {
		return lifecycle.listRepos(this.#core, context);
	}

	async getViewerLogin(context: Context = BACKGROUND_CONTEXT): Promise<string | undefined> {
		return lifecycle.getViewerLogin(this.#core, context);
	}

	async removeRepo(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<WatchedRepo> {
		return lifecycle.removeRepo(this.#core, identifier, context);
	}

	async triggerPoll(reason = "manual", context: Context = BACKGROUND_CONTEXT): Promise<string> {
		return lifecycle.triggerPoll(this.#core, reason, context);
	}

	async getAgentActivity(context: Context = BACKGROUND_CONTEXT): Promise<AgentActivity> {
		return snapshots.getAgentActivity(this.#core, context);
	}

	async getTuiSnapshot(context: Context = BACKGROUND_CONTEXT): Promise<TuiSnapshot> {
		return snapshots.getTuiSnapshot(this.#core, context);
	}

	async getAgentsOverview(context: Context = BACKGROUND_CONTEXT): Promise<AgentsOverview> {
		return snapshots.getAgentsOverview(this.#core, context);
	}

	async listPrs(context: Context = BACKGROUND_CONTEXT): Promise<PrSummaryRow[]> {
		return snapshots.listPrs(this.#core, context);
	}

	async openPr(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
		opener: (url: string) => Promise<void> = openExternalUrl,
	): Promise<{ readonly ref: TrackedPrRef; readonly url: string }> {
		return prOps.openPr(this.#core, identifier, context, opener);
	}

	async resolvePr(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedPrRef> {
		return prOps.resolvePr(this.#core, identifier, context);
	}

	async markCommentsSeen(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
		return prOps.markCommentsSeen(this.#core, identifier, context);
	}

	getBudget(): BudgetConfig | undefined {
		return settings.getBudget(this.#core);
	}

	async setBudget(
		next: BudgetConfig | undefined,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<BudgetConfig | undefined> {
		return settings.setBudget(this.#core, next, context);
	}

	async getDailyCostUsd(context: Context = BACKGROUND_CONTEXT): Promise<number> {
		return settings.getDailyCostUsd(this.#core, context);
	}

	async getBudgetStatus(identifier?: string, context: Context = BACKGROUND_CONTEXT): Promise<BudgetCheckResult> {
		return settings.getBudgetStatus(this.#core, identifier, context);
	}

	async reviewPr(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
		options?: { readonly ignoreBudget?: boolean },
	): Promise<TrackedPrRef> {
		return prOps.reviewPr(this.#core, identifier, context, options);
	}

	async reviewPrNow(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
		options?: { readonly ignoreBudget?: boolean },
	): Promise<TrackedPrRef> {
		return prOps.reviewPrNow(this.#core, identifier, context, options);
	}

	async steerPr(
		identifier: string,
		message: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly mode: "woke_approval" | "steer" | "followUp";
	}> {
		return prOps.steerPr(this.#core, identifier, message, context);
	}

	/** Abort any in-flight run or parked approval on a tracked PR conversation. */
	async abortPr(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedPrRef> {
		return prOps.abortPr(this.#core, identifier, context);
	}

	/** Discard local uncommitted edits and untracked files in a PR worktree back to its tracked HEAD SHA. */
	async resetPrWorktree(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedPrRef> {
		return prOps.resetPrWorktree(this.#core, identifier, context);
	}

	/** Rebase a PR branch onto its base branch (or a specified target branch like main/master) and force-push with lease. */
	async rebasePr(
		identifier: string,
		options?: { readonly targetBranch?: string; readonly askAgentOnConflict?: boolean },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly targetBase: string;
		readonly result: RebasePrResult;
		readonly handedToAgent?: boolean;
	}> {
		return prOps.rebasePr(this.#core, identifier, options, context);
	}

	/** Merge (or enable auto-merge on) a PR on GitHub, and clean up tracking/worktree on immediate merge. */
	async mergePr(
		identifier: string,
		options?: { readonly method?: MergeMethod; readonly auto?: boolean; readonly deleteBranch?: boolean },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly output: string; readonly mergedImmediately: boolean }> {
		return prOps.mergePr(this.#core, identifier, options, context);
	}

	async forkPr(
		identifier: string,
		question: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly forkConversationId: ConversationId;
		readonly answer: string;
	}> {
		return prOps.forkPr(this.#core, identifier, question, context);
	}

	async setModel(
		model: ModelRef,
		context: Context = BACKGROUND_CONTEXT,
		options?: { readonly applyToExistingPrs?: boolean },
	): Promise<void> {
		return settings.setModel(this.#core, model, context, options);
	}

	async setPrModel(identifier: string, model: ModelRef, context: Context = BACKGROUND_CONTEXT): Promise<TrackedPrRef> {
		return prOps.setPrModel(this.#core, identifier, model, context);
	}

	async listPendingApprovals(context: Context = BACKGROUND_CONTEXT): Promise<PendingApproval[]> {
		return approvals.listPendingApprovals(this.#core, context);
	}

	async decideApproval(
		identifier: string,
		decision: ApprovalDecisionInput,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly approval: PendingApproval; readonly result: string }> {
		return approvals.decideApproval(this.#core, identifier, decision, context);
	}

	/**
	 * Ask the PR's agent to draft an approval-gated `post_github_review` for either a single finding
	 * or the PR's open findings — even when global `post_comments` is `false`.
	 * Nothing is published until the human explicitly approves the parked review.
	 */
	async draftReviewForPr(
		identifier: string,
		options?: { readonly findingId?: string; readonly instruction?: string },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly findingId?: string;
		readonly mode: "steer" | "followUp";
	}> {
		return prOps.draftReviewForPr(this.#core, identifier, options, context);
	}

	/** Directly approve a pull request on GitHub (when no agent review/push approval is parked) and record it durably. */
	async approvePr(
		identifier: string,
		body = "",
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly output: string }> {
		return prOps.approvePr(this.#core, identifier, body, context);
	}

	/** Close a pull request on GitHub, abort any in-flight work/parked approvals, and remove it from active tracking. */
	async closePr(
		identifier: string,
		options?: { readonly comment?: string; readonly deleteBranch?: boolean },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly output: string }> {
		return prOps.closePr(this.#core, identifier, options, context);
	}

	async watchPr(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly watch: ConversationWatch;
	}> {
		return prOps.watchPr(this.#core, identifier, context);
	}

	async getAgentChanges(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly changes: WorktreeChangesResult }> {
		return prGithub.getAgentChanges(this.#core, identifier, context);
	}

	async getPrDiff(
		identifier: string,
		options?: { readonly path?: string; readonly includeLockfiles?: boolean; readonly maxBytes?: number },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly diff: PrDiffResult }> {
		return prGithub.getPrDiff(this.#core, identifier, options, context);
	}

	async getPrCiStatus(
		identifier: string,
		options?: { readonly refresh?: boolean; readonly includeLogs?: boolean },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly ciStatus: PrCiStatus }> {
		return prGithub.getPrCiStatus(this.#core, identifier, options, context);
	}

	async investigateCiFailure(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly mode: "woke_approval" | "steer" | "followUp" }> {
		return prGithub.investigateCiFailure(this.#core, identifier, context);
	}

	async rerunFailedCi(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly result: RerunCiResult;
		readonly checkNames: readonly string[];
	}> {
		return prGithub.rerunFailedCi(this.#core, identifier, context);
	}

	async getPrComments(
		identifier: string,
		options?: { readonly refresh?: boolean },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly comments: PrCommentsSnapshot }> {
		return prGithub.getPrComments(this.#core, identifier, options, context);
	}

	async addressPrComment(
		identifier: string,
		commentId: string,
		instruction?: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly mode: "woke_approval" | "steer" | "followUp";
	}> {
		return prGithub.addressPrComment(this.#core, identifier, commentId, instruction, context);
	}

	async replyToPrComment(
		identifier: string,
		commentId: string,
		body: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly output: string;
		readonly comments: PrCommentsSnapshot;
	}> {
		return prGithub.replyToPrComment(this.#core, identifier, commentId, body, context);
	}

	async toggleReviewThreadResolved(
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
		return prGithub.toggleReviewThreadResolved(this.#core, identifier, commentId, resolved, context);
	}

	async getPrDetails(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
		options?: {
			readonly includeWorktreeChanges?: boolean;
			readonly knownApprovals?: readonly PendingApproval[];
		},
	): Promise<PrDetailsResult> {
		return snapshots.getPrDetails(this.#core, identifier, context, options);
	}

	async exportPrMarkdown(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly markdown: string }> {
		return prOps.exportPrMarkdown(this.#core, identifier, context);
	}

	async updateFindingStatus(
		identifier: string,
		findingId: string,
		status: FindingStatus,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<PrState> {
		return prOps.updateFindingStatus(this.#core, identifier, findingId, status, context);
	}

	async answerFinding(
		identifier: string,
		findingId: string,
		answer: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly findingId: string;
		readonly delivery: "woke_approval" | "steer" | "followUp";
	}> {
		return prOps.answerFinding(this.#core, identifier, findingId, answer, context);
	}

	async resolveRepo(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<WatchedRepo> {
		return repoRunOps.resolveRepo(this.#core, identifier, context);
	}

	async listRepoSkills(
		repoIdentifier?: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly repo?: WatchedRepo; readonly skills: readonly DiscoveredSkill[] }> {
		return repoRunOps.listRepoSkills(this.#core, repoIdentifier, context);
	}

	async startRepoRun(
		repoIdentifier: string,
		options: StartRepoRunOptions,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedRepoRunRef; readonly state: RepoRunState }> {
		return repoRunOps.startRepoRun(this.#core, repoIdentifier, options, context);
	}

	async listRepoRuns(repoIdentifier?: string, context: Context = BACKGROUND_CONTEXT): Promise<RepoRunSummaryRow[]> {
		return snapshots.listRepoRuns(this.#core, repoIdentifier, context);
	}

	async resolveRepoRun(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedRepoRunRef> {
		return repoRunOps.resolveRepoRun(this.#core, identifier, context);
	}

	async getRepoRunDetails(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
		options?: {
			readonly includeWorktreeChanges?: boolean;
			readonly knownApprovals?: readonly PendingApproval[];
		},
	): Promise<RepoRunDetails & { readonly agentChanges?: WorktreeChangesResult }> {
		return snapshots.getRepoRunDetails(this.#core, identifier, context, options);
	}

	async watchRepoRun(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedRepoRunRef; readonly watch: ConversationWatch }> {
		return repoRunOps.watchRepoRun(this.#core, identifier, context);
	}

	async updateRepoFindingStatus(
		runIdentifier: string,
		findingId: string,
		status: FindingStatus,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<RepoRunState> {
		return repoRunOps.updateRepoFindingStatus(this.#core, runIdentifier, findingId, status, context);
	}

	async getRepoRunChanges(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedRepoRunRef; readonly changes: WorktreeChangesResult }> {
		return repoRunOps.getRepoRunChanges(this.#core, identifier, context);
	}

	async steerRepoRun(
		identifier: string,
		prompt: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedRepoRunRef; readonly mode: "woke_approval" | "steer" | "followUp" }> {
		return repoRunOps.steerRepoRun(this.#core, identifier, prompt, context);
	}

	async answerRepoFinding(
		runIdentifier: string,
		findingId: string,
		answer: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedRepoRunRef;
		readonly findingId: string;
		readonly delivery: "woke_approval" | "steer" | "followUp";
	}> {
		return repoRunOps.answerRepoFinding(this.#core, runIdentifier, findingId, answer, context);
	}

	async abortRepoRun(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedRepoRunRef> {
		return repoRunOps.abortRepoRun(this.#core, identifier, context);
	}

	async deleteRepoRun(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedRepoRunRef> {
		return repoRunOps.deleteRepoRun(this.#core, identifier, context);
	}

	async exportRepoRunMarkdown(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedRepoRunRef; readonly markdown: string }> {
		return repoRunOps.exportRepoRunMarkdown(this.#core, identifier, context);
	}

	async setRepoRunModel(
		identifier: string,
		model: ModelRef,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<TrackedRepoRunRef> {
		return repoRunOps.setRepoRunModel(this.#core, identifier, model, context);
	}

	async usage(context: Context = BACKGROUND_CONTEXT): Promise<UsageState> {
		return lifecycle.usage(this.#core, context);
	}

	async close(context: Context = BACKGROUND_CONTEXT): Promise<void> {
		return lifecycle.close(this.#core, context);
	}
}

export { makePrKey };
