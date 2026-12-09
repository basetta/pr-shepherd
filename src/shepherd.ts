import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type ConversationId,
	type ConversationWatch,
	createRegistry,
	Harness,
	type LiveState,
	type ModelRef,
	type TaskId,
	UsageDoc,
	type UsageState,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
	type BudgetConfig,
	type ConfigValueSource,
	mergePrFilters,
	type PrFilterConfig,
	type RepoOverrideConfig,
	resolveRepoOverride,
	resolveRepoReviewPrompt,
	type ShepherdConfig,
	type ShepherdConfigSources,
} from "./config.ts";
import { type BudgetCheckResult, createPrShepherdExtension, utcDayKey } from "./extension.ts";
import {
	createCliGitHubAdapter,
	type GitHubAdapter,
	openExternalUrl,
	type PrDiffResult,
	type RebasePrResult,
	type RerunCiResult,
	type WorktreeChangesResult,
	type WorktreeGcResult,
} from "./git.ts";
import { SandboxManager, type SandboxNetwork } from "./sandbox/index.ts";
import { summarizeTaskActivity, summarizeUsageState } from "./shepherd/activity.ts";
import * as approvals from "./shepherd/approvals.ts";
import type { ShepherdCore } from "./shepherd/core.ts";
import * as lifecycle from "./shepherd/lifecycle.ts";
import * as prGithub from "./shepherd/pr-github.ts";
import * as prOps from "./shepherd/pr-ops.ts";
import * as repoRunOps from "./shepherd/repo-run-ops.ts";
import { openSqliteAtPath } from "./shepherd/run-state.ts";
import * as settings from "./shepherd/settings.ts";
import { getBudgetUsageSnapshot } from "./shepherd/settings.ts";
import * as snapshots from "./shepherd/snapshots.ts";
import type {
	AgentActivity,
	AgentsOverview,
	OpenShepherdOptions,
	PendingApproval,
	PrSummaryRow,
	RepoRunDetails,
	RepoRunSummaryRow,
	SandboxStatus,
	TranscriptMessage,
	TuiSnapshot,
	UsageSummary,
} from "./shepherd/types.ts";
import type { DiscoveredSkill } from "./skills.ts";
import {
	type FindingStatus,
	type MergeMethod,
	makePrKey,
	PostReviewApproval,
	type PrCiStatus,
	type PrCommentsSnapshot,
	type PrState,
	PushChangesApproval,
	type RepoRunState,
	type ReviewEvent,
	ShepherdRegistryDoc,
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

	private constructor(
		harness: Harness,
		root: Conversation,
		config: ShepherdConfig,
		adapter: GitHubAdapter,
		pollerTask: ReturnType<typeof createPrShepherdExtension>["pollerTask"],
		defaultModelRef: { current: ModelRef },
		thinkingLevelRef: { current: ModelThinkingLevel | undefined },
		postCommentsRef: { current: boolean },
		budgetRef: { current: BudgetConfig | undefined },
		budgetOverrideConversations: Set<ConversationId>,
		now: () => number,
		onEvent: ((message: string) => void) | undefined,
		configSources: {
			model: ConfigValueSource;
			thinkingLevel: ConfigValueSource;
			postComments: ConfigValueSource;
		},
		sandbox: SandboxManager | undefined,
		hadPriorPollCycles: boolean,
		started: boolean,
	) {
		this.harness = harness;
		this.config = config;
		this.adapter = adapter;
		this.#core = {
			self: this,
			harness,
			config,
			adapter,
			root,
			pollerTask,
			defaultModelRef,
			thinkingLevelRef,
			postCommentsRef,
			budgetRef,
			budgetOverrideConversations,
			now,
			onEvent,
			configSources,
			sandbox,
			hadPriorPollCycles,
			started,
		};
	}

	static async open(options: OpenShepherdOptions, context: Context = BACKGROUND_CONTEXT): Promise<PrShepherd> {
		const adapter = options.adapter ?? createCliGitHubAdapter();
		const storage = options.storage ?? (await openSqliteAtPath(options.config.dbPath));
		const nowFn = options.now ?? Date.now;
		const defaultModelRef = { current: options.config.model };
		const thinkingLevelRef = { current: options.config.thinkingLevel };
		const postCommentsRef = { current: options.config.postComments ?? false };
		const budgetRef: { current: BudgetConfig | undefined } = { current: options.config.budget };
		const budgetOverrideConversations = new Set<ConversationId>();
		const configSources: {
			model: ConfigValueSource;
			thinkingLevel: ConfigValueSource;
			postComments: ConfigValueSource;
		} = {
			model: options.config.configSources?.model ?? (options.config.explicitModel ? "config.toml" : "auto"),
			thinkingLevel:
				options.config.configSources?.thinkingLevel ?? (options.config.explicitThinkingLevel ? "config.toml" : "auto"),
			postComments:
				options.config.configSources?.postComments ?? (options.config.explicitPostComments ? "config.toml" : "auto"),
		};
		const harnessRef: { current?: Harness } = {};
		const shepherdRef: { current?: PrShepherd } = {};

		const sandbox =
			options.config.sandbox === "sbx" || options.config.sandbox === "off"
				? new SandboxManager({
						mode: options.config.sandbox,
						network: options.config.sandboxNetwork ?? "deny",
						extraAllow: options.config.sandboxNetworkAllow ?? [],
						agent: options.config.sandboxAgent,
						template: options.config.sandboxTemplate,
						clonesDir: path.join(path.dirname(options.config.worktreesDir), "sbx-clones"),
						onEvent: options.onEvent,
						networkForRepo: (ownerRepo) => {
							const ov = resolveRepoOverride(options.config.repoOverrides, ownerRepo);
							const network: SandboxNetwork = ov?.sandboxNetwork ?? options.config.sandboxNetwork ?? "deny";
							const extra = [...(options.config.sandboxNetworkAllow ?? []), ...(ov?.sandboxNetworkAllow ?? [])];
							return { network, extraAllow: extra };
						},
					})
				: undefined;
		if (sandbox && options.prepareSandbox !== false) await sandbox.prepare();

		const { extension, pollerTask } = createPrShepherdExtension({
			adapter,
			worktreesDir: options.config.worktreesDir,
			pollIntervalMs: options.config.pollIntervalMs,
			approvalTtlMs: options.config.approvalTtlMs,
			includeDrafts: options.config.includeDrafts,
			postComments: (ownerRepo) => {
				const ov = resolveRepoOverride(options.config.repoOverrides, ownerRepo);
				return ov?.postComments !== undefined ? ov.postComments : postCommentsRef.current;
			},
			autoInvestigateCi: (ownerRepo) => {
				const ov = resolveRepoOverride(options.config.repoOverrides, ownerRepo);
				return ov?.autoInvestigateCi !== undefined ? ov.autoInvestigateCi : Boolean(options.config.autoInvestigateCi);
			},
			investigateCiFailure: async (prKey, ctx) => {
				const s = shepherdRef.current;
				if (!s) return;
				await s.investigateCiFailure(prKey, ctx);
			},
			maxConcurrentReviews: options.config.maxConcurrentReviews,
			maxOpenPrs: options.config.maxOpenPrs,
			budget: () => budgetRef.current,
			isBudgetOverridden: (convId) => budgetOverrideConversations.has(convId),
			getBudgetUsage: async (conversationId, ctx) => {
				const s = shepherdRef.current;
				if (s) {
					return await getBudgetUsageSnapshot(s.#core, conversationId, ctx);
				}
				const h = harnessRef.current;
				if (!h) return { prCostUsd: 0, dailyCostUsd: 0, sessionCostUsd: 0 };
				const [rawSession, rawPr] = await Promise.all([
					h.usage(ctx),
					conversationId ? h.snapshot(UsageDoc, conversationId, ctx) : Promise.resolve(undefined),
				]);
				const sessionCostUsd = summarizeUsageState(rawSession).totalCost;
				return {
					sessionCostUsd,
					dailyCostUsd: sessionCostUsd,
					prCostUsd: summarizeUsageState(rawPr).totalCost,
				};
			},
			filters: options.config.filters,
			filtersForRepo: (ownerRepo) => {
				const ov = resolveRepoOverride(options.config.repoOverrides, ownerRepo);
				return mergePrFilters(options.config.filters, ov?.filters);
			},
			defaultModel: (ownerRepo) => {
				const ov = resolveRepoOverride(options.config.repoOverrides, ownerRepo);
				return ov?.model ?? defaultModelRef.current;
			},
			defaultThinkingLevel: (ownerRepo) => {
				const ov = resolveRepoOverride(options.config.repoOverrides, ownerRepo);
				return ov?.thinkingLevel ?? thinkingLevelRef.current;
			},
			appendSystem: options.config.appendSystem,
			reviewPrompt: (ownerRepo) => resolveRepoReviewPrompt(options.config, ownerRepo),
			onEvent: options.onEvent,
			getWorkingCount: async (ctx) => {
				const h = harnessRef.current;
				if (!h) return 0;
				const inspection = await h.inspect(ctx);
				return summarizeTaskActivity(inspection.tasks.map((t) => t.record)).workingConversationIds.size;
			},
			sandbox,
			onPrClosed: async (prKey) => {
				await shepherdRef.current?.releasePrSandbox(prKey);
			},
			dismissStaleApproval: async (conversationId, reason, ctx) => {
				const h = harnessRef.current;
				if (!h) return false;
				const inspection = await h.inspect(ctx);
				let dismissedAny = false;
				for (const item of inspection.tasks) {
					const rec = item.record;
					if (rec.conversationId !== conversationId) continue;
					if (rec.kind !== "pi.tool" || rec.state.status !== "sleeping") continue;
					const sig = rec.state.signals?.find(
						(s) => s.signal === PostReviewApproval.name || s.signal === PushChangesApproval.name,
					);
					if (!sig) continue;
					const token = sig.signal === PushChangesApproval.name ? PushChangesApproval : PostReviewApproval;
					const res = await h.signal(rec.id, token, sig.key, { allow: false, note: reason }, ctx);
					if (res === "delivered") dismissedAny = true;
				}
				return dismissedAny;
			},
		});

		const registry = createRegistry();
		registry.install(extension);

		const harness = await Harness.open(
			storage,
			{
				models: options.models,
				registry,
				now: options.now,
				env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
				settings: {
					compaction: {
						enabled: true,
						reserveTokens: 16_384,
						backgroundTokens: 32_768,
					},
					toolExecution: "parallel",
				},
				onReport: (report) => {
					options.onReport?.(report);
					if (!options.onReport) {
						options.onEvent?.(
							`[report:${report.kind}] ${report.error instanceof Error ? report.error.message : String(report.error)}`,
						);
					}
				},
			},
			context,
		);
		harnessRef.current = harness;

		const root = await harness.root(context, {
			agent: {
				model: options.config.model,
				...(options.config.thinkingLevel ? { thinkingLevel: options.config.thinkingLevel } : {}),
			},
		});

		// Restore persisted default model unless an explicit --model / env override was passed.
		const existingReg = await harness.snapshot(ShepherdRegistryDoc, context);
		if (
			!options.config.explicitModel &&
			existingReg?.defaultModel &&
			options.models.getModel(existingReg.defaultModel.provider, existingReg.defaultModel.modelId)
		) {
			defaultModelRef.current = existingReg.defaultModel;
			configSources.model = "sqlite (persisted override)";
		} else if (options.config.explicitModel) {
			await root.commit(async (tx) => {
				const doc = await tx.doc(ShepherdRegistryDoc);
				doc.defaultModel = options.config.model;
			}, context);
			await root.configure({ model: options.config.model }, context);
		}

		// Restore persisted thinking level unless explicitly set via CLI, env, or config file.
		if (!options.config.explicitThinkingLevel && existingReg?.thinkingLevel) {
			thinkingLevelRef.current = existingReg.thinkingLevel;
			configSources.thinkingLevel = "sqlite (persisted override)";
			await root.configure({ thinkingLevel: existingReg.thinkingLevel }, context);
		} else if (options.config.explicitThinkingLevel) {
			await root.commit(async (tx) => {
				const doc = await tx.doc(ShepherdRegistryDoc);
				if (thinkingLevelRef.current) doc.thinkingLevel = thinkingLevelRef.current;
				else delete doc.thinkingLevel;
			}, context);
			await root.configure({ thinkingLevel: thinkingLevelRef.current ?? null }, context);
		}

		// Restore persisted postComments preference unless explicitly set via CLI, env, or config file.
		if (!options.config.explicitPostComments && typeof existingReg?.postComments === "boolean") {
			postCommentsRef.current = existingReg.postComments;
			configSources.postComments = "sqlite (persisted override)";
		} else if (options.config.explicitPostComments) {
			await root.commit(async (tx) => {
				const doc = await tx.doc(ShepherdRegistryDoc);
				doc.postComments = postCommentsRef.current;
			}, context);
		}

		// Restore persisted budget override if no explicit budget was provided via CLI, env, or config file.
		if (!options.config.budget && existingReg?.budget) {
			budgetRef.current = { ...existingReg.budget };
		}

		// Initialize or roll over the UTC daily spend baseline so max_daily_cost measures today's spend accurately.
		const todayKey = utcDayKey(nowFn());
		if (!existingReg?.dailySpend || existingReg.dailySpend.date !== todayKey) {
			const rawSessionAtBoot = await harness.usage(context);
			const baselineCost = summarizeUsageState(rawSessionAtBoot).totalCost;
			await root.commit(async (tx) => {
				const doc = await tx.doc(ShepherdRegistryDoc);
				doc.dailySpend = {
					date: todayKey,
					baselineSessionCostUsd: baselineCost,
				};
			}, context);
		}

		const hadPriorPollCycles = (existingReg?.pollCycle ?? 0) > 0;
		const willStartImmediately =
			options.resumeTasks !== false && options.registerInitialRepos !== false && options.startPoller !== false;

		if (options.resumeTasks !== false) {
			harness.resume();
		}

		const shepherd = new PrShepherd(
			harness,
			root,
			options.config,
			adapter,
			pollerTask,
			defaultModelRef,
			thinkingLevelRef,
			postCommentsRef,
			budgetRef,
			budgetOverrideConversations,
			nowFn,
			options.onEvent,
			configSources,
			sandbox,
			hadPriorPollCycles,
			willStartImmediately,
		);
		shepherdRef.current = shepherd;

		if (options.registerInitialRepos !== false) {
			for (const repoPath of options.config.initialRepos) {
				await shepherd.addRepo(repoPath, context);
			}
		}

		if (options.startPoller !== false && options.resumeTasks !== false) {
			await shepherd.ensurePollerRunning(context);
		}

		// Best-effort startup garbage collection for orphaned worktrees from prior sessions.
		if (options.resumeTasks !== false && hadPriorPollCycles) {
			shepherd
				.pruneOrphanWorktrees(context)
				.then((gc) => {
					if (gc.removedPaths.length > 0) {
						options.onEvent?.(
							`Pruned ${gc.removedPaths.length} orphaned worktree(s) from ${options.config.worktreesDir}`,
						);
					}
				})
				.catch(() => {});
		}

		return shepherd;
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
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly state: PrState | undefined;
		readonly model: ModelRef | undefined;
		readonly usage: UsageSummary;
		readonly live: LiveState | undefined;
		readonly recentMessages: readonly TranscriptMessage[];
		readonly pendingApproval: PendingApproval | undefined;
		readonly agentChanges: WorktreeChangesResult | undefined;
		readonly ciStatus: PrCiStatus | undefined;
		readonly commentsSnapshot: PrCommentsSnapshot | undefined;
	}> {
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
		options: {
			readonly prompt?: string;
			readonly skills?: readonly string[];
			readonly baseBranch?: string;
			readonly ignoreBudget?: boolean;
		},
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
