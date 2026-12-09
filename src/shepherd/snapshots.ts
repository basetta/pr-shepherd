import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	type ConversationId,
	LiveDoc,
	type LiveState,
	type ModelRef,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { utcDayKey } from "../extension.ts";
import { inspectWorktreeChanges, type WorktreeChangesResult } from "../git.ts";
import {
	type PrCiStatus,
	type PrCommentsSnapshot,
	type PrState,
	PrStateDoc,
	RepoRunDoc,
	type RepoRunState,
	ShepherdRegistryDoc,
	type TrackedPrRef,
	type TrackedRepoRunRef,
} from "../state.ts";
import {
	extractLiveDetail,
	extractLiveSteps,
	formatLiveActivity,
	lastNonEmptyLine,
	summarizeTaskActivity,
	summarizeUsageState,
} from "./activity.ts";
import { extractPendingApprovals } from "./approvals.ts";
import type { ShepherdCore } from "./core.ts";
import { computeStartedAtByConv, deriveEffectiveRepoRunStatus } from "./run-state.ts";
import {
	compactUserPrompt,
	extractAssistantText,
	extractFindingAgentReplies,
	formatToolCallSummary,
	summarizeToolResult,
} from "./transcript.ts";
import type {
	AgentActivity,
	AgentRunRow,
	AgentsOverview,
	PendingApproval,
	PrSummaryRow,
	RepoRunDetails,
	RepoRunSummaryRow,
	RepoUsageSummary,
	TranscriptMessage,
	TuiSnapshot,
	UsageSummary,
	WorkingAgentInfo,
} from "./types.ts";

export async function getAgentActivity(
	core: ShepherdCore,
	context: Context = BACKGROUND_CONTEXT,
): Promise<AgentActivity> {
	const [reg, inspection] = await Promise.all([
		core.harness.snapshot(ShepherdRegistryDoc, context),
		core.harness.inspect(context),
	]);
	const records = inspection.tasks.map((t) => t.record);
	const summary = summarizeTaskActivity(records);
	const startedAtByConv = computeStartedAtByConv(records);
	const prByConv = new Map<ConversationId, TrackedPrRef>();
	for (const ref of Object.values(reg?.prs ?? {})) {
		prByConv.set(ref.conversationId, ref);
	}
	const repoRunByConv = new Map<ConversationId, TrackedRepoRunRef>();
	for (const run of Object.values(reg?.repoRuns ?? {})) {
		repoRunByConv.set(run.conversationId, run);
	}

	const workingAgents: WorkingAgentInfo[] = [];
	for (const conversationId of summary.workingConversationIds) {
		const [live, prState, agent, usageState] = await Promise.all([
			core.harness.snapshot(LiveDoc, conversationId, context),
			core.harness.snapshot(PrStateDoc, conversationId, context),
			core.harness.snapshot(AgentDoc, conversationId, context),
			core.harness.snapshot(UsageDoc, conversationId, context),
		]);
		const ref = prByConv.get(conversationId);
		const runRef = repoRunByConv.get(conversationId);
		const prKey =
			ref?.key ??
			(runRef
				? `${runRef.ownerRepo}#${runRef.id}`
				: prState?.forkedFromPrKey
					? `${prState.forkedFromPrKey} (fork)`
					: undefined);
		const runRepoShort = runRef
			? runRef.ownerRepo.includes("/")
				? runRef.ownerRepo.split("/")[1]!
				: runRef.ownerRepo
			: undefined;
		const label = ref
			? `#${ref.number}`
			: runRef
				? `repo:${runRepoShort ?? runRef.ownerRepo}`
				: prState?.forkedFromPrKey
					? `fork:${prState.forkedFromPrKey}`
					: `conv:${conversationId}`;
		const detail = extractLiveDetail(live);
		const startedAt = startedAtByConv.get(conversationId);
		const usage = summarizeUsageState(usageState);
		workingAgents.push({
			conversationId,
			prKey,
			label,
			...(agent?.model ? { model: agent.model } : {}),
			activity: formatLiveActivity(live) ?? "working",
			...(detail ? { detail } : {}),
			...(startedAt !== undefined ? { startedAt } : {}),
			...(live?.run?.turns !== undefined ? { turns: live.run.turns } : {}),
			cost: usage.totalCost,
		});
	}

	return {
		workingCount: summary.workingConversationIds.size,
		awaitingApprovalCount: summary.awaitingApprovalConversationIds.size,
		polling: summary.polling,
		workingConversationIds: summary.workingConversationIds,
		workingAgents,
		...(reg?.lastPollAt !== undefined ? { lastPollAt: reg.lastPollAt } : {}),
		...(reg?.lastPollError ? { lastPollError: reg.lastPollError } : {}),
		maxConcurrentReviews: core.config.maxConcurrentReviews ?? 3,
	};
}

export async function getTuiSnapshot(core: ShepherdCore, context: Context = BACKGROUND_CONTEXT): Promise<TuiSnapshot> {
	const [reg, inspection, rawSessionUsage] = await Promise.all([
		core.harness.snapshot(ShepherdRegistryDoc, context),
		core.harness.inspect(context),
		core.harness.usage(context),
	]);
	const approvals = await extractPendingApprovals(core, inspection, context);
	const records = inspection.tasks.map((t) => t.record);
	const summary = summarizeTaskActivity(records);
	const startedAtByConv = computeStartedAtByConv(records);

	const repos = Object.values(reg?.repos ?? {});
	const refs = Object.values(reg?.prs ?? {}).sort((a, b) => b.number - a.number);
	const repoRunRefs = Object.values(reg?.repoRuns ?? {}).sort((a, b) => b.createdAt - a.createdAt);
	const prByConv = new Map<ConversationId, TrackedPrRef>();
	const repoRunByConv = new Map<ConversationId, TrackedRepoRunRef>();
	const convIds = new Set<ConversationId>();
	for (const ref of refs) {
		prByConv.set(ref.conversationId, ref);
		convIds.add(ref.conversationId);
	}
	for (const runRef of repoRunRefs) {
		repoRunByConv.set(runRef.conversationId, runRef);
		convIds.add(runRef.conversationId);
	}
	for (const id of summary.workingConversationIds) convIds.add(id);
	for (const id of summary.awaitingApprovalConversationIds) convIds.add(id);

	const approvalByConv = new Map<ConversationId, PendingApproval>();
	for (const approval of approvals) {
		approvalByConv.set(approval.conversationId, approval);
		convIds.add(approval.conversationId);
	}

	// Read each conversation's small docs once in parallel instead of 3x sequentially.
	const convList = [...convIds];
	const convSnaps = await Promise.all(
		convList.map(async (conversationId) => {
			const [state, repoRunState, live, agent, usageState] = await Promise.all([
				core.harness.snapshot(PrStateDoc, conversationId, context),
				core.harness.snapshot(RepoRunDoc, conversationId, context),
				core.harness.snapshot(LiveDoc, conversationId, context),
				core.harness.snapshot(AgentDoc, conversationId, context),
				core.harness.snapshot(UsageDoc, conversationId, context),
			]);
			return { conversationId, state, repoRunState, live, agent, usageState, usage: summarizeUsageState(usageState) };
		}),
	);
	const snapByConv = new Map(convSnaps.map((s) => [s.conversationId, s]));

	const rows: PrSummaryRow[] = refs.map((ref) => {
		const snap = snapByConv.get(ref.conversationId);
		const approval = approvalByConv.get(ref.conversationId);
		const busy = summary.workingConversationIds.has(ref.conversationId);
		const activityDetail = busy ? extractLiveDetail(snap?.live) : undefined;
		const startedAt = busy ? startedAtByConv.get(ref.conversationId) : undefined;
		return {
			ref,
			state: snap?.state,
			...(snap?.agent?.model ? { model: snap.agent.model } : {}),
			usage: snap?.usage ?? summarizeUsageState(undefined),
			busy,
			awaitingApproval: Boolean(approval),
			...(approval ? { approvalKind: approval.kind } : {}),
			...(busy ? { activity: formatLiveActivity(snap?.live) ?? "working" } : {}),
			...(activityDetail ? { activityDetail } : {}),
			...(startedAt !== undefined ? { startedAt } : {}),
		};
	});

	const repoRuns: RepoRunSummaryRow[] = repoRunRefs.map((ref) => {
		const snap = snapByConv.get(ref.conversationId);
		const approval = approvalByConv.get(ref.conversationId);
		const busy = summary.workingConversationIds.has(ref.conversationId);
		const activityDetail = busy ? extractLiveDetail(snap?.live) : undefined;
		const startedAt = busy ? startedAtByConv.get(ref.conversationId) : undefined;
		const usage = snap?.usage ?? summarizeUsageState(undefined);
		const storedStatus = snap?.repoRunState?.status ?? ref.status;
		const effectiveStatus = deriveEffectiveRepoRunStatus({
			storedStatus,
			busy,
			awaitingApproval: Boolean(approval),
			live: snap?.live,
			hasTurnActivity: usage.totalTokens > 0,
		});
		const effectiveState =
			snap?.repoRunState && snap.repoRunState.status !== effectiveStatus
				? { ...snap.repoRunState, status: effectiveStatus }
				: snap?.repoRunState;
		const effectiveRef = ref.status !== effectiveStatus ? { ...ref, status: effectiveStatus } : ref;
		return {
			ref: effectiveRef,
			state: effectiveState,
			...(snap?.agent?.model ? { model: snap.agent.model } : {}),
			usage,
			busy,
			awaitingApproval: Boolean(approval),
			...(approval ? { approvalKind: approval.kind } : {}),
			...(busy ? { activity: formatLiveActivity(snap?.live) ?? "working" } : {}),
			...(activityDetail ? { activityDetail } : {}),
			...(startedAt !== undefined ? { startedAt } : {}),
		};
	});

	const workingAgents: WorkingAgentInfo[] = [];
	for (const conversationId of summary.workingConversationIds) {
		const snap = snapByConv.get(conversationId);
		const ref = prByConv.get(conversationId);
		const runRef = repoRunByConv.get(conversationId);
		const prKey =
			ref?.key ??
			(runRef
				? `${runRef.ownerRepo}#${runRef.id}`
				: snap?.state?.forkedFromPrKey
					? `${snap.state.forkedFromPrKey} (fork)`
					: undefined);
		const runRepoShort = runRef
			? runRef.ownerRepo.includes("/")
				? runRef.ownerRepo.split("/")[1]!
				: runRef.ownerRepo
			: undefined;
		const label = ref
			? `#${ref.number}`
			: runRef
				? `repo:${runRepoShort ?? runRef.ownerRepo}`
				: snap?.state?.forkedFromPrKey
					? `fork:${snap.state.forkedFromPrKey}`
					: `conv:${conversationId}`;
		const detail = extractLiveDetail(snap?.live);
		const startedAt = startedAtByConv.get(conversationId);
		workingAgents.push({
			conversationId,
			prKey,
			label,
			...(snap?.agent?.model ? { model: snap.agent.model } : {}),
			activity: formatLiveActivity(snap?.live) ?? "working",
			...(detail ? { detail } : {}),
			...(startedAt !== undefined ? { startedAt } : {}),
			...(snap?.live?.run?.turns !== undefined ? { turns: snap.live.run.turns } : {}),
			cost: snap?.usage.totalCost ?? 0,
		});
	}

	const activity: AgentActivity = {
		workingCount: summary.workingConversationIds.size,
		awaitingApprovalCount: summary.awaitingApprovalConversationIds.size,
		polling: summary.polling,
		workingConversationIds: summary.workingConversationIds,
		workingAgents,
		...(reg?.lastPollAt !== undefined ? { lastPollAt: reg.lastPollAt } : {}),
		...(reg?.lastPollError ? { lastPollError: reg.lastPollError } : {}),
		maxConcurrentReviews: core.config.maxConcurrentReviews ?? 3,
	};

	const agents: AgentRunRow[] = [];
	let stalledCount = 0;
	for (const { conversationId, live, state: prState, repoRunState, agent: agentDoc, usage } of convSnaps) {
		const ref = prByConv.get(conversationId);
		const runRef = repoRunByConv.get(conversationId);
		const isRepoRun = Boolean(runRef || repoRunState?.id);
		const approval = approvalByConv.get(conversationId);
		const isWorking = summary.workingConversationIds.has(conversationId);
		const status: AgentRunRow["status"] = isWorking ? "working" : approval ? "approval" : "idle";

		const prKey = ref?.key ?? (prState?.forkedFromPrKey ? `${prState.forkedFromPrKey} (fork)` : undefined);
		const runId = runRef?.id ?? (repoRunState?.id || undefined);
		const ownerRepo =
			ref?.ownerRepo ?? runRef?.ownerRepo ?? prState?.ownerRepo ?? (repoRunState?.ownerRepo || undefined);
		const repoShort = ownerRepo ? (ownerRepo.includes("/") ? ownerRepo.split("/")[1]! : ownerRepo) : undefined;
		const skills = runRef?.skills ?? repoRunState?.skills;
		const label = ref
			? `#${ref.number}`
			: isRepoRun
				? `[REPO] ${repoShort ?? ownerRepo ?? runId ?? conversationId}`
				: prState?.forkedFromPrKey
					? `fork:${prState.forkedFromPrKey}`
					: `conv:${conversationId}`;
		const isStalled = Boolean(
			!isRepoRun &&
				!isWorking &&
				!approval &&
				prState?.status === "reviewing" &&
				ref &&
				prState.lastReviewedSha !== ref.headSha,
		);
		if (isStalled) stalledCount += 1;
		const retrying =
			isWorking && live?.generation?.retry
				? {
						attempt: live.generation.attempt,
						error: lastNonEmptyLine(live.generation.retry.error) ?? live.generation.retry.error,
					}
				: undefined;
		const detail = isWorking ? extractLiveDetail(live) : undefined;
		const liveSteps = isWorking ? extractLiveSteps(live, 4) : [];
		const startedAt = isWorking ? startedAtByConv.get(conversationId) : undefined;
		const updatedMs = ref?.updatedAt
			? Date.parse(ref.updatedAt)
			: (repoRunState?.updatedAt ?? runRef?.updatedAt ?? runRef?.createdAt ?? Number.NaN);
		const lastActivityAt = startedAt ?? (Number.isFinite(updatedMs) ? updatedMs : undefined);
		const effectiveRepoRunStatus = isRepoRun
			? deriveEffectiveRepoRunStatus({
					storedStatus: repoRunState?.status ?? runRef?.status ?? "running",
					busy: isWorking,
					awaitingApproval: Boolean(approval),
					live,
					hasTurnActivity: usage.totalTokens > 0,
				})
			: undefined;
		const rowActivity = isWorking
			? (formatLiveActivity(live) ?? "working")
			: approval
				? approval.kind === "push"
					? `awaiting push approval (${approval.headRef ?? ref?.headRef ?? ""})`
					: approval.kind === "create_pr"
						? `awaiting create PR approval (${approval.branchName ?? ""})`
						: `awaiting ${approval.event} review approval`
				: isStalled
					? "stalled in reviewing (press r to retry)"
					: isRepoRun
						? (effectiveRepoRunStatus ?? "idle")
						: (prState?.status ?? "idle");

		const title = ref?.title ?? prState?.title ?? (isRepoRun ? repoRunState?.taskPrompt || runRef?.prompt : undefined);

		agents.push({
			kind: isRepoRun ? "repo" : "pr",
			conversationId,
			...(prKey ? { prKey } : {}),
			...(runId ? { runId } : {}),
			...(ownerRepo ? { ownerRepo } : {}),
			...(repoShort ? { repoShort } : {}),
			...(ref ? { prNumber: ref.number } : {}),
			...(skills && skills.length > 0 ? { skills } : {}),
			label,
			...(title ? { title } : {}),
			status,
			...(prState?.status ? { prStatus: prState.status } : {}),
			...(effectiveRepoRunStatus ? { repoRunStatus: effectiveRepoRunStatus } : {}),
			...(isStalled ? { isStalled: true } : {}),
			...(retrying ? { retrying } : {}),
			...(approval ? { approvalKind: approval.kind } : {}),
			...(agentDoc?.model ? { model: agentDoc.model } : {}),
			activity: rowActivity,
			...(detail ? { detail } : {}),
			...(liveSteps.length > 0 ? { liveSteps } : {}),
			...(startedAt !== undefined ? { startedAt } : {}),
			...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
			...(live?.run?.turns !== undefined ? { turns: live.run.turns } : {}),
			usage,
		});
	}

	const rank = (a: AgentRunRow): number =>
		a.status === "working" ? 0 : a.status === "approval" ? 1 : a.isStalled ? 2 : 3;
	agents.sort((a, b) => {
		const s = rank(a) - rank(b);
		if (s !== 0) return s;
		if (a.status === "working" && b.status === "working") {
			return (a.startedAt ?? 0) - (b.startedAt ?? 0);
		}
		const costDiff = b.usage.totalCost - a.usage.totalCost;
		if (costDiff !== 0) return costDiff;
		return (b.prNumber ?? 0) - (a.prNumber ?? 0);
	});

	const repoUsageMap = new Map<string, { prCount: number; totalTokens: number; totalCost: number }>();
	for (const row of rows) {
		const ownerRepo = row.ref.ownerRepo;
		const cur = repoUsageMap.get(ownerRepo) ?? { prCount: 0, totalTokens: 0, totalCost: 0 };
		cur.prCount += 1;
		cur.totalTokens += row.usage?.totalTokens ?? 0;
		cur.totalCost += row.usage?.totalCost ?? 0;
		repoUsageMap.set(ownerRepo, cur);
	}
	for (const runRow of repoRuns) {
		const ownerRepo = runRow.ref.ownerRepo;
		const cur = repoUsageMap.get(ownerRepo) ?? { prCount: 0, totalTokens: 0, totalCost: 0 };
		cur.totalTokens += runRow.usage?.totalTokens ?? 0;
		cur.totalCost += runRow.usage?.totalCost ?? 0;
		repoUsageMap.set(ownerRepo, cur);
	}
	const usageByRepo: RepoUsageSummary[] = [...repoUsageMap.entries()]
		.map(([ownerRepo, stats]) => ({
			ownerRepo,
			repoShort: ownerRepo.includes("/") ? ownerRepo.split("/")[1]! : ownerRepo,
			prCount: stats.prCount,
			totalTokens: stats.totalTokens,
			totalCost: stats.totalCost,
		}))
		.sort(
			(a, b) =>
				b.totalCost - a.totalCost ||
				b.totalTokens - a.totalTokens ||
				b.prCount - a.prCount ||
				a.ownerRepo.localeCompare(b.ownerRepo),
		);

	const sessionUsage = summarizeUsageState(rawSessionUsage);
	const todayKey = utcDayKey(core.now());
	const dailyCostUsd =
		reg?.dailySpend?.date === todayKey
			? Math.max(0, sessionUsage.totalCost - reg.dailySpend.baselineSessionCostUsd)
			: 0;
	const activeBudget = core.budgetRef.current;
	const overview: AgentsOverview = {
		agents,
		sessionUsage,
		dailyCostUsd,
		...(usageByRepo.length > 0 ? { usageByRepo } : {}),
		workingCount: summary.workingConversationIds.size,
		awaitingApprovalCount: summary.awaitingApprovalConversationIds.size,
		stalledCount,
		maxConcurrentReviews: core.config.maxConcurrentReviews ?? 3,
		...(activeBudget ? { budget: activeBudget } : {}),
		polling: summary.polling,
	};

	return {
		rows,
		repos,
		repoRuns,
		approvals,
		activity,
		overview,
		...(reg?.viewerLogin ? { viewerLogin: reg.viewerLogin } : {}),
	};
}

export async function getAgentsOverview(
	core: ShepherdCore,
	context: Context = BACKGROUND_CONTEXT,
): Promise<AgentsOverview> {
	return (await core.self.getTuiSnapshot(context)).overview;
}

export async function listPrs(core: ShepherdCore, context: Context = BACKGROUND_CONTEXT): Promise<PrSummaryRow[]> {
	const [reg, inspection] = await Promise.all([
		core.harness.snapshot(ShepherdRegistryDoc, context),
		core.harness.inspect(context),
	]);
	const approvals = await extractPendingApprovals(core, inspection, context);
	const approvalByConv = new Map<ConversationId, PendingApproval>();
	for (const approval of approvals) {
		approvalByConv.set(approval.conversationId, approval);
	}
	const records = inspection.tasks.map((t) => t.record);
	const taskActivity = summarizeTaskActivity(records);
	const startedAtByConv = computeStartedAtByConv(records);

	const refs = Object.values(reg?.prs ?? {}).sort((a, b) => b.number - a.number);
	return await Promise.all(
		refs.map(async (ref): Promise<PrSummaryRow> => {
			const [state, live, agent, usageState] = await Promise.all([
				core.harness.snapshot(PrStateDoc, ref.conversationId, context),
				core.harness.snapshot(LiveDoc, ref.conversationId, context),
				core.harness.snapshot(AgentDoc, ref.conversationId, context),
				core.harness.snapshot(UsageDoc, ref.conversationId, context),
			]);
			const approval = approvalByConv.get(ref.conversationId);
			const busy = taskActivity.workingConversationIds.has(ref.conversationId);
			const activityDetail = busy ? extractLiveDetail(live) : undefined;
			const startedAt = busy ? startedAtByConv.get(ref.conversationId) : undefined;
			return {
				ref,
				state,
				...(agent?.model ? { model: agent.model } : {}),
				usage: summarizeUsageState(usageState),
				busy,
				awaitingApproval: Boolean(approval),
				...(approval ? { approvalKind: approval.kind } : {}),
				...(busy ? { activity: formatLiveActivity(live) ?? "working" } : {}),
				...(activityDetail ? { activityDetail } : {}),
				...(startedAt !== undefined ? { startedAt } : {}),
			};
		}),
	);
}

export async function getPrDetails(
	core: ShepherdCore,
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
	const ref = await core.self.resolvePr(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);

	const [state, agent, usageState, live, page, approvals] = await Promise.all([
		core.harness.snapshot(PrStateDoc, ref.conversationId, context),
		core.harness.snapshot(AgentDoc, ref.conversationId, context),
		core.harness.snapshot(UsageDoc, ref.conversationId, context),
		core.harness.snapshot(LiveDoc, ref.conversationId, context),
		conv.entries({ order: "descending" }, 60, undefined, context),
		options?.knownApprovals !== undefined
			? Promise.resolve(options.knownApprovals)
			: core.self.listPendingApprovals(context),
	]);
	const lastPushedSha = state?.pushedCommits?.[state.pushedCommits.length - 1]?.sha;
	const agentChanges =
		options?.includeWorktreeChanges === false
			? undefined
			: await inspectWorktreeChanges({
					worktreePath: ref.worktreePath,
					baseHeadSha: state?.headSha || ref.headSha,
					...(lastPushedSha ? { lastPushedSha } : {}),
				});

	const recentMessages: TranscriptMessage[] = [];
	const orderedEntries = [...page.items].reverse();
	for (const entry of orderedEntries) {
		for (const msg of entry.model ?? []) {
			if (msg.role === "user") {
				const rawText =
					typeof msg.content === "string"
						? msg.content
						: msg.content.map((c) => (c.type === "text" ? c.text : "[image]")).join("");
				const text = compactUserPrompt(rawText);
				if (text) {
					recentMessages.push({
						role: "user",
						text,
						...(typeof msg.timestamp === "number" ? { timestamp: msg.timestamp } : {}),
					});
				}
			} else if (msg.role === "assistant") {
				const text = extractAssistantText(msg);
				const toolSummaries = msg.content
					.filter((b): b is ToolCall => b.type === "toolCall")
					.map((call) => `→ ${formatToolCallSummary(call)}`);
				const parts = [text, ...toolSummaries].filter(Boolean);
				if (parts.length > 0) {
					recentMessages.push({
						role: "assistant",
						text: parts.join("\n"),
						...(typeof msg.timestamp === "number" ? { timestamp: msg.timestamp } : {}),
					});
				}
			} else if (msg.role === "toolResult") {
				const tr = msg as ToolResultMessage;
				const preview = summarizeToolResult(tr);
				recentMessages.push({
					role: "tool",
					toolName: tr.toolName,
					isError: tr.isError,
					...(typeof tr.durationMs === "number" ? { durationMs: tr.durationMs } : {}),
					...(typeof tr.timestamp === "number" ? { timestamp: tr.timestamp } : {}),
					text: preview,
				});
			}
		}
	}

	const inferredReplies = extractFindingAgentReplies(orderedEntries);
	const enrichedState: PrState | undefined = state
		? {
				...state,
				findings: state.findings.map((f) => {
					if (f.agentResponse || !f.userResponse) return f;
					const inferred = inferredReplies.get(f.id);
					return inferred ? { ...f, agentResponse: inferred } : f;
				}),
			}
		: undefined;

	return {
		ref,
		state: enrichedState,
		model: agent?.model,
		usage: summarizeUsageState(usageState),
		live,
		recentMessages,
		pendingApproval: approvals.find((a) => a.conversationId === ref.conversationId),
		agentChanges,
		ciStatus: state?.ciStatus,
		commentsSnapshot: state?.commentsSnapshot,
	};
}

export async function listRepoRuns(
	core: ShepherdCore,
	repoIdentifier?: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<RepoRunSummaryRow[]> {
	const repo = repoIdentifier ? await core.self.resolveRepo(repoIdentifier, context) : undefined;
	const snap = await core.self.getTuiSnapshot(context);
	const runs = snap.repoRuns ?? [];
	return repo ? runs.filter((r) => r.ref.ownerRepo === repo.ownerRepo) : runs;
}

export async function getRepoRunDetails(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
	options?: {
		readonly includeWorktreeChanges?: boolean;
		readonly knownApprovals?: readonly PendingApproval[];
	},
): Promise<RepoRunDetails & { readonly agentChanges?: WorktreeChangesResult }> {
	const ref = await core.self.resolveRepoRun(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);

	const [state, agent, usageState, live, page, approvals] = await Promise.all([
		core.harness.snapshot(RepoRunDoc, ref.conversationId, context),
		core.harness.snapshot(AgentDoc, ref.conversationId, context),
		core.harness.snapshot(UsageDoc, ref.conversationId, context),
		core.harness.snapshot(LiveDoc, ref.conversationId, context),
		conv.entries({ order: "descending" }, 60, undefined, context),
		options?.knownApprovals !== undefined
			? Promise.resolve(options.knownApprovals)
			: core.self.listPendingApprovals(context),
	]);

	const agentChanges =
		options?.includeWorktreeChanges === false
			? undefined
			: await inspectWorktreeChanges({
					worktreePath: ref.worktreePath,
					baseHeadSha: state?.baseSha || ref.baseSha,
				});

	const recentMessages: TranscriptMessage[] = [];
	const orderedEntries = [...page.items].reverse();
	for (const entry of orderedEntries) {
		for (const msg of entry.model ?? []) {
			if (msg.role === "user") {
				const rawText =
					typeof msg.content === "string"
						? msg.content
						: msg.content.map((c) => (c.type === "text" ? c.text : "[image]")).join("");
				const text = compactUserPrompt(rawText);
				if (text) {
					recentMessages.push({
						role: "user",
						text,
						...(typeof msg.timestamp === "number" ? { timestamp: msg.timestamp } : {}),
					});
				}
			} else if (msg.role === "assistant") {
				const text = extractAssistantText(msg);
				const toolSummaries = msg.content
					.filter((b): b is ToolCall => b.type === "toolCall")
					.map((call) => `→ ${formatToolCallSummary(call)}`);
				const parts = [text, ...toolSummaries].filter(Boolean);
				if (parts.length > 0) {
					recentMessages.push({
						role: "assistant",
						text: parts.join("\n"),
						...(typeof msg.timestamp === "number" ? { timestamp: msg.timestamp } : {}),
					});
				}
			} else if (msg.role === "toolResult") {
				const tr = msg as ToolResultMessage;
				const preview = summarizeToolResult(tr);
				recentMessages.push({
					role: "tool",
					toolName: tr.toolName,
					isError: tr.isError,
					...(typeof tr.durationMs === "number" ? { durationMs: tr.durationMs } : {}),
					...(typeof tr.timestamp === "number" ? { timestamp: tr.timestamp } : {}),
					text: preview,
				});
			}
		}
	}

	const inferredReplies = extractFindingAgentReplies(orderedEntries);
	const enrichedState: RepoRunState | undefined = state
		? {
				...state,
				findings: state.findings.map((f) => {
					if (f.agentResponse || !f.userResponse) return f;
					const inferred = inferredReplies.get(f.id);
					return inferred ? { ...f, agentResponse: inferred } : f;
				}),
			}
		: undefined;

	const pendingApproval = approvals.find((a) => a.conversationId === ref.conversationId);
	const usage = summarizeUsageState(usageState);
	const hasAssistantReply = recentMessages.some((m) => m.role === "assistant");
	const effectiveStatus = deriveEffectiveRepoRunStatus({
		storedStatus: state?.status ?? ref.status,
		busy: Boolean(live?.run),
		awaitingApproval: Boolean(pendingApproval),
		live,
		hasTurnActivity: usage.totalTokens > 0 || hasAssistantReply,
	});
	const finalState =
		enrichedState && enrichedState.status !== effectiveStatus
			? { ...enrichedState, status: effectiveStatus }
			: enrichedState;
	const finalRef = ref.status !== effectiveStatus ? { ...ref, status: effectiveStatus } : ref;
	return {
		ref: finalRef,
		state: finalState,
		...(agent?.model ? { model: agent.model } : {}),
		usage,
		...(live ? { live } : {}),
		recentMessages,
		...(pendingApproval ? { pendingApproval } : {}),
		...(agentChanges ? { agentChanges } : {}),
	};
}
