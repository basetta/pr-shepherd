import type readline from "node:readline";
import type { ConversationId, ConversationView, ModelRef, TaskGraph } from "@earendil-works/pi-durable";
import type { SelectableModel } from "../../config.ts";
import type { AgentActivity, AgentRunRow, PendingApproval, PrSummaryRow, RepoRunSummaryRow } from "../../shepherd.ts";
import type { DiscoveredSkill } from "../../skills.ts";
import type { WatchedRepo } from "../../state.ts";
import type { TuiRuntime, TuiState } from "../state.ts";
import type { DetailSnapshot, InputPromptState, RepoDetailTab, RunTuiOptions } from "../types.ts";

/** Everything handlers and controller modules need from the running TUI. Built once in `runInteractiveTui`. */
export interface TuiContext {
	/** Sends a key through the normal key dispatcher, as if the user pressed it. */
	readonly dispatchKey: (str: string, key: readline.Key) => void;
	readonly activeModelForPicker: () => ModelRef;
	readonly activeRepoForDetail: () => WatchedRepo | undefined;
	readonly applyLiveView: (prKey: string, view: ConversationView) => void;
	readonly applyRepoRunLiveView: (runId: string, view: ConversationView) => void;
	readonly applyTaskGraph: (graph: TaskGraph) => void;
	readonly availableFilterRepos: () => string[];
	readonly availableModels: SelectableModel[];
	readonly detailFor: (row: PrSummaryRow | undefined) => DetailSnapshot | undefined;
	readonly editPendingApprovalInEditor: (pending: PendingApproval) => void;
	readonly ensurePrWatch: (prKey: string | undefined) => Promise<void>;
	readonly ensureRepoRunWatch: (runId: string | undefined) => Promise<void>;
	readonly filteredAgents: () => readonly AgentRunRow[];
	readonly filteredModels: () => SelectableModel[];
	readonly filteredRows: () => PrSummaryRow[];
	readonly finish: (action: "quit" | "repl") => void;
	readonly input: NodeJS.ReadStream;
	readonly launchRepoRun: (
		ownerRepo: string,
		taskPrompt: string,
		skills: readonly string[],
		ignoreBudget?: boolean,
	) => void;
	readonly loadSkillsForRepo: (ownerRepo: string) => Promise<readonly DiscoveredSkill[]>;
	readonly notifyIfEnabled: (title: string, message: string) => void;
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
	readonly options: RunTuiOptions;
	readonly output: NodeJS.WriteStream;
	readonly pendingApprovalFor: (row: PrSummaryRow | undefined) => PendingApproval | undefined;
	readonly recordLocalEvent: (msg: string) => void;
	readonly refreshData: () => Promise<void>;
	readonly refreshDetail: (knownApprovals?: readonly PendingApproval[] | undefined) => Promise<void>;
	readonly refreshPrDiff: (targetKey?: string | undefined) => Promise<void>;
	readonly refreshRepoRunDetail: (explicitRunId?: string | undefined) => Promise<void>;
	readonly refreshWorktreeChanges: (targetKey?: string | undefined) => Promise<void>;
	readonly render: () => void;
	readonly rt: TuiRuntime;
	readonly runAsyncAction: (label: string, fn: () => Promise<string>) => void;
	readonly runsForRepo: (ownerRepo: string | undefined) => RepoRunSummaryRow[];
	readonly scheduleDataRefresh: (delayMs?: number) => void;
	readonly scheduleDetailRefresh: (delayMs?: number) => void;
	readonly selectedAgent: () => AgentRunRow | undefined;
	readonly selectedRepoRun: () => RepoRunSummaryRow | undefined;
	readonly selectedRow: () => PrSummaryRow | undefined;
	readonly selectedWatchedRepo: () => WatchedRepo | undefined;
	readonly startPrReview: (targetKey: string, label: string, successVerb?: string) => void;
	readonly stopPrWatch: () => Promise<void>;
	readonly stopRepoRunWatch: () => Promise<void>;
	readonly submitPrompt: (state: InputPromptState) => void;
	readonly syncActivityTimers: () => void;
	readonly syncWorkingSince: (
		workingIds: ReadonlySet<ConversationId>,
		agents?: readonly AgentActivity["workingAgents"][number][] | undefined,
	) => void;
	readonly ui: TuiState;
}
