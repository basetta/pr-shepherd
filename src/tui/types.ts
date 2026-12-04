import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { LiveState, ModelRef } from "@earendil-works/pi-durable";
import type { PrDiffResult, WorktreeChangesResult } from "../git.ts";
import type { LoadedPiConfig } from "../pi-models.ts";
import type { PendingApproval, PrShepherd, TranscriptMessage, UsageSummary } from "../shepherd.ts";
import type { PrCiStatus, PrCommentsSnapshot, PrFinding, RepoRunState } from "../state.ts";
import type { UpdateCheckResult } from "../update-check.ts";

export type ViewMode = "table" | "detail" | "repos" | "repo-detail" | "skills" | "models" | "agents" | "events";
export type DetailTab = "findings" | "draft" | "transcript" | "changes" | "ci" | "comments";
export type RepoDetailTab = "prs" | "runs" | "approval" | "live" | "changes" | "skills";
export type ChangesSubMode = "pr-diff" | "agent-edits";
export type DiffLayoutMode = "unified" | "side-by-side";
export type FilterMode = "all" | "attention" | "active" | "ci-fail" | "ready" | "human" | "bots" | "mine" | "requested";
export type StatusFilterMode = "all" | "working" | "approval" | "reviewing" | "reviewed" | "approved" | "queued";
export type SortMode = "default" | "updated" | "oldest" | "newest" | "findings" | "status";
export type AgentsFilterMode = "running" | "attention" | "all";

export const THINKING_LEVEL_CYCLE: readonly (ModelThinkingLevel | undefined)[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	undefined,
];

export function nextThinkingLevel(current: ModelThinkingLevel | undefined): ModelThinkingLevel | undefined {
	const idx = THINKING_LEVEL_CYCLE.indexOf(current);
	if (idx < 0) return THINKING_LEVEL_CYCLE[0];
	return THINKING_LEVEL_CYCLE[(idx + 1) % THINKING_LEVEL_CYCLE.length];
}

export interface EventLogEntry {
	readonly at: number;
	readonly message: string;
}

export interface InputPromptState {
	readonly kind:
		| "add-repo"
		| "remove-repo"
		| "search"
		| "detail-search"
		| "steer"
		| "fork"
		| "reject"
		| "answer-finding"
		| "address-comment"
		| "reply-comment"
		| "approve-pr"
		| "close-pr"
		| "merge-pr"
		| "rebase-pr"
		| "confirm-abort"
		| "confirm-reset"
		| "confirm-budget-override"
		| "set-budget"
		| "batch-steer"
		| "batch-approve-pr"
		| "confirm-batch-abort"
		| "confirm-batch-rebase"
		| "repo-run-prompt"
		| "steer-repo-run"
		| "answer-repo-finding"
		| "confirm-abort-repo-run"
		| "confirm-delete-repo-run"
		| "confirm-repo-budget-override";
	readonly label: string;
	readonly targetPrKey?: string;
	readonly targetPrKeys?: readonly string[];
	readonly targetOwnerRepo?: string;
	readonly targetRunId?: string;
	readonly targetSkills?: readonly string[];
	readonly targetPrompt?: string;
	readonly targetTaskId?: string;
	readonly targetFindingId?: string;
	readonly targetCommentId?: string;
	readonly previousValue?: string;
	value: string;
	cursor?: number;
}

export interface DetailSectionMarker {
	readonly line: number;
	readonly label: string;
}

export interface DetailLinesMeta {
	readonly matchLines: readonly number[];
	readonly sectionLines: readonly DetailSectionMarker[];
}

export interface DetailNavState {
	readonly searchQuery?: string;
	readonly activeMatchLine?: number;
	readonly selectedCommentIndex?: number;
	readonly diffLayout?: DiffLayoutMode;
	readonly onLinesMeta?: (meta: DetailLinesMeta) => void;
}

export interface TextModalState {
	readonly title: string;
	readonly subtitle?: string;
	readonly rawText: string;
	scrollOffset: number;
}

export interface DetailSnapshot {
	readonly prKey: string;
	readonly model?: ModelRef;
	readonly usage?: UsageSummary;
	readonly summary?: string;
	readonly findings: readonly PrFinding[];
	readonly pendingApproval?: PendingApproval;
	readonly recentMessages: readonly TranscriptMessage[];
	readonly live?: LiveState;
	readonly lastReviewedSha?: string;
	readonly agentChanges?: WorktreeChangesResult;
	readonly prDiff?: PrDiffResult;
	readonly ciStatus?: PrCiStatus;
	readonly commentsSnapshot?: PrCommentsSnapshot;
}

export interface RepoRunDetailSnapshot {
	readonly runId: string;
	readonly ownerRepo: string;
	readonly model?: ModelRef;
	readonly usage?: UsageSummary;
	readonly state?: RepoRunState;
	readonly pendingApproval?: PendingApproval;
	readonly recentMessages: readonly TranscriptMessage[];
	readonly live?: LiveState;
	readonly agentChanges?: WorktreeChangesResult;
}

export interface RunTuiOptions {
	readonly shepherd: PrShepherd;
	readonly models: Models;
	readonly piConfig: LoadedPiConfig;
	readonly currentModel: () => ModelRef;
	readonly onModelChanged: (model: ModelRef) => void;
	readonly subscribeEvents?: (listener: (message: string) => void) => () => void;
	readonly getEventHistory?: () => readonly EventLogEntry[];
	readonly initialNotify?: boolean;
	readonly updateCheck?: Promise<UpdateCheckResult | undefined>;
	readonly input?: NodeJS.ReadStream;
	readonly output?: NodeJS.WriteStream;
	readonly spawnShell?: (worktreePath: string, prKey: string) => { readonly status?: number | null; readonly error?: Error };
}
