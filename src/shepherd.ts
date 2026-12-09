import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Models, ModelThinkingLevel, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	AssistantEntry,
	type Conversation,
	type ConversationId,
	type ConversationWatch,
	createRegistry,
	Harness,
	type HarnessOptions,
	LiveDoc,
	type LiveState,
	type ModelRef,
	type Storage,
	type TaskId,
	type ToolTaskInput,
	UsageDoc,
	type UsageState,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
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
import { formatPrReviewMarkdown, formatRepoRunMarkdown } from "./export.ts";
import {
	type BudgetCheckResult,
	BudgetExceededError,
	buildRepoRunInitialPrompt,
	buildReviewPrompt,
	checkBudgetExceeded,
	createPrShepherdExtension,
	utcDayKey,
} from "./extension.ts";
import {
	createCliGitHubAdapter,
	type GitHubAdapter,
	inspectWorktreeChanges,
	openExternalUrl,
	type PrDiffResult,
	pruneOrphanWorktreesOnDisk,
	type RebasePrResult,
	type RerunCiResult,
	type WorktreeChangesResult,
	type WorktreeGcResult,
} from "./git.ts";
import { inferModelPricing } from "./pi-models.ts";
import { SandboxManager, type SandboxNetwork } from "./sandbox/index.ts";
import { type DiscoveredSkill, discoverSkills, loadSelectedSkills } from "./skills.ts";
import {
	type ApprovalKind,
	CreatePrApproval,
	type FindingStatus,
	type InlineReviewComment,
	type MergeMethod,
	makePrKey,
	PollNowSignal,
	PostReviewApproval,
	type PrCiStatus,
	type PrCommentsSnapshot,
	type PrFinding,
	type PrLifecycleStatus,
	type PrState,
	PrStateDoc,
	PushChangesApproval,
	pollSignalKey,
	RepoRunDoc,
	type RepoRunState,
	type RepoRunStatus,
	type ReviewEvent,
	ShepherdRegistryDoc,
	type StoredLoadedSkill,
	type TrackedPrRef,
	type TrackedRepoRunRef,
	type WatchedRepo,
} from "./state.ts";

export interface PendingApproval {
	readonly kind: ApprovalKind;
	readonly taskId: TaskId;
	readonly conversationId: ConversationId;
	readonly prKey: string;
	readonly prNumber: number;
	readonly prTitle: string;
	readonly signalKey: string;
	readonly event: ReviewEvent | "PUSH" | "CREATE_PR";
	readonly body: string;
	readonly inlineComments?: readonly InlineReviewComment[];
	readonly commitMessage?: string;
	readonly headRef?: string;
	readonly isBotBranch?: boolean;
	readonly forceWithLease?: boolean;
	readonly runId?: string;
	readonly ownerRepo?: string;
	readonly branchName?: string;
	readonly baseBranch?: string;
	readonly prDraft?: boolean;
	readonly until?: number;
}

export interface ModelUsageSummary {
	readonly model: string;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly totalTokens: number;
	readonly cost: number;
}

export interface UsageSummary {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly totalTokens: number;
	readonly totalCost: number;
	readonly byModel: readonly ModelUsageSummary[];
}

export interface PrSummaryRow {
	readonly ref: TrackedPrRef;
	readonly state: PrState | undefined;
	readonly model?: ModelRef;
	readonly usage?: UsageSummary;
	/** True when this PR's agent is actively executing (excludes paused approval gates). */
	readonly busy: boolean;
	readonly awaitingApproval: boolean;
	readonly approvalKind?: ApprovalKind;
	readonly activity?: string;
	readonly activityDetail?: string;
	readonly startedAt?: number;
}

export interface LiveTaskLike {
	readonly id: TaskId;
	readonly kind: string;
	readonly conversationId: ConversationId;
	readonly startedAt?: number;
	readonly state: {
		readonly status: string;
		readonly signals?: readonly { readonly signal: string; readonly key: string }[];
		readonly on?: readonly TaskId[];
	};
}

export interface WorkingAgentInfo {
	readonly conversationId: ConversationId;
	readonly prKey?: string;
	readonly label: string;
	readonly model?: ModelRef;
	readonly activity: string;
	readonly detail?: string;
	readonly startedAt?: number;
	readonly turns?: number;
	readonly cost?: number;
}

export interface AgentActivity {
	readonly workingCount: number;
	readonly awaitingApprovalCount: number;
	readonly polling: boolean;
	readonly workingConversationIds: ReadonlySet<ConversationId>;
	readonly workingAgents: readonly WorkingAgentInfo[];
	readonly lastPollAt?: number;
	readonly lastPollError?: string;
	readonly maxConcurrentReviews?: number;
}

export interface TranscriptMessage {
	readonly role: "user" | "assistant" | "tool";
	readonly text: string;
	readonly toolName?: string;
	readonly isError?: boolean;
	readonly durationMs?: number;
	readonly timestamp?: number;
}

export interface RepoRunSummaryRow {
	readonly ref: TrackedRepoRunRef;
	readonly state: RepoRunState | undefined;
	readonly model?: ModelRef;
	readonly usage?: UsageSummary;
	readonly busy: boolean;
	readonly awaitingApproval: boolean;
	readonly approvalKind?: ApprovalKind;
	readonly activity?: string;
	readonly activityDetail?: string;
	readonly startedAt?: number;
}

export interface RepoRunDetails {
	readonly ref: TrackedRepoRunRef;
	readonly state: RepoRunState | undefined;
	readonly model?: ModelRef;
	readonly usage: UsageSummary;
	readonly pendingApproval?: PendingApproval;
	readonly recentMessages: readonly TranscriptMessage[];
	readonly live?: LiveState;
}

export interface AgentRunRow {
	readonly kind?: "pr" | "repo";
	readonly conversationId: ConversationId;
	readonly prKey?: string;
	readonly runId?: string;
	readonly ownerRepo?: string;
	readonly repoShort?: string;
	readonly prNumber?: number;
	readonly skills?: readonly string[];
	readonly label: string;
	readonly title?: string;
	readonly status: "working" | "approval" | "idle";
	readonly prStatus?: PrLifecycleStatus;
	readonly repoRunStatus?: RepoRunStatus;
	readonly isStalled?: boolean;
	readonly retrying?: { readonly attempt: number; readonly error: string };
	readonly approvalKind?: ApprovalKind;
	readonly model?: ModelRef;
	readonly activity: string;
	readonly detail?: string;
	readonly liveSteps?: readonly string[];
	readonly startedAt?: number;
	readonly lastActivityAt?: number;
	readonly turns?: number;
	readonly usage: UsageSummary;
}

export interface RepoUsageSummary {
	readonly ownerRepo: string;
	readonly repoShort: string;
	readonly prCount: number;
	readonly totalTokens: number;
	readonly totalCost: number;
}

export interface AgentsOverview {
	readonly agents: readonly AgentRunRow[];
	readonly sessionUsage: UsageSummary;
	readonly dailyCostUsd?: number;
	readonly usageByRepo?: readonly RepoUsageSummary[];
	readonly workingCount: number;
	readonly awaitingApprovalCount: number;
	readonly stalledCount?: number;
	readonly maxConcurrentReviews?: number;
	readonly budget?: BudgetConfig;
	readonly polling: boolean;
}

export interface TuiSnapshot {
	readonly rows: PrSummaryRow[];
	readonly repos: WatchedRepo[];
	readonly repoRuns?: RepoRunSummaryRow[];
	readonly approvals: PendingApproval[];
	readonly activity: AgentActivity;
	readonly overview: AgentsOverview;
	readonly viewerLogin?: string;
}

export function summarizeUsageState(state: UsageState | undefined): UsageSummary {
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let totalTokens = 0;
	let totalCost = 0;
	const byModel: ModelUsageSummary[] = [];

	if (state) {
		for (const [model, u] of Object.entries(state.models ?? {})) {
			const inp = u.input ?? 0;
			const out = u.output ?? 0;
			const cr = u.cacheRead ?? 0;
			const cw = u.cacheWrite ?? 0;
			const tot = u.totalTokens ?? inp + out + cr + cw;
			let cost = u.cost?.total ?? 0;
			if (cost === 0 && tot > 0) {
				const rates = inferModelPricing(model);
				cost = (inp * rates.input + out * rates.output + cr * rates.cacheRead + cw * rates.cacheWrite) / 1_000_000;
			}
			inputTokens += inp;
			outputTokens += out;
			cacheReadTokens += cr;
			cacheWriteTokens += cw;
			totalTokens += tot;
			totalCost += cost;
			byModel.push({
				model,
				inputTokens: inp,
				outputTokens: out,
				cacheReadTokens: cr,
				cacheWriteTokens: cw,
				totalTokens: tot,
				cost,
			});
		}
		for (const u of Object.values(state.tools ?? {})) {
			const inp = u.input ?? 0;
			const out = u.output ?? 0;
			const cr = u.cacheRead ?? 0;
			const cw = u.cacheWrite ?? 0;
			const tot = u.totalTokens ?? inp + out + cr + cw;
			const cost = u.cost?.total ?? 0;
			inputTokens += inp;
			outputTokens += out;
			cacheReadTokens += cr;
			cacheWriteTokens += cw;
			totalTokens += tot;
			totalCost += cost;
		}
	}

	byModel.sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));

	return {
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		totalCost,
		byModel,
	};
}

const APPROVAL_SIGNAL_NAMES = new Set<string>([
	PostReviewApproval.name,
	PushChangesApproval.name,
	CreatePrApproval.name,
]);

export function isApprovalParkedTask(task: LiveTaskLike): boolean {
	if (task.kind !== "pi.tool" || task.state.status !== "sleeping") return false;
	return Boolean(task.state.signals?.some((s) => APPROVAL_SIGNAL_NAMES.has(s.signal)));
}

export function summarizeTaskActivity(tasks: readonly LiveTaskLike[]): {
	readonly workingConversationIds: ReadonlySet<ConversationId>;
	readonly awaitingApprovalConversationIds: ReadonlySet<ConversationId>;
	readonly polling: boolean;
} {
	const working = new Set<ConversationId>();
	const awaitingApproval = new Set<ConversationId>();
	let polling = false;

	const byId = new Map<TaskId, LiveTaskLike>();
	for (const t of tasks) byId.set(t.id, t);

	for (const task of tasks) {
		if (task.kind === "pr-shepherd.poller") {
			if (task.state.status === "running" || task.state.status === "pending") {
				polling = true;
			}
			continue;
		}

		if (isApprovalParkedTask(task)) {
			awaitingApproval.add(task.conversationId);
			continue;
		}

		const status = task.state.status;
		if (status === "running" || status === "pending" || status === "completing") {
			working.add(task.conversationId);
			continue;
		}

		if (status === "sleeping") {
			if (task.kind === "pi.generation" || task.kind === "pi.compaction" || task.kind === "pi.tool") {
				working.add(task.conversationId);
			}
			continue;
		}

		if (status === "waiting") {
			const waited = task.state.on ?? [];
			const hasNonApprovalChild = waited.some((childId) => {
				const child = byId.get(childId);
				return child !== undefined && !isApprovalParkedTask(child);
			});
			if (hasNonApprovalChild) {
				working.add(task.conversationId);
			}
		}
	}

	for (const convId of working) {
		awaitingApproval.delete(convId);
	}

	return {
		workingConversationIds: working,
		awaitingApprovalConversationIds: awaitingApproval,
		polling,
	};
}

export function formatLiveActivity(live: LiveState | undefined): string | undefined {
	if (!live?.run) return undefined;
	const activeTools = (live.tools ?? []).filter((t) => t.status === "running" || t.status === "pending");
	if (activeTools.length > 0) {
		return `running ${activeTools.map((t) => t.name).join(", ")}`;
	}
	if (live.compactions && live.compactions.length > 0) {
		return "compacting";
	}
	if (live.generation?.retry) {
		return `retrying (attempt ${live.generation.attempt})`;
	}
	const turn = live.run.turns > 0 ? `turn ${live.run.turns}` : "starting";
	return live.generation?.message ? `streaming (${turn})` : `thinking (${turn})`;
}

export function extractLiveDetail(live: LiveState | undefined): string | undefined {
	if (!live?.run) return undefined;
	// Prefer latest output line from an active running tool
	for (const tool of live.tools ?? []) {
		if ((tool.status === "running" || tool.status === "pending") && tool.output) {
			const lastLine = lastNonEmptyLine(tool.output);
			if (lastLine) return `${tool.name}: ${lastLine}`;
		}
	}
	const partial = live.generation?.message as AssistantMessage | undefined;
	if (partial) {
		const text = extractAssistantText(partial);
		const lastText = lastNonEmptyLine(text);
		if (lastText) return lastText;

		const thinking = partial.content.flatMap((block) => (block.type === "thinking" ? [block.thinking] : [])).join("");
		const lastThinking = lastNonEmptyLine(thinking);
		if (lastThinking) return `thinking: ${lastThinking}`;
	}
	if (live.generation?.retry?.error) {
		return `retry: ${lastNonEmptyLine(live.generation.retry.error) ?? live.generation.retry.error}`;
	}
	return undefined;
}

export function extractLiveSteps(live: LiveState | undefined, maxSteps = 4): string[] {
	if (!live?.run) return [];
	const steps: string[] = [];
	if (live.generation?.retry?.error) {
		const err = lastNonEmptyLine(live.generation.retry.error) ?? live.generation.retry.error;
		steps.push(`retry #${live.generation.attempt}: ${err}`);
	}
	for (const tool of (live.tools ?? []).slice(-3)) {
		const mark =
			tool.status === "running" || tool.status === "pending"
				? "⚙"
				: tool.status === "waiting" || tool.status === "sleeping"
					? "⏳"
					: "✓";
		const out = tool.output ? lastNonEmptyLine(tool.output) : undefined;
		steps.push(out ? `${mark} ${tool.name}: ${out}` : `${mark} ${tool.name} (${tool.status})`);
	}
	const partial = live.generation?.message as AssistantMessage | undefined;
	if (partial) {
		const textLines = extractAssistantText(partial)
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);
		for (const line of textLines.slice(-2)) {
			steps.push(line.length > 140 ? `${line.slice(0, 139)}…` : line);
		}
		if (textLines.length === 0) {
			const thinking = partial.content.flatMap((block) => (block.type === "thinking" ? [block.thinking] : [])).join("");
			const lastThinking = lastNonEmptyLine(thinking);
			if (lastThinking) steps.push(`thinking: ${lastThinking}`);
		}
	}
	return steps.slice(-maxSteps);
}

function lastNonEmptyLine(text: string): string | undefined {
	const lines = text
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	const last = lines[lines.length - 1];
	if (!last) return undefined;
	return last.length > 160 ? `${last.slice(0, 159)}…` : last;
}

export function resolvePrUrl(ref: Pick<TrackedPrRef, "ownerRepo" | "number" | "url">): string {
	return ref.url?.trim() || `https://github.com/${ref.ownerRepo}/pull/${ref.number}`;
}

export interface SandboxStatus {
	readonly configuredMode: "sbx" | "off" | "legacy";
	readonly executionKind: "sbx" | "off" | "unavailable";
	readonly network: SandboxNetwork;
	readonly notice?: string;
}

export interface OpenShepherdOptions {
	readonly config: ShepherdConfig;
	readonly models: Models;
	readonly storage?: Storage;
	readonly adapter?: GitHubAdapter;
	readonly now?: () => number;
	readonly onEvent?: (message: string) => void;
	readonly onReport?: HarnessOptions["onReport"];
	readonly startPoller?: boolean;
	readonly resumeTasks?: boolean;
	readonly registerInitialRepos?: boolean;
	readonly prepareSandbox?: boolean;
}

export class PrShepherd {
	readonly harness: Harness;
	readonly config: ShepherdConfig;
	readonly adapter: GitHubAdapter;
	readonly #root: Conversation;
	readonly #pollerTask: ReturnType<typeof createPrShepherdExtension>["pollerTask"];
	readonly #defaultModelRef: { current: ModelRef };
	readonly #thinkingLevelRef: { current: ModelThinkingLevel | undefined };
	readonly #postCommentsRef: { current: boolean };
	readonly #budgetRef: { current: BudgetConfig | undefined };
	readonly #budgetOverrideConversations: Set<ConversationId>;
	readonly #now: () => number;
	readonly #onEvent?: (message: string) => void;
	readonly #configSources: {
		model: ConfigValueSource;
		thinkingLevel: ConfigValueSource;
		postComments: ConfigValueSource;
	};
	readonly #sandbox?: SandboxManager;
	readonly #hadPriorPollCycles: boolean;
	#started: boolean;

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
		this.#root = root;
		this.config = config;
		this.adapter = adapter;
		this.#pollerTask = pollerTask;
		this.#defaultModelRef = defaultModelRef;
		this.#thinkingLevelRef = thinkingLevelRef;
		this.#postCommentsRef = postCommentsRef;
		this.#budgetRef = budgetRef;
		this.#budgetOverrideConversations = budgetOverrideConversations;
		this.#now = now;
		this.#onEvent = onEvent;
		this.#configSources = configSources;
		this.#sandbox = sandbox;
		this.#hadPriorPollCycles = hadPriorPollCycles;
		this.#started = started;
	}

	sandboxNotice(): string | undefined {
		return this.#sandbox?.startupNotice;
	}

	getSandboxStatus(): SandboxStatus {
		const network = this.config.sandboxNetwork ?? "deny";
		if (!this.#sandbox) {
			return {
				configuredMode: "legacy",
				executionKind: "off",
				network,
			};
		}
		const notice = this.#sandbox.startupNotice;
		return {
			configuredMode: this.config.sandbox ?? "sbx",
			executionKind: this.#sandbox.executionKind(),
			network,
			...(notice ? { notice } : {}),
		};
	}

	async start(context: Context = BACKGROUND_CONTEXT): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		if (this.#sandbox) await this.#sandbox.prepare();
		this.harness.resume();
		for (const repoPath of this.config.initialRepos) {
			await this.addRepo(repoPath, context);
		}
		await this.ensurePollerRunning(context);
		if (this.#hadPriorPollCycles) {
			this.pruneOrphanWorktrees(context)
				.then((gc) => {
					if (gc.removedPaths.length > 0) {
						this.#onEvent?.(`Pruned ${gc.removedPaths.length} orphaned worktree(s) from ${this.config.worktreesDir}`);
					}
				})
				.catch(() => {});
		}
	}

	async releasePrSandbox(prKey: string): Promise<void> {
		await this.#sandbox?.releasePr(prKey);
	}

	async releaseRunSandbox(runId: string): Promise<void> {
		await this.#sandbox?.releaseRun(runId);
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
					return await s.#getBudgetUsageSnapshot(conversationId, ctx);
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

	async pruneOrphanWorktrees(context: Context = BACKGROUND_CONTEXT): Promise<WorktreeGcResult> {
		const reg = await this.harness.snapshot(ShepherdRegistryDoc, context);
		const activeWorktreePaths = new Set<string>();
		for (const ref of Object.values(reg?.prs ?? {})) {
			if (ref.worktreePath) activeWorktreePaths.add(ref.worktreePath);
		}
		for (const run of Object.values(reg?.repoRuns ?? {})) {
			if (run.worktreePath) activeWorktreePaths.add(run.worktreePath);
		}
		const watchedRepoPaths = Object.values(reg?.repos ?? {}).map((r) => r.localPath);
		return await pruneOrphanWorktreesOnDisk({
			worktreesDir: this.config.worktreesDir,
			activeWorktreePaths,
			watchedRepoPaths,
		});
	}

	getDefaultModel(ownerRepo?: string): ModelRef {
		const ov = resolveRepoOverride(this.config.repoOverrides, ownerRepo);
		return ov?.model ?? this.#defaultModelRef.current;
	}

	getThinkingLevel(ownerRepo?: string): ModelThinkingLevel | undefined {
		const ov = resolveRepoOverride(this.config.repoOverrides, ownerRepo);
		return ov?.thinkingLevel ?? this.#thinkingLevelRef.current;
	}

	getFiltersForRepo(ownerRepo: string): PrFilterConfig | undefined {
		const ov = resolveRepoOverride(this.config.repoOverrides, ownerRepo);
		return mergePrFilters(this.config.filters, ov?.filters);
	}

	getRepoOverrides(): Readonly<Record<string, RepoOverrideConfig>> {
		return this.config.repoOverrides ?? {};
	}

	async setThinkingLevel(
		level: ModelThinkingLevel | undefined,
		context: Context = BACKGROUND_CONTEXT,
		options?: { readonly applyToExistingPrs?: boolean },
	): Promise<ModelThinkingLevel | undefined> {
		this.#thinkingLevelRef.current = level;
		this.#configSources.thinkingLevel = level
			? "sqlite (persisted override)"
			: (this.config.configSources?.thinkingLevel ?? "auto");
		await this.#root.commit(async (tx) => {
			const doc = await tx.doc(ShepherdRegistryDoc);
			if (level) {
				doc.thinkingLevel = level;
			} else {
				delete doc.thinkingLevel;
			}
		}, context);
		await this.#root.configure({ thinkingLevel: level ?? null }, context);
		if (options?.applyToExistingPrs !== false) {
			const reg = await this.harness.snapshot(ShepherdRegistryDoc, context);
			for (const ref of Object.values(reg?.prs ?? {})) {
				const conv = await this.harness.conversation(ref.conversationId, context);
				await conv?.configure({ thinkingLevel: level ?? null }, context);
			}
		}
		return level;
	}

	getConfigSources(): ShepherdConfigSources {
		return { ...this.#configSources };
	}

	getPostComments(ownerRepo?: string): boolean {
		const ov = resolveRepoOverride(this.config.repoOverrides, ownerRepo);
		return ov?.postComments !== undefined ? ov.postComments : this.#postCommentsRef.current;
	}

	async setPostComments(enabled: boolean, context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
		this.#postCommentsRef.current = enabled;
		this.#configSources.postComments = "sqlite (persisted override)";
		await this.#root.commit(async (tx) => {
			const doc = await tx.doc(ShepherdRegistryDoc);
			doc.postComments = enabled;
		}, context);
		return enabled;
	}

	async ensurePollerRunning(context: Context = BACKGROUND_CONTEXT): Promise<TaskId> {
		const reg = await this.harness.snapshot(ShepherdRegistryDoc, context);
		if (reg?.pollerTaskId) {
			const existing = await this.harness.getTask(reg.pollerTaskId, context);
			if (existing && existing.state.status !== "terminal") {
				return reg.pollerTaskId;
			}
		}

		return await this.#root.commit(async (tx) => {
			const taskId = await tx.createTask(
				this.#pollerTask,
				{},
				{
					ownership: { kind: "conversation" },
					background: true,
				},
			);
			const doc = await tx.doc(ShepherdRegistryDoc);
			doc.pollerTaskId = taskId;
			return taskId;
		}, context);
	}

	async addRepo(localRepoPath: string, context: Context = BACKGROUND_CONTEXT): Promise<WatchedRepo> {
		const expanded = localRepoPath.startsWith("~/")
			? path.join(os.homedir(), localRepoPath.slice(2))
			: localRepoPath === "~"
				? os.homedir()
				: localRepoPath;
		const resolved = path.resolve(expanded);
		const ownerRepo = await this.adapter.resolveOwnerRepo(resolved);
		return await this.#root.commit(async (tx) => {
			const doc = await tx.doc(ShepherdRegistryDoc);
			const entry: WatchedRepo = {
				ownerRepo,
				localPath: resolved,
				addedAt: Date.now(),
			};
			doc.repos[ownerRepo] = entry;
			return entry;
		}, context);
	}

	async listRepos(context: Context = BACKGROUND_CONTEXT): Promise<WatchedRepo[]> {
		const reg = await this.harness.snapshot(ShepherdRegistryDoc, context);
		return Object.values(reg?.repos ?? {});
	}

	async getViewerLogin(context: Context = BACKGROUND_CONTEXT): Promise<string | undefined> {
		const reg = await this.harness.snapshot(ShepherdRegistryDoc, context);
		if (reg?.viewerLogin) return reg.viewerLogin;
		const firstRepo = Object.values(reg?.repos ?? {})[0];
		if (!firstRepo || !this.adapter.getViewerLogin) return undefined;
		try {
			const detected = await this.adapter.getViewerLogin(firstRepo.localPath);
			if (!detected?.trim()) return undefined;
			const login = detected.trim();
			await this.#root.commit(async (tx) => {
				const doc = await tx.doc(ShepherdRegistryDoc);
				doc.viewerLogin = login;
				return undefined;
			}, context);
			return login;
		} catch {
			return undefined;
		}
	}

	async removeRepo(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<WatchedRepo> {
		const trimmed = identifier.trim();
		const resolvedPath = path.resolve(
			trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed === "~" ? os.homedir() : trimmed,
		);
		const reg = await this.harness.snapshot(ShepherdRegistryDoc, context);
		const repos = Object.values(reg?.repos ?? {});
		const target = repos.find(
			(r) =>
				r.ownerRepo === trimmed ||
				r.ownerRepo.toLowerCase() === trimmed.toLowerCase() ||
				r.ownerRepo.split("/")[1]?.toLowerCase() === trimmed.toLowerCase() ||
				path.resolve(r.localPath) === resolvedPath,
		);
		if (!target) {
			throw new Error(`No watched repo matching "${identifier}".`);
		}
		await this.#root.commit(async (tx) => {
			const doc = await tx.doc(ShepherdRegistryDoc);
			delete doc.repos[target.ownerRepo];
		}, context);
		return target;
	}

	async triggerPoll(reason = "manual", context: Context = BACKGROUND_CONTEXT): Promise<string> {
		const taskId = await this.ensurePollerRunning(context);
		const reg = await this.harness.snapshot(ShepherdRegistryDoc, context);
		const key = pollSignalKey(reg?.pollCycle ?? 0);
		const result = await this.harness.signal(taskId, PollNowSignal, key, { reason }, context);
		return result;
	}

	async getAgentActivity(context: Context = BACKGROUND_CONTEXT): Promise<AgentActivity> {
		const [reg, inspection] = await Promise.all([
			this.harness.snapshot(ShepherdRegistryDoc, context),
			this.harness.inspect(context),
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
				this.harness.snapshot(LiveDoc, conversationId, context),
				this.harness.snapshot(PrStateDoc, conversationId, context),
				this.harness.snapshot(AgentDoc, conversationId, context),
				this.harness.snapshot(UsageDoc, conversationId, context),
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
			maxConcurrentReviews: this.config.maxConcurrentReviews ?? 3,
		};
	}

	async getTuiSnapshot(context: Context = BACKGROUND_CONTEXT): Promise<TuiSnapshot> {
		const [reg, inspection, rawSessionUsage] = await Promise.all([
			this.harness.snapshot(ShepherdRegistryDoc, context),
			this.harness.inspect(context),
			this.harness.usage(context),
		]);
		const approvals = await this.#extractPendingApprovals(inspection, context);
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
					this.harness.snapshot(PrStateDoc, conversationId, context),
					this.harness.snapshot(RepoRunDoc, conversationId, context),
					this.harness.snapshot(LiveDoc, conversationId, context),
					this.harness.snapshot(AgentDoc, conversationId, context),
					this.harness.snapshot(UsageDoc, conversationId, context),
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
			maxConcurrentReviews: this.config.maxConcurrentReviews ?? 3,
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

			const title =
				ref?.title ?? prState?.title ?? (isRepoRun ? repoRunState?.taskPrompt || runRef?.prompt : undefined);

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
		const todayKey = utcDayKey(this.#now());
		const dailyCostUsd =
			reg?.dailySpend?.date === todayKey
				? Math.max(0, sessionUsage.totalCost - reg.dailySpend.baselineSessionCostUsd)
				: 0;
		const activeBudget = this.#budgetRef.current;
		const overview: AgentsOverview = {
			agents,
			sessionUsage,
			dailyCostUsd,
			...(usageByRepo.length > 0 ? { usageByRepo } : {}),
			workingCount: summary.workingConversationIds.size,
			awaitingApprovalCount: summary.awaitingApprovalConversationIds.size,
			stalledCount,
			maxConcurrentReviews: this.config.maxConcurrentReviews ?? 3,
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

	async getAgentsOverview(context: Context = BACKGROUND_CONTEXT): Promise<AgentsOverview> {
		return (await this.getTuiSnapshot(context)).overview;
	}

	async listPrs(context: Context = BACKGROUND_CONTEXT): Promise<PrSummaryRow[]> {
		const [reg, inspection] = await Promise.all([
			this.harness.snapshot(ShepherdRegistryDoc, context),
			this.harness.inspect(context),
		]);
		const approvals = await this.#extractPendingApprovals(inspection, context);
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
					this.harness.snapshot(PrStateDoc, ref.conversationId, context),
					this.harness.snapshot(LiveDoc, ref.conversationId, context),
					this.harness.snapshot(AgentDoc, ref.conversationId, context),
					this.harness.snapshot(UsageDoc, ref.conversationId, context),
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

	async openPr(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
		opener: (url: string) => Promise<void> = openExternalUrl,
	): Promise<{ readonly ref: TrackedPrRef; readonly url: string }> {
		const ref = await this.resolvePr(identifier, context);
		const url = resolvePrUrl(ref);
		await opener(url);
		return { ref, url };
	}

	async resolvePr(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedPrRef> {
		const reg = await this.harness.snapshot(ShepherdRegistryDoc, context);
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

	async #dismissParkedApprovalForConv(
		conversationId: ConversationId,
		note: string,
		context: Context,
	): Promise<boolean> {
		const approvals = await this.listPendingApprovals(context);
		const parked = approvals.find((a) => a.conversationId === conversationId);
		if (!parked) return false;
		const signalToken =
			parked.kind === "push"
				? PushChangesApproval
				: parked.kind === "create_pr"
					? CreatePrApproval
					: PostReviewApproval;
		const sigResult = await this.harness.signal(
			parked.taskId,
			signalToken,
			parked.signalKey,
			{ allow: false, note },
			context,
		);
		return sigResult === "delivered";
	}

	async markCommentsSeen(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
		const ref = await this.resolvePr(identifier, context);
		let cleared = false;
		await this.#root.commit(async (tx) => {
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

	getBudget(): BudgetConfig | undefined {
		return this.#budgetRef.current;
	}

	async setBudget(
		next: BudgetConfig | undefined,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<BudgetConfig | undefined> {
		const cleanPositive = (v: number | undefined): number | undefined =>
			typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
		const maxCostPerPr = cleanPositive(next?.maxCostPerPr);
		const maxCostPerRun = cleanPositive(next?.maxCostPerRun);
		const maxDailyCost = cleanPositive(next?.maxDailyCost);
		const maxSessionCost = cleanPositive(next?.maxSessionCost);
		const normalized: BudgetConfig | undefined =
			maxCostPerPr !== undefined ||
			maxCostPerRun !== undefined ||
			maxDailyCost !== undefined ||
			maxSessionCost !== undefined
				? {
						...(maxCostPerPr !== undefined ? { maxCostPerPr } : {}),
						...(maxCostPerRun !== undefined ? { maxCostPerRun } : {}),
						...(maxDailyCost !== undefined ? { maxDailyCost } : {}),
						...(maxSessionCost !== undefined ? { maxSessionCost } : {}),
					}
				: undefined;
		this.#budgetRef.current = normalized;
		this.#budgetOverrideConversations.clear();
		await this.#root.commit(async (tx) => {
			const reg = await tx.doc(ShepherdRegistryDoc);
			if (normalized) {
				reg.budget = { ...normalized };
			} else {
				delete reg.budget;
			}
			return undefined;
		}, context);
		return normalized;
	}

	async #getBudgetUsageSnapshot(
		conversationId: ConversationId | undefined,
		context: Context,
	): Promise<{
		readonly sessionCostUsd: number;
		readonly dailyCostUsd: number;
		readonly prCostUsd: number;
		readonly runCostUsd?: number;
	}> {
		const [rawSession, rawConv, repoRunDoc, reg] = await Promise.all([
			this.harness.usage(context),
			conversationId ? this.harness.snapshot(UsageDoc, conversationId, context) : Promise.resolve(undefined),
			conversationId ? this.harness.snapshot(RepoRunDoc, conversationId, context) : Promise.resolve(undefined),
			this.harness.snapshot(ShepherdRegistryDoc, context),
		]);
		const sessionCostUsd = summarizeUsageState(rawSession).totalCost;
		const convCostUsd = summarizeUsageState(rawConv).totalCost;
		const isRepoRun = Boolean(repoRunDoc?.id);
		const todayKey = utcDayKey(this.#now());

		let dailyCostUsd: number;
		if (reg?.dailySpend?.date === todayKey) {
			dailyCostUsd = Math.max(0, sessionCostUsd - reg.dailySpend.baselineSessionCostUsd);
		} else {
			// New UTC day rolled over while running — anchor today's baseline to current cumulative spend.
			dailyCostUsd = 0;
			await this.#root
				.commit(async (tx) => {
					const doc = await tx.doc(ShepherdRegistryDoc);
					if (doc.dailySpend?.date !== todayKey) {
						doc.dailySpend = {
							date: todayKey,
							baselineSessionCostUsd: sessionCostUsd,
						};
					}
					return undefined;
				}, context)
				.catch(() => {});
		}
		return isRepoRun
			? { sessionCostUsd, dailyCostUsd, prCostUsd: 0, runCostUsd: convCostUsd }
			: { sessionCostUsd, dailyCostUsd, prCostUsd: convCostUsd };
	}

	async getDailyCostUsd(context: Context = BACKGROUND_CONTEXT): Promise<number> {
		const snapshot = await this.#getBudgetUsageSnapshot(undefined, context);
		return snapshot.dailyCostUsd;
	}

	async getBudgetStatus(identifier?: string, context: Context = BACKGROUND_CONTEXT): Promise<BudgetCheckResult> {
		const activeBudget = this.#budgetRef.current;
		if (!activeBudget) return { exceeded: false };
		const convId = identifier ? (await this.resolvePr(identifier, context)).conversationId : undefined;
		const usage = await this.#getBudgetUsageSnapshot(convId, context);
		return checkBudgetExceeded(activeBudget, usage);
	}

	async reviewPr(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
		options?: { readonly ignoreBudget?: boolean },
	): Promise<TrackedPrRef> {
		return await this.reviewPrNow(identifier, context, options);
	}

	async reviewPrNow(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
		options?: { readonly ignoreBudget?: boolean },
	): Promise<TrackedPrRef> {
		const ref = await this.resolvePr(identifier, context);
		const activeBudget = this.#budgetRef.current;
		if (options?.ignoreBudget) {
			this.#budgetOverrideConversations.add(ref.conversationId);
		} else {
			this.#budgetOverrideConversations.delete(ref.conversationId);
			if (activeBudget) {
				const usage = await this.#getBudgetUsageSnapshot(ref.conversationId, context);
				const budgetCheck = checkBudgetExceeded(activeBudget, usage);
				if (budgetCheck.exceeded) {
					throw new BudgetExceededError(budgetCheck);
				}
			}
		}
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);

		// Unpark any stale approval gate so the manual re-review executes immediately instead of queuing behind it.
		await this.#dismissParkedApprovalForConv(
			ref.conversationId,
			"Human requested a fresh review run for this PR.",
			context,
		);

		// Lazily set up the PR worktree if this PR was tracked as queued/filtered without auto-reviewing.
		let effectiveWorktreePath = ref.worktreePath;
		if (!effectiveWorktreePath) {
			effectiveWorktreePath = await this.adapter.ensureWorktree({
				localRepoPath: ref.localRepoPath,
				ownerRepo: ref.ownerRepo,
				prNumber: ref.number,
				headSha: ref.headSha,
				baseRef: ref.baseRef,
				worktreesDir: this.config.worktreesDir,
			});
			await conv.configure({ cwd: effectiveWorktreePath }, context);
		}

		await this.#root.commit(async (tx) => {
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
			this.harness.snapshot(PrStateDoc, ref.conversationId, context),
			this.getViewerLogin(context).catch(() => undefined),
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
			postComments: this.getPostComments(ref.ownerRepo),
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

	async steerPr(
		identifier: string,
		message: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly mode: "woke_approval" | "steer" | "followUp";
	}> {
		const ref = await this.resolvePr(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);
		if (ref.hasUnreadComments) {
			await this.markCommentsSeen(ref.key, context);
		}

		const prState = await this.harness.snapshot(PrStateDoc, ref.conversationId, context);
		const openFindings = (prState?.findings ?? []).filter((f) => f.status === "open");
		const openHint =
			openFindings.length > 0
				? `\n\nIf this message answers, resolves, or dismisses any currently open finding/question (${openFindings.map((f) => `${f.id}: "${f.title}"`).join("; ")}), update its status via \`record_findings\`.`
				: "";
		const effectiveMessage = `${message}${openHint}`;

		// If parked on a review/push approval gate, wake it immediately with the human's steering instruction.
		const woke = await this.#dismissParkedApprovalForConv(
			ref.conversationId,
			`Human steered this PR with new instructions (discard previous pending draft and act on this immediately):\n${effectiveMessage}`,
			context,
		);
		if (woke) {
			return { ref, mode: "woke_approval" };
		}

		const live = await this.harness.snapshot(LiveDoc, ref.conversationId, context);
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
	async abortPr(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedPrRef> {
		const ref = await this.resolvePr(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);
		await conv.abort(context);
		return ref;
	}

	/** Discard local uncommitted edits and untracked files in a PR worktree back to its tracked HEAD SHA. */
	async resetPrWorktree(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedPrRef> {
		if (!this.adapter.resetWorktree) {
			throw new Error("Configured GitHub adapter does not support resetting worktrees.");
		}
		const ref = await this.resolvePr(identifier, context);
		const state = await this.harness.snapshot(PrStateDoc, ref.conversationId, context);
		const targetSha = state?.headSha || ref.headSha;
		await this.adapter.resetWorktree({
			worktreePath: ref.worktreePath,
			targetSha,
		});
		await this.releasePrSandbox(ref.key);
		return ref;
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
		if (!this.adapter.rebasePrBranch) {
			throw new Error("Configured GitHub adapter does not support rebasing PR branches.");
		}
		const ref = await this.resolvePr(identifier, context);
		const state = await this.harness.snapshot(PrStateDoc, ref.conversationId, context);
		const expectedHeadSha = state?.headSha || ref.headSha;
		const targetBase = options?.targetBranch?.trim() || ref.baseRef;
		const result = await this.adapter.rebasePrBranch({
			worktreePath: ref.worktreePath,
			baseRef: targetBase,
			headRef: ref.headRef,
			expectedHeadSha,
			push: true,
		});

		if (result.status === "rebased") {
			await this.#root.commit(async (tx) => {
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
			await this.steerPr(
				ref.key,
				`Automatic rebase of ${ref.headRef} onto origin/${targetBase} hit merge conflicts in: ${filesList}.\nPlease inspect the conflicts, rebase onto origin/${targetBase} cleanly in the worktree (resolve conflict markers, run \`git add\` + \`git rebase --continue\`), run tests/checks, and call \`push_pr_changes\` with \`forceWithLease: true\` when ready.`,
				context,
			);
			return { ref, targetBase, result, handedToAgent: true };
		}

		return { ref, targetBase, result };
	}

	/** Merge (or enable auto-merge on) a PR on GitHub, and clean up tracking/worktree on immediate merge. */
	async mergePr(
		identifier: string,
		options?: { readonly method?: MergeMethod; readonly auto?: boolean; readonly deleteBranch?: boolean },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly output: string; readonly mergedImmediately: boolean }> {
		if (!this.adapter.mergePr) {
			throw new Error("Configured GitHub adapter does not support merging pull requests.");
		}
		const ref = await this.resolvePr(identifier, context);
		const method: MergeMethod = options?.method ?? "squash";
		const auto = Boolean(options?.auto);
		const output = await this.adapter.mergePr({
			localRepoPath: ref.localRepoPath,
			prNumber: ref.number,
			method,
			auto,
			deleteBranch: options?.deleteBranch,
		});

		if (!auto) {
			const conv = await this.harness.conversation(ref.conversationId, context);
			if (conv) {
				await conv.abort(context).catch(() => {});
			}
			await this.#root.commit(async (tx) => {
				const reg = await tx.doc(ShepherdRegistryDoc);
				const tracked = reg.prs[ref.key];
				if (tracked && tracked.conversationId === ref.conversationId) {
					delete reg.prs[ref.key];
				}
				const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
				prDoc.status = "closed";
			}, context);
			if (this.adapter.removeWorktree && ref.worktreePath) {
				await this.adapter
					.removeWorktree({ localRepoPath: ref.localRepoPath, worktreePath: ref.worktreePath })
					.catch(() => {});
			}
			await this.releasePrSandbox(ref.key);
		}

		return { ref, output, mergedImmediately: !auto };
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
		const ref = await this.resolvePr(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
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

	async setModel(
		model: ModelRef,
		context: Context = BACKGROUND_CONTEXT,
		options?: { readonly applyToExistingPrs?: boolean },
	): Promise<void> {
		this.#defaultModelRef.current = model;
		this.#configSources.model = "sqlite (persisted override)";
		await this.#root.commit(async (tx) => {
			const doc = await tx.doc(ShepherdRegistryDoc);
			doc.defaultModel = model;
		}, context);
		await this.#root.configure({ model }, context);
		if (options?.applyToExistingPrs !== false) {
			const reg = await this.harness.snapshot(ShepherdRegistryDoc, context);
			for (const ref of Object.values(reg?.prs ?? {})) {
				const conv = await this.harness.conversation(ref.conversationId, context);
				await conv?.configure({ model }, context);
			}
			for (const run of Object.values(reg?.repoRuns ?? {})) {
				const conv = await this.harness.conversation(run.conversationId, context);
				await conv?.configure({ model }, context);
			}
		}
	}

	async setPrModel(identifier: string, model: ModelRef, context: Context = BACKGROUND_CONTEXT): Promise<TrackedPrRef> {
		const ref = await this.resolvePr(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);
		await conv.configure({ model }, context);
		return ref;
	}

	async listPendingApprovals(context: Context = BACKGROUND_CONTEXT): Promise<PendingApproval[]> {
		const inspection = await this.harness.inspect(context);
		return await this.#extractPendingApprovals(inspection, context);
	}

	async #extractPendingApprovals(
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

			const conv = await this.harness.conversation(record.conversationId, context);
			if (!conv) continue;

			const [assistantEntry, prState, repoRunState] = await Promise.all([
				conv.commit((tx) => tx.entry(AssistantEntry, input.assistant), context),
				this.harness.snapshot(PrStateDoc, record.conversationId, context),
				this.harness.snapshot(RepoRunDoc, record.conversationId, context),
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
				const patchNote = this.#sandbox?.snapshotDescription(matchingSignal.key);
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
				const patchNote = this.#sandbox?.snapshotDescription(matchingSignal.key);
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
		const approvals = await this.listPendingApprovals(context);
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
			const result = await this.harness.signal(match.taskId, CreatePrApproval, match.signalKey, payload, context);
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
			const result = await this.harness.signal(match.taskId, PushChangesApproval, match.signalKey, payload, context);
			return { approval: match, result };
		}

		const payload: { allow: boolean; note?: string; overrideEvent?: string; overrideBody?: string } = {
			allow: decision.allow,
			...(decision.note !== undefined ? { note: decision.note } : {}),
			...(decision.overrideEvent !== undefined ? { overrideEvent: decision.overrideEvent } : {}),
			...(decision.overrideBody !== undefined ? { overrideBody: decision.overrideBody } : {}),
		};
		if (!decision.allow) {
			const conv = await this.harness.conversation(match.conversationId, context);
			if (conv) {
				await conv
					.commit(async (tx) => {
						const doc = await tx.doc(PrStateDoc, match.conversationId);
						delete doc.allowOneTimePostReview;
					}, context)
					.catch(() => {});
			}
		}
		const result = await this.harness.signal(match.taskId, PostReviewApproval, match.signalKey, payload, context);
		return { approval: match, result };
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
		const ref = await this.resolvePr(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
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

		const live = await this.harness.snapshot(LiveDoc, ref.conversationId, context);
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
	async approvePr(
		identifier: string,
		body = "",
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly output: string }> {
		const ref = await this.resolvePr(identifier, context);
		const output = await this.adapter.postReview({
			localRepoPath: ref.localRepoPath,
			prNumber: ref.number,
			event: "APPROVE",
			body,
		});

		const conv = await this.harness.conversation(ref.conversationId, context);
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
	async closePr(
		identifier: string,
		options?: { readonly comment?: string; readonly deleteBranch?: boolean },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly output: string }> {
		if (!this.adapter.closePr) {
			throw new Error("Configured GitHub adapter does not support closing pull requests.");
		}
		const ref = await this.resolvePr(identifier, context);
		const output = await this.adapter.closePr({
			localRepoPath: ref.localRepoPath,
			prNumber: ref.number,
			...(options?.comment ? { comment: options.comment } : {}),
			...(options?.deleteBranch ? { deleteBranch: options.deleteBranch } : {}),
		});

		const conv = await this.harness.conversation(ref.conversationId, context);
		if (conv) {
			await conv.abort(context).catch(() => {});
		}

		await this.#root.commit(async (tx) => {
			const reg = await tx.doc(ShepherdRegistryDoc);
			const tracked = reg.prs[ref.key];
			if (tracked && tracked.conversationId === ref.conversationId) {
				delete reg.prs[ref.key];
			}
			const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
			prDoc.status = "closed";
		}, context);

		if (this.adapter.removeWorktree && ref.worktreePath) {
			await this.adapter
				.removeWorktree({ localRepoPath: ref.localRepoPath, worktreePath: ref.worktreePath })
				.catch(() => {});
		}
		await this.releasePrSandbox(ref.key);

		return { ref, output };
	}

	async watchPr(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly watch: ConversationWatch;
	}> {
		const ref = await this.resolvePr(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);
		const watch = await conv.watch(context);
		return { ref, watch };
	}

	async getAgentChanges(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly changes: WorktreeChangesResult }> {
		const ref = await this.resolvePr(identifier, context);
		const state = await this.harness.snapshot(PrStateDoc, ref.conversationId, context);
		const lastPushedSha = state?.pushedCommits?.[state.pushedCommits.length - 1]?.sha;
		const changes = await inspectWorktreeChanges({
			worktreePath: ref.worktreePath,
			baseHeadSha: state?.headSha || ref.headSha,
			...(lastPushedSha ? { lastPushedSha } : {}),
		});
		return { ref, changes };
	}

	async getPrDiff(
		identifier: string,
		options?: { readonly path?: string; readonly includeLockfiles?: boolean; readonly maxBytes?: number },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly diff: PrDiffResult }> {
		const ref = await this.resolvePr(identifier, context);
		const state = await this.harness.snapshot(PrStateDoc, ref.conversationId, context);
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
		const diff = await this.adapter.getPrDiff({
			worktreePath,
			baseRef: state?.baseRef || ref.baseRef,
			headSha,
			maxBytes: options?.maxBytes ?? 180_000,
			...(options?.path ? { path: options.path } : {}),
			...(options?.includeLockfiles !== undefined ? { includeLockfiles: options.includeLockfiles } : {}),
		});
		return { ref, diff };
	}

	async getPrCiStatus(
		identifier: string,
		options?: { readonly refresh?: boolean; readonly includeLogs?: boolean },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly ciStatus: PrCiStatus }> {
		const ref = await this.resolvePr(identifier, context);
		const state = await this.harness.snapshot(PrStateDoc, ref.conversationId, context);
		if (!options?.refresh && state?.ciStatus) {
			return { ref, ciStatus: state.ciStatus };
		}

		let ciStatus: PrCiStatus;
		if (this.adapter.getPrCiStatus) {
			ciStatus = await this.adapter.getPrCiStatus(ref.localRepoPath, ref.number, {
				includeLogs: options?.includeLogs ?? true,
			});
		} else {
			const raw = await this.adapter.getPrChecksAndComments(ref.localRepoPath, ref.number);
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
		await this.#root.commit(async (tx) => {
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

	async investigateCiFailure(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly mode: "woke_approval" | "steer" | "followUp" }> {
		const { ref, ciStatus } = await this.getPrCiStatus(identifier, { refresh: true, includeLogs: true }, context);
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

		return this.steerPr(ref.key, prompt, context);
	}

	async rerunFailedCi(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly result: RerunCiResult;
		readonly checkNames: readonly string[];
	}> {
		if (!this.adapter.rerunFailedCiJobs) {
			throw new Error("Current GitHub adapter does not support re-running CI jobs.");
		}
		const { ref, ciStatus } = await this.getPrCiStatus(identifier, { refresh: true, includeLogs: false }, context);
		const failedChecks = ciStatus.checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel");
		if (failedChecks.length === 0) {
			throw new Error(`No failed or cancelled CI checks on ${ref.key}.`);
		}
		const runIds = [
			...new Set(
				failedChecks.map((c) => c.runId?.trim()).filter((id): id is string => Boolean(id && /^\d+$/.test(id))),
			),
		];
		if (runIds.length === 0) {
			throw new Error(
				`No re-runnable GitHub Actions workflow runs found among failing checks on ${ref.key} (external checks cannot be re-run via gh).`,
			);
		}
		const checkNames = failedChecks.filter((c) => c.runId && runIds.includes(c.runId)).map((c) => c.name);
		const result = await this.adapter.rerunFailedCiJobs({
			localRepoPath: ref.localRepoPath,
			runIds,
		});
		if (result.rerunIds.length > 0) {
			await this.#root.commit(async (tx) => {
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
			this.#onEvent?.(
				`Re-ran ${result.rerunIds.length} failed GitHub Actions workflow run(s) on ${ref.key} (${checkNames.slice(0, 3).join(", ")})`,
			);
		}
		return { ref, result, checkNames };
	}

	async getPrComments(
		identifier: string,
		options?: { readonly refresh?: boolean },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly comments: PrCommentsSnapshot }> {
		const ref = await this.resolvePr(identifier, context);
		const state = await this.harness.snapshot(PrStateDoc, ref.conversationId, context);
		if (!options?.refresh && state?.commentsSnapshot) {
			if (ref.hasUnreadComments || state.hasUnreadComments) {
				await this.markCommentsSeen(ref.key, context);
			}
			return { ref, comments: state.commentsSnapshot };
		}

		let snapshot: PrCommentsSnapshot;
		if (this.adapter.getPrComments) {
			snapshot = await this.adapter.getPrComments(ref.localRepoPath, ref.ownerRepo, ref.number);
		} else {
			snapshot = {
				fetchedAt: Date.now(),
				comments: [],
				error: "GitHub adapter does not support structured comment fetching.",
			};
		}

		await this.#root.commit(async (tx) => {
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

	async addressPrComment(
		identifier: string,
		commentId: string,
		instruction?: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{
		readonly ref: TrackedPrRef;
		readonly mode: "woke_approval" | "steer" | "followUp";
	}> {
		const { ref, comments } = await this.getPrComments(identifier, { refresh: false }, context);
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
		return this.steerPr(ref.key, prompt, context);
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
		const cleanBody = body.trim();
		if (!cleanBody) {
			throw new Error("Reply body cannot be empty.");
		}
		if (!this.adapter.replyToPrComment) {
			throw new Error("GitHub adapter does not support replying to PR comments.");
		}
		const { ref, comments } = await this.getPrComments(identifier, { refresh: false }, context);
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
		const output = await this.adapter.replyToPrComment({
			localRepoPath: ref.localRepoPath,
			ownerRepo: ref.ownerRepo,
			prNumber: ref.number,
			...(numericReplyTarget !== undefined ? { commentId: numericReplyTarget } : {}),
			body: cleanBody,
		});
		const refreshed = await this.getPrComments(ref.key, { refresh: true }, context);
		return { ref, output, comments: refreshed.comments };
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
		if (!this.adapter.setReviewThreadResolved) {
			throw new Error("GitHub adapter does not support resolving review threads.");
		}
		const { ref, comments } = await this.getPrComments(identifier, { refresh: false }, context);
		const target = comments.comments.find((c) => c.id === commentId);
		if (!target) {
			throw new Error(`Comment ${commentId} not found on ${ref.key}.`);
		}
		if (!target.threadId) {
			throw new Error("Only inline GitHub review threads can be resolved or unresolved.");
		}
		const nextResolved = resolved ?? !target.isResolved;
		const result = await this.adapter.setReviewThreadResolved({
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
		await this.#root.commit(async (tx) => {
			const prDoc = await tx.doc(PrStateDoc, ref.conversationId);
			prDoc.commentsSnapshot = updatedComments;
			return undefined;
		}, context);
		return { ref, threadId: result.threadId, isResolved: result.isResolved, comments: updatedComments };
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
		const ref = await this.resolvePr(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);

		const [state, agent, usageState, live, page, approvals] = await Promise.all([
			this.harness.snapshot(PrStateDoc, ref.conversationId, context),
			this.harness.snapshot(AgentDoc, ref.conversationId, context),
			this.harness.snapshot(UsageDoc, ref.conversationId, context),
			this.harness.snapshot(LiveDoc, ref.conversationId, context),
			conv.entries({ order: "descending" }, 60, undefined, context),
			options?.knownApprovals !== undefined
				? Promise.resolve(options.knownApprovals)
				: this.listPendingApprovals(context),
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

	async exportPrMarkdown(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedPrRef; readonly markdown: string }> {
		const details = await this.getPrDetails(identifier, context);
		const markdown = formatPrReviewMarkdown({
			ref: details.ref,
			state: details.state,
			pendingApproval: details.pendingApproval,
			ciStatus: details.ciStatus,
		});
		return { ref: details.ref, markdown };
	}

	async updateFindingStatus(
		identifier: string,
		findingId: string,
		status: FindingStatus,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<PrState> {
		const ref = await this.resolvePr(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for ${ref.key}`);

		await conv.commit(async (tx) => {
			const doc = await tx.doc(PrStateDoc, ref.conversationId);
			const target = doc.findings.find((f) => f.id === findingId);
			if (!target) throw new Error(`Finding "${findingId}" not found on ${ref.key}`);
			target.status = status;
		}, context);

		const updated = await this.harness.snapshot(PrStateDoc, ref.conversationId, context);
		if (!updated) throw new Error(`PR state not found for ${ref.key}`);
		return updated;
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
		const ref = await this.resolvePr(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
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
			this.getPostComments(ref.ownerRepo)
				? "- If the human is only answering a review question or clarifying scope without requesting code changes, update the addressed finding(s) via `record_findings` (including `agentResponse`) and revise your review draft via `post_github_review` if needed."
				: "- If the human is only answering a review question or clarifying scope without requesting code changes, update the addressed finding(s) via `record_findings` (including `agentResponse`). GitHub PR commenting is disabled (`postComments: false`) — do NOT call `post_github_review`.",
		].join("\n");

		// If post_github_review or push_pr_changes is currently parked on an approval gate for this PR,
		// unpark it immediately with the human's answer so the agent starts working right away.
		const approvals = await this.listPendingApprovals(context);
		const parked = approvals.find((a) => a.conversationId === ref.conversationId);
		if (parked) {
			const signalToken = parked.kind === "push" ? PushChangesApproval : PostReviewApproval;
			const sigResult = await this.harness.signal(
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

		const live = await this.harness.snapshot(LiveDoc, ref.conversationId, context);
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

	async resolveRepo(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<WatchedRepo> {
		const repos = await this.listRepos(context);
		if (repos.length === 0) {
			throw new Error("No watched repositories configured.");
		}
		const trimmed = identifier.trim();
		const lower = trimmed.toLowerCase();
		const resolvedPath = path.resolve(trimmed);

		const exact =
			repos.find((r) => r.ownerRepo.toLowerCase() === lower) ??
			repos.find((r) => r.localPath === trimmed || path.resolve(r.localPath) === resolvedPath);
		if (exact) return exact;

		const shortMatches = repos.filter((r) => {
			const shortName = r.ownerRepo.includes("/") ? r.ownerRepo.split("/")[1]! : r.ownerRepo;
			return shortName.toLowerCase() === lower;
		});
		if (shortMatches.length === 1) return shortMatches[0]!;
		if (shortMatches.length > 1) {
			throw new Error(
				`Ambiguous repository "${identifier}" (matches ${shortMatches.map((r) => r.ownerRepo).join(", ")}). Use owner/repo.`,
			);
		}

		const subMatches = repos.filter((r) => r.ownerRepo.toLowerCase().includes(lower));
		if (subMatches.length === 1) return subMatches[0]!;

		throw new Error(`Watched repository "${identifier}" not found.`);
	}

	async listRepoSkills(
		repoIdentifier?: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly repo?: WatchedRepo; readonly skills: readonly DiscoveredSkill[] }> {
		const repo = repoIdentifier ? await this.resolveRepo(repoIdentifier, context) : undefined;
		const ov = repo ? resolveRepoOverride(this.config.repoOverrides, repo.ownerRepo) : undefined;
		const skills = await discoverSkills({
			...(repo ? { repoPath: repo.localPath } : {}),
			...(this.config.skillDirs ? { skillDirs: this.config.skillDirs } : {}),
			...(this.config.skillSources ? { skillSources: this.config.skillSources } : {}),
			...(this.config.enabledSkills ? { enabledSkills: this.config.enabledSkills } : {}),
			...(this.config.disabledSkills ? { disabledSkills: this.config.disabledSkills } : {}),
			...(ov?.enabledSkills ? { repoEnabledSkills: ov.enabledSkills } : {}),
			...(ov?.defaultSkills ? { defaultSkills: ov.defaultSkills } : {}),
		});
		return { ...(repo ? { repo } : {}), skills };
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
		if (!this.adapter.ensureRepoWorktree) {
			throw new Error("Configured GitHub adapter does not support isolated repository worktrees.");
		}
		const repo = await this.resolveRepo(repoIdentifier, context);
		const ov = resolveRepoOverride(this.config.repoOverrides, repo.ownerRepo);

		const activeBudget = this.#budgetRef.current;
		if (!options.ignoreBudget && activeBudget) {
			const usage = await this.#getBudgetUsageSnapshot(undefined, context);
			const budgetCheck = checkBudgetExceeded(activeBudget, usage);
			if (budgetCheck.exceeded) {
				throw new BudgetExceededError(budgetCheck);
			}
		}

		const requestedSkillNames = options.skills !== undefined ? [...options.skills] : [...(ov?.defaultSkills ?? [])];
		let loadedSkills: StoredLoadedSkill[] = [];
		if (requestedSkillNames.length > 0) {
			const { skills: discovered } = await this.listRepoSkills(repo.ownerRepo, context);
			const loaded = await loadSelectedSkills(discovered, requestedSkillNames);
			loadedSkills = loaded.map((s) => ({
				name: s.name,
				description: s.description,
				baseDir: s.baseDir,
				filePath: s.filePath,
				body: s.body,
			}));
		}

		const trimmedPrompt = options.prompt?.trim() ?? "";
		const effectivePrompt =
			trimmedPrompt ||
			(loadedSkills.length > 0 ? `Execute the selected skill(s): ${loadedSkills.map((s) => s.name).join(", ")}.` : "");
		if (!effectivePrompt) {
			throw new Error("Provide a task prompt or select at least one skill to start a repo run.");
		}

		const baseBranch =
			options.baseBranch?.trim() ||
			ov?.defaultBranch?.trim() ||
			(this.adapter.resolveDefaultBranch ? await this.adapter.resolveDefaultBranch(repo.localPath) : "main");

		const reg = await this.harness.snapshot(ShepherdRegistryDoc, context);
		let runId = `run-${crypto.randomBytes(3).toString("hex")}`;
		while (reg?.repoRuns?.[runId]) {
			runId = `run-${crypto.randomBytes(3).toString("hex")}`;
		}

		const wt = await this.adapter.ensureRepoWorktree({
			localRepoPath: repo.localPath,
			ownerRepo: repo.ownerRepo,
			runId,
			baseBranch,
			worktreesDir: this.config.worktreesDir,
		});

		const nowMs = this.#now();
		const skillNames = loadedSkills.map((s) => s.name);
		const model = this.getDefaultModel(repo.ownerRepo);
		const thinkingLevel = this.getThinkingLevel(repo.ownerRepo);

		const conv = await this.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				init: async (tx, id) => {
					const doc = await tx.doc(RepoRunDoc, id);
					doc.id = runId;
					doc.ownerRepo = repo.ownerRepo;
					doc.localRepoPath = repo.localPath;
					doc.worktreePath = wt.worktreePath;
					doc.baseBranch = baseBranch;
					doc.baseSha = wt.baseSha;
					doc.taskPrompt = effectivePrompt;
					doc.skills = [...skillNames];
					doc.loadedSkills = loadedSkills.map((s) => ({ ...s }));
					doc.status = "running";
					doc.createdAt = nowMs;
					doc.updatedAt = nowMs;
					doc.findings = [];
				},
			},
			context,
		);
		await conv.configure(
			{
				model,
				...(thinkingLevel ? { thinkingLevel } : {}),
				cwd: wt.worktreePath,
			},
			context,
		);

		const ref: TrackedRepoRunRef = {
			id: runId,
			ownerRepo: repo.ownerRepo,
			localRepoPath: repo.localPath,
			worktreePath: wt.worktreePath,
			baseBranch,
			baseSha: wt.baseSha,
			prompt: effectivePrompt,
			skills: [...skillNames],
			conversationId: conv.id,
			status: "running",
			createdAt: nowMs,
			updatedAt: nowMs,
		};

		await this.#root.commit(async (tx) => {
			const doc = await tx.doc(ShepherdRegistryDoc);
			if (!doc.repoRuns) doc.repoRuns = {};
			doc.repoRuns[runId] = ref;
		}, context);

		if (options.ignoreBudget) {
			this.#budgetOverrideConversations.add(conv.id);
		}

		const initialPrompt = buildRepoRunInitialPrompt({
			ownerRepo: repo.ownerRepo,
			baseBranch,
			baseSha: wt.baseSha,
			skills: skillNames,
			taskPrompt: effectivePrompt,
		});

		await conv.submit(
			{
				type: "input",
				content: initialPrompt,
				whenBusy: "followUp",
			},
			context,
		);

		const state: RepoRunState = (await this.harness.snapshot(RepoRunDoc, conv.id, context)) ?? {
			id: runId,
			ownerRepo: repo.ownerRepo,
			localRepoPath: repo.localPath,
			worktreePath: wt.worktreePath,
			baseBranch,
			baseSha: wt.baseSha,
			taskPrompt: effectivePrompt,
			skills: [...skillNames],
			loadedSkills,
			status: "running",
			createdAt: nowMs,
			updatedAt: nowMs,
			findings: [],
		};

		this.#onEvent?.(
			`Started repo run ${runId} on ${repo.ownerRepo} (${skillNames.length > 0 ? skillNames.join(", ") : "no skills"})`,
		);
		return { ref, state };
	}

	async listRepoRuns(repoIdentifier?: string, context: Context = BACKGROUND_CONTEXT): Promise<RepoRunSummaryRow[]> {
		const repo = repoIdentifier ? await this.resolveRepo(repoIdentifier, context) : undefined;
		const snap = await this.getTuiSnapshot(context);
		const runs = snap.repoRuns ?? [];
		return repo ? runs.filter((r) => r.ref.ownerRepo === repo.ownerRepo) : runs;
	}

	async resolveRepoRun(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedRepoRunRef> {
		const reg = await this.harness.snapshot(ShepherdRegistryDoc, context);
		const runs = Object.values(reg?.repoRuns ?? {});
		const trimmed = identifier.trim();
		const exact =
			runs.find((r) => r.id === trimmed) ??
			runs.find((r) => String(r.conversationId) === trimmed) ??
			runs.find((r) => `${r.ownerRepo}#${r.id}` === trimmed);
		if (exact) return exact;

		const prefixMatches = runs.filter((r) => r.id.startsWith(trimmed));
		if (prefixMatches.length === 1) return prefixMatches[0]!;
		if (prefixMatches.length > 1) {
			throw new Error(`Ambiguous repo run "${identifier}" (matches ${prefixMatches.map((r) => r.id).join(", ")}).`);
		}
		throw new Error(`Repo run "${identifier}" not found.`);
	}

	async getRepoRunDetails(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
		options?: {
			readonly includeWorktreeChanges?: boolean;
			readonly knownApprovals?: readonly PendingApproval[];
		},
	): Promise<RepoRunDetails & { readonly agentChanges?: WorktreeChangesResult }> {
		const ref = await this.resolveRepoRun(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);

		const [state, agent, usageState, live, page, approvals] = await Promise.all([
			this.harness.snapshot(RepoRunDoc, ref.conversationId, context),
			this.harness.snapshot(AgentDoc, ref.conversationId, context),
			this.harness.snapshot(UsageDoc, ref.conversationId, context),
			this.harness.snapshot(LiveDoc, ref.conversationId, context),
			conv.entries({ order: "descending" }, 60, undefined, context),
			options?.knownApprovals !== undefined
				? Promise.resolve(options.knownApprovals)
				: this.listPendingApprovals(context),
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

	async watchRepoRun(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedRepoRunRef; readonly watch: ConversationWatch }> {
		const ref = await this.resolveRepoRun(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);
		const watch = await conv.watch(context);
		return { ref, watch };
	}

	async updateRepoFindingStatus(
		runIdentifier: string,
		findingId: string,
		status: FindingStatus,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<RepoRunState> {
		const ref = await this.resolveRepoRun(runIdentifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);

		const nowMs = this.#now();
		await conv.commit(async (tx) => {
			const doc = await tx.doc(RepoRunDoc, ref.conversationId);
			const target = doc.findings.find((f) => f.id === findingId);
			if (!target) throw new Error(`Finding "${findingId}" not found on repo run ${ref.id}`);
			target.status = status;
			doc.updatedAt = nowMs;
		}, context);

		const updated = await this.harness.snapshot(RepoRunDoc, ref.conversationId, context);
		if (!updated) throw new Error(`Repo run state missing for ${ref.id}`);
		return updated;
	}

	async getRepoRunChanges(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedRepoRunRef; readonly changes: WorktreeChangesResult }> {
		const ref = await this.resolveRepoRun(identifier, context);
		const state = await this.harness.snapshot(RepoRunDoc, ref.conversationId, context);
		const changes = await inspectWorktreeChanges({
			worktreePath: ref.worktreePath,
			baseHeadSha: state?.baseSha || ref.baseSha,
		});
		return { ref, changes };
	}

	async steerRepoRun(
		identifier: string,
		prompt: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedRepoRunRef; readonly mode: "woke_approval" | "steer" | "followUp" }> {
		const ref = await this.resolveRepoRun(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);

		const nowMs = this.#now();
		await this.#root.commit(async (tx) => {
			const doc = await tx.doc(RepoRunDoc, ref.conversationId);
			doc.status = "running";
			doc.updatedAt = nowMs;
			const reg = await tx.doc(ShepherdRegistryDoc);
			const tracked = reg.repoRuns?.[ref.id];
			if (tracked) {
				tracked.status = "running";
				tracked.updatedAt = nowMs;
			}
		}, context);

		const woke = await this.#dismissParkedApprovalForConv(
			ref.conversationId,
			`Human sent a new instruction:\n\n${prompt}`,
			context,
		);
		if (woke) {
			return { ref, mode: "woke_approval" };
		}

		const live = await this.harness.snapshot(LiveDoc, ref.conversationId, context);
		const mode = live?.run ? "steer" : "followUp";
		await conv.submit(
			{
				type: "input",
				content: prompt,
				whenBusy: "steer",
			},
			context,
		);
		return { ref, mode };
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
		const ref = await this.resolveRepoRun(runIdentifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);

		const nowMs = this.#now();
		const { findingInfo, otherOpen } = await conv.commit(async (tx) => {
			const doc = await tx.doc(RepoRunDoc, ref.conversationId);
			const target = doc.findings.find((f) => f.id === findingId);
			if (!target) throw new Error(`Finding "${findingId}" not found on repo run ${ref.id}`);
			target.userResponse = answer;
			delete target.agentResponse;
			doc.status = "running";
			doc.updatedAt = nowMs;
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
						"Other currently open findings on this repo run:",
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
			"- Update all affected findings via `record_repo_report` (including a concise, self-contained `agentResponse` on each addressed finding).",
			"- If the human asks to implement or fix something in the repository, make the edits directly in the isolated worktree, verify with tests/checks, update `record_repo_report`, and call `create_github_pr` (approval-gated) when ready to open a PR.",
		].join("\n");

		const woke = await this.#dismissParkedApprovalForConv(ref.conversationId, prompt, context);
		if (woke) {
			return { ref, findingId: findingInfo.id, delivery: "woke_approval" };
		}

		const live = await this.harness.snapshot(LiveDoc, ref.conversationId, context);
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

	async abortRepoRun(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedRepoRunRef> {
		const ref = await this.resolveRepoRun(identifier, context);
		await this.#dismissParkedApprovalForConv(ref.conversationId, "Human aborted this repo run.", context).catch(
			() => {},
		);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (conv) {
			await conv.abort(context).catch(() => {});
		}
		const nowMs = this.#now();
		await this.#root.commit(async (tx) => {
			const doc = await tx.doc(RepoRunDoc, ref.conversationId);
			doc.status = "aborted";
			doc.updatedAt = nowMs;
			const reg = await tx.doc(ShepherdRegistryDoc);
			const tracked = reg.repoRuns?.[ref.id];
			if (tracked) {
				tracked.status = "aborted";
				tracked.updatedAt = nowMs;
			}
		}, context);
		return ref;
	}

	async deleteRepoRun(identifier: string, context: Context = BACKGROUND_CONTEXT): Promise<TrackedRepoRunRef> {
		const ref = await this.resolveRepoRun(identifier, context);
		await this.abortRepoRun(ref.id, context).catch(() => {});
		await this.#root.commit(async (tx) => {
			const reg = await tx.doc(ShepherdRegistryDoc);
			if (reg.repoRuns) {
				delete reg.repoRuns[ref.id];
			}
		}, context);
		if (this.adapter.removeWorktree && ref.worktreePath) {
			await this.adapter
				.removeWorktree({ localRepoPath: ref.localRepoPath, worktreePath: ref.worktreePath })
				.catch(() => {});
		}
		await this.releaseRunSandbox(ref.id);
		return ref;
	}

	async exportRepoRunMarkdown(
		identifier: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly ref: TrackedRepoRunRef; readonly markdown: string }> {
		const details = await this.getRepoRunDetails(identifier, context, { includeWorktreeChanges: false });
		const markdown = formatRepoRunMarkdown({
			ref: details.ref,
			state: details.state,
			pendingApproval: details.pendingApproval,
		});
		return { ref: details.ref, markdown };
	}

	async setRepoRunModel(
		identifier: string,
		model: ModelRef,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<TrackedRepoRunRef> {
		const ref = await this.resolveRepoRun(identifier, context);
		const conv = await this.harness.conversation(ref.conversationId, context);
		if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);
		await conv.configure({ model }, context);
		return ref;
	}

	async usage(context: Context = BACKGROUND_CONTEXT): Promise<UsageState> {
		return this.harness.usage(context);
	}

	async close(context: Context = BACKGROUND_CONTEXT): Promise<void> {
		await this.#sandbox?.shutdown().catch(() => {});
		await this.harness.close(context);
	}
}

export function extractAssistantText(message: AssistantMessage): string {
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("")
		.trim();
}

export function formatToolCallSummary(call: ToolCall): string {
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	const clip = (val: string, max = 90) => {
		const single = val.replace(/\s+/g, " ").trim();
		return single.length > max ? `${single.slice(0, max - 1)}…` : single;
	};
	switch (call.name) {
		case "bash":
			return typeof args.command === "string" ? `bash: ${clip(args.command, 100)}` : "bash";
		case "read": {
			const p = typeof args.path === "string" ? args.path : "";
			const range =
				typeof args.offset === "number"
					? ` (L${args.offset}${typeof args.limit === "number" ? `+${args.limit}` : ""})`
					: "";
			return p ? `read: ${p}${range}` : "read";
		}
		case "edit":
		case "write":
			return typeof args.path === "string" ? `${call.name}: ${args.path}` : call.name;
		case "grep_files": {
			const pat = typeof args.pattern === "string" ? `"${clip(args.pattern, 50)}"` : "";
			const p = typeof args.path === "string" ? ` in ${args.path}` : "";
			return `grep_files: ${pat}${p}`.trim();
		}
		case "list_files":
			return `list_files: ${typeof args.path === "string" && args.path ? args.path : "."}`;
		case "record_findings": {
			const count = Array.isArray(args.findings) ? args.findings.length : 0;
			return `record_findings: ${count} finding${count === 1 ? "" : "s"}`;
		}
		case "post_github_review":
			return `post_github_review: [${typeof args.event === "string" ? args.event : "COMMENT"}]`;
		case "push_pr_changes":
			return typeof args.commitMessage === "string"
				? `push_pr_changes: "${clip(args.commitMessage, 70)}"`
				: "push_pr_changes";
		default: {
			const keys = Object.keys(args);
			if (keys.length === 0) return call.name;
			return `${call.name}(${clip(JSON.stringify(args), 70)})`;
		}
	}
}

function summarizeToolResult(tr: ToolResultMessage): string {
	const raw = tr.content
		.flatMap((block) => (block.type === "text" ? [block.text] : ["[image]"]))
		.join("\n")
		.trim();
	if (!raw) return tr.isError ? "(error with no output)" : "(ok)";
	const nonEmpty = raw
		.split(/\r?\n/)
		.map((l) => l.trimEnd())
		.filter((l) => l.trim().length > 0);
	if (tr.isError) {
		return nonEmpty.slice(0, 4).join("\n").slice(0, 360);
	}
	// Noisy read/diff tools only need a compact 1-line indicator; bash/edit/write benefit from 2 lines
	const noisy = tr.toolName === "read" || tr.toolName === "get_pr_diff" || tr.toolName === "list_files";
	if (noisy) {
		const first = nonEmpty[0] ?? "(ok)";
		const truncated = first.length > 100 ? `${first.slice(0, 99)}…` : first;
		return nonEmpty.length > 1 ? `${truncated} (${nonEmpty.length} lines)` : truncated;
	}
	return nonEmpty.slice(0, 2).join(" | ").slice(0, 200);
}

export function extractFindingAgentReplies(
	orderedEntries: readonly { readonly model?: readonly unknown[] }[],
): Map<string, string> {
	const replies = new Map<string, string>();
	let activeFindingId: string | undefined;
	let activeParts: string[] = [];

	const flush = () => {
		if (activeFindingId && activeParts.length > 0) {
			replies.set(activeFindingId, activeParts.join("\n\n").trim());
		}
	};

	for (const entry of orderedEntries) {
		for (const rawMsg of entry.model ?? []) {
			if (!rawMsg || typeof rawMsg !== "object" || !("role" in rawMsg)) continue;
			const msg = rawMsg as { role?: string; content?: unknown };
			if (msg.role === "user") {
				flush();
				const rawText =
					typeof msg.content === "string"
						? msg.content
						: Array.isArray(msg.content)
							? msg.content
									.map((c: unknown) =>
										c && typeof c === "object" && (c as { type?: string }).type === "text"
											? String((c as { text?: unknown }).text ?? "")
											: "",
									)
									.join("")
							: "";
				const match = rawText.trim().match(/^Human response (?:submitted under|to) finding (\S+)\b/i);
				if (match?.[1]) {
					activeFindingId = match[1];
					activeParts = [];
					replies.delete(activeFindingId);
				} else {
					activeFindingId = undefined;
					activeParts = [];
				}
			} else if (msg.role === "assistant" && activeFindingId) {
				const text = extractAssistantText(rawMsg as AssistantMessage).trim();
				if (text) {
					activeParts.push(text);
				}
			}
		}
	}
	flush();
	return replies;
}

export function compactUserPrompt(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return "";
	const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? "";
	if (
		firstLine.startsWith("Please review PR #") ||
		firstLine.startsWith("New commits arrived on PR #") ||
		firstLine.startsWith("Review pull request ") ||
		firstLine.startsWith("A new commit was pushed to pull request ")
	) {
		return `[Auto review trigger] ${firstLine}`;
	}
	return trimmed
		.replace(/\n\nOther currently open findings\/questions[\s\S]*$/m, "")
		.replace(/\n\nStart working on this response immediately:[\s\S]*$/m, "")
		.replace(/\n\nCurrently open findings\/questions on this PR[\s\S]*$/m, "")
		.trim();
}

async function openSqliteAtPath(dbPath: string): Promise<Storage> {
	await fs.mkdir(path.dirname(dbPath), { recursive: true });
	return openNodeSqliteStorage(dbPath);
}

function computeStartedAtByConv(tasks: readonly LiveTaskLike[]): Map<ConversationId, number> {
	const map = new Map<ConversationId, number>();
	for (const task of tasks) {
		if (task.kind === "pr-shepherd.poller" || isApprovalParkedTask(task)) continue;
		if (task.startedAt === undefined) continue;
		const existing = map.get(task.conversationId);
		if (existing === undefined || task.startedAt < existing) {
			map.set(task.conversationId, task.startedAt);
		}
	}
	return map;
}

export function deriveEffectiveRepoRunStatus(options: {
	readonly storedStatus: RepoRunStatus;
	readonly busy: boolean;
	readonly awaitingApproval: boolean;
	readonly live?: LiveState;
	readonly hasTurnActivity?: boolean;
}): RepoRunStatus {
	if (options.storedStatus === "aborted") return "aborted";
	if (options.busy || options.awaitingApproval) return "running";
	if (options.live?.runFailure) return "failed";
	if (options.storedStatus === "running" && options.hasTurnActivity) return "completed";
	return options.storedStatus;
}

export { makePrKey };
