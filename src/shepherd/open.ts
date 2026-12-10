import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, createRegistry, Harness, UsageDoc } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
	type BudgetConfig,
	type ConfigValueSource,
	mergePrFilters,
	resolveRepoOverride,
	resolveRepoReviewPrompt,
} from "../config.ts";
import { createPrShepherdExtension, utcDayKey } from "../extension.ts";
import { createCliGitHubAdapter } from "../git.ts";
import { SandboxManager, type SandboxNetwork } from "../sandbox/index.ts";
import type { PrShepherd } from "../shepherd.ts";
import { PostReviewApproval, PushChangesApproval, ShepherdRegistryDoc } from "../state.ts";
import { summarizeTaskActivity, summarizeUsageState } from "./activity.ts";
import type { ShepherdCore } from "./core.ts";
import { openSqliteAtPath } from "./run-state.ts";
import { getBudgetUsageSnapshot } from "./settings.ts";
import type { OpenShepherdOptions } from "./types.ts";

export type ShepherdCoreInit = Omit<ShepherdCore, "self">;

export async function openShepherd(
	options: OpenShepherdOptions,
	context: Context,
	instantiate: (init: ShepherdCoreInit) => { readonly shepherd: PrShepherd; readonly core: ShepherdCore },
): Promise<PrShepherd> {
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
	const coreRef: { current?: ShepherdCore } = {};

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
			const core = coreRef.current;
			if (core) {
				return await getBudgetUsageSnapshot(core, conversationId, ctx);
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

	const { shepherd, core } = instantiate({
		harness,
		config: options.config,
		adapter,
		root,
		pollerTask,
		defaultModelRef,
		thinkingLevelRef,
		postCommentsRef,
		budgetRef,
		budgetOverrideConversations,
		now: nowFn,
		onEvent: options.onEvent,
		configSources,
		sandbox,
		hadPriorPollCycles,
		started: willStartImmediately,
	});
	shepherdRef.current = shepherd;
	coreRef.current = core;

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
