import type { Models } from "@earendil-works/pi-ai";
import type { ConversationId, HarnessOptions, LiveState, ModelRef, Storage, TaskId } from "@earendil-works/pi-durable";
import type { BudgetConfig, ShepherdConfig } from "../config.ts";
import type { GitHubAdapter, WorktreeChangesResult } from "../git.ts";
import type { SandboxNetwork } from "../sandbox/index.ts";
import type {
	ApprovalKind,
	InlineReviewComment,
	PrCiStatus,
	PrCommentsSnapshot,
	PrLifecycleStatus,
	PrState,
	RepoRunState,
	RepoRunStatus,
	ReviewEvent,
	TrackedPrRef,
	TrackedRepoRunRef,
	WatchedRepo,
} from "../state.ts";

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

export interface SandboxStatus {
	readonly configuredMode: "sbx" | "off" | "legacy";
	readonly executionKind: "sbx" | "off" | "unavailable";
	readonly network: SandboxNetwork;
	readonly notice?: string;
}

export interface ApprovalDecisionInput {
	readonly allow: boolean;
	readonly note?: string;
	readonly overrideEvent?: ReviewEvent;
	readonly overrideBody?: string;
	readonly overrideCommitMessage?: string;
	readonly overrideTitle?: string;
	readonly overrideBranchName?: string;
	readonly overrideDraft?: boolean;
}

export interface PrDetailsResult {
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
}

export interface StartRepoRunOptions {
	readonly prompt?: string;
	readonly skills?: readonly string[];
	readonly baseBranch?: string;
	readonly ignoreBudget?: boolean;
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
