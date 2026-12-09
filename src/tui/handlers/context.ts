import type { ModelRef } from "@earendil-works/pi-durable";
import type { SelectableModel } from "../../config.ts";
import type { AgentRunRow, PendingApproval, PrSummaryRow, RepoRunSummaryRow } from "../../shepherd.ts";
import type { DiscoveredSkill } from "../../skills.ts";
import type { WatchedRepo } from "../../state.ts";
import type { TuiState } from "../state.ts";
import type { DetailSnapshot, InputPromptState, RepoDetailTab, RunTuiOptions } from "../types.ts";

/** Everything key handlers need from the running TUI. Built once in `runInteractiveTui`. */
export interface TuiContext {
	readonly options: RunTuiOptions;
	readonly activeModelForPicker: () => ModelRef;
	readonly activeRepoForDetail: () => WatchedRepo | undefined;
	readonly availableFilterRepos: () => string[];
	readonly detailFor: (row: PrSummaryRow | undefined) => DetailSnapshot | undefined;
	readonly editPendingApprovalInEditor: (pending: PendingApproval) => void;
	readonly ensurePrWatch: (prKey: string | undefined) => Promise<void>;
	readonly ensureRepoRunWatch: (runId: string | undefined) => Promise<void>;
	readonly filteredAgents: () => readonly AgentRunRow[];
	readonly filteredModels: () => SelectableModel[];
	readonly filteredRows: () => PrSummaryRow[];
	readonly finish: (action: "quit" | "repl") => void;
	readonly loadSkillsForRepo: (ownerRepo: string) => Promise<readonly DiscoveredSkill[]>;
	readonly openAgentsView: () => void;
	readonly openModelPicker: (scope: "all" | "pr") => void;
	readonly openPathInEditor: (targetPath: string, displayLabel: string, line?: number | undefined) => void;
	readonly openRepoDetail: (
		ownerRepo: string,
		opts?:
			| {
					readonly tab?: RepoDetailTab | undefined;
					readonly runId?: string | undefined;
					readonly returnMode?: "table" | "repos" | "agents" | undefined;
			  }
			| undefined,
	) => void;
	readonly openReposHub: () => void;
	readonly openSkillPicker: (
		ownerRepo: string,
		returnMode: "repos" | "repo-detail",
		preselected?: readonly string[] | undefined,
	) => void;
	readonly openWorktreeShell: (worktreePath: string, prKey: string) => void;
	readonly pendingApprovalFor: (row: PrSummaryRow | undefined) => PendingApproval | undefined;
	readonly refreshDetail: (knownApprovals?: readonly PendingApproval[] | undefined) => Promise<void>;
	readonly refreshPrDiff: (targetKey?: string | undefined) => Promise<void>;
	readonly refreshRepoRunDetail: (explicitRunId?: string | undefined) => Promise<void>;
	readonly refreshWorktreeChanges: (targetKey?: string | undefined) => Promise<void>;
	readonly render: () => void;
	readonly runAsyncAction: (label: string, fn: () => Promise<string>) => void;
	readonly runsForRepo: (ownerRepo: string | undefined) => RepoRunSummaryRow[];
	readonly scheduleDetailRefresh: (delayMs?: number) => void;
	readonly selectedAgent: () => AgentRunRow | undefined;
	readonly selectedRepoRun: () => RepoRunSummaryRow | undefined;
	readonly selectedWatchedRepo: () => WatchedRepo | undefined;
	readonly startPrReview: (targetKey: string, label: string, successVerb?: string) => void;
	readonly stopPrWatch: () => Promise<void>;
	readonly stopRepoRunWatch: () => Promise<void>;
	readonly submitPrompt: (state: InputPromptState) => void;
	readonly ui: TuiState;
}
