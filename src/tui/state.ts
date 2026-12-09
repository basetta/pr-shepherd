import type { ConversationId, ConversationWatch, DocumentWatch, TaskGraphWatch } from "@earendil-works/pi-durable";
import type { AgentActivity, AgentsOverview, PendingApproval, PrSummaryRow, RepoRunSummaryRow } from "../shepherd.ts";
import type { DiscoveredSkill } from "../skills.ts";
import type { ShepherdRegistryState, WatchedRepo } from "../state.ts";
import type {
	AgentsFilterMode,
	ChangesSubMode,
	DetailLinesMeta,
	DetailSnapshot,
	DetailTab,
	DiffLayoutMode,
	EventLogEntry,
	FilterMode,
	InputPromptState,
	RepoDetailTab,
	RepoRunDetailSnapshot,
	RunTuiOptions,
	SortMode,
	StatusFilterMode,
	TextModalState,
	ViewMode,
} from "./types.ts";
import type { HelpCategory } from "./views/events.ts";

/**
 * All mutable UI state of the interactive TUI in one place.
 * Handlers and renderers read and write fields on this object.
 */
export interface TuiState {
	mode: ViewMode;
	detailTab: DetailTab;
	changesSubMode: ChangesSubMode;
	diffLayout: DiffLayoutMode;
	filterMode: FilterMode;
	statusFilter: StatusFilterMode;
	repoFilter: string | undefined;
	sortMode: SortMode;
	searchQuery: string;
	selectedPrIndex: number;
	prScrollOffset: number;
	selectedPrKeys: Set<string>;
	zoomPane: boolean;
	selectedFindingIndex: number;
	findingScrollOffset: number;
	selectedCommentIndex: number;
	textScrollOffset: number;
	detailSearchQuery: string;
	detailSearchMatchIdx: number;
	lastDetailLinesMeta: DetailLinesMeta;
	pendingDiffJumpFile: string | undefined;
	textModal: TextModalState | undefined;
	modelPickerIndex: number;
	modelPickerReturnMode: "table" | "detail" | "agents" | "repo-detail";
	modelPickerScope: "all" | "pr";
	modelPickerTargetPrKey: string | undefined;
	modelPickerTargetRunId: string | undefined;
	modelPickerQuery: string;
	agentsFilter: AgentsFilterMode;
	agentsReturnMode: "table" | "detail" | "repos" | "repo-detail";
	selectedAgentIndex: number;
	agentsScrollOffset: number;
	eventsReturnMode: "table" | "detail" | "agents" | "repos" | "repo-detail";
	eventsScrollOffset: number;
	reposSelectedIndex: number;
	reposScrollOffset: number;
	repoDetailOwnerRepo: string | undefined;
	repoDetailTab: RepoDetailTab;
	repoDetailPrIndex: number;
	repoDetailRunIndex: number;
	repoDetailFindingIndex: number;
	repoDetailSkillIndex: number;
	repoDetailScrollOffset: number;
	repoDetailReturnMode: "repos" | "agents" | "table";
	prDetailReturnMode: "table" | "repo-detail";
	repoRunDetail: RepoRunDetailSnapshot | undefined;
	repoRunDetailSeq: number;
	repoDetailSearchQuery: string;
	repoDetailSearchMatchIdx: number;
	lastRepoDetailLinesMeta: DetailLinesMeta;
	pendingRepoDiffJumpFile: string | undefined;
	repoSkillsCache: Map<string, readonly DiscoveredSkill[]>;
	skillPickerRepo: string | undefined;
	skillPickerSkills: readonly DiscoveredSkill[];
	skillPickerQuery: string;
	skillPickerIndex: number;
	skillPickerSelected: Set<string>;
	skillPickerReturnMode: "repos" | "repo-detail";
	notifyEnabled: boolean;
	localEventLog: EventLogEntry[];
	seenApprovalTaskIds: Set<string>;
	seenCriticalFindingKeys: Set<string>;
	initializedApprovals: boolean;
	rows: PrSummaryRow[];
	watchedRepos: WatchedRepo[];
	repoRuns: RepoRunSummaryRow[];
	repoCount: number;
	watchedRepoNames: string[];
	viewerLogin: string | undefined;
	viewerLookupAttempted: boolean;
	pendingApprovals: PendingApproval[];
	agentActivity: AgentActivity;
	agentsOverview: AgentsOverview;
	detail: DetailSnapshot | undefined;
	activeDetailPrKey: string | undefined;
	availableUpdate: Awaited<NonNullable<RunTuiOptions["updateCheck"]>> | undefined;
	statusMessage: string;
	showHelpOverlay: boolean;
	helpScrollOffset: number;
	helpCategory: HelpCategory;
	helpSearchQuery: string;
	helpSearchFocused: boolean;
	promptState: InputPromptState | undefined;
	/** Command palette (Ctrl+K): query and highlighted row. `undefined` when closed. */
	palette: { query: string; index: number } | undefined;
	busyAction: boolean;
}

export interface TuiStateInit {
	readonly notifyEnabled: boolean;
	readonly eventHistory: readonly EventLogEntry[];
}

export function createTuiState(init: TuiStateInit): TuiState {
	return {
		mode: "table",
		detailTab: "findings",
		changesSubMode: "pr-diff",
		diffLayout: "unified",
		filterMode: "all",
		statusFilter: "all",
		repoFilter: undefined,
		sortMode: "default",
		searchQuery: "",
		selectedPrIndex: 0,
		prScrollOffset: 0,
		selectedPrKeys: new Set<string>(),
		zoomPane: false,
		selectedFindingIndex: 0,
		findingScrollOffset: 0,
		selectedCommentIndex: 0,
		textScrollOffset: 0,
		detailSearchQuery: "",
		detailSearchMatchIdx: 0,
		lastDetailLinesMeta: { matchLines: [], sectionLines: [] },
		pendingDiffJumpFile: undefined,
		textModal: undefined,
		modelPickerIndex: 0,
		modelPickerReturnMode: "table",
		modelPickerScope: "all",
		modelPickerTargetPrKey: undefined,
		modelPickerTargetRunId: undefined,
		modelPickerQuery: "",
		agentsFilter: "running",
		agentsReturnMode: "table",
		selectedAgentIndex: 0,
		agentsScrollOffset: 0,
		eventsReturnMode: "table",
		eventsScrollOffset: 0,
		reposSelectedIndex: 0,
		reposScrollOffset: 0,
		repoDetailOwnerRepo: undefined,
		repoDetailTab: "prs",
		repoDetailPrIndex: 0,
		repoDetailRunIndex: 0,
		repoDetailFindingIndex: 0,
		repoDetailSkillIndex: 0,
		repoDetailScrollOffset: 0,
		repoDetailReturnMode: "repos",
		prDetailReturnMode: "table",
		repoRunDetail: undefined,
		repoRunDetailSeq: 0,
		repoDetailSearchQuery: "",
		repoDetailSearchMatchIdx: 0,
		lastRepoDetailLinesMeta: { matchLines: [], sectionLines: [] },
		pendingRepoDiffJumpFile: undefined,
		repoSkillsCache: new Map<string, readonly DiscoveredSkill[]>(),
		skillPickerRepo: undefined,
		skillPickerSkills: [],
		skillPickerQuery: "",
		skillPickerIndex: 0,
		skillPickerSelected: new Set<string>(),
		skillPickerReturnMode: "repos",
		notifyEnabled: init.notifyEnabled,
		localEventLog: [...init.eventHistory],
		seenApprovalTaskIds: new Set<string>(),
		seenCriticalFindingKeys: new Set<string>(),
		initializedApprovals: false,
		rows: [],
		watchedRepos: [],
		repoRuns: [],
		repoCount: 0,
		watchedRepoNames: [],
		viewerLogin: undefined,
		viewerLookupAttempted: false,
		pendingApprovals: [],
		agentActivity: {
			workingCount: 0,
			awaitingApprovalCount: 0,
			polling: false,
			workingConversationIds: new Set(),
			workingAgents: [],
		},
		agentsOverview: {
			agents: [],
			sessionUsage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				byModel: [],
			},
			workingCount: 0,
			awaitingApprovalCount: 0,
			polling: false,
		},
		detail: undefined,
		activeDetailPrKey: undefined,
		availableUpdate: undefined,
		statusMessage: "",
		showHelpOverlay: false,
		helpScrollOffset: 0,
		helpCategory: "all",
		helpSearchQuery: "",
		helpSearchFocused: false,
		promptState: undefined,
		palette: undefined,
		busyAction: false,
	};
}

/** Long-lived runtime handles of the TUI: watches, timers, sequence counters, and lifecycle flags. */
export interface TuiRuntime {
	taskWatch: TaskGraphWatch | undefined;
	registryWatch: DocumentWatch<ShepherdRegistryState> | undefined;
	activePrWatch: ConversationWatch | undefined;
	watchedPrKey: string | undefined;
	watchSeq: number;
	activeRepoRunWatch: ConversationWatch | undefined;
	watchedRepoRunId: string | undefined;
	repoWatchSeq: number;
	refreshTimer: NodeJS.Timeout | undefined;
	detailTimer: NodeJS.Timeout | undefined;
	refreshInFlight: boolean;
	refreshQueued: boolean;
	detailSeq: number;
	detailInFlightKey: string | undefined;
	detailQueued: boolean;
	changesSeq: number;
	changesInFlightKey: string | undefined;
	prDiffSeq: number;
	prDiffInFlightKey: string | undefined;
	spinnerTimer: NodeJS.Timeout | undefined;
	workingRefreshTimer: NodeJS.Timeout | undefined;
	spinnerFrame: number;
	workingSince: Map<ConversationId, number>;
	closed: boolean;
	exitAction: "quit" | "repl";
	/** Resolves the promise that `runInteractiveTui` awaits. Set once the TUI starts. */
	resolveDone: ((action: "quit" | "repl") => void) | undefined;
}

export function createTuiRuntime(): TuiRuntime {
	return {
		taskWatch: undefined,
		registryWatch: undefined,
		activePrWatch: undefined,
		watchedPrKey: undefined,
		watchSeq: 0,
		activeRepoRunWatch: undefined,
		watchedRepoRunId: undefined,
		repoWatchSeq: 0,
		refreshTimer: undefined,
		detailTimer: undefined,
		refreshInFlight: false,
		refreshQueued: false,
		detailSeq: 0,
		detailInFlightKey: undefined,
		detailQueued: false,
		changesSeq: 0,
		changesInFlightKey: undefined,
		prDiffSeq: 0,
		prDiffInFlightKey: undefined,
		spinnerTimer: undefined,
		workingRefreshTimer: undefined,
		spinnerFrame: 0,
		workingSince: new Map<ConversationId, number>(),
		closed: false,
		exitAction: "quit",
		resolveDone: undefined,
	};
}
