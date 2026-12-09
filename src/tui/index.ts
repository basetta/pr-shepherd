import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import readline from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	ConversationId,
	ConversationView,
	ConversationWatch,
	DocumentWatch,
	LiveState,
	ModelRef,
	TaskGraph,
	TaskGraphWatch,
} from "@earendil-works/pi-durable";
import { collectAvailableModels, type SelectableModel } from "../config.ts";
import { formatApprovalMarkdown, formatFindingMarkdown } from "../export.ts";
import { formatBudgetInline, isBudgetExceededError, parseBudgetInput } from "../extension.ts";
import { openExternalUrl } from "../git.ts";
import {
	buildEditorInvocation,
	copyToClipboard,
	resolveWorktreeFilePath,
	sendDesktopNotification,
	spawnDetachedEditor,
} from "../notify.ts";
import {
	type AgentActivity,
	type AgentRunRow,
	type AgentsOverview,
	type PendingApproval,
	type PrSummaryRow,
	type RepoRunSummaryRow,
	summarizeTaskActivity,
} from "../shepherd.ts";
import type { DiscoveredSkill } from "../skills.ts";
import {
	type FindingStatus,
	type MergeMethod,
	type ReviewEvent,
	ShepherdRegistryDoc,
	type ShepherdRegistryState,
	type WatchedRepo,
} from "../state.ts";
import {
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	DIM,
	ESC,
	formatAge,
	formatCost,
	GREEN,
	RED,
	RESET,
	SPINNER_FRAMES,
	stripAnsi,
	truncateAnsi,
	truncatePlain,
	visibleLength,
	YELLOW,
} from "./ansi.ts";
import { applyPromptKey, renderInlinePromptLine } from "./prompt.ts";
import {
	BG_BRAND,
	BG_HEADER,
	FG_BORDER,
	FG_MUTED,
	FG_TEXT,
	formatCompactModel,
	joinColumns,
	renderPanel,
} from "./theme.ts";
import {
	type AgentsFilterMode,
	type ChangesSubMode,
	type DetailLinesMeta,
	type DetailSnapshot,
	type DetailTab,
	type DiffLayoutMode,
	type EventLogEntry,
	type FilterMode,
	type InputPromptState,
	nextThinkingLevel,
	type RepoDetailTab,
	type RepoRunDetailSnapshot,
	type RunTuiOptions,
	type SortMode,
	type StatusFilterMode,
	type TextModalState,
	type ViewMode,
} from "./types.ts";
import { filterAgentRows, renderAgentsPane } from "./views/agents.ts";
import { renderDetailPane } from "./views/detail.ts";
import {
	compositeFloatingBox,
	HELP_CATEGORIES,
	type HelpCategory,
	renderEventsPane,
	renderHelpModal,
	renderKeyLegend,
	renderTextModal,
} from "./views/events.ts";
import { renderModelPickerPane } from "./views/models.ts";
import { renderRepoDetailPane, renderReposHub } from "./views/repos.ts";
import { filterSkills, renderSkillPickerPane } from "./views/skills.ts";
import {
	filterPrRows,
	getEffectivePrStatus,
	renderPrFilterBar,
	renderPrSidebar,
	renderPrTable,
	renderTablePreviewPane,
	renderWorkingAgentsBanner,
	sortPrRows,
} from "./views/table.ts";

export {
	charDisplayWidth,
	colorizeAge,
	colorizeCiLogLine,
	colorizeDiffLine,
	formatAge,
	formatCost,
	formatElapsed,
	formatMergeBadge,
	formatSeverity,
	formatTokens,
	highlightSearchMatches,
	padRight,
	parseTimestampMs,
	stripAnsi,
	truncateAnsi,
	truncatePlain,
	visibleLength,
	wrapText,
} from "./ansi.ts";
export { formatInlineMarkdown, renderMarkdownLines } from "./markdown.ts";
export { applyPromptKey, renderInlinePromptLine } from "./prompt.ts";
export {
	applySelectedRowBg,
	formatCompactModel,
	joinColumns,
	type KeycapItem,
	type PanelOptions,
	padAnsiRight,
	renderKeycaps,
	renderPanel,
} from "./theme.ts";
export {
	type AgentsFilterMode,
	type ChangesSubMode,
	type DetailLinesMeta,
	type DetailNavState,
	type DetailSectionMarker,
	type DetailSnapshot,
	type DetailTab,
	type DiffLayoutMode,
	type EventLogEntry,
	type FilterMode,
	type InputPromptState,
	nextThinkingLevel,
	type RunTuiOptions,
	type SortMode,
	type StatusFilterMode,
	type TextModalState,
	THINKING_LEVEL_CYCLE,
	type ViewMode,
} from "./types.ts";
export { filterAgentRows, renderAgentsPane } from "./views/agents.ts";
export { renderDetailPane, renderSideBySideDiffLines } from "./views/detail.ts";
export {
	compositeFloatingBox,
	type FloatingBox,
	type HelpModalOptions,
	renderEventsPane,
	renderHelpModal,
	renderHelpPane,
	renderKeyLegend,
	renderTextModal,
	type TextModalOptions,
} from "./views/events.ts";
export { renderModelPickerPane } from "./views/models.ts";
export { buildRepoHubStats, renderRepoDetailPane, renderReposHub } from "./views/repos.ts";
export { filterSkills, formatSkillSourceBadge, renderSkillPickerPane } from "./views/skills.ts";
export {
	filterPrRows,
	getEffectivePrStatus,
	isBotPr,
	renderPrFilterBar,
	renderPrSidebar,
	renderPrTable,
	renderTablePreviewPane,
	renderWorkingAgentsBanner,
	sortPrRows,
} from "./views/table.ts";

export async function runInteractiveTui(options: RunTuiOptions): Promise<"quit" | "repl"> {
	const input = options.input ?? defaultInput;
	const output = options.output ?? defaultOutput;
	if (!input.isTTY || !output.isTTY) {
		throw new Error("Interactive TUI requires a TTY terminal.");
	}

	let mode: ViewMode = "table";
	let detailTab: DetailTab = "findings";
	let changesSubMode: ChangesSubMode = "pr-diff";
	let diffLayout: DiffLayoutMode = "unified";
	let filterMode: FilterMode = "all";
	let statusFilter: StatusFilterMode = "all";
	let repoFilter: string | undefined;
	let sortMode: SortMode = "default";
	let searchQuery = "";
	let selectedPrIndex = 0;
	let prScrollOffset = 0;
	const selectedPrKeys = new Set<string>();
	let zoomPane = false;
	let selectedFindingIndex = 0;
	let findingScrollOffset = 0;
	let selectedCommentIndex = 0;
	let textScrollOffset = 0;
	let detailSearchQuery = "";
	let detailSearchMatchIdx = 0;
	let lastDetailLinesMeta: DetailLinesMeta = { matchLines: [], sectionLines: [] };
	let pendingDiffJumpFile: string | undefined;
	let textModal: TextModalState | undefined;
	let modelPickerIndex = 0;
	let modelPickerReturnMode: "table" | "detail" | "agents" | "repo-detail" = "table";
	let modelPickerScope: "all" | "pr" = "all";
	let modelPickerTargetPrKey: string | undefined;
	let modelPickerTargetRunId: string | undefined;
	let modelPickerQuery = "";
	let agentsFilter: AgentsFilterMode = "running";
	let agentsReturnMode: "table" | "detail" | "repos" | "repo-detail" = "table";
	let selectedAgentIndex = 0;
	let agentsScrollOffset = 0;
	let eventsReturnMode: "table" | "detail" | "agents" | "repos" | "repo-detail" = "table";
	let eventsScrollOffset = 0;
	let reposSelectedIndex = 0;
	let reposScrollOffset = 0;
	let repoDetailOwnerRepo: string | undefined;
	let repoDetailTab: RepoDetailTab = "prs";
	let repoDetailPrIndex = 0;
	let repoDetailRunIndex = 0;
	let repoDetailFindingIndex = 0;
	let repoDetailSkillIndex = 0;
	let repoDetailScrollOffset = 0;
	let repoDetailReturnMode: "repos" | "agents" | "table" = "repos";
	let prDetailReturnMode: "table" | "repo-detail" = "table";
	let repoRunDetail: RepoRunDetailSnapshot | undefined;
	let repoRunDetailSeq = 0;
	let repoDetailSearchQuery = "";
	let repoDetailSearchMatchIdx = 0;
	let lastRepoDetailLinesMeta: DetailLinesMeta = { matchLines: [], sectionLines: [] };
	let pendingRepoDiffJumpFile: string | undefined;
	const repoSkillsCache = new Map<string, readonly DiscoveredSkill[]>();
	let skillPickerRepo: string | undefined;
	let skillPickerSkills: readonly DiscoveredSkill[] = [];
	let skillPickerQuery = "";
	let skillPickerIndex = 0;
	const skillPickerSelected = new Set<string>();
	let skillPickerReturnMode: "repos" | "repo-detail" = "repos";
	let notifyEnabled = Boolean(options.initialNotify);
	const localEventLog: EventLogEntry[] = [...(options.getEventHistory?.() ?? [])];
	let seenApprovalTaskIds = new Set<string>();
	let seenCriticalFindingKeys = new Set<string>();
	let initializedApprovals = false;

	const recordLocalEvent = (msg: string) => {
		const clean = stripAnsi(msg)
			.replace(/[\r\n]+/g, " ")
			.trim();
		if (!clean) return;
		localEventLog.push({ at: Date.now(), message: clean });
		if (localEventLog.length > 200) {
			localEventLog.splice(0, localEventLog.length - 200);
		}
	};

	const notifyIfEnabled = (title: string, message: string) => {
		if (!notifyEnabled) return;
		sendDesktopNotification({
			title,
			message,
			bell: output.isTTY,
			writeBell: () => {
				if (output.isTTY) output.write("\x07");
			},
		});
	};

	let rows: PrSummaryRow[] = [];
	let watchedRepos: WatchedRepo[] = [];
	let repoRuns: RepoRunSummaryRow[] = [];
	let repoCount = 0;
	let watchedRepoNames: string[] = [];
	let viewerLogin: string | undefined;
	let viewerLookupAttempted = false;
	let pendingApprovals: PendingApproval[] = [];
	let agentActivity: AgentActivity = {
		workingCount: 0,
		awaitingApprovalCount: 0,
		polling: false,
		workingConversationIds: new Set(),
		workingAgents: [],
	};
	let agentsOverview: AgentsOverview = {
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
	};
	let detail: DetailSnapshot | undefined;
	let activeDetailPrKey: string | undefined;
	let availableUpdate: Awaited<NonNullable<RunTuiOptions["updateCheck"]>> | undefined;
	const DEFAULT_READY_STATUS =
		"Ready. Use ↑/↓ to browse PRs, Enter to inspect findings, m to choose model, ? for help.";
	const initialSandboxNotice = options.shepherd.sandboxNotice?.();
	if (initialSandboxNotice) {
		recordLocalEvent(initialSandboxNotice);
	}
	let statusMessage = initialSandboxNotice ? `${YELLOW}${initialSandboxNotice}${RESET}` : DEFAULT_READY_STATUS;
	let showHelpOverlay = false;
	let helpScrollOffset = 0;
	let helpCategory: HelpCategory = "all";
	let helpSearchQuery = "";
	let helpSearchFocused = false;
	let promptState: InputPromptState | undefined;
	let busyAction = false;

	let taskWatch: TaskGraphWatch | undefined;
	let registryWatch: DocumentWatch<ShepherdRegistryState> | undefined;
	let activePrWatch: ConversationWatch | undefined;
	let watchedPrKey: string | undefined;
	let watchSeq = 0;
	let activeRepoRunWatch: ConversationWatch | undefined;
	let watchedRepoRunId: string | undefined;
	let repoWatchSeq = 0;
	let refreshTimer: NodeJS.Timeout | undefined;
	let detailTimer: NodeJS.Timeout | undefined;
	let refreshInFlight = false;
	let refreshQueued = false;
	let detailSeq = 0;
	let detailInFlightKey: string | undefined;
	let detailQueued = false;
	let changesSeq = 0;
	let changesInFlightKey: string | undefined;
	let prDiffSeq = 0;
	let prDiffInFlightKey: string | undefined;
	let spinnerTimer: NodeJS.Timeout | undefined;
	let workingRefreshTimer: NodeJS.Timeout | undefined;
	let spinnerFrame = 0;
	const workingSince = new Map<ConversationId, number>();
	let closed = false;
	let exitAction: "quit" | "repl" = "quit";

	const availableModels: SelectableModel[] = await collectAvailableModels(
		options.models,
		options.piConfig,
		options.currentModel(),
	);

	const filteredModels = (): SelectableModel[] => {
		const q = modelPickerQuery.trim().toLowerCase();
		if (!q) return availableModels;
		return availableModels.filter((m) => `${m.provider}/${m.modelId} ${m.tag}`.toLowerCase().includes(q));
	};

	const activeModelForPicker = (): ModelRef => {
		if (modelPickerScope === "pr" && modelPickerTargetRunId) {
			if (repoRunDetail?.runId === modelPickerTargetRunId && repoRunDetail.model) return repoRunDetail.model;
			const foundRun = repoRuns.find((r) => r.ref.id === modelPickerTargetRunId);
			if (foundRun?.model) return foundRun.model;
		}
		if (modelPickerScope === "pr" && modelPickerTargetPrKey) {
			if (detail?.prKey === modelPickerTargetPrKey && detail.model) return detail.model;
			const found = rows.find((r) => r.ref.key === modelPickerTargetPrKey);
			if (found?.model) return found.model;
		}
		return options.currentModel();
	};

	const filteredAgents = (): readonly AgentRunRow[] => filterAgentRows(agentsOverview.agents, agentsFilter);

	const selectedAgent = (): AgentRunRow | undefined => {
		const list = filteredAgents();
		if (list.length === 0) return undefined;
		selectedAgentIndex = Math.max(0, Math.min(selectedAgentIndex, list.length - 1));
		return list[selectedAgentIndex];
	};

	const openAgentsView = () => {
		agentsReturnMode =
			mode === "detail" ? "detail" : mode === "repos" ? "repos" : mode === "repo-detail" ? "repo-detail" : "table";
		const stalled = agentsOverview.stalledCount ?? agentsOverview.agents.filter((a) => a.isStalled).length;
		agentsFilter =
			agentActivity.workingCount > 0 ? "running" : pendingApprovals.length > 0 || stalled > 0 ? "attention" : "all";
		selectedAgentIndex = 0;
		agentsScrollOffset = 0;
		mode = "agents";
		render();
		void refreshData();
	};

	const runsForRepo = (ownerRepo: string | undefined): RepoRunSummaryRow[] =>
		ownerRepo ? repoRuns.filter((r) => r.ref.ownerRepo === ownerRepo) : [];

	const selectedWatchedRepo = (): WatchedRepo | undefined => {
		if (watchedRepos.length === 0) return undefined;
		reposSelectedIndex = Math.max(0, Math.min(reposSelectedIndex, watchedRepos.length - 1));
		return watchedRepos[reposSelectedIndex];
	};

	const activeRepoForDetail = (): WatchedRepo | undefined => {
		if (repoDetailOwnerRepo) {
			const exact = watchedRepos.find((r) => r.ownerRepo === repoDetailOwnerRepo);
			if (exact) return exact;
		}
		return selectedWatchedRepo();
	};

	const selectedRepoRun = (): RepoRunSummaryRow | undefined => {
		const repo = activeRepoForDetail();
		const list = runsForRepo(repo?.ownerRepo);
		if (list.length === 0) return undefined;
		repoDetailRunIndex = Math.max(0, Math.min(repoDetailRunIndex, list.length - 1));
		return list[repoDetailRunIndex];
	};

	const loadSkillsForRepo = async (ownerRepo: string): Promise<readonly DiscoveredSkill[]> => {
		if (typeof options.shepherd.listRepoSkills !== "function") return [];
		try {
			const res = await options.shepherd.listRepoSkills(ownerRepo, BACKGROUND_CONTEXT);
			if (!closed) {
				repoSkillsCache.set(ownerRepo, res.skills);
				if (mode === "repos" || mode === "repo-detail" || (mode === "skills" && skillPickerRepo === ownerRepo)) {
					if (mode === "skills" && skillPickerRepo === ownerRepo) {
						skillPickerSkills = res.skills;
					}
					render();
				}
			}
			return res.skills;
		} catch {
			return repoSkillsCache.get(ownerRepo) ?? [];
		}
	};

	const refreshRepoRunDetail = async (explicitRunId?: string) => {
		if (closed || typeof options.shepherd.getRepoRunDetails !== "function") return;
		const runId = explicitRunId ?? selectedRepoRun()?.ref.id;
		if (!runId) {
			repoRunDetail = undefined;
			return;
		}
		const seq = ++repoRunDetailSeq;
		try {
			const d = await options.shepherd.getRepoRunDetails(runId, BACKGROUND_CONTEXT, {
				includeWorktreeChanges: true,
				knownApprovals: pendingApprovals,
			});
			if (closed || seq !== repoRunDetailSeq) return;
			repoRunDetail = {
				runId: d.ref.id,
				ownerRepo: d.ref.ownerRepo,
				...(d.model ? { model: d.model } : {}),
				usage: d.usage,
				...(d.state ? { state: d.state } : {}),
				...(d.pendingApproval ? { pendingApproval: d.pendingApproval } : {}),
				recentMessages: d.recentMessages,
				...(d.live ? { live: d.live } : {}),
				...(d.agentChanges ? { agentChanges: d.agentChanges } : {}),
			};
			if (repoDetailFindingIndex >= (d.state?.findings.length ?? 0)) {
				repoDetailFindingIndex = Math.max(0, (d.state?.findings.length ?? 0) - 1);
			}
			render();
		} catch (error) {
			if (!closed && seq === repoRunDetailSeq) {
				statusMessage = `Repo run refresh error: ${error instanceof Error ? error.message : String(error)}`;
				render();
			}
		}
	};

	const openReposHub = () => {
		mode = "repos";
		const focused = selectedWatchedRepo();
		if (focused) {
			void loadSkillsForRepo(focused.ownerRepo);
		}
		render();
		void refreshData();
	};

	const openRepoDetail = (
		ownerRepo: string,
		opts?: {
			readonly tab?: RepoDetailTab;
			readonly runId?: string;
			readonly returnMode?: "repos" | "agents" | "table";
		},
	) => {
		repoDetailOwnerRepo = ownerRepo;
		const repoIdx = watchedRepos.findIndex((r) => r.ownerRepo === ownerRepo);
		if (repoIdx >= 0) reposSelectedIndex = repoIdx;
		repoDetailReturnMode = opts?.returnMode ?? (mode === "agents" ? "agents" : mode === "table" ? "table" : "repos");
		repoDetailTab = opts?.tab ?? "prs";
		repoDetailPrIndex = 0;
		repoDetailFindingIndex = 0;
		repoDetailSkillIndex = 0;
		repoDetailScrollOffset = 0;
		repoDetailSearchQuery = "";
		repoDetailSearchMatchIdx = 0;
		pendingRepoDiffJumpFile = undefined;
		const runs = runsForRepo(ownerRepo);
		if (opts?.runId) {
			const idx = runs.findIndex((r) => r.ref.id === opts.runId);
			repoDetailRunIndex = Math.max(idx, 0);
		} else {
			repoDetailRunIndex = 0;
		}
		mode = "repo-detail";
		const targetRunId = opts?.runId ?? runs[repoDetailRunIndex]?.ref.id;
		void loadSkillsForRepo(ownerRepo);
		void refreshRepoRunDetail(targetRunId);
		void ensureRepoRunWatch(targetRunId);
		render();
	};

	const openSkillPicker = (ownerRepo: string, returnMode: "repos" | "repo-detail", preselected?: readonly string[]) => {
		skillPickerRepo = ownerRepo;
		skillPickerReturnMode = returnMode;
		skillPickerQuery = "";
		skillPickerIndex = 0;
		skillPickerSelected.clear();
		const cached = repoSkillsCache.get(ownerRepo) ?? [];
		skillPickerSkills = cached;
		if (preselected && preselected.length > 0) {
			for (const name of preselected) skillPickerSelected.add(name);
		} else {
			for (const sk of cached) {
				if (sk.isDefault) skillPickerSelected.add(sk.name);
			}
		}
		mode = "skills";
		render();
		void loadSkillsForRepo(ownerRepo).then((loaded) => {
			if (closed || mode !== "skills" || skillPickerRepo !== ownerRepo) return;
			skillPickerSkills = loaded;
			if (!preselected && skillPickerSelected.size === 0) {
				for (const sk of loaded) {
					if (sk.isDefault) skillPickerSelected.add(sk.name);
				}
			}
			render();
		});
	};

	const openModelPicker = (scope: "all" | "pr") => {
		modelPickerReturnMode =
			mode === "detail" ? "detail" : mode === "agents" ? "agents" : mode === "repo-detail" ? "repo-detail" : "table";
		let targetPr: string | undefined;
		let targetRun: string | undefined;
		if (mode === "repo-detail") {
			targetRun = selectedRepoRun()?.ref.id;
		} else if (mode === "agents") {
			const ag = selectedAgent();
			if (ag?.kind === "repo" && ag.runId) {
				targetRun = ag.runId;
			} else if (ag?.prKey && rows.some((r) => r.ref.key === ag.prKey)) {
				targetPr = ag.prKey;
			}
		} else {
			targetPr = selectedRow()?.ref.key;
		}
		modelPickerTargetPrKey = targetPr;
		modelPickerTargetRunId = targetRun;
		modelPickerScope = scope === "pr" && (modelPickerTargetPrKey || modelPickerTargetRunId) ? "pr" : "all";
		modelPickerQuery = "";
		const cur = activeModelForPicker();
		const list = filteredModels();
		const idx = list.findIndex((m) => m.provider === cur.provider && m.modelId === cur.modelId);
		modelPickerIndex = Math.max(idx, 0);
		mode = "models";
		render();
	};

	const availableFilterRepos = (): string[] => {
		const set = new Set<string>(watchedRepoNames);
		for (const r of rows) set.add(r.ref.ownerRepo);
		return [...set].sort();
	};

	const filteredRows = (): PrSummaryRow[] =>
		sortPrRows(
			filterPrRows(rows, filterMode, searchQuery, {
				statusFilter,
				...(repoFilter ? { repoFilter } : {}),
				...(viewerLogin ? { viewerLogin } : {}),
			}),
			sortMode,
		);

	const selectedRow = (): PrSummaryRow | undefined => {
		if (mode === "detail" && activeDetailPrKey) {
			const pinned = rows.find((r) => r.ref.key === activeDetailPrKey);
			if (pinned) return pinned;
		}
		const list = filteredRows();
		if (list.length === 0) return undefined;
		selectedPrIndex = Math.max(0, Math.min(selectedPrIndex, list.length - 1));
		return list[selectedPrIndex];
	};

	const detailFor = (row: PrSummaryRow | undefined): DetailSnapshot | undefined => {
		if (!row) return undefined;
		if (detail && detail.prKey === row.ref.key) return detail;
		const approval = pendingApprovals.find(
			(a) => a.conversationId === row.ref.conversationId || a.prKey === row.ref.key,
		);
		return {
			prKey: row.ref.key,
			model: row.model,
			usage: row.usage,
			summary: row.state?.summary,
			findings: row.state?.findings ?? [],
			pendingApproval: approval,
			recentMessages: [],
			lastReviewedSha: row.state?.lastReviewedSha,
			ciStatus: row.state?.ciStatus,
			commentsSnapshot: row.state?.commentsSnapshot,
		};
	};

	const pendingApprovalFor = (row: PrSummaryRow | undefined): PendingApproval | undefined => {
		if (!row) return undefined;
		if (detail && detail.prKey === row.ref.key && detail.pendingApproval) return detail.pendingApproval;
		return pendingApprovals.find((a) => a.conversationId === row.ref.conversationId || a.prKey === row.ref.key);
	};

	const stopPrWatch = async () => {
		++watchSeq;
		const prev = activePrWatch;
		activePrWatch = undefined;
		watchedPrKey = undefined;
		if (prev) {
			await prev.stop().catch(() => {});
		}
	};

	const ensurePrWatch = async (prKey: string | undefined) => {
		if (!prKey || closed) {
			await stopPrWatch();
			return;
		}
		if (prKey === watchedPrKey) return;
		const seq = ++watchSeq;
		const prev = activePrWatch;
		activePrWatch = undefined;
		watchedPrKey = prKey;
		if (prev) {
			await prev.stop().catch(() => {});
		}
		if (closed || seq !== watchSeq) return;
		try {
			const { watch } = await options.shepherd.watchPr(prKey, BACKGROUND_CONTEXT);
			if (closed || seq !== watchSeq || watchedPrKey !== prKey) {
				await watch.stop().catch(() => {});
				return;
			}
			activePrWatch = watch;
			applyLiveView(prKey, watch.value);
			watch.start(async (call) => {
				if (closed || seq !== watchSeq || call.kind !== "value") return;
				applyLiveView(prKey, call.value);
				scheduleDataRefresh(400);
			});
		} catch {
			if (seq === watchSeq) {
				watchedPrKey = undefined;
			}
		}
	};

	const applyLiveView = (prKey: string, view: ConversationView) => {
		const live = view.docs["pi.live"] as LiveState | undefined;
		if (detail && detail.prKey === prKey) {
			detail = { ...detail, live };
			render();
			return;
		}
		const current = selectedRow();
		if (current?.ref.key === prKey) {
			const base = detailFor(current);
			if (base) {
				detail = { ...base, live };
				render();
			}
		}
	};

	const stopRepoRunWatch = async () => {
		++repoWatchSeq;
		const prev = activeRepoRunWatch;
		activeRepoRunWatch = undefined;
		watchedRepoRunId = undefined;
		if (prev) {
			await prev.stop().catch(() => {});
		}
	};

	const applyRepoRunLiveView = (runId: string, view: ConversationView) => {
		const live = view.docs["pi.live"] as LiveState | undefined;
		if (repoRunDetail && repoRunDetail.runId === runId) {
			repoRunDetail = { ...repoRunDetail, live };
			render();
		}
	};

	const ensureRepoRunWatch = async (runId: string | undefined) => {
		if (!runId || closed || typeof options.shepherd.watchRepoRun !== "function") {
			await stopRepoRunWatch();
			return;
		}
		if (runId === watchedRepoRunId) return;
		const seq = ++repoWatchSeq;
		const prev = activeRepoRunWatch;
		activeRepoRunWatch = undefined;
		watchedRepoRunId = runId;
		if (prev) {
			await prev.stop().catch(() => {});
		}
		if (closed || seq !== repoWatchSeq) return;
		try {
			const { watch } = await options.shepherd.watchRepoRun(runId, BACKGROUND_CONTEXT);
			if (closed || seq !== repoWatchSeq || watchedRepoRunId !== runId) {
				await watch.stop().catch(() => {});
				return;
			}
			activeRepoRunWatch = watch;
			applyRepoRunLiveView(runId, watch.value);
			watch.start(async (call) => {
				if (closed || seq !== repoWatchSeq || call.kind !== "value") return;
				applyRepoRunLiveView(runId, call.value);
				scheduleDataRefresh(400);
			});
		} catch {
			if (seq === repoWatchSeq) {
				watchedRepoRunId = undefined;
			}
		}
	};

	const syncActivityTimers = () => {
		if (closed) return;
		const hasMotion = agentActivity.workingCount > 0 || agentActivity.polling || busyAction;
		if (hasMotion && !spinnerTimer) {
			spinnerTimer = setInterval(() => {
				spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
				render();
			}, 140);
		} else if (!hasMotion && spinnerTimer) {
			clearInterval(spinnerTimer);
			spinnerTimer = undefined;
		}

		const hasLiveAgents = agentActivity.workingCount > 0 || agentActivity.polling;
		if (hasLiveAgents && !workingRefreshTimer) {
			workingRefreshTimer = setInterval(() => {
				void refreshData();
			}, 1000);
		} else if (!hasLiveAgents && workingRefreshTimer) {
			clearInterval(workingRefreshTimer);
			workingRefreshTimer = undefined;
		}
	};

	const syncWorkingSince = (workingIds: ReadonlySet<ConversationId>, agents?: AgentActivity["workingAgents"]) => {
		const now = Date.now();
		for (const id of workingIds) {
			const agentStart = agents?.find((a) => a.conversationId === id)?.startedAt;
			if (agentStart !== undefined) {
				workingSince.set(id, agentStart);
			} else if (!workingSince.has(id)) {
				workingSince.set(id, now);
			}
		}
		for (const id of [...workingSince.keys()]) {
			if (!workingIds.has(id)) workingSince.delete(id);
		}
	};

	const applyTaskGraph = (graph: TaskGraph) => {
		const summary = summarizeTaskActivity(Object.values(graph.tasks));
		syncWorkingSince(summary.workingConversationIds, agentActivity.workingAgents);
		agentActivity = {
			...agentActivity,
			workingCount: summary.workingConversationIds.size,
			awaitingApprovalCount: summary.awaitingApprovalConversationIds.size,
			polling: summary.polling,
			workingConversationIds: summary.workingConversationIds,
		};
		syncActivityTimers();
		render();
	};

	const refreshPrDiff = async (targetKey?: string) => {
		if (closed) return;
		const key = targetKey ?? selectedRow()?.ref.key;
		if (!key) return;
		if (typeof options.shepherd.getPrDiff !== "function") return;
		if (prDiffInFlightKey === key) return;
		const seq = ++prDiffSeq;
		prDiffInFlightKey = key;
		try {
			const { diff } = await options.shepherd.getPrDiff(key, undefined, BACKGROUND_CONTEXT);
			if (closed || seq !== prDiffSeq) return;
			const current = selectedRow();
			if (current?.ref.key !== key) return;
			const base = detail?.prKey === key ? detail : detailFor(current);
			if (base) {
				detail = { ...base, prDiff: diff };
				render();
			}
		} catch (error) {
			if (!closed && seq === prDiffSeq) {
				statusMessage = `PR diff error: ${error instanceof Error ? error.message : String(error)}`;
				render();
			}
		} finally {
			if (prDiffInFlightKey === key) {
				prDiffInFlightKey = undefined;
			}
		}
	};

	const refreshWorktreeChanges = async (targetKey?: string) => {
		if (closed) return;
		const key = targetKey ?? selectedRow()?.ref.key;
		if (!key) return;
		if (changesInFlightKey === key) return;
		const seq = ++changesSeq;
		changesInFlightKey = key;
		try {
			const { changes } = await options.shepherd.getAgentChanges(key, BACKGROUND_CONTEXT);
			if (closed || seq !== changesSeq) return;
			const current = selectedRow();
			if (current?.ref.key !== key) return;
			const base = detail?.prKey === key ? detail : detailFor(current);
			if (base) {
				detail = { ...base, agentChanges: changes };
				render();
			}
		} catch (error) {
			if (!closed && seq === changesSeq) {
				statusMessage = `Changes refresh error: ${error instanceof Error ? error.message : String(error)}`;
				render();
			}
		} finally {
			if (changesInFlightKey === key) {
				changesInFlightKey = undefined;
			}
		}
	};

	const refreshDetail = async (knownApprovals?: readonly PendingApproval[]) => {
		if (closed) return;
		if (detailTimer) {
			clearTimeout(detailTimer);
			detailTimer = undefined;
		}
		const current = selectedRow();
		if (!current) {
			detail = undefined;
			void stopPrWatch();
			render();
			return;
		}
		// Table preview renders directly from `rows` + `pendingApprovals`; only query full
		// conversation transcript entries when the user is actually inspecting a PR in Detail view.
		if (mode !== "detail") {
			return;
		}
		const targetKey = current.ref.key;
		// Coalesce concurrent refreshes for the same PR so background events never starve detail loads
		if (detailInFlightKey === targetKey) {
			detailQueued = true;
			return;
		}
		const seq = ++detailSeq;
		detailInFlightKey = targetKey;
		try {
			const d = await options.shepherd.getPrDetails(targetKey, BACKGROUND_CONTEXT, {
				includeWorktreeChanges: false,
				...(knownApprovals ? { knownApprovals } : {}),
			});
			if (closed || seq !== detailSeq) return;
			// Ignore stale detail responses if the user navigated to a different PR while loading
			if (selectedRow()?.ref.key !== targetKey) return;
			const prevLive = detail?.prKey === targetKey ? detail.live : undefined;
			const prevAgentChanges = detail?.prKey === targetKey ? detail.agentChanges : undefined;
			const prevPrDiff = detail?.prKey === targetKey ? detail.prDiff : undefined;
			detail = {
				prKey: targetKey,
				model: d.model,
				usage: d.usage,
				summary: d.state?.summary,
				findings: d.state?.findings ?? [],
				pendingApproval: d.pendingApproval,
				recentMessages: d.recentMessages,
				live: d.live ?? prevLive,
				lastReviewedSha: d.state?.lastReviewedSha,
				agentChanges: d.agentChanges ?? prevAgentChanges,
				prDiff: prevPrDiff,
				ciStatus: d.ciStatus,
				commentsSnapshot: d.commentsSnapshot,
			};
			if (selectedFindingIndex >= detail.findings.length) {
				selectedFindingIndex = Math.max(0, detail.findings.length - 1);
			}
			if (mode === "detail" || current.busy) {
				void ensurePrWatch(targetKey);
			}
			render();
		} catch (error) {
			if (!closed && seq === detailSeq) {
				statusMessage = `Refresh error: ${error instanceof Error ? error.message : String(error)}`;
				render();
			}
		} finally {
			if (detailInFlightKey === targetKey) {
				detailInFlightKey = undefined;
			}
			if (detailQueued && !closed) {
				detailQueued = false;
				void refreshDetail();
			}
		}
	};

	const scheduleDetailRefresh = (delayMs = 60) => {
		if (closed || mode !== "detail") return;
		if (detailTimer) clearTimeout(detailTimer);
		detailTimer = setTimeout(() => {
			detailTimer = undefined;
			void refreshDetail();
		}, delayMs);
	};

	const refreshData = async () => {
		if (closed) return;
		if (refreshInFlight) {
			refreshQueued = true;
			return;
		}
		refreshInFlight = true;
		try {
			const snapshot =
				typeof options.shepherd.getTuiSnapshot === "function"
					? await options.shepherd.getTuiSnapshot(BACKGROUND_CONTEXT)
					: await (async () => {
							const [r, rp, ap, ac, ov] = await Promise.all([
								options.shepherd.listPrs(BACKGROUND_CONTEXT),
								options.shepherd.listRepos(BACKGROUND_CONTEXT),
								options.shepherd.listPendingApprovals(BACKGROUND_CONTEXT),
								options.shepherd.getAgentActivity(BACKGROUND_CONTEXT),
								options.shepherd.getAgentsOverview(BACKGROUND_CONTEXT),
							]);
							return {
								rows: r,
								repos: rp,
								repoRuns: [] as RepoRunSummaryRow[],
								approvals: ap,
								activity: ac,
								overview: ov,
								viewerLogin: undefined as string | undefined,
							};
						})();
			const {
				rows: nextRows,
				repos,
				repoRuns: nextRepoRuns,
				approvals,
				activity: nextActivity,
				overview: nextOverview,
				viewerLogin: snapshotViewerLogin,
			} = snapshot;
			if (closed) return;

			// Capture the user's CURRENT selection synchronously right before updating `rows`,
			// so arrow-key navigation performed while async queries were in flight is never overwritten.
			const currentSelectedKey = selectedRow()?.ref.key;

			rows = nextRows;
			watchedRepos = repos;
			repoRuns = nextRepoRuns ?? [];
			if (selectedPrKeys.size > 0) {
				const liveKeys = new Set(nextRows.map((r) => r.ref.key));
				for (const key of selectedPrKeys) {
					if (!liveKeys.has(key)) selectedPrKeys.delete(key);
				}
			}
			repoCount = repos.length;
			watchedRepoNames = repos.map((r) => r.ownerRepo);
			if (snapshotViewerLogin) {
				viewerLogin = snapshotViewerLogin;
			} else if (
				!viewerLogin &&
				!viewerLookupAttempted &&
				repos.length > 0 &&
				typeof options.shepherd.getViewerLogin === "function"
			) {
				viewerLookupAttempted = true;
				void options.shepherd
					.getViewerLogin(BACKGROUND_CONTEXT)
					.then((login) => {
						if (login && !closed) {
							viewerLogin = login;
							render();
						}
					})
					.catch(() => {});
			}
			if (repoFilter && !availableFilterRepos().includes(repoFilter)) {
				repoFilter = undefined;
			}
			pendingApprovals = approvals;
			const nextApprovalIds = new Set(approvals.map((a) => String(a.taskId)));
			const nextCriticalKeys = new Set<string>();
			for (const row of nextRows) {
				for (const f of row.state?.findings ?? []) {
					if (f.severity === "critical" && f.status === "open") {
						nextCriticalKeys.add(`${row.ref.key}:${f.id}`);
					}
				}
			}
			for (const runRow of repoRuns) {
				for (const f of runRow.state?.findings ?? []) {
					if (f.severity === "critical" && f.status === "open") {
						nextCriticalKeys.add(`run:${runRow.ref.id}:${f.id}`);
					}
				}
			}
			if (initializedApprovals) {
				for (const approval of approvals) {
					if (!seenApprovalTaskIds.has(String(approval.taskId))) {
						const kindLabel =
							approval.kind === "push"
								? "Push approval"
								: approval.kind === "create_pr"
									? "Create PR approval"
									: `${approval.event} review approval`;
						notifyIfEnabled("PR Shepherd — Approval Needed", `${kindLabel} on ${approval.prKey}: ${approval.prTitle}`);
						break;
					}
				}
				let notifiedCritical = false;
				for (const row of nextRows) {
					const newCrit = (row.state?.findings ?? []).find(
						(f) =>
							f.severity === "critical" &&
							f.status === "open" &&
							!seenCriticalFindingKeys.has(`${row.ref.key}:${f.id}`),
					);
					if (newCrit) {
						notifyIfEnabled("PR Shepherd — Critical Finding", `${row.ref.key}: ${newCrit.title}`);
						notifiedCritical = true;
						break;
					}
				}
				if (!notifiedCritical) {
					for (const runRow of repoRuns) {
						const newCrit = (runRow.state?.findings ?? []).find(
							(f) =>
								f.severity === "critical" &&
								f.status === "open" &&
								!seenCriticalFindingKeys.has(`run:${runRow.ref.id}:${f.id}`),
						);
						if (newCrit) {
							notifyIfEnabled(
								"PR Shepherd — Repo Critical Finding",
								`${runRow.ref.ownerRepo} (${runRow.ref.id}): ${newCrit.title}`,
							);
							break;
						}
					}
				}
			}
			seenApprovalTaskIds = nextApprovalIds;
			seenCriticalFindingKeys = nextCriticalKeys;
			initializedApprovals = true;
			agentActivity = nextActivity;
			agentsOverview = nextOverview;
			syncWorkingSince(nextActivity.workingConversationIds, nextActivity.workingAgents);
			syncActivityTimers();

			// Keep selection pinned to the same PR if other PRs were added or closed/removed
			if (currentSelectedKey) {
				const nextFiltered = filteredRows();
				const sameIdx = nextFiltered.findIndex((r) => r.ref.key === currentSelectedKey);
				if (sameIdx >= 0) {
					selectedPrIndex = sameIdx;
				}
			}

			// If the PR currently open in Detail view was closed/merged and removed, return cleanly to table
			if (mode === "detail" && activeDetailPrKey && !rows.some((r) => r.ref.key === activeDetailPrKey)) {
				const closedKey = activeDetailPrKey;
				activeDetailPrKey = undefined;
				mode = "table";
				statusMessage = `PR ${closedKey} was closed/merged and removed.`;
				void stopPrWatch();
			}

			render();
			if (mode === "detail") {
				await refreshDetail(approvals);
			} else if (mode === "repo-detail") {
				await refreshRepoRunDetail();
			}
		} catch (error) {
			statusMessage = `Refresh error: ${error instanceof Error ? error.message : String(error)}`;
			if (!closed) render();
		} finally {
			refreshInFlight = false;
			if (refreshQueued && !closed) {
				refreshQueued = false;
				void refreshData();
			}
		}
	};

	const scheduleDataRefresh = (delayMs = 120) => {
		if (closed || refreshTimer) return;
		refreshTimer = setTimeout(() => {
			refreshTimer = undefined;
			void refreshData();
		}, delayMs);
	};

	const render = () => {
		if (closed) return;
		const cols = Math.max(60, output.columns || 100);
		const termRows = Math.max(18, output.rows || 30);
		const spin = SPINNER_FRAMES[spinnerFrame]!;
		const now = Date.now();

		const lines: string[] = [];

		// 1. Sleek dark-slate header bar
		const model = options.currentModel();
		const maxSlots = agentActivity.maxConcurrentReviews ?? agentsOverview.maxConcurrentReviews ?? 3;
		const brandPill = `${BG_BRAND}${FG_TEXT}${BOLD} PR SHEPHERD ${RESET}${BG_HEADER}`;
		const modelText = ` ${CYAN}${formatCompactModel(model, 24)}${RESET}${BG_HEADER}`;
		const countsText = `  ${FG_MUTED}${repoCount}r · ${rows.length} PRs${RESET}${BG_HEADER}`;
		const headerLeft = `${brandPill}${modelText}${countsText}`;

		const workingBadge =
			agentActivity.workingCount > 0
				? ` ${BRIGHT_GREEN}${BOLD}${spin} ${agentActivity.workingCount}/${maxSlots} working${RESET}${BG_HEADER}`
				: ` ${FG_MUTED}0/${maxSlots} working${RESET}${BG_HEADER}`;
		const pollingBadge = agentActivity.polling
			? ` ${CYAN}${BOLD}${spin} polling${RESET}${BG_HEADER}`
			: agentActivity.lastPollError
				? ` ${RED}${BOLD}poll err${RESET}${BG_HEADER}`
				: agentActivity.lastPollAt
					? ` ${FG_MUTED}polled ${formatAge(agentActivity.lastPollAt, now)}${RESET}${BG_HEADER}`
					: "";
		const approvalBadge =
			pendingApprovals.length > 0
				? ` ${YELLOW}${BOLD}◆ ${pendingApprovals.length} approval${pendingApprovals.length === 1 ? "" : "s"}${RESET}${BG_HEADER}`
				: "";
		const sessionCost = agentsOverview.sessionUsage.totalCost;
		const dailyCost = agentsOverview.dailyCostUsd ?? 0;
		const sessionCap = agentsOverview.budget?.maxSessionCost;
		const dailyCap = agentsOverview.budget?.maxDailyCost;
		const sessOver = Boolean(sessionCap && sessionCost >= sessionCap);
		const dailyOver = Boolean(dailyCap && dailyCost >= dailyCap);
		const sessNear = Boolean(sessionCap && sessionCost >= sessionCap * 0.8);
		const dailyNear = Boolean(dailyCap && dailyCost >= dailyCap * 0.8);
		const costColor = sessOver || dailyOver ? `${RED}${BOLD}` : sessNear || dailyNear ? `${YELLOW}${BOLD}` : GREEN;
		const costText =
			dailyOver && dailyCap
				? `⚠ day ${formatCost(dailyCost)}/${formatCost(dailyCap)}`
				: sessionCap
					? `${sessOver ? "⚠ " : ""}${formatCost(sessionCost)}/${formatCost(sessionCap)}`
					: dailyCap
						? `day ${formatCost(dailyCost)}/${formatCost(dailyCap)}`
						: formatCost(sessionCost);
		const costBadge = ` ${costColor}${costText}${RESET}${BG_HEADER}`;
		const curThinking = options.shepherd.getThinkingLevel();
		const thinkingBadge = curThinking ? ` ${CYAN}thinking:${curThinking}${RESET}${BG_HEADER}` : "";
		const commentsBadge = !options.shepherd.getPostComments() ? ` ${YELLOW}local-only${RESET}${BG_HEADER}` : "";
		const viewerBadge = viewerLogin ? ` ${FG_MUTED}@${viewerLogin}${RESET}${BG_HEADER}` : "";
		const bellBadge = notifyEnabled ? ` ${YELLOW}bell${RESET}${BG_HEADER}` : "";
		const updateBadge = availableUpdate
			? ` ${YELLOW}${BOLD}↑ v${availableUpdate.latestVersion}${RESET}${BG_HEADER}`
			: "";
		const sbStatus = options.shepherd.getSandboxStatus?.();
		const sandboxAlertBadge =
			sbStatus?.executionKind === "unavailable"
				? ` ${RED}${BOLD}sbx:unavail${RESET}${BG_HEADER}`
				: sbStatus?.configuredMode === "off"
					? ` ${YELLOW}unsandboxed${RESET}${BG_HEADER}`
					: "";
		const sandboxOkBadge =
			sbStatus?.executionKind === "sbx" ? ` ${GREEN}sbx:${sbStatus.network}${RESET}${BG_HEADER}` : "";

		const searchChip = searchQuery ? `/${searchQuery} ` : "";
		const statusChip = statusFilter !== "all" ? `status:${statusFilter} ` : "";
		const repoChip = repoFilter ? `repo:${repoFilter.includes("/") ? repoFilter.split("/")[1]! : repoFilter} ` : "";
		const sortChip = sortMode !== "default" ? `sort:${sortMode} ` : "";
		const headerRightRaw =
			mode === "agents"
				? `agents:${agentsFilter} `
				: mode === "events"
					? `events:${localEventLog.length} `
					: `${searchChip}${statusChip}${repoChip}${sortChip}filter:${filterMode} `;
		const headerRight =
			visibleLength(headerRightRaw) > Math.floor(cols * 0.35)
				? truncatePlain(headerRightRaw, Math.max(12, Math.floor(cols * 0.35)))
				: headerRightRaw;
		const styledRight = `${FG_MUTED}${headerRight}${RESET}${BG_HEADER}`;

		// Prioritize badges so narrow terminals keep the most important ones without overflowing
		const prioritizedBadges = [
			workingBadge,
			approvalBadge,
			sandboxAlertBadge,
			updateBadge,
			costBadge,
			pollingBadge,
			commentsBadge,
			sandboxOkBadge,
			viewerBadge,
			thinkingBadge,
			bellBadge,
		].filter(Boolean);
		const leftCols = visibleLength(headerLeft);
		const rightCols = visibleLength(headerRight);
		const maxBadgeBudget = Math.max(0, cols - leftCols - rightCols - 2);
		let headerBadges = "";
		let usedBadgeCols = 0;
		for (const badge of prioritizedBadges) {
			const sep = usedBadgeCols > 0 ? ` ${FG_BORDER}·${RESET}${BG_HEADER}` : "";
			const w = visibleLength(sep) + visibleLength(badge);
			if (usedBadgeCols + w <= maxBadgeBudget) {
				headerBadges += `${sep}${badge}`;
				usedBadgeCols += w;
			}
		}
		const maxLeftWidth = Math.max(14, cols - usedBadgeCols - rightCols - 2);
		const clippedLeft = visibleLength(headerLeft) > maxLeftWidth ? truncateAnsi(headerLeft, maxLeftWidth) : headerLeft;
		const padLen = Math.max(1, cols - visibleLength(clippedLeft) - usedBadgeCols - rightCols);
		const headerLine = truncateAnsi(
			`${BG_HEADER}${clippedLeft}${headerBadges}${" ".repeat(padLen)}${styledRight}${RESET}`,
			cols,
		);
		lines.push(headerLine);

		// 2. Live working-agents banner (visible across Table, Detail, and Repo views whenever 1+ agents are running)
		const showActivityBanner =
			mode !== "models" &&
			mode !== "skills" &&
			mode !== "agents" &&
			mode !== "events" &&
			agentActivity.workingCount > 0;
		if (showActivityBanner) {
			lines.push(renderWorkingAgentsBanner(agentActivity, rows, workingSince, spin, now, cols));
		}

		const headerRows = showActivityBanner ? 2 : 1;
		const footerHeight = 3;
		const bodyHeight = Math.max(6, termRows - headerRows - footerHeight);
		const currentRow =
			mode === "agents"
				? (() => {
						const ag = selectedAgent();
						return ag?.prKey ? rows.find((r) => r.ref.key === ag.prKey) : undefined;
					})()
				: selectedRow();
		const currentDetail = detailFor(currentRow);
		const currentApproval =
			mode === "repo-detail"
				? (repoRunDetail?.pendingApproval ??
					pendingApprovals.find((a) => a.kind === "create_pr" && a.ownerRepo === activeRepoForDetail()?.ownerRepo))
				: mode === "agents" && selectedAgent()?.kind === "repo"
					? pendingApprovals.find((a) => a.conversationId === selectedAgent()?.conversationId)
					: pendingApprovalFor(currentRow);

		if (mode === "events") {
			const innerW = Math.max(20, cols - 4);
			const innerH = Math.max(4, bodyHeight - 2);
			const content = renderEventsPane(localEventLog, eventsScrollOffset, innerW, innerH, (nextOffset) => {
				eventsScrollOffset = nextOffset;
			});
			lines.push(
				...renderPanel({
					title: `Event Log (${localEventLog.length})`,
					rightTitle: "Esc:back",
					lines: content,
					width: cols,
					height: bodyHeight,
					focused: true,
				}),
			);
		} else if (mode === "skills") {
			const filtered = filterSkills(skillPickerSkills, skillPickerQuery);
			skillPickerIndex = Math.max(0, Math.min(skillPickerIndex, Math.max(0, filtered.length - 1)));
			const innerW = Math.max(20, cols - 4);
			const innerH = Math.max(4, bodyHeight - 2);
			const content = renderSkillPickerPane({
				ownerRepo: skillPickerRepo ?? "(repo)",
				skills: filtered,
				totalCount: skillPickerSkills.length,
				selectedIndex: skillPickerIndex,
				selectedNames: skillPickerSelected,
				query: skillPickerQuery,
				cols: innerW,
				height: innerH,
			});
			lines.push(
				...renderPanel({
					title: `Skill Picker · ${skillPickerRepo ?? ""}`,
					rightTitle: `${skillPickerSelected.size} selected · Space:toggle · Enter:run`,
					lines: content,
					width: cols,
					height: bodyHeight,
					focused: true,
				}),
			);
		} else if (mode === "repos") {
			const focusedRepo = selectedWatchedRepo();
			const focusedSkills = focusedRepo ? repoSkillsCache.get(focusedRepo.ownerRepo) : undefined;
			const innerW = Math.max(20, cols - 4);
			const innerH = Math.max(4, bodyHeight - 2);
			const content = renderReposHub({
				repos: watchedRepos,
				prRows: rows,
				repoRuns,
				...(agentsOverview.usageByRepo ? { usageByRepo: agentsOverview.usageByRepo } : {}),
				selectedIndex: reposSelectedIndex,
				scrollOffset: reposScrollOffset,
				...(focusedSkills ? { focusedSkills } : {}),
				spin,
				now,
				cols: innerW,
				height: innerH,
				zoomed: zoomPane,
				setScrollOffset: (nextOffset) => {
					reposScrollOffset = nextOffset;
				},
			});
			lines.push(
				...renderPanel({
					title: `Repos Hub (${watchedRepos.length})`,
					rightTitle: "Enter:inspect · n:run agent · w:PRs",
					lines: content,
					width: cols,
					height: bodyHeight,
					focused: true,
				}),
			);
		} else if (mode === "repo-detail") {
			const activeRepo = activeRepoForDetail();
			const innerW = Math.max(20, cols - 4);
			const innerH = Math.max(4, bodyHeight - 2);
			if (!activeRepo) {
				lines.push(
					...renderPanel({
						title: "Repo Inspector",
						rightTitle: "Esc:back",
						lines: ["", `  ${DIM}No watched repository selected. Press Esc to return.${RESET}`],
						width: cols,
						height: bodyHeight,
						focused: true,
					}),
				);
			} else {
				const rPrs = rows.filter((r) => r.ref.ownerRepo === activeRepo.ownerRepo);
				const rRuns = runsForRepo(activeRepo.ownerRepo);
				const rSkills = repoSkillsCache.get(activeRepo.ownerRepo) ?? [];
				const activeRun = rRuns[Math.max(0, Math.min(repoDetailRunIndex, Math.max(0, rRuns.length - 1)))];
				const detailForRun = activeRun && repoRunDetail?.runId === activeRun.ref.id ? repoRunDetail : undefined;
				const activeRepoMatchLine =
					repoDetailSearchQuery.trim() && lastRepoDetailLinesMeta.matchLines.length > 0
						? lastRepoDetailLinesMeta.matchLines[
								Math.max(0, Math.min(repoDetailSearchMatchIdx, lastRepoDetailLinesMeta.matchLines.length - 1))
							]
						: undefined;
				const content = renderRepoDetailPane({
					repo: activeRepo,
					tab: repoDetailTab,
					prRows: rPrs,
					runs: rRuns,
					skills: rSkills,
					selectedPrIndex: repoDetailPrIndex,
					selectedRunIndex: repoDetailRunIndex,
					selectedFindingIndex: repoDetailFindingIndex,
					selectedSkillIndex: repoDetailSkillIndex,
					...(detailForRun ? { runDetail: detailForRun } : {}),
					defaultModel: options.currentModel(),
					diffLayout,
					scrollOffset: repoDetailScrollOffset,
					spin,
					now,
					cols: innerW,
					height: innerH,
					setScrollOffset: (nextOffset) => {
						repoDetailScrollOffset = nextOffset;
					},
					searchQuery: repoDetailSearchQuery,
					activeMatchLine: activeRepoMatchLine,
					onLinesMeta: (meta) => {
						lastRepoDetailLinesMeta = meta;
						if (pendingRepoDiffJumpFile && repoDetailTab === "changes" && meta.sectionLines.length > 0) {
							const needle = pendingRepoDiffJumpFile.replace(/^\.?\//, "").toLowerCase();
							const found = meta.sectionLines.find(
								(s) => s.label.toLowerCase() === needle || s.label.toLowerCase().endsWith(`/${needle}`),
							);
							if (found) {
								repoDetailScrollOffset = Math.max(0, found.line);
								statusMessage = `${CYAN}Jumped to ${found.label} in 5:Changes.${RESET}`;
							}
							pendingRepoDiffJumpFile = undefined;
						}
					},
				});
				lines.push(
					...renderPanel({
						title: `Repo Inspector · ${activeRepo.ownerRepo}`,
						rightTitle: "1-6:tabs · n:new run · Esc:back",
						lines: content,
						width: cols,
						height: bodyHeight,
						focused: true,
					}),
				);
			}
		} else if (mode === "models") {
			const filtered = filteredModels();
			modelPickerIndex = Math.max(0, Math.min(modelPickerIndex, Math.max(0, filtered.length - 1)));
			const innerW = Math.max(20, cols - 4);
			const innerH = Math.max(4, bodyHeight - 2);
			const content = renderModelPickerPane(
				filtered,
				modelPickerIndex,
				activeModelForPicker(),
				modelPickerScope,
				modelPickerTargetRunId ? `run:${modelPickerTargetRunId}` : modelPickerTargetPrKey,
				modelPickerQuery,
				availableModels.length,
				innerW,
				innerH,
			);
			lines.push(
				...renderPanel({
					title: "Model Picker",
					rightTitle: `${filtered.length}/${availableModels.length}`,
					lines: content,
					width: cols,
					height: bodyHeight,
					focused: true,
				}),
			);
		} else if (mode === "agents") {
			const list = filteredAgents();
			selectedAgentIndex = Math.max(0, Math.min(selectedAgentIndex, Math.max(0, list.length - 1)));
			const innerW = Math.max(20, cols - 4);
			const innerH = Math.max(4, bodyHeight - 2);
			const content = renderAgentsPane(
				agentsOverview,
				list,
				selectedAgentIndex,
				agentsScrollOffset,
				agentsFilter,
				options.currentModel(),
				workingSince,
				spin,
				now,
				innerW,
				innerH,
				(nextOffset) => {
					agentsScrollOffset = nextOffset;
				},
			);
			lines.push(
				...renderPanel({
					title: `Agents & Cost (${list.length})`,
					rightTitle: `Total ${formatCost(agentsOverview.sessionUsage.totalCost)}`,
					lines: content,
					width: cols,
					height: bodyHeight,
					focused: true,
				}),
			);
		} else if (mode === "table") {
			const list = filteredRows();
			const filterBarLine = renderPrFilterBar({
				allRows: rows,
				filterMode,
				statusFilter,
				...(repoFilter ? { repoFilter } : {}),
				repoCount: Math.max(repoCount, availableFilterRepos().length),
				sortMode,
				searchQuery,
				cols,
				...(viewerLogin ? { viewerLogin } : {}),
			});
			lines.push(filterBarLine);

			const tableAreaHeight = Math.max(5, bodyHeight - 1);
			const activeFilterParts: string[] = [];
			if (filterMode !== "all") activeFilterParts.push(`filter:${filterMode}`);
			if (statusFilter !== "all") activeFilterParts.push(`status:${statusFilter}`);
			if (repoFilter) activeFilterParts.push(`repo:${repoFilter}`);
			if (searchQuery.trim()) activeFilterParts.push(`/${searchQuery.trim()}`);
			const emptyHint =
				activeFilterParts.length > 0
					? `No PRs match (${activeFilterParts.join(" · ")}). Press Esc to clear filters.`
					: undefined;

			const useSplitTable = cols >= 120 && !zoomPane && list.length > 0;
			if (useSplitTable) {
				const gap = 1;
				const leftW = Math.max(58, Math.floor((cols - gap) * 0.56));
				const rightW = cols - gap - leftW;
				const innerH = Math.max(3, tableAreaHeight - 2);

				const leftContent = renderPrTable(
					list,
					selectedPrIndex,
					prScrollOffset,
					spin,
					Math.max(20, leftW - 4),
					innerH,
					(nextOffset) => {
						prScrollOffset = nextOffset;
					},
					now,
					emptyHint,
					viewerLogin,
					selectedPrKeys,
				);
				const rightContent = renderTablePreviewPane(
					currentRow,
					currentDetail,
					currentApproval,
					workingSince,
					spin,
					now,
					Math.max(20, rightW - 4),
					innerH,
					{ omitTopRule: true, ...(viewerLogin ? { viewerLogin } : {}) },
				);

				const leftPanel = renderPanel({
					title:
						selectedPrKeys.size > 0
							? `Pull Requests (${list.length}) · ${selectedPrKeys.size} selected`
							: `Pull Requests (${list.length})`,
					rightTitle:
						selectedPrKeys.size > 0
							? "r:rev · a:appr · s:steer · K:abort · Esc:clear"
							: sortMode !== "default"
								? `sort:${sortMode}`
								: undefined,
					lines: leftContent,
					width: leftW,
					height: tableAreaHeight,
					focused: true,
				});
				const rightPanel = renderPanel({
					title: currentRow ? `Preview · #${currentRow.ref.number}` : "Preview",
					rightTitle: "Enter:inspect · z:zoom",
					lines: rightContent,
					width: rightW,
					height: tableAreaHeight,
					focused: false,
				});
				lines.push(...joinColumns(leftPanel, rightPanel, leftW, rightW, gap));
			} else {
				const hasPreview = tableAreaHeight >= 14 && list.length > 0;
				const previewHeight = hasPreview ? Math.min(11, Math.floor(tableAreaHeight * 0.44)) : 0;
				const tableHeight = tableAreaHeight - previewHeight;

				const tableContent = renderPrTable(
					list,
					selectedPrIndex,
					prScrollOffset,
					spin,
					Math.max(20, cols - 4),
					Math.max(3, tableHeight - 2),
					(nextOffset) => {
						prScrollOffset = nextOffset;
					},
					now,
					emptyHint,
					viewerLogin,
					selectedPrKeys,
				);
				lines.push(
					...renderPanel({
						title:
							selectedPrKeys.size > 0
								? `Pull Requests (${list.length}) · ${selectedPrKeys.size} selected`
								: `Pull Requests (${list.length})`,
						rightTitle:
							selectedPrKeys.size > 0
								? "r:review · a:approve · s:steer · K:abort · Esc:clear"
								: zoomPane
									? "zoomed · z:split"
									: undefined,
						lines: tableContent,
						width: cols,
						height: tableHeight,
						focused: true,
					}),
				);

				if (hasPreview) {
					const previewContent = renderTablePreviewPane(
						currentRow,
						currentDetail,
						currentApproval,
						workingSince,
						spin,
						now,
						Math.max(20, cols - 4),
						Math.max(3, previewHeight - 2),
						{ omitTopRule: true, ...(viewerLogin ? { viewerLogin } : {}) },
					);
					lines.push(
						...renderPanel({
							title: currentRow ? `${currentRow.ref.key} · Preview` : "Preview",
							rightTitle: "Enter:inspect",
							lines: previewContent,
							width: cols,
							height: previewHeight,
							focused: false,
						}),
					);
				}
			}
		} else {
			const list = filteredRows();
			const useDetailSidebar = cols >= 128 && !zoomPane && list.length > 1;
			const activeMatchLine =
				detailSearchQuery.trim() && lastDetailLinesMeta.matchLines.length > 0
					? lastDetailLinesMeta.matchLines[
							Math.max(0, Math.min(detailSearchMatchIdx, lastDetailLinesMeta.matchLines.length - 1))
						]
					: undefined;

			const detailPanelW = useDetailSidebar ? cols - 35 : cols;
			const detailInnerW = Math.max(40, detailPanelW - 4);
			const detailInnerH = Math.max(4, bodyHeight - 2);
			const detailContent = renderDetailPane(
				currentRow,
				currentDetail,
				options.currentModel(),
				workingSince,
				spin,
				now,
				detailTab,
				selectedFindingIndex,
				findingScrollOffset,
				textScrollOffset,
				detailInnerW,
				detailInnerH,
				(nextOffset) => {
					findingScrollOffset = nextOffset;
				},
				(nextTextOffset) => {
					textScrollOffset = nextTextOffset;
				},
				changesSubMode,
				{
					searchQuery: detailSearchQuery,
					activeMatchLine,
					selectedCommentIndex,
					diffLayout,
					onLinesMeta: (meta) => {
						lastDetailLinesMeta = meta;
						if (pendingDiffJumpFile && detailTab === "changes" && meta.sectionLines.length > 0) {
							const target = pendingDiffJumpFile.replace(/^\.?\//, "");
							const matched = meta.sectionLines.find(
								(s) => s.label === target || s.label.endsWith(`/${target}`) || target.endsWith(`/${s.label}`),
							);
							pendingDiffJumpFile = undefined;
							if (matched) {
								textScrollOffset = matched.line;
								statusMessage = `${CYAN}Jumped to diff:${RESET} ${matched.label}`;
								queueMicrotask(() => render());
							}
						}
					},
				},
			);

			const detailPanel = renderPanel({
				title: currentRow ? `Inspector · ${currentRow.ref.key}` : "PR Inspector",
				rightTitle: zoomPane ? "zoomed · z:split" : useDetailSidebar ? "z:zoom" : "[/]:PR",
				lines: detailContent,
				width: detailPanelW,
				height: bodyHeight,
				focused: true,
			});

			if (useDetailSidebar) {
				const sidebarW = 34;
				const activeIdx = currentRow
					? Math.max(
							0,
							list.findIndex((r) => r.ref.key === currentRow.ref.key),
						)
					: selectedPrIndex;
				const sidebarContent = renderPrSidebar(
					list,
					activeIdx,
					prScrollOffset,
					spin,
					sidebarW - 4,
					detailInnerH,
					(nextOffset) => {
						prScrollOffset = nextOffset;
					},
				);
				const sidebarPanel = renderPanel({
					title: `PR Queue (${list.length})`,
					rightTitle: "[/]",
					lines: sidebarContent,
					width: sidebarW,
					height: bodyHeight,
					focused: false,
				});
				lines.push(...joinColumns(sidebarPanel, detailPanel, sidebarW, detailPanelW, 1));
			} else {
				lines.push(...detailPanel);
			}
		}

		// Pad body if short
		while (lines.length < headerRows + bodyHeight) {
			lines.push("");
		}

		// Status bar
		const statusPrefix = busyAction ? `${CYAN}${spin} ${RESET}` : "";
		lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
		if (promptState) {
			const isConfirm =
				promptState.kind === "confirm-abort" ||
				promptState.kind === "confirm-reset" ||
				promptState.kind === "confirm-budget-override" ||
				promptState.kind === "confirm-batch-abort" ||
				promptState.kind === "confirm-batch-rebase" ||
				promptState.kind === "confirm-abort-repo-run" ||
				promptState.kind === "confirm-delete-repo-run" ||
				promptState.kind === "confirm-repo-budget-override";
			if (isConfirm) {
				lines.push(truncateAnsi(` ${RED}${BOLD}${promptState.label}${RESET} ${YELLOW}[y/N]${RESET}`, cols));
				lines.push(` ${FG_MUTED}y: confirm   n / Enter / Esc: cancel${RESET}`);
			} else {
				lines.push(renderInlinePromptLine(promptState.label, promptState.value, promptState.cursor, cols));
				lines.push(
					truncateAnsi(
						` ${FG_MUTED}Enter: submit   Esc: cancel   ←/→ Ctrl+A/E: move   Ctrl+W/K/U: delete${RESET}`,
						cols,
					),
				);
			}
		} else {
			const cleanStatus = statusMessage
				.replace(/[\r\n]+/g, " ")
				.replace(/\s{2,}/g, " ")
				.trim();
			lines.push(truncateAnsi(` ${statusPrefix}${cleanStatus}`, cols));
			lines.push(
				truncateAnsi(
					renderKeyLegend(
						mode,
						detailTab,
						Boolean(currentApproval),
						cols,
						mode === "table" ? selectedPrKeys.size : 0,
						repoDetailTab,
					),
					cols,
				),
			);
		}

		let renderedLines = lines.slice(0, termRows);
		if (textModal) {
			const activeModal = textModal;
			const modalBox = renderTextModal({
				title: activeModal.title,
				subtitle: activeModal.subtitle,
				markdown: activeModal.rawText,
				cols,
				rows: Math.max(8, termRows - 2),
				scrollOffset: activeModal.scrollOffset,
				setScrollOffset: (nextOffset) => {
					activeModal.scrollOffset = nextOffset;
				},
			});
			renderedLines = compositeFloatingBox(renderedLines, modalBox, cols, {
				minTop: 1,
				dimStartRow: 1,
			});
		} else if (showHelpOverlay) {
			const helpBox = renderHelpModal({
				cols,
				rows: Math.max(8, termRows - 2),
				activeMode: mode,
				category: helpCategory,
				searchQuery: helpSearchQuery,
				searchFocused: helpSearchFocused,
				scrollOffset: helpScrollOffset,
				setScrollOffset: (nextOffset) => {
					helpScrollOffset = nextOffset;
				},
			});
			renderedLines = compositeFloatingBox(renderedLines, helpBox, cols, {
				minTop: 1,
				dimStartRow: 1,
			});
		}

		// Write full frame in one DEC 2026 synchronized write to prevent flicker
		const frame = `${ESC}[?2026h${ESC}[H${renderedLines
			.map((l) => `${l.replace(/[\r\n]+/g, " ")}${ESC}[K`)
			.join("\n")}${ESC}[J${ESC}[?2026l`;
		output.write(frame);
	};

	// Setup alternate screen + raw mode
	output.write(`${ESC}[?1049h${ESC}[?25l`);
	// Shorten escapeCodeTimeout from Node's 500ms default so pressing Esc to exit detail view feels instant
	readline.emitKeypressEvents(input, { escapeCodeTimeout: 50 } as unknown as readline.Interface);
	if (typeof input.setRawMode === "function") input.setRawMode(true);
	input.resume();

	const unsubEvents = options.subscribeEvents?.((msg) => {
		statusMessage = msg;
		recordLocalEvent(msg);
		if (/^CI failed on /i.test(msg)) {
			notifyIfEnabled("PR Shepherd — CI Failed", msg);
		} else if (/^CI passed on /i.test(msg)) {
			notifyIfEnabled("PR Shepherd — CI Passed", msg);
		} else if (/^Approval required/i.test(msg)) {
			notifyIfEnabled("PR Shepherd — Approval Needed", msg);
		}
		scheduleDataRefresh();
	});

	taskWatch = await options.shepherd.harness.watchTaskGraph(BACKGROUND_CONTEXT);
	applyTaskGraph(taskWatch.value);
	taskWatch.start(async (call) => {
		if (closed || call.kind !== "value") return;
		applyTaskGraph(call.value);
		scheduleDataRefresh();
	});

	registryWatch = await options.shepherd.harness.watchDoc(ShepherdRegistryDoc, BACKGROUND_CONTEXT);
	registryWatch?.start(async (call) => {
		if (closed || call.kind !== "value") return;
		scheduleDataRefresh();
	});

	const onResize = () => render();
	output.on("resize", onResize);

	if (options.updateCheck) {
		void options.updateCheck
			.then((update) => {
				if (closed || !update) return;
				availableUpdate = update;
				recordLocalEvent(
					`Update available: v${update.currentVersion} -> v${update.latestVersion} (${update.upgradeHint})`,
				);
				if (statusMessage === DEFAULT_READY_STATUS) {
					statusMessage = `${YELLOW}Update available: v${update.currentVersion} → v${update.latestVersion}${RESET} ${DIM}(run: ${update.upgradeHint})${RESET}`;
				}
				render();
			})
			.catch(() => {});
	}

	render();

	const runAsyncAction = (label: string, fn: () => Promise<string>) => {
		busyAction = true;
		statusMessage = label;
		syncActivityTimers();
		render();
		void fn()
			.then((msg) => {
				statusMessage = msg;
				recordLocalEvent(msg);
			})
			.catch((err) => {
				const errMsg = `${RED}Error: ${err instanceof Error ? err.message : String(err)}${RESET}`;
				statusMessage = errMsg;
				recordLocalEvent(errMsg);
			})
			.finally(() => {
				busyAction = false;
				syncActivityTimers();
				void refreshData();
			});
	};

	const startPrReview = (targetKey: string, label: string, successVerb = "Queued review") => {
		busyAction = true;
		statusMessage = label;
		syncActivityTimers();
		render();
		void options.shepherd
			.reviewPrNow(targetKey, BACKGROUND_CONTEXT)
			.then((ref) => {
				const msg = `${CYAN}${successVerb} for ${ref.key} @ ${ref.headSha.slice(0, 8)}.${RESET}`;
				statusMessage = msg;
				recordLocalEvent(msg);
			})
			.catch((err) => {
				if (isBudgetExceededError(err)) {
					const reason = err.check.reason ?? "Budget limit reached";
					promptState = {
						kind: "confirm-budget-override",
						label: `${reason} — force review ${targetKey} anyway?`,
						targetPrKey: targetKey,
						value: "",
					};
					statusMessage = `${YELLOW}${reason}. Press y to override once, or B to adjust limits.${RESET}`;
					recordLocalEvent(`Budget guardrail paused manual review for ${targetKey}: ${reason}`);
				} else {
					const errMsg = `${RED}Error: ${err instanceof Error ? err.message : String(err)}${RESET}`;
					statusMessage = errMsg;
					recordLocalEvent(errMsg);
				}
			})
			.finally(() => {
				busyAction = false;
				syncActivityTimers();
				void refreshData();
			});
	};

	const openPathInEditor = (targetPath: string, displayLabel: string, line?: number) => {
		const invocation = buildEditorInvocation(targetPath, line);
		if (invocation.mode === "gui") {
			void spawnDetachedEditor(invocation)
				.then(() => {
					statusMessage = `${GREEN}Opened ${displayLabel} in ${invocation.label}.${RESET}`;
					render();
				})
				.catch((err) => {
					statusMessage = `${RED}Could not open ${invocation.label}: ${err instanceof Error ? err.message : String(err)}${RESET}`;
					render();
				});
			return;
		}

		// Terminal editor: suspend raw mode & alternate screen cleanly, then restore.
		if (input.isTTY) input.setRawMode(false);
		output.write(`${ESC}[?25h${ESC}[?1049l`);
		let editorErr: string | undefined;
		try {
			const res = spawnSync(invocation.cmd, [...invocation.args], { stdio: "inherit" });
			if (res.error) {
				editorErr = res.error.message;
			} else if (res.status !== 0 && res.status !== null) {
				editorErr = `${invocation.cmd} exited with status ${res.status}`;
			}
		} catch (e) {
			editorErr = e instanceof Error ? e.message : String(e);
		} finally {
			output.write(`${ESC}[?1049h${ESC}[?25l`);
			if (input.isTTY) input.setRawMode(true);
			input.resume();
		}

		statusMessage = editorErr
			? `${RED}Editor error: ${editorErr}${RESET}`
			: `${GREEN}Closed ${invocation.label} (${displayLabel}).${RESET}`;
		render();
	};

	const openWorktreeShell = (worktreePath: string, prKey: string) => {
		if (input.isTTY) input.setRawMode(false);
		output.write(`${ESC}[?25h${ESC}[?1049l`);
		let shellErr: string | undefined;
		try {
			if (options.spawnShell) {
				const res = options.spawnShell(worktreePath, prKey);
				if (res.error) shellErr = res.error.message;
				else if (res.status !== 0 && res.status !== null && res.status !== undefined) {
					shellErr = `shell exited with status ${res.status}`;
				}
			} else {
				const shellBin =
					process.platform === "win32"
						? process.env.ComSpec?.trim() || "cmd.exe"
						: process.env.SHELL?.trim() || "/bin/sh";
				output.write(
					`\n${CYAN}${BOLD}PR Shepherd${RESET} — interactive shell in ${BOLD}${prKey}${RESET} (${worktreePath})\n${DIM}Type 'exit' or press Ctrl+D to return to PR Shepherd.${RESET}\n\n`,
				);
				const res = spawnSync(shellBin, [], {
					cwd: worktreePath,
					stdio: "inherit",
					env: {
						...process.env,
						PR_SHEPHERD_PR_KEY: prKey,
						PR_SHEPHERD_WORKTREE: worktreePath,
					},
				});
				if (res.error) shellErr = res.error.message;
				else if (res.status !== 0 && res.status !== null) {
					shellErr = `${path.basename(shellBin)} exited with status ${res.status}`;
				}
			}
		} catch (e) {
			shellErr = e instanceof Error ? e.message : String(e);
		} finally {
			output.write(`${ESC}[?1049h${ESC}[?25l`);
			if (input.isTTY) input.setRawMode(true);
			input.resume();
		}

		statusMessage = shellErr
			? `${YELLOW}Shell returned (${prKey}): ${shellErr}${RESET}`
			: `${GREEN}Returned from shell in ${prKey}.${RESET}`;
		render();
		void refreshData();
		void refreshWorktreeChanges(prKey);
		if (mode === "detail" && detailTab === "changes" && changesSubMode === "pr-diff") {
			void refreshPrDiff(prKey);
		}
	};

	const editPendingApprovalInEditor = (pending: PendingApproval) => {
		const editorCmd = process.env.VISUAL?.trim() || process.env.EDITOR?.trim() || "vi";
		const tmpFile = path.join(os.tmpdir(), `pr-shepherd-approval-${pending.taskId}-${Date.now()}.md`);
		const initialContent =
			pending.kind === "create_pr"
				? [
						`# Title: ${pending.prTitle}`,
						`# Branch: ${pending.branchName ?? ""}`,
						`# Commit: ${pending.commitMessage ?? pending.prTitle}`,
						`# Draft: ${pending.prDraft ? "true" : "false"}`,
						"# Edit PR title, branch, commit message, draft flag, or Markdown body below.",
						"",
						pending.body,
						"",
					].join("\n")
				: pending.kind === "push"
					? [
							`# Edit commit message for push to origin/${pending.headRef ?? "(branch)"}`,
							"# Lines starting with '#' are ignored. Save empty file to cancel.",
							pending.commitMessage ?? "",
							"",
						].join("\n")
					: [
							`# Event: ${pending.event}`,
							"# Allowed events: COMMENT | APPROVE | REQUEST_CHANGES",
							"# Edit the review markdown below. Save an empty body to cancel.",
							"",
							pending.body,
							"",
						].join("\n");

		fs.writeFileSync(tmpFile, initialContent, "utf8");

		// Temporarily leave raw mode and alternate screen so $EDITOR owns the terminal cleanly
		if (input.isTTY) input.setRawMode(false);
		output.write(`${ESC}[?25h${ESC}[?1049l`);
		let edited: string | undefined;
		let editorErr: string | undefined;
		try {
			const parts = editorCmd.split(/\s+/).filter(Boolean);
			const res = spawnSync(parts[0]!, [...parts.slice(1), tmpFile], { stdio: "inherit" });
			if (res.error) {
				editorErr = res.error.message;
			} else if (res.status !== 0) {
				editorErr = `${editorCmd} exited with status ${res.status ?? 1}`;
			} else {
				edited = fs.readFileSync(tmpFile, "utf8");
			}
		} catch (e) {
			editorErr = e instanceof Error ? e.message : String(e);
		} finally {
			try {
				fs.unlinkSync(tmpFile);
			} catch {
				// ignore
			}
			output.write(`${ESC}[?1049h${ESC}[?25l`);
			if (input.isTTY) input.setRawMode(true);
			input.resume();
		}

		if (editorErr) {
			statusMessage = `${RED}Editor error: ${editorErr}${RESET}`;
			render();
			return;
		}
		if (edited === undefined) {
			statusMessage = "Edit cancelled.";
			render();
			return;
		}

		if (pending.kind === "create_pr") {
			let nextTitle = pending.prTitle;
			let nextBranch = pending.branchName;
			let nextCommit = pending.commitMessage;
			let nextDraft = Boolean(pending.prDraft);
			const bodyLines: string[] = [];
			for (const line of edited.split(/\r?\n/)) {
				const titleMatch = line.match(/^#\s*Title:\s*(.+)\s*$/i);
				if (titleMatch) {
					nextTitle = titleMatch[1]!.trim();
					continue;
				}
				const branchMatch = line.match(/^#\s*Branch:\s*(.+)\s*$/i);
				if (branchMatch) {
					nextBranch = branchMatch[1]!.trim();
					continue;
				}
				const commitMatch = line.match(/^#\s*Commit:\s*(.+)\s*$/i);
				if (commitMatch) {
					nextCommit = commitMatch[1]!.trim();
					continue;
				}
				const draftMatch = line.match(/^#\s*Draft:\s*(true|false)\s*$/i);
				if (draftMatch) {
					nextDraft = draftMatch[1]!.toLowerCase() === "true";
					continue;
				}
				if (line.startsWith("# Edit PR title")) continue;
				bodyLines.push(line);
			}
			const nextBody = bodyLines.join("\n").trim();
			if (!nextTitle) {
				statusMessage = "PR creation edit cancelled (empty title).";
				render();
				return;
			}
			runAsyncAction(`Approving PR creation on ${pending.ownerRepo ?? pending.prKey}...`, async () => {
				const res = await options.shepherd.decideApproval(
					String(pending.taskId),
					{
						allow: true,
						overrideTitle: nextTitle,
						...(nextBranch ? { overrideBranchName: nextBranch } : {}),
						...(nextCommit ? { overrideCommitMessage: nextCommit } : {}),
						overrideBody: nextBody,
						overrideDraft: nextDraft,
					},
					BACKGROUND_CONTEXT,
				);
				return `${GREEN}Approved PR creation for ${res.approval.prKey} (${res.result}).${RESET}`;
			});
			return;
		}

		if (pending.kind === "push") {
			const nextMsg = edited
				.split(/\r?\n/)
				.filter((l) => !l.trimStart().startsWith("#"))
				.join("\n")
				.trim();
			if (!nextMsg) {
				statusMessage = "Push approval edit cancelled (empty commit message).";
				render();
				return;
			}
			runAsyncAction(`Approving push on ${pending.prKey} with edited commit message...`, async () => {
				const res = await options.shepherd.decideApproval(
					String(pending.taskId),
					{ allow: true, overrideCommitMessage: nextMsg },
					BACKGROUND_CONTEXT,
				);
				return `${GREEN}Approved git push on ${res.approval.prKey} with edited commit message (${res.result}).${RESET}`;
			});
			return;
		}

		let nextEvent: ReviewEvent = pending.event === "PUSH" || pending.event === "CREATE_PR" ? "COMMENT" : pending.event;
		const bodyLines: string[] = [];
		for (const line of edited.split(/\r?\n/)) {
			const evMatch = line.match(/^#\s*Event:\s*(COMMENT|APPROVE|REQUEST_CHANGES)\s*$/i);
			if (evMatch) {
				nextEvent = evMatch[1]!.toUpperCase() as ReviewEvent;
				continue;
			}
			if (line.startsWith("# Allowed events:") || line.startsWith("# Edit the review markdown")) {
				continue;
			}
			bodyLines.push(line);
		}
		const nextBody = bodyLines.join("\n").trim();
		if (!nextBody && nextEvent !== "APPROVE") {
			statusMessage = "Review approval edit cancelled (empty body).";
			render();
			return;
		}
		runAsyncAction(`Posting edited ${nextEvent} review on ${pending.prKey}...`, async () => {
			const res = await options.shepherd.decideApproval(
				String(pending.taskId),
				{ allow: true, overrideEvent: nextEvent, overrideBody: nextBody },
				BACKGROUND_CONTEXT,
			);
			return `${GREEN}Approved edited ${nextEvent} review on ${res.approval.prKey} (${res.result}).${RESET}`;
		});
	};

	const launchRepoRun = (ownerRepo: string, taskPrompt: string, skills: readonly string[], ignoreBudget = false) => {
		runAsyncAction(`Starting repo agent on ${ownerRepo}...`, async () => {
			try {
				const started = await options.shepherd.startRepoRun(
					ownerRepo,
					{ prompt: taskPrompt, skills, ...(ignoreBudget ? { ignoreBudget: true } : {}) },
					BACKGROUND_CONTEXT,
				);
				openRepoDetail(ownerRepo, { tab: "live", runId: started.ref.id, returnMode: "repos" });
				return `${GREEN}Started repo run ${started.ref.id} on ${ownerRepo}${skills.length > 0 ? ` [${skills.join(", ")}]` : ""}.${RESET}`;
			} catch (err) {
				if (!ignoreBudget && isBudgetExceededError(err)) {
					promptState = {
						kind: "confirm-repo-budget-override",
						label: `${err.check.reason ?? "Budget limit reached"}. Start repo run on ${ownerRepo} anyway?`,
						targetOwnerRepo: ownerRepo,
						targetPrompt: taskPrompt,
						targetSkills: [...skills],
						value: "",
					};
					return `${YELLOW}${err.check.reason ?? "Budget limit reached"} — confirm override [y/N].${RESET}`;
				}
				throw err;
			}
		});
	};

	const submitPrompt = (state: InputPromptState) => {
		const text = state.value.trim();
		promptState = undefined;
		if (state.kind === "search") {
			searchQuery = text;
			selectedPrIndex = 0;
			prScrollOffset = 0;
			statusMessage = text ? `Search: "${text}" (press '/' then Enter to clear)` : "Cleared search filter.";
			render();
			void refreshData();
			return;
		}
		if (state.kind === "detail-search") {
			if (mode === "repo-detail") {
				repoDetailSearchQuery = text;
				repoDetailSearchMatchIdx = 0;
				if (!text) {
					statusMessage = "Cleared in-tab search.";
					render();
					return;
				}
				render();
				if (lastRepoDetailLinesMeta.matchLines.length > 0) {
					repoDetailScrollOffset = Math.max(0, lastRepoDetailLinesMeta.matchLines[0]! - 2);
					statusMessage = `${YELLOW}Match 1/${lastRepoDetailLinesMeta.matchLines.length} for "${text}"${RESET} ${DIM}(n/N: next/prev · Esc: clear)${RESET}`;
					render();
				} else {
					statusMessage = `${YELLOW}No matches for "${text}" in this tab.${RESET}`;
					render();
				}
				return;
			}
			detailSearchQuery = text;
			detailSearchMatchIdx = 0;
			if (!text) {
				statusMessage = "Cleared in-tab search.";
				render();
				return;
			}
			// Render once to compute fresh matchLines, then jump to first match if found
			render();
			if (lastDetailLinesMeta.matchLines.length > 0) {
				textScrollOffset = Math.max(0, lastDetailLinesMeta.matchLines[0]! - 2);
				statusMessage = `${YELLOW}Match 1/${lastDetailLinesMeta.matchLines.length} for "${text}"${RESET} ${DIM}(n/N: next/prev · Esc: clear)${RESET}`;
				render();
			} else {
				statusMessage = `${YELLOW}No matches for "${text}" in this tab.${RESET}`;
				render();
			}
			return;
		}
		if (
			!text &&
			state.kind !== "reject" &&
			state.kind !== "address-comment" &&
			state.kind !== "approve-pr" &&
			state.kind !== "batch-approve-pr" &&
			state.kind !== "close-pr" &&
			state.kind !== "merge-pr" &&
			state.kind !== "rebase-pr" &&
			state.kind !== "set-budget"
		) {
			statusMessage = "Cancelled (empty input).";
			render();
			return;
		}
		if (state.kind === "add-repo") {
			runAsyncAction(`Adding repo ${text}...`, async () => {
				const added = await options.shepherd.addRepo(text, BACKGROUND_CONTEXT);
				await options.shepherd.triggerPoll("tui-add-repo", BACKGROUND_CONTEXT);
				return `${GREEN}Watching ${added.ownerRepo}${RESET} — polling open PRs...`;
			});
		} else if (state.kind === "remove-repo") {
			runAsyncAction(`Removing repo ${text}...`, async () => {
				const removed = await options.shepherd.removeRepo(text, BACKGROUND_CONTEXT);
				return `${YELLOW}Stopped watching ${removed.ownerRepo}.${RESET}`;
			});
		} else if (state.kind === "steer" && state.targetPrKey) {
			runAsyncAction(`Sending steer to ${state.targetPrKey}...`, async () => {
				const res = await options.shepherd.steerPr(state.targetPrKey!, text, BACKGROUND_CONTEXT);
				return `${GREEN}Sent (${res.mode}) to ${res.ref.key} — agent started working.${RESET}`;
			});
		} else if (state.kind === "fork" && state.targetPrKey) {
			const forkPrKey = state.targetPrKey;
			runAsyncAction(`Forking ${forkPrKey} for side investigation...`, async () => {
				const res = await options.shepherd.forkPr(forkPrKey, text, BACKGROUND_CONTEXT);
				textModal = {
					title: `Fork Answer · ${forkPrKey}`,
					subtitle: `Q: ${text}`,
					rawText: res.answer,
					scrollOffset: 0,
				};
				return `${GREEN}Fork answer ready for ${forkPrKey}${RESET} ${DIM}(y to copy · Esc to close)${RESET}`;
			});
		} else if (state.kind === "reject" && state.targetPrKey) {
			runAsyncAction(`Rejecting approval on ${state.targetPrKey}...`, async () => {
				const res = await options.shepherd.decideApproval(
					state.targetTaskId ?? state.targetPrKey!,
					{ allow: false, note: text || undefined },
					BACKGROUND_CONTEXT,
				);
				const label = res.approval.kind === "push" ? "push" : "review";
				return `${YELLOW}Rejected ${label} on ${res.approval.prKey} (${res.result}).${RESET}`;
			});
		} else if (state.kind === "approve-pr" && state.targetPrKey) {
			runAsyncAction(`Approving ${state.targetPrKey} on GitHub...`, async () => {
				const res = await options.shepherd.approvePr(state.targetPrKey!, text, BACKGROUND_CONTEXT);
				return `${GREEN}Approved ${res.ref.key} on GitHub.${RESET}`;
			});
		} else if (state.kind === "close-pr" && state.targetPrKey) {
			runAsyncAction(`Closing ${state.targetPrKey} on GitHub...`, async () => {
				const res = await options.shepherd.closePr(
					state.targetPrKey!,
					text ? { comment: text } : undefined,
					BACKGROUND_CONTEXT,
				);
				return `${YELLOW}Closed ${res.ref.key} on GitHub and removed from table.${RESET}`;
			});
		} else if (state.kind === "merge-pr" && state.targetPrKey) {
			const tokens = text.toLowerCase().split(/\s+/).filter(Boolean);
			const method: MergeMethod = tokens.includes("rebase") ? "rebase" : tokens.includes("merge") ? "merge" : "squash";
			const auto = tokens.includes("auto") || tokens.includes("--auto");
			const deleteBranch = tokens.includes("delete") || tokens.includes("--delete-branch");
			runAsyncAction(`${auto ? "Enabling auto-merge" : "Merging"} ${state.targetPrKey} (${method})...`, async () => {
				const res = await options.shepherd.mergePr(
					state.targetPrKey!,
					{ method, auto, deleteBranch },
					BACKGROUND_CONTEXT,
				);
				return res.mergedImmediately
					? `${GREEN}Merged ${res.ref.key} (${method}) and removed from table.${RESET}`
					: `${GREEN}Enabled auto-merge (${method}) on ${res.ref.key}.${RESET}`;
			});
		} else if (state.kind === "rebase-pr" && state.targetPrKey) {
			const targetBranch = text.replace(/^origin\//, "").trim() || undefined;
			runAsyncAction(`Rebasing ${state.targetPrKey} onto origin/${targetBranch ?? "base"}...`, async () => {
				const res = await options.shepherd.rebasePr(
					state.targetPrKey!,
					{ ...(targetBranch ? { targetBranch } : {}), askAgentOnConflict: true },
					BACKGROUND_CONTEXT,
				);
				if (res.result.status === "rebased") {
					return `${GREEN}Rebased ${res.ref.key} onto origin/${res.targetBase} -> ${res.result.headSha.slice(0, 8)} (pushed with lease).${RESET}`;
				}
				if (res.result.status === "up_to_date") {
					return `${DIM}${res.result.output}${RESET}`;
				}
				return `${YELLOW}Rebase conflict on ${res.ref.key} (onto origin/${res.targetBase}) — handed to agent to resolve.${RESET}`;
			});
		} else if (state.kind === "confirm-abort" && state.targetPrKey) {
			if (!/^y(es)?$/i.test(text)) {
				statusMessage = "Cancelled abort.";
				render();
				return;
			}
			runAsyncAction(`Aborting agent on ${state.targetPrKey}...`, async () => {
				const ref = await options.shepherd.abortPr(state.targetPrKey!, BACKGROUND_CONTEXT);
				return `${YELLOW}Aborted active run/approval on ${ref.key}.${RESET}`;
			});
		} else if (state.kind === "confirm-reset" && state.targetPrKey) {
			if (!/^y(es)?$/i.test(text)) {
				statusMessage = "Cancelled worktree reset.";
				render();
				return;
			}
			runAsyncAction(`Resetting local worktree changes on ${state.targetPrKey}...`, async () => {
				const ref = await options.shepherd.resetPrWorktree(state.targetPrKey!, BACKGROUND_CONTEXT);
				return `${YELLOW}Discarded uncommitted worktree changes on ${ref.key}.${RESET}`;
			});
		} else if (state.kind === "confirm-budget-override" && state.targetPrKey) {
			if (!/^y(es)?$/i.test(text)) {
				statusMessage = "Cancelled review (budget cap kept).";
				render();
				return;
			}
			const targetKey = state.targetPrKey;
			runAsyncAction(`Force-starting review for ${targetKey} (budget override)...`, async () => {
				const ref = await options.shepherd.reviewPrNow(targetKey, BACKGROUND_CONTEXT, { ignoreBudget: true });
				return `${YELLOW}Queued review for ${ref.key} @ ${ref.headSha.slice(0, 8)} (budget overridden for this run).${RESET}`;
			});
		} else if (state.kind === "set-budget") {
			const parsed = parseBudgetInput(text);
			if (!parsed.ok) {
				statusMessage = `${RED}${parsed.error}${RESET}`;
				render();
				return;
			}
			runAsyncAction("Updating live budget limits...", async () => {
				const updated = await options.shepherd.setBudget(parsed.budget, BACKGROUND_CONTEXT);
				if (!updated) {
					return `${YELLOW}Budget limits cleared (unlimited spend; persisted in SQLite).${RESET}`;
				}
				return `${GREEN}Budget updated: ${formatBudgetInline(updated)} (live & persisted in SQLite).${RESET}`;
			});
		} else if (state.kind === "answer-finding" && state.targetPrKey && state.targetFindingId) {
			runAsyncAction(`Starting agent on ${state.targetFindingId} (${state.targetPrKey})...`, async () => {
				const res = await options.shepherd.answerFinding(
					state.targetPrKey!,
					state.targetFindingId!,
					text,
					BACKGROUND_CONTEXT,
				);
				const how =
					res.delivery === "woke_approval"
						? "unparked approval gate — agent working"
						: `agent working (${res.delivery})`;
				return `${GREEN}Answered ${res.findingId} on ${res.ref.key} — ${how}.${RESET}`;
			});
		} else if (state.kind === "address-comment" && state.targetPrKey && state.targetCommentId) {
			runAsyncAction(`Steering agent to address comment on ${state.targetPrKey}...`, async () => {
				const res = await options.shepherd.addressPrComment(
					state.targetPrKey!,
					state.targetCommentId!,
					text || undefined,
					BACKGROUND_CONTEXT,
				);
				return `${CYAN}Agent addressing GitHub comment on ${res.ref.key} (${res.mode}).${RESET}`;
			});
		} else if (state.kind === "reply-comment" && state.targetPrKey && state.targetCommentId) {
			runAsyncAction(`Posting reply on GitHub (${state.targetPrKey})...`, async () => {
				const res = await options.shepherd.replyToPrComment(
					state.targetPrKey!,
					state.targetCommentId!,
					text,
					BACKGROUND_CONTEXT,
				);
				if (detail && detail.prKey === res.ref.key) {
					detail = { ...detail, commentsSnapshot: res.comments };
				}
				return `${GREEN}Posted reply on ${res.ref.key} (${res.comments.comments.length} comment(s)).${RESET}`;
			});
		} else if (state.kind === "batch-steer" && state.targetPrKeys && state.targetPrKeys.length > 0) {
			const keys = [...state.targetPrKeys];
			selectedPrKeys.clear();
			runAsyncAction(`Steering ${keys.length} selected PR(s)...`, async () => {
				let ok = 0;
				const errors: string[] = [];
				for (const prKey of keys) {
					try {
						await options.shepherd.steerPr(prKey, text, BACKGROUND_CONTEXT);
						ok++;
					} catch (err) {
						errors.push(`${prKey}: ${err instanceof Error ? err.message : String(err)}`);
					}
				}
				return errors.length > 0
					? `${YELLOW}Steered ${ok}/${keys.length} PR(s) (${errors.length} failed: ${errors[0]}).${RESET}`
					: `${GREEN}Steered ${ok} PR(s) — agents working.${RESET}`;
			});
		} else if (state.kind === "batch-approve-pr" && state.targetPrKeys && state.targetPrKeys.length > 0) {
			const keys = [...state.targetPrKeys];
			selectedPrKeys.clear();
			runAsyncAction(`Approving ${keys.length} selected PR(s) on GitHub...`, async () => {
				let ok = 0;
				const errors: string[] = [];
				for (const prKey of keys) {
					try {
						await options.shepherd.approvePr(prKey, text, BACKGROUND_CONTEXT);
						ok++;
					} catch (err) {
						errors.push(`${prKey}: ${err instanceof Error ? err.message : String(err)}`);
					}
				}
				return errors.length > 0
					? `${YELLOW}Approved ${ok}/${keys.length} PR(s) on GitHub (${errors.length} failed: ${errors[0]}).${RESET}`
					: `${GREEN}Approved ${ok} PR(s) on GitHub.${RESET}`;
			});
		} else if (state.kind === "confirm-batch-abort" && state.targetPrKeys && state.targetPrKeys.length > 0) {
			if (!/^y(es)?$/i.test(text)) {
				statusMessage = "Cancelled batch abort.";
				render();
				return;
			}
			const keys = [...state.targetPrKeys];
			selectedPrKeys.clear();
			runAsyncAction(`Aborting ${keys.length} selected PR(s)...`, async () => {
				let ok = 0;
				const errors: string[] = [];
				for (const prKey of keys) {
					try {
						await options.shepherd.abortPr(prKey, BACKGROUND_CONTEXT);
						ok++;
					} catch (err) {
						errors.push(`${prKey}: ${err instanceof Error ? err.message : String(err)}`);
					}
				}
				return errors.length > 0
					? `${YELLOW}Aborted ${ok}/${keys.length} PR(s) (${errors.length} failed: ${errors[0]}).${RESET}`
					: `${YELLOW}Aborted ${ok} selected PR(s).${RESET}`;
			});
		} else if (state.kind === "confirm-batch-rebase" && state.targetPrKeys && state.targetPrKeys.length > 0) {
			if (!/^y(es)?$/i.test(text)) {
				statusMessage = "Cancelled batch rebase.";
				render();
				return;
			}
			const keys = [...state.targetPrKeys];
			selectedPrKeys.clear();
			runAsyncAction(`Rebasing ${keys.length} selected PR(s)...`, async () => {
				let rebased = 0;
				let upToDate = 0;
				let conflicts = 0;
				const errors: string[] = [];
				for (const prKey of keys) {
					try {
						const res = await options.shepherd.rebasePr(prKey, { askAgentOnConflict: true }, BACKGROUND_CONTEXT);
						if (res.result.status === "rebased") rebased++;
						else if (res.result.status === "up_to_date") upToDate++;
						else conflicts++;
					} catch (err) {
						errors.push(`${prKey}: ${err instanceof Error ? err.message : String(err)}`);
					}
				}
				const parts = [
					...(rebased > 0 ? [`${rebased} rebased`] : []),
					...(upToDate > 0 ? [`${upToDate} up-to-date`] : []),
					...(conflicts > 0 ? [`${conflicts} handed to agent`] : []),
					...(errors.length > 0 ? [`${errors.length} failed`] : []),
				];
				return `${errors.length > 0 ? YELLOW : GREEN}Batch rebase (${keys.length}): ${parts.join(", ") || "done"}.${RESET}`;
			});
		} else if (state.kind === "repo-run-prompt" && state.targetOwnerRepo) {
			const ownerRepo = state.targetOwnerRepo;
			const skills = state.targetSkills ?? [];
			if (!text && skills.length === 0) {
				statusMessage = "Repo run cancelled (provide a task prompt or select at least one skill).";
				render();
				return;
			}
			launchRepoRun(ownerRepo, text, skills, false);
		} else if (state.kind === "confirm-repo-budget-override" && state.targetOwnerRepo) {
			if (text.toLowerCase() !== "y") {
				statusMessage = "Repo run cancelled (budget cap kept).";
				render();
				return;
			}
			launchRepoRun(state.targetOwnerRepo, state.targetPrompt ?? "", state.targetSkills ?? [], true);
		} else if (state.kind === "steer-repo-run" && state.targetRunId) {
			const runId = state.targetRunId;
			if (!text) {
				statusMessage = "Steer cancelled (empty prompt).";
				render();
				return;
			}
			runAsyncAction(`Steering repo run ${runId}...`, async () => {
				const res = await options.shepherd.steerRepoRun(runId, text, BACKGROUND_CONTEXT);
				return `${CYAN}Sent steer instruction to ${res.ref.id} (${res.mode}).${RESET}`;
			});
		} else if (state.kind === "answer-repo-finding" && state.targetRunId && state.targetFindingId) {
			const runId = state.targetRunId;
			const findingId = state.targetFindingId;
			if (!text) {
				statusMessage = "Finding reply cancelled (empty answer).";
				render();
				return;
			}
			runAsyncAction(`Submitting response to ${findingId} on ${runId}...`, async () => {
				const res = await options.shepherd.answerRepoFinding(runId, findingId, text, BACKGROUND_CONTEXT);
				return `${GREEN}Delivered reply to ${res.findingId} on ${res.ref.id} (${res.delivery}).${RESET}`;
			});
		} else if (state.kind === "confirm-abort-repo-run" && state.targetRunId) {
			const runId = state.targetRunId;
			if (text.toLowerCase() !== "y") {
				statusMessage = "Abort cancelled.";
				render();
				return;
			}
			runAsyncAction(`Aborting repo run ${runId}...`, async () => {
				await options.shepherd.abortRepoRun(runId, BACKGROUND_CONTEXT);
				return `${YELLOW}Aborted repo run ${runId}.${RESET}`;
			});
		} else if (state.kind === "confirm-delete-repo-run" && state.targetRunId) {
			const runId = state.targetRunId;
			if (text.toLowerCase() !== "y") {
				statusMessage = "Delete cancelled.";
				render();
				return;
			}
			runAsyncAction(`Deleting repo run ${runId} and its worktree...`, async () => {
				await options.shepherd.deleteRepoRun(runId, BACKGROUND_CONTEXT);
				repoRunDetail = undefined;
				repoDetailRunIndex = Math.max(0, repoDetailRunIndex - 1);
				return `${YELLOW}Deleted repo run ${runId} and cleaned up worktree.${RESET}`;
			});
		}
	};

	let onKeypress: ((str: string, key: readline.Key) => void) | undefined;

	try {
		const done = new Promise<"quit" | "repl">((resolve) => {
			const finish = (action: "quit" | "repl") => {
				if (closed) return;
				closed = true;
				exitAction = action;
				resolve(action);
			};

			let lastCtrlCAt = 0;

			onKeypress = (str: string, rawKey?: readline.Key) => {
				if (closed) return;
				const key: readline.Key = rawKey ?? {};

				if (key.ctrl && key.name === "c") {
					const nowTs = Date.now();
					if (agentActivity.workingCount > 0 && nowTs - lastCtrlCAt > 2_000) {
						lastCtrlCAt = nowTs;
						statusMessage = `${YELLOW}${BOLD}${agentActivity.workingCount} agent(s) still working — press Ctrl+C again within 2s to quit (state persists in SQLite).${RESET}`;
						render();
						return;
					}
					finish("quit");
					return;
				}
				lastCtrlCAt = 0;

				// Inline text prompt input handling
				if (promptState) {
					const isConfirmPrompt =
						promptState.kind === "confirm-abort" ||
						promptState.kind === "confirm-reset" ||
						promptState.kind === "confirm-budget-override" ||
						promptState.kind === "confirm-batch-abort" ||
						promptState.kind === "confirm-batch-rebase" ||
						promptState.kind === "confirm-abort-repo-run" ||
						promptState.kind === "confirm-delete-repo-run" ||
						promptState.kind === "confirm-repo-budget-override";
					if (isConfirmPrompt) {
						if (str === "y" || str === "Y") {
							const active = promptState;
							active.value = "y";
							submitPrompt(active);
							return;
						}
						if (str === "n" || str === "N" || key.name === "escape" || key.name === "return" || key.name === "enter") {
							promptState = undefined;
							statusMessage = "Cancelled.";
							render();
							return;
						}
						return;
					}
					const outcome = applyPromptKey(promptState, str, key);
					if (outcome === "cancel") {
						if (promptState.kind === "search") {
							searchQuery = promptState.previousValue ?? "";
							selectedPrIndex = 0;
							prScrollOffset = 0;
						} else if (promptState.kind === "detail-search") {
							if (mode === "repo-detail") {
								repoDetailSearchQuery = promptState.previousValue ?? "";
								repoDetailSearchMatchIdx = 0;
							} else {
								detailSearchQuery = promptState.previousValue ?? "";
								detailSearchMatchIdx = 0;
							}
						}
						promptState = undefined;
						statusMessage = "Cancelled.";
						render();
						return;
					}
					if (outcome === "submit") {
						submitPrompt(promptState);
						return;
					}
					if (outcome === "updated") {
						if (promptState.kind === "search") {
							searchQuery = promptState.value;
							selectedPrIndex = 0;
							prScrollOffset = 0;
						} else if (promptState.kind === "detail-search") {
							if (mode === "repo-detail") {
								repoDetailSearchQuery = promptState.value;
								repoDetailSearchMatchIdx = 0;
								render();
								if (repoDetailSearchQuery.trim() && lastRepoDetailLinesMeta.matchLines.length > 0) {
									repoDetailScrollOffset = Math.max(0, lastRepoDetailLinesMeta.matchLines[0]! - 2);
								}
							} else {
								detailSearchQuery = promptState.value;
								detailSearchMatchIdx = 0;
								render();
								if (detailSearchQuery.trim() && lastDetailLinesMeta.matchLines.length > 0) {
									textScrollOffset = Math.max(0, lastDetailLinesMeta.matchLines[0]! - 2);
								}
							}
						}
						render();
					}
					return;
				}

				if (textModal) {
					if (key.name === "escape" || str === "q" || key.name === "return" || key.name === "enter") {
						textModal = undefined;
						render();
						return;
					}
					if (str === "y") {
						const res = copyToClipboard(textModal.rawText);
						statusMessage = res.ok
							? `${GREEN}Copied modal content to clipboard (${textModal.rawText.length} chars).${RESET}`
							: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
						render();
						return;
					}
					if (key.name === "up" || str === "k") {
						textModal.scrollOffset = Math.max(0, textModal.scrollOffset - 1);
						render();
						return;
					}
					if (key.name === "down" || str === "j") {
						textModal.scrollOffset += 1;
						render();
						return;
					}
					if (key.name === "pageup" || str === "u" || (key.ctrl && key.name === "u")) {
						textModal.scrollOffset = Math.max(0, textModal.scrollOffset - 8);
						render();
						return;
					}
					if (key.name === "pagedown" || str === " " || (key.ctrl && key.name === "d")) {
						textModal.scrollOffset += 8;
						render();
						return;
					}
					if (key.name === "home" || str === "g") {
						textModal.scrollOffset = 0;
						render();
						return;
					}
					if (key.name === "end") {
						textModal.scrollOffset = Number.MAX_SAFE_INTEGER;
						render();
						return;
					}
					return;
				}

				if (showHelpOverlay) {
					if (helpSearchFocused) {
						if (key.name === "escape") {
							if (helpSearchQuery.length > 0) {
								helpSearchQuery = "";
								helpScrollOffset = 0;
							} else {
								helpSearchFocused = false;
							}
							render();
							return;
						}
						if (key.name === "return" || key.name === "enter") {
							helpSearchFocused = false;
							render();
							return;
						}
						if (key.name === "backspace") {
							helpSearchQuery = helpSearchQuery.slice(0, -1);
							helpScrollOffset = 0;
							render();
							return;
						}
						if (key.ctrl && key.name === "u") {
							helpSearchQuery = "";
							helpScrollOffset = 0;
							render();
							return;
						}
						if (str && !key.ctrl && !key.meta && str.length === 1 && str >= " ") {
							helpSearchQuery += str;
							helpScrollOffset = 0;
							render();
							return;
						}
						return;
					}
					if (str === "/") {
						helpSearchFocused = true;
						helpScrollOffset = 0;
						render();
						return;
					}
					if (key.name === "escape") {
						if (helpSearchQuery.length > 0) {
							helpSearchQuery = "";
							helpScrollOffset = 0;
						} else {
							showHelpOverlay = false;
						}
						render();
						return;
					}
					if (str === "?" || str === "q" || key.name === "return" || key.name === "enter") {
						showHelpOverlay = false;
						helpSearchQuery = "";
						helpSearchFocused = false;
						render();
						return;
					}
					if (key.name === "tab") {
						const idx = HELP_CATEGORIES.indexOf(helpCategory);
						const delta = key.shift ? -1 : 1;
						helpCategory = HELP_CATEGORIES[(idx + delta + HELP_CATEGORIES.length) % HELP_CATEGORIES.length]!;
						helpSearchQuery = "";
						helpScrollOffset = 0;
						render();
						return;
					}
					if (str === "1" || str === "2" || str === "3" || str === "4") {
						helpCategory = HELP_CATEGORIES[Number(str) - 1] ?? "all";
						helpSearchQuery = "";
						helpScrollOffset = 0;
						render();
						return;
					}
					if (key.name === "up" || str === "k") {
						helpScrollOffset = Math.max(0, helpScrollOffset - 1);
						render();
						return;
					}
					if (key.name === "down" || str === "j") {
						helpScrollOffset += 1;
						render();
						return;
					}
					if (key.name === "pageup" || str === "u" || (key.ctrl && key.name === "u")) {
						helpScrollOffset = Math.max(0, helpScrollOffset - 8);
						render();
						return;
					}
					if (key.name === "pagedown" || str === " " || (key.ctrl && key.name === "d")) {
						helpScrollOffset += 8;
						render();
						return;
					}
					if (key.name === "home" || str === "g") {
						helpScrollOffset = 0;
						render();
						return;
					}
					if (key.name === "end") {
						helpScrollOffset = Number.MAX_SAFE_INTEGER;
						render();
						return;
					}
					return;
				}

				if (str === "?") {
					showHelpOverlay = true;
					helpScrollOffset = 0;
					helpCategory = "all";
					helpSearchQuery = "";
					helpSearchFocused = false;
					render();
					return;
				}

				// Skill picker overlay
				if (mode === "skills") {
					const list = filterSkills(skillPickerSkills, skillPickerQuery);
					if (key.name === "escape") {
						if (skillPickerQuery.length > 0) {
							skillPickerQuery = "";
							skillPickerIndex = 0;
						} else {
							mode = skillPickerReturnMode;
						}
						render();
						return;
					}
					if (key.name === "up" || (key.ctrl && key.name === "p")) {
						skillPickerIndex = Math.max(0, skillPickerIndex - 1);
						render();
						return;
					}
					if (key.name === "down" || (key.ctrl && key.name === "n")) {
						skillPickerIndex = Math.min(Math.max(0, list.length - 1), skillPickerIndex + 1);
						render();
						return;
					}
					if (key.name === "home") {
						skillPickerIndex = 0;
						render();
						return;
					}
					if (key.name === "end") {
						skillPickerIndex = Math.max(0, list.length - 1);
						render();
						return;
					}
					if (key.ctrl && key.name === "u") {
						skillPickerQuery = "";
						skillPickerIndex = 0;
						render();
						return;
					}
					if (key.name === "backspace") {
						skillPickerQuery = skillPickerQuery.slice(0, -1);
						skillPickerIndex = 0;
						render();
						return;
					}
					if (str === " " || key.name === "space") {
						const item = list[skillPickerIndex];
						if (item) {
							if (skillPickerSelected.has(item.name)) {
								skillPickerSelected.delete(item.name);
							} else {
								skillPickerSelected.add(item.name);
							}
						}
						render();
						return;
					}
					if ((str === "c" && skillPickerQuery.length === 0) || (key.ctrl && key.name === "x")) {
						skillPickerSelected.clear();
						statusMessage = "Cleared selected skills.";
						render();
						return;
					}
					if (key.name === "return" || key.name === "enter") {
						const targetRepo = skillPickerRepo;
						const chosenSkills = [...skillPickerSelected];
						mode = skillPickerReturnMode;
						if (targetRepo) {
							const skillTag = chosenSkills.length > 0 ? ` [${chosenSkills.join(", ")}]` : " (no skills — ad-hoc)";
							promptState = {
								kind: "repo-run-prompt",
								label: `Task for ${targetRepo}${skillTag}`,
								targetOwnerRepo: targetRepo,
								targetSkills: chosenSkills,
								value: "",
							};
						}
						render();
						return;
					}
					if (str && !key.ctrl && !key.meta && str >= " ") {
						skillPickerQuery += str;
						skillPickerIndex = 0;
						render();
					}
					return;
				}

				// Model picker overlay
				if (mode === "models") {
					const list = filteredModels();
					if (key.name === "escape") {
						if (modelPickerQuery.length > 0) {
							modelPickerQuery = "";
							modelPickerIndex = 0;
						} else {
							mode = modelPickerReturnMode;
						}
						render();
						return;
					}
					if (key.name === "tab" && (modelPickerTargetPrKey || modelPickerTargetRunId)) {
						modelPickerScope = modelPickerScope === "all" ? "pr" : "all";
						const cur = activeModelForPicker();
						const idx = list.findIndex((m) => m.provider === cur.provider && m.modelId === cur.modelId);
						if (idx >= 0) modelPickerIndex = idx;
						render();
						return;
					}
					if (key.name === "up" || (key.ctrl && key.name === "p")) {
						modelPickerIndex = Math.max(0, modelPickerIndex - 1);
						render();
						return;
					}
					if (key.name === "down" || (key.ctrl && key.name === "n")) {
						modelPickerIndex = Math.min(Math.max(0, list.length - 1), modelPickerIndex + 1);
						render();
						return;
					}
					if (key.name === "home") {
						modelPickerIndex = 0;
						render();
						return;
					}
					if (key.name === "end") {
						modelPickerIndex = Math.max(0, list.length - 1);
						render();
						return;
					}
					if (key.ctrl && key.name === "u") {
						modelPickerQuery = "";
						modelPickerIndex = 0;
						render();
						return;
					}
					if (key.name === "backspace") {
						modelPickerQuery = modelPickerQuery.slice(0, -1);
						modelPickerIndex = 0;
						render();
						return;
					}
					if (key.name === "return" || key.name === "enter") {
						const chosen = list[modelPickerIndex];
						const scope = modelPickerScope;
						const targetPr = modelPickerTargetPrKey;
						const targetRun = modelPickerTargetRunId;
						mode = modelPickerReturnMode;
						if (chosen) {
							const ref: ModelRef = { provider: chosen.provider, modelId: chosen.modelId };
							if (scope === "pr" && targetRun) {
								runAsyncAction(
									`Setting model for repo run ${targetRun} to ${ref.provider}/${ref.modelId}...`,
									async () => {
										await options.shepherd.setRepoRunModel(targetRun, ref, BACKGROUND_CONTEXT);
										return `${GREEN}Model for repo run ${targetRun} set to ${ref.provider}/${ref.modelId}.${RESET}`;
									},
								);
							} else if (scope === "pr" && targetPr) {
								runAsyncAction(`Setting model for ${targetPr} to ${ref.provider}/${ref.modelId}...`, async () => {
									await options.shepherd.setPrModel(targetPr, ref, BACKGROUND_CONTEXT);
									return `${GREEN}Model for ${targetPr} set to ${ref.provider}/${ref.modelId}.${RESET}`;
								});
							} else {
								runAsyncAction(`Switching default model to ${ref.provider}/${ref.modelId}...`, async () => {
									await options.shepherd.setModel(ref, BACKGROUND_CONTEXT);
									options.onModelChanged(ref);
									return `${GREEN}Default model set to ${ref.provider}/${ref.modelId} (saved & applied to all PRs).${RESET}`;
								});
							}
						} else {
							render();
						}
						return;
					}
					if (str && !key.ctrl && !key.meta && str >= " ") {
						modelPickerQuery += str;
						modelPickerIndex = 0;
						render();
					}
					return;
				}

				// Shared global actions
				if (str === ":") {
					finish("repl");
					return;
				}
				if (str === "L") {
					if (mode === "events") {
						mode = eventsReturnMode;
					} else {
						eventsReturnMode =
							mode === "detail"
								? "detail"
								: mode === "agents"
									? "agents"
									: mode === "repos"
										? "repos"
										: mode === "repo-detail"
											? "repo-detail"
											: "table";
						eventsScrollOffset = 0;
						mode = "events";
					}
					render();
					return;
				}
				if (mode === "events") {
					if (key.name === "escape" || key.name === "left" || str === "h" || str === "b" || str === "q") {
						mode = eventsReturnMode;
						render();
						return;
					}
					if (key.name === "up" || str === "k") {
						eventsScrollOffset = Math.max(0, eventsScrollOffset - 1);
						render();
						return;
					}
					if (key.name === "down" || str === "j") {
						eventsScrollOffset += 1;
						render();
						return;
					}
					if (key.name === "pageup" || str === "u" || (key.ctrl && key.name === "u")) {
						eventsScrollOffset = Math.max(0, eventsScrollOffset - 12);
						render();
						return;
					}
					if (key.name === "pagedown" || str === " " || (key.ctrl && key.name === "d")) {
						eventsScrollOffset += 12;
						render();
						return;
					}
					if (key.name === "home") {
						eventsScrollOffset = 0;
						render();
						return;
					}
					if (key.name === "end") {
						eventsScrollOffset = Number.MAX_SAFE_INTEGER;
						render();
						return;
					}
					if (str === "w") {
						openReposHub();
						return;
					}
					return;
				}
				if (str === "T") {
					const nextLevel = nextThinkingLevel(options.shepherd.getThinkingLevel());
					runAsyncAction(
						nextLevel ? `Setting thinking level to ${nextLevel}...` : "Resetting thinking level to default...",
						async () => {
							await options.shepherd.setThinkingLevel(nextLevel, BACKGROUND_CONTEXT);
							return nextLevel
								? `${GREEN}Thinking level set to ${BOLD}${nextLevel}${RESET}${GREEN} (persisted in SQLite).${RESET}`
								: `${YELLOW}Thinking level reset to provider default.${RESET}`;
						},
					);
					return;
				}
				if (str === "B") {
					const currentSpec = formatBudgetInline(options.shepherd.getBudget());
					promptState = {
						kind: "set-budget",
						label: "Budget caps USD (session=<$> daily=<$> pr=<$> or 'clear')",
						value: currentSpec,
						cursor: currentSpec.length,
					};
					render();
					return;
				}
				if (str === "C") {
					const nextEnabled = !options.shepherd.getPostComments();
					runAsyncAction(
						nextEnabled ? "Enabling GitHub PR commenting..." : "Switching to local-only mode (no GitHub comments)...",
						async () => {
							await options.shepherd.setPostComments(nextEnabled, BACKGROUND_CONTEXT);
							return nextEnabled
								? `${GREEN}GitHub PR commenting enabled (post_github_review requires approval).${RESET}`
								: `${YELLOW}GitHub PR commenting disabled (local-only reviews — no post_github_review drafts).${RESET}`;
						},
					);
					return;
				}
				if (
					str === "N" &&
					!(mode === "detail" && detailSearchQuery.trim()) &&
					!(mode === "repo-detail" && repoDetailSearchQuery.trim())
				) {
					notifyEnabled = !notifyEnabled;
					statusMessage = notifyEnabled
						? `${GREEN}Desktop & bell notifications enabled (approvals, critical findings & CI changes).${RESET}`
						: `${DIM}Desktop & bell notifications disabled.${RESET}`;
					render();
					return;
				}
				if (str === "p") {
					runAsyncAction("Waking poller task...", async () => {
						const res = await options.shepherd.triggerPoll("tui-manual", BACKGROUND_CONTEXT);
						return `${CYAN}Poll triggered (${res}).${RESET}`;
					});
					return;
				}
				if (str === "+") {
					promptState = { kind: "add-repo", label: "Add local git repo path", value: "" };
					render();
					return;
				}
				if (str === "-") {
					promptState = { kind: "remove-repo", label: "Remove watched repo (owner/repo or path)", value: "" };
					render();
					return;
				}
				if (str === "m") {
					openModelPicker("all");
					return;
				}
				if (str === "M") {
					openModelPicker("pr");
					return;
				}
				if (str === "g") {
					if (mode === "agents") {
						mode = agentsReturnMode;
						render();
					} else {
						openAgentsView();
					}
					return;
				}
				if (str === "z" && (mode === "table" || mode === "detail" || mode === "repos")) {
					zoomPane = !zoomPane;
					statusMessage = zoomPane
						? `${CYAN}Full-width zoom enabled${RESET} ${DIM}(press 'z' to restore split-pane layout)${RESET}`
						: `${CYAN}Split-pane layout enabled${RESET} ${DIM}(press 'z' to zoom)${RESET}`;
					render();
					return;
				}
				if (str === "w" && (mode === "table" || mode === "repos" || mode === "agents")) {
					if (mode === "repos") {
						mode = "table";
						render();
					} else {
						openReposHub();
					}
					return;
				}

				const current =
					mode === "agents"
						? (() => {
								const ag = selectedAgent();
								return ag?.prKey ? rows.find((r) => r.ref.key === ag.prKey) : undefined;
							})()
						: selectedRow();

				if (mode === "agents") {
					const list = filteredAgents();
					if (key.name === "escape" || key.name === "left" || str === "h" || str === "b" || str === "q") {
						mode = agentsReturnMode;
						render();
						return;
					}
					if (key.name === "up" || str === "k") {
						if (list.length > 0) {
							selectedAgentIndex = Math.max(0, selectedAgentIndex - 1);
							render();
						}
						return;
					}
					if (key.name === "down" || str === "j") {
						if (list.length > 0) {
							selectedAgentIndex = Math.min(list.length - 1, selectedAgentIndex + 1);
							render();
						}
						return;
					}
					if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
						if (list.length > 0) {
							selectedAgentIndex = Math.max(0, selectedAgentIndex - 10);
							render();
						}
						return;
					}
					if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
						if (list.length > 0) {
							selectedAgentIndex = Math.min(list.length - 1, selectedAgentIndex + 10);
							render();
						}
						return;
					}
					if (key.name === "home") {
						if (list.length > 0) {
							selectedAgentIndex = 0;
							render();
						}
						return;
					}
					if (key.name === "end") {
						if (list.length > 0) {
							selectedAgentIndex = list.length - 1;
							render();
						}
						return;
					}
					if (key.name === "tab" || str === "v" || str === "/") {
						const order: readonly AgentsFilterMode[] = ["running", "attention", "all"];
						agentsFilter = order[(order.indexOf(agentsFilter) + 1) % order.length]!;
						selectedAgentIndex = 0;
						agentsScrollOffset = 0;
						statusMessage =
							agentsFilter === "running"
								? "Agents view: running agents only"
								: agentsFilter === "attention"
									? "Agents view: working, pending approval, and stalled agents"
									: "Agents view: all agents & cost";
						render();
						return;
					}
					if (key.name === "return" || key.name === "enter" || key.name === "right" || str === "l") {
						const isEnterKey = key.name === "return" || key.name === "enter";
						const ag = selectedAgent();
						if (ag?.kind === "repo" && ag.ownerRepo) {
							const targetTab: RepoDetailTab =
								ag.status === "approval" ? "approval" : ag.status === "working" ? "live" : "runs";
							openRepoDetail(ag.ownerRepo, {
								tab: targetTab,
								...(ag.runId ? { runId: ag.runId } : {}),
								returnMode: "agents",
							});
							return;
						}
						if (ag?.prKey) {
							const prIdx = filteredRows().findIndex((r) => r.ref.key === ag.prKey);
							if (prIdx >= 0) {
								selectedPrIndex = prIdx;
							} else {
								filterMode = "all";
								const allIdx = rows.findIndex((r) => r.ref.key === ag.prKey);
								if (allIdx >= 0) selectedPrIndex = allIdx;
							}
							const shouldStartReview = isEnterKey && Boolean(ag.isStalled);
							prDetailReturnMode = "table";
							mode = "detail";
							activeDetailPrKey = ag.prKey;
							detailTab =
								ag.status === "working" || shouldStartReview
									? "transcript"
									: ag.status === "approval"
										? "draft"
										: "findings";
							selectedFindingIndex = 0;
							findingScrollOffset = 0;
							textScrollOffset = 0;
							void ensurePrWatch(ag.prKey);
							if (shouldStartReview) {
								startPrReview(ag.prKey, `Starting review for ${ag.prKey}...`, "Started review");
							} else {
								render();
							}
							void refreshDetail();
						} else if (ag) {
							statusMessage = `${DIM}${ag.label} is not a tracked PR conversation.${RESET}`;
							render();
						}
						return;
					}
					const agRepo = selectedAgent();
					if (agRepo?.kind === "repo" && agRepo.runId) {
						const runId = agRepo.runId;
						if (str === "s") {
							promptState = {
								kind: "steer-repo-run",
								label: `Steer repo run ${runId}`,
								targetRunId: runId,
								value: "",
							};
							render();
							return;
						}
						if (str === "K") {
							promptState = {
								kind: "confirm-abort-repo-run",
								label: `Abort repo run ${runId}?`,
								targetRunId: runId,
								value: "",
							};
							render();
							return;
						}
						if (str === "a") {
							const pending = pendingApprovals.find((p) => p.conversationId === agRepo.conversationId);
							if (pending) {
								runAsyncAction(`Approving PR creation for ${runId}...`, async () => {
									const res = await options.shepherd.decideApproval(
										String(pending.taskId),
										{ allow: true },
										BACKGROUND_CONTEXT,
									);
									return `${GREEN}Approved PR creation for ${res.approval.prKey} (${res.result}).${RESET}`;
								});
								return;
							}
						}
						if (str === "x") {
							const pending = pendingApprovals.find((p) => p.conversationId === agRepo.conversationId);
							if (pending) {
								promptState = {
									kind: "reject",
									label: `Reject PR creation for ${runId} (optional feedback)`,
									targetTaskId: String(pending.taskId),
									value: "",
								};
								render();
								return;
							}
						}
					}
				} else if (mode === "repos") {
					if (key.name === "escape" || key.name === "left" || str === "h" || str === "b" || str === "q") {
						mode = "table";
						render();
						return;
					}
					if (key.name === "up" || str === "k") {
						if (watchedRepos.length > 0) {
							reposSelectedIndex = Math.max(0, reposSelectedIndex - 1);
							const focused = selectedWatchedRepo();
							if (focused && !repoSkillsCache.has(focused.ownerRepo)) {
								void loadSkillsForRepo(focused.ownerRepo);
							}
							render();
						}
						return;
					}
					if (key.name === "down" || str === "j") {
						if (watchedRepos.length > 0) {
							reposSelectedIndex = Math.min(watchedRepos.length - 1, reposSelectedIndex + 1);
							const focused = selectedWatchedRepo();
							if (focused && !repoSkillsCache.has(focused.ownerRepo)) {
								void loadSkillsForRepo(focused.ownerRepo);
							}
							render();
						}
						return;
					}
					if (key.name === "home") {
						reposSelectedIndex = 0;
						render();
						return;
					}
					if (key.name === "end") {
						reposSelectedIndex = Math.max(0, watchedRepos.length - 1);
						render();
						return;
					}
					if (str === "n") {
						const focused = selectedWatchedRepo();
						if (focused) {
							openSkillPicker(focused.ownerRepo, "repos");
						} else {
							statusMessage = `${YELLOW}No watched repository selected. Press '+' to add one.${RESET}`;
							render();
						}
						return;
					}
					if (key.name === "return" || key.name === "enter" || key.name === "right" || str === "l") {
						const focused = selectedWatchedRepo();
						if (focused) {
							openRepoDetail(focused.ownerRepo, { tab: "prs", returnMode: "repos" });
						}
						return;
					}
					return;
				} else if (mode === "repo-detail") {
					const activeRepo = activeRepoForDetail();
					const rPrs = activeRepo ? rows.filter((r) => r.ref.ownerRepo === activeRepo.ownerRepo) : [];
					const rRuns = runsForRepo(activeRepo?.ownerRepo);
					const rSkills = activeRepo ? (repoSkillsCache.get(activeRepo.ownerRepo) ?? []) : [];
					const activeRun = selectedRepoRun();
					const activeDetail = activeRun && repoRunDetail?.runId === activeRun.ref.id ? repoRunDetail : undefined;

					if (key.name === "escape" && repoDetailSearchQuery.trim()) {
						repoDetailSearchQuery = "";
						repoDetailSearchMatchIdx = 0;
						statusMessage = "Cleared in-tab search.";
						render();
						return;
					}
					if (key.name === "escape" || key.name === "left" || str === "h" || str === "b" || str === "q") {
						repoDetailSearchQuery = "";
						repoDetailSearchMatchIdx = 0;
						pendingRepoDiffJumpFile = undefined;
						void stopRepoRunWatch();
						mode = repoDetailReturnMode;
						render();
						return;
					}
					if (str === "/" && repoDetailTab !== "prs" && repoDetailTab !== "skills") {
						promptState = {
							kind: "detail-search",
							label: `Search in ${repoDetailTab}`,
							previousValue: repoDetailSearchQuery,
							value: repoDetailSearchQuery,
							cursor: repoDetailSearchQuery.length,
						};
						render();
						return;
					}
					if ((str === "n" || str === "N") && repoDetailSearchQuery.trim()) {
						const matches = lastRepoDetailLinesMeta.matchLines;
						if (matches.length === 0) {
							statusMessage = `${YELLOW}No matches for "${repoDetailSearchQuery.trim()}" in this tab.${RESET}`;
							render();
							return;
						}
						const delta = str === "n" ? 1 : -1;
						repoDetailSearchMatchIdx = (repoDetailSearchMatchIdx + delta + matches.length) % matches.length;
						const targetLine = matches[repoDetailSearchMatchIdx]!;
						repoDetailScrollOffset = Math.max(0, targetLine - 2);
						statusMessage = `${YELLOW}Match ${repoDetailSearchMatchIdx + 1}/${matches.length} for "${repoDetailSearchQuery.trim()}"${RESET} ${DIM}(n/N: next/prev · Esc: clear)${RESET}`;
						render();
						return;
					}
					if (str === "{" || str === "}") {
						const sections = lastRepoDetailLinesMeta.sectionLines;
						if (sections.length === 0) {
							statusMessage = `${DIM}No sections to jump in ${repoDetailTab}.${RESET}`;
							render();
							return;
						}
						const target =
							str === "}"
								? (sections.find((s) => s.line > repoDetailScrollOffset) ?? sections[0]!)
								: ([...sections].reverse().find((s) => s.line < repoDetailScrollOffset) ??
									sections[sections.length - 1]!);
						repoDetailScrollOffset = Math.max(0, target.line);
						statusMessage = `${CYAN}Jumped to ${target.label}${RESET} ${DIM}({ / }: prev/next)${RESET}`;
						render();
						return;
					}
					const repoTabOrder: readonly RepoDetailTab[] = ["prs", "runs", "approval", "live", "changes", "skills"];
					if (key.name === "tab") {
						const delta = key.shift ? -1 : 1;
						repoDetailTab =
							repoTabOrder[(repoTabOrder.indexOf(repoDetailTab) + delta + repoTabOrder.length) % repoTabOrder.length]!;
						repoDetailScrollOffset = 0;
						render();
						if (
							repoDetailTab === "runs" ||
							repoDetailTab === "approval" ||
							repoDetailTab === "live" ||
							repoDetailTab === "changes"
						) {
							void refreshRepoRunDetail();
						}
						return;
					}
					if (str >= "1" && str <= "6") {
						repoDetailTab = repoTabOrder[Number(str) - 1]!;
						repoDetailScrollOffset = 0;
						render();
						if (
							repoDetailTab === "runs" ||
							repoDetailTab === "approval" ||
							repoDetailTab === "live" ||
							repoDetailTab === "changes"
						) {
							void refreshRepoRunDetail();
						} else if (repoDetailTab === "skills" && activeRepo) {
							void loadSkillsForRepo(activeRepo.ownerRepo);
						}
						return;
					}
					if (str === "n" && activeRepo) {
						openSkillPicker(activeRepo.ownerRepo, "repo-detail");
						return;
					}
					if ((str === "[" || str === "]") && rRuns.length > 1) {
						const delta = str === "[" ? -1 : 1;
						repoDetailRunIndex = (repoDetailRunIndex + delta + rRuns.length) % rRuns.length;
						repoDetailFindingIndex = 0;
						repoDetailScrollOffset = 0;
						const nextRun = rRuns[repoDetailRunIndex];
						statusMessage = nextRun ? `${CYAN}Switched to repo run ${nextRun.ref.id}.${RESET}` : statusMessage;
						render();
						void refreshRepoRunDetail(nextRun?.ref.id);
						void ensureRepoRunWatch(nextRun?.ref.id);
						return;
					}
					if (repoDetailTab === "prs") {
						if (key.name === "up" || str === "k") {
							repoDetailPrIndex = Math.max(0, repoDetailPrIndex - 1);
							render();
							return;
						}
						if (key.name === "down" || str === "j") {
							repoDetailPrIndex = Math.min(Math.max(0, rPrs.length - 1), repoDetailPrIndex + 1);
							render();
							return;
						}
						if (key.name === "return" || key.name === "enter" || key.name === "right" || str === "l") {
							const chosenPr = rPrs[Math.max(0, Math.min(repoDetailPrIndex, rPrs.length - 1))];
							if (chosenPr) {
								const prIdx = filteredRows().findIndex((r) => r.ref.key === chosenPr.ref.key);
								if (prIdx >= 0) {
									selectedPrIndex = prIdx;
								} else {
									filterMode = "all";
									statusFilter = "all";
									repoFilter = undefined;
									const allIdx = rows.findIndex((r) => r.ref.key === chosenPr.ref.key);
									if (allIdx >= 0) selectedPrIndex = allIdx;
								}
								prDetailReturnMode = "repo-detail";
								mode = "detail";
								activeDetailPrKey = chosenPr.ref.key;
								detailTab = "findings";
								selectedFindingIndex = 0;
								findingScrollOffset = 0;
								textScrollOffset = 0;
								void ensurePrWatch(chosenPr.ref.key);
								render();
								void refreshDetail();
							}
							return;
						}
						return;
					}
					if (repoDetailTab === "skills") {
						if (key.name === "up" || str === "k") {
							repoDetailSkillIndex = Math.max(0, repoDetailSkillIndex - 1);
							render();
							return;
						}
						if (key.name === "down" || str === "j") {
							repoDetailSkillIndex = Math.min(Math.max(0, rSkills.length - 1), repoDetailSkillIndex + 1);
							render();
							return;
						}
						if (str === "r" && activeRepo) {
							runAsyncAction(`Reloading skills for ${activeRepo.ownerRepo}...`, async () => {
								const loaded = await loadSkillsForRepo(activeRepo.ownerRepo);
								return `${GREEN}Discovered ${loaded.length} skill(s) for ${activeRepo.ownerRepo}.${RESET}`;
							});
							return;
						}
						if ((key.name === "return" || key.name === "enter") && activeRepo) {
							const chosenSkill = rSkills[Math.max(0, Math.min(repoDetailSkillIndex, rSkills.length - 1))];
							if (chosenSkill) {
								promptState = {
									kind: "repo-run-prompt",
									label: `Task for ${activeRepo.ownerRepo} [${chosenSkill.name}]`,
									targetOwnerRepo: activeRepo.ownerRepo,
									targetSkills: [chosenSkill.name],
									value: "",
								};
								render();
							}
							return;
						}
						return;
					}
					// Scrolling & finding navigation for runs/approval/live/changes
					if (key.name === "up" || str === "k") {
						if (
							repoDetailTab === "runs" &&
							(activeDetail?.state?.findings.length ?? 0) > 0 &&
							repoDetailScrollOffset === 0
						) {
							repoDetailFindingIndex = Math.max(0, repoDetailFindingIndex - 1);
						} else {
							repoDetailScrollOffset = Math.max(0, repoDetailScrollOffset - 1);
						}
						render();
						return;
					}
					if (key.name === "down" || str === "j") {
						const findingsLen = activeDetail?.state?.findings.length ?? 0;
						if (repoDetailTab === "runs" && findingsLen > 0 && repoDetailFindingIndex < findingsLen - 1) {
							repoDetailFindingIndex += 1;
						} else {
							repoDetailScrollOffset += 1;
						}
						render();
						return;
					}
					if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
						repoDetailScrollOffset = Math.max(0, repoDetailScrollOffset - 12);
						render();
						return;
					}
					if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
						repoDetailScrollOffset += 12;
						render();
						return;
					}
					if (key.name === "home") {
						repoDetailScrollOffset = 0;
						repoDetailFindingIndex = 0;
						render();
						return;
					}
					if (repoDetailTab === "runs" && activeRun && (key.name === "return" || key.name === "enter" || str === "w")) {
						const findings = activeDetail?.state?.findings ?? [];
						const target = findings[Math.max(0, Math.min(repoDetailFindingIndex, findings.length - 1))];
						if (target) {
							promptState = {
								kind: "answer-repo-finding",
								label: `Reply to ${target.id} (${truncatePlain(target.title, 40)})`,
								targetRunId: activeRun.ref.id,
								targetFindingId: target.id,
								value: "",
							};
							render();
						}
						return;
					}
					if (repoDetailTab === "changes" && str === "w") {
						diffLayout = diffLayout === "unified" ? "side-by-side" : "unified";
						statusMessage =
							diffLayout === "side-by-side"
								? `${CYAN}Diff layout: Side-by-Side${RESET}`
								: `${CYAN}Diff layout: Unified${RESET}`;
						render();
						return;
					}
					if (str === "!" && activeRun) {
						if (!activeRun.ref.worktreePath || !fs.existsSync(activeRun.ref.worktreePath)) {
							statusMessage = `${YELLOW}Worktree not found for ${activeRun.ref.id}.${RESET}`;
							render();
							return;
						}
						openWorktreeShell(activeRun.ref.worktreePath, `${activeRun.ref.ownerRepo}#${activeRun.ref.id}`);
						return;
					}
					if (str === "s" && activeRun) {
						promptState = {
							kind: "steer-repo-run",
							label: `Steer repo run ${activeRun.ref.id}`,
							targetRunId: activeRun.ref.id,
							value: "",
						};
						render();
						return;
					}
					if (str === "K" && activeRun) {
						promptState = {
							kind: "confirm-abort-repo-run",
							label: `Abort repo run ${activeRun.ref.id}?`,
							targetRunId: activeRun.ref.id,
							value: "",
						};
						render();
						return;
					}
					if (str === "X" && activeRun) {
						promptState = {
							kind: "confirm-delete-repo-run",
							label: `Delete repo run ${activeRun.ref.id} and remove its worktree?`,
							targetRunId: activeRun.ref.id,
							value: "",
						};
						render();
						return;
					}
					if (repoDetailTab === "runs" && activeRun && str === "d") {
						const findings = activeDetail?.state?.findings ?? [];
						const target = findings[Math.max(0, Math.min(repoDetailFindingIndex, findings.length - 1))];
						if (target && typeof options.shepherd.updateRepoFindingStatus === "function") {
							const nextStatus: FindingStatus =
								target.status === "open" ? "dismissed" : target.status === "dismissed" ? "resolved" : "open";
							runAsyncAction(`Marking ${target.id} as ${nextStatus}...`, async () => {
								await options.shepherd.updateRepoFindingStatus(
									activeRun.ref.id,
									target.id,
									nextStatus,
									BACKGROUND_CONTEXT,
								);
								return `${GREEN}Updated finding ${target.id} -> ${nextStatus}.${RESET}`;
							});
						}
						return;
					}
					if (repoDetailTab === "runs" && activeRun && str === "D") {
						const findings = activeDetail?.state?.findings ?? [];
						const target = findings[Math.max(0, Math.min(repoDetailFindingIndex, findings.length - 1))];
						pendingRepoDiffJumpFile = target?.file;
						repoDetailTab = "changes";
						repoDetailScrollOffset = 0;
						render();
						void refreshRepoRunDetail(activeRun.ref.id);
						return;
					}
					if (str === "O" && activeRepo) {
						const worktreePath = activeRun?.ref.worktreePath;
						const hasWorktree = Boolean(worktreePath && fs.existsSync(worktreePath));
						if (repoDetailTab === "runs" && activeRun) {
							const findings = activeDetail?.state?.findings ?? [];
							const target = findings[Math.max(0, Math.min(repoDetailFindingIndex, findings.length - 1))];
							if (target?.file) {
								const baseDir = hasWorktree ? worktreePath! : activeRepo.localPath;
								const absPath = resolveWorktreeFilePath(baseDir, target.file);
								if (!absPath || !fs.existsSync(absPath)) {
									statusMessage = `${RED}File not found: ${target.file}${RESET}`;
									render();
									return;
								}
								const locLabel = target.line ? `${target.file}:${target.line}` : target.file;
								openPathInEditor(absPath, locLabel, target.line);
								return;
							}
						}
						const dirToOpen = hasWorktree ? worktreePath! : activeRepo.localPath;
						if (!dirToOpen || !fs.existsSync(dirToOpen)) {
							statusMessage = `${YELLOW}Repository path not found on disk.${RESET}`;
							render();
							return;
						}
						const inv = buildEditorInvocation(dirToOpen);
						if (inv.mode === "gui") {
							openPathInEditor(
								dirToOpen,
								activeRun ? `${activeRepo.ownerRepo}#${activeRun.ref.id}` : activeRepo.ownerRepo,
							);
						} else {
							statusMessage = `${YELLOW}Select a file-anchored finding in 2:Runs & Report with O, or set PR_SHEPHERD_EDITOR=cursor.${RESET}`;
							render();
						}
						return;
					}
					if (str === "o" && activeRepo) {
						const targetUrl =
							activeDetail?.state?.createdPr?.url ||
							activeRun?.ref.createdPrUrl ||
							`https://github.com/${activeRepo.ownerRepo}`;
						runAsyncAction(`Opening ${targetUrl} in browser...`, async () => {
							await openExternalUrl(targetUrl);
							return `${GREEN}Opened ${targetUrl}${RESET}`;
						});
						return;
					}
					if (str === "y" && repoDetailTab === "runs" && activeRun) {
						const findings = activeDetail?.state?.findings ?? [];
						const target = findings[Math.max(0, Math.min(repoDetailFindingIndex, findings.length - 1))];
						if (target) {
							const md = formatFindingMarkdown(target, {
								prKey: `${activeRun.ref.ownerRepo} (${activeRun.ref.id})`,
								prUrl: activeDetail?.state?.createdPr?.url || activeRun.ref.createdPrUrl,
							});
							const clip = copyToClipboard(md);
							statusMessage = clip.ok
								? `${GREEN}Copied finding ${target.id} Markdown to clipboard.${RESET}`
								: `${RED}${clip.error ?? "Clipboard copy failed."}${RESET}`;
							render();
							return;
						}
					}
					if ((str === "y" || str === "Y") && activeRun) {
						runAsyncAction(`Exporting Markdown for ${activeRun.ref.id}...`, async () => {
							const { markdown } = await options.shepherd.exportRepoRunMarkdown(activeRun.ref.id, BACKGROUND_CONTEXT);
							const clip = copyToClipboard(markdown);
							return clip.ok
								? `${GREEN}Copied repo run ${activeRun.ref.id} Markdown (${markdown.length} chars) to clipboard.${RESET}`
								: `${RED}${clip.error ?? "Clipboard copy failed."}${RESET}`;
						});
						return;
					}
					if (str === "a" && activeRun) {
						const pending =
							activeDetail?.pendingApproval ??
							pendingApprovals.find((p) => p.conversationId === activeRun.ref.conversationId);
						if (pending) {
							runAsyncAction(`Approving PR creation for ${activeRun.ref.id}...`, async () => {
								const res = await options.shepherd.decideApproval(
									String(pending.taskId),
									{ allow: true },
									BACKGROUND_CONTEXT,
								);
								return `${GREEN}Approved PR creation for ${res.approval.prKey} (${res.result}).${RESET}`;
							});
						} else {
							statusMessage = `${DIM}No pending PR creation approval for ${activeRun.ref.id}.${RESET}`;
							render();
						}
						return;
					}
					if (str === "e" && activeRun) {
						const pending =
							activeDetail?.pendingApproval ??
							pendingApprovals.find((p) => p.conversationId === activeRun.ref.conversationId);
						if (pending) {
							editPendingApprovalInEditor(pending);
						} else {
							statusMessage = `${DIM}No pending PR creation approval to edit for ${activeRun.ref.id}.${RESET}`;
							render();
						}
						return;
					}
					if (str === "x" && activeRun) {
						const pending =
							activeDetail?.pendingApproval ??
							pendingApprovals.find((p) => p.conversationId === activeRun.ref.conversationId);
						if (pending) {
							promptState = {
								kind: "reject",
								label: `Reject PR creation for ${activeRun.ref.id} (optional feedback)`,
								targetTaskId: String(pending.taskId),
								value: "",
							};
							render();
						} else {
							statusMessage = `${DIM}No pending PR creation approval to reject for ${activeRun.ref.id}.${RESET}`;
							render();
						}
						return;
					}
					return;
				} else if (mode === "table") {
					const list = filteredRows();
					if (key.name === "up" || str === "k") {
						if (list.length > 0) {
							selectedPrIndex = Math.max(0, selectedPrIndex - 1);
							selectedFindingIndex = 0;
							findingScrollOffset = 0;
							textScrollOffset = 0;
							render();
							scheduleDetailRefresh();
						}
						return;
					}
					if (key.name === "down" || str === "j") {
						if (list.length > 0) {
							selectedPrIndex = Math.min(list.length - 1, selectedPrIndex + 1);
							selectedFindingIndex = 0;
							findingScrollOffset = 0;
							textScrollOffset = 0;
							render();
							scheduleDetailRefresh();
						}
						return;
					}
					if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
						if (list.length > 0) {
							selectedPrIndex = Math.max(0, selectedPrIndex - 10);
							selectedFindingIndex = 0;
							findingScrollOffset = 0;
							textScrollOffset = 0;
							render();
						}
						return;
					}
					if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
						if (list.length > 0) {
							selectedPrIndex = Math.min(list.length - 1, selectedPrIndex + 10);
							selectedFindingIndex = 0;
							findingScrollOffset = 0;
							textScrollOffset = 0;
							render();
						}
						return;
					}
					if (key.name === "home") {
						if (list.length > 0) {
							selectedPrIndex = 0;
							selectedFindingIndex = 0;
							findingScrollOffset = 0;
							textScrollOffset = 0;
							render();
						}
						return;
					}
					if (key.name === "end") {
						if (list.length > 0) {
							selectedPrIndex = list.length - 1;
							selectedFindingIndex = 0;
							findingScrollOffset = 0;
							textScrollOffset = 0;
							render();
						}
						return;
					}
					const filterOrder: readonly FilterMode[] = viewerLogin
						? ["all", "attention", "active", "ci-fail", "ready", "human", "bots", "mine", "requested"]
						: ["all", "attention", "active", "ci-fail", "ready", "human", "bots"];
					if (str >= "1" && str <= "9") {
						const nextFilter = filterOrder[Number(str) - 1];
						if (nextFilter) {
							filterMode = nextFilter;
							selectedPrIndex = 0;
							prScrollOffset = 0;
							statusMessage = `Filter: ${filterMode} (${filteredRows().length} PR(s))`;
							render();
							scheduleDetailRefresh(0);
							return;
						}
					}
					if (str === "v" || key.name === "tab") {
						const delta = key.name === "tab" && key.shift ? -1 : 1;
						filterMode =
							filterOrder[(filterOrder.indexOf(filterMode) + delta + filterOrder.length) % filterOrder.length]!;
						selectedPrIndex = 0;
						prScrollOffset = 0;
						statusMessage = `Filter: ${filterMode} (${filteredRows().length} PR(s))`;
						render();
						scheduleDetailRefresh(0);
						return;
					}
					if (str === "t") {
						const statusOrder: readonly StatusFilterMode[] = [
							"all",
							"working",
							"approval",
							"reviewing",
							"reviewed",
							"approved",
							"queued",
						];
						statusFilter = statusOrder[(statusOrder.indexOf(statusFilter) + 1) % statusOrder.length]!;
						selectedPrIndex = 0;
						prScrollOffset = 0;
						statusMessage =
							statusFilter === "all"
								? `Status filter: all (${filteredRows().length} PR(s))`
								: `Status filter: ${statusFilter} (${filteredRows().length} PR(s))`;
						render();
						scheduleDetailRefresh(0);
						return;
					}
					if (str === "R") {
						const repoList = availableFilterRepos();
						if (repoList.length > 0) {
							const idx = repoFilter ? repoList.indexOf(repoFilter) : -1;
							repoFilter = idx === repoList.length - 1 ? undefined : repoList[idx + 1];
							selectedPrIndex = 0;
							prScrollOffset = 0;
							statusMessage = repoFilter
								? `Repo filter: ${repoFilter} (${filteredRows().length} PR(s))`
								: `Repo filter: all (${filteredRows().length} PR(s))`;
							render();
							scheduleDetailRefresh(0);
						}
						return;
					}
					if (str === "S") {
						const order: readonly SortMode[] = ["default", "updated", "oldest", "newest", "findings", "status"];
						sortMode = order[(order.indexOf(sortMode) + 1) % order.length]!;
						selectedPrIndex = 0;
						prScrollOffset = 0;
						statusMessage = `Sort: ${sortMode}`;
						render();
						scheduleDetailRefresh(0);
						return;
					}
					if (str === "/") {
						promptState = {
							kind: "search",
							label: "Search PRs (text, -negate, status:, repo:, @author, ci:, label:, is:draft|bot|human|stalled)",
							previousValue: searchQuery,
							value: searchQuery,
						};
						render();
						return;
					}
					if (str === " " || key.name === "space") {
						if (current) {
							if (selectedPrKeys.has(current.ref.key)) {
								selectedPrKeys.delete(current.ref.key);
							} else {
								selectedPrKeys.add(current.ref.key);
							}
							if (selectedPrIndex < list.length - 1) {
								selectedPrIndex++;
							}
							statusMessage =
								selectedPrKeys.size > 0
									? `${CYAN}Selected ${selectedPrKeys.size} PR(s)${RESET} ${DIM}(r:review · a:approve · s:steer · U:rebase · K:abort · Esc:clear)${RESET}`
									: "Cleared PR selection.";
							render();
							scheduleDetailRefresh();
						}
						return;
					}
					if (str === "A") {
						if (list.length > 0) {
							const allVisibleSelected = list.every((r) => selectedPrKeys.has(r.ref.key));
							if (allVisibleSelected) {
								for (const r of list) selectedPrKeys.delete(r.ref.key);
							} else {
								for (const r of list) selectedPrKeys.add(r.ref.key);
							}
							statusMessage =
								selectedPrKeys.size > 0
									? `${CYAN}Selected ${selectedPrKeys.size} PR(s)${RESET} ${DIM}(r:review · a:approve · s:steer · U:rebase · K:abort · Esc:clear)${RESET}`
									: "Cleared PR selection.";
							render();
						}
						return;
					}
					if (key.name === "escape") {
						if (selectedPrKeys.size > 0) {
							selectedPrKeys.clear();
							statusMessage = "Cleared PR selection.";
							render();
							return;
						}
						if (searchQuery) {
							searchQuery = "";
							selectedPrIndex = 0;
							prScrollOffset = 0;
							statusMessage = "Cleared search filter.";
							render();
							scheduleDetailRefresh(0);
							return;
						}
						if (filterMode !== "all" || statusFilter !== "all" || repoFilter !== undefined) {
							filterMode = "all";
							statusFilter = "all";
							repoFilter = undefined;
							selectedPrIndex = 0;
							prScrollOffset = 0;
							statusMessage = "Cleared all filters.";
							render();
							scheduleDetailRefresh(0);
							return;
						}
					}
					if ((key.name === "return" || key.name === "enter" || key.name === "right" || str === "l") && current) {
						const isEnterKey = key.name === "return" || key.name === "enter";
						const shouldStartReview = isEnterKey && getEffectivePrStatus(current) === "reviewing";
						prDetailReturnMode = "table";
						mode = "detail";
						activeDetailPrKey = current.ref.key;
						const curDetail = detailFor(current);
						const curApproval = pendingApprovalFor(current);
						detailTab =
							curApproval && (curDetail?.findings.length ?? 0) === 0
								? "draft"
								: shouldStartReview && (curDetail?.findings.length ?? 0) === 0
									? "transcript"
									: "findings";
						selectedFindingIndex = 0;
						findingScrollOffset = 0;
						selectedCommentIndex = 0;
						textScrollOffset = 0;
						if (current.ref.hasUnreadComments || current.state?.hasUnreadComments) {
							void options.shepherd.markCommentsSeen(current.ref.key, BACKGROUND_CONTEXT).catch(() => {});
						}
						void ensurePrWatch(current.ref.key);
						if (shouldStartReview) {
							startPrReview(current.ref.key, `Starting review for ${current.ref.key}...`, "Started review");
						} else {
							render();
						}
						void refreshDetail();
						if (detailTab === "draft" && curApproval?.kind === "push") {
							void refreshWorktreeChanges(current.ref.key);
						}
						return;
					}
					if (str === "q") {
						statusMessage = `${DIM}Press Ctrl+C to quit.${RESET}`;
						render();
						return;
					}
				} else if (mode === "detail") {
					if (key.name === "escape" && detailSearchQuery.trim()) {
						detailSearchQuery = "";
						detailSearchMatchIdx = 0;
						statusMessage = "Cleared in-tab search.";
						render();
						return;
					}
					if (key.name === "escape" || key.name === "left" || str === "h" || str === "b" || str === "q") {
						mode = prDetailReturnMode;
						prDetailReturnMode = "table";
						activeDetailPrKey = undefined;
						detailSearchQuery = "";
						detailSearchMatchIdx = 0;
						pendingDiffJumpFile = undefined;
						void stopPrWatch();
						render();
						return;
					}
					if (str === "/") {
						promptState = {
							kind: "detail-search",
							label: `Search in ${detailTab}`,
							previousValue: detailSearchQuery,
							value: detailSearchQuery,
							cursor: detailSearchQuery.length,
						};
						render();
						return;
					}
					if ((str === "n" || str === "N") && detailSearchQuery.trim()) {
						const matches = lastDetailLinesMeta.matchLines;
						if (matches.length === 0) {
							statusMessage = `${YELLOW}No matches for "${detailSearchQuery.trim()}" in this tab.${RESET}`;
							render();
							return;
						}
						const delta = str === "n" ? 1 : -1;
						detailSearchMatchIdx = (detailSearchMatchIdx + delta + matches.length) % matches.length;
						const targetLine = matches[detailSearchMatchIdx]!;
						textScrollOffset = Math.max(0, targetLine - 2);
						statusMessage = `${YELLOW}Match ${detailSearchMatchIdx + 1}/${matches.length} for "${detailSearchQuery.trim()}"${RESET} ${DIM}(n/N: next/prev · Esc: clear)${RESET}`;
						render();
						return;
					}
					if (str === "{" || str === "}") {
						const sections = lastDetailLinesMeta.sectionLines;
						if (sections.length === 0) {
							statusMessage = `${DIM}No navigable sections in this tab.${RESET}`;
							render();
							return;
						}
						let targetIdx: number;
						if (str === "}") {
							const next = sections.findIndex((s) => s.line > textScrollOffset);
							targetIdx = Math.max(next, 0);
						} else {
							let prev = -1;
							for (let i = sections.length - 1; i >= 0; i--) {
								if (sections[i]!.line < textScrollOffset) {
									prev = i;
									break;
								}
							}
							targetIdx = prev >= 0 ? prev : sections.length - 1;
						}
						const target = sections[targetIdx]!;
						textScrollOffset = target.line;
						const kindLabel =
							detailTab === "changes"
								? "File"
								: detailTab === "ci"
									? "Check"
									: detailTab === "comments"
										? "Comment"
										: "Entry";
						statusMessage = `${CYAN}${kindLabel} ${targetIdx + 1}/${sections.length}:${RESET} ${target.label}`;
						render();
						return;
					}
					if (key.name === "tab") {
						const tabOrder: readonly DetailTab[] = ["findings", "draft", "transcript", "changes", "ci", "comments"];
						const delta = key.shift ? -1 : 1;
						detailTab = tabOrder[(tabOrder.indexOf(detailTab) + delta + tabOrder.length) % tabOrder.length]!;
						textScrollOffset = 0;
						render();
						if (detailTab === "changes") {
							void refreshPrDiff(current?.ref.key);
							void refreshWorktreeChanges(current?.ref.key);
						} else if (detailTab === "draft" && current && pendingApprovalFor(current)?.kind === "push") {
							void refreshWorktreeChanges(current.ref.key);
						}
						if (detailTab === "ci" && current && !detailFor(current)?.ciStatus) {
							runAsyncAction(`Fetching CI checks & failure logs for ${current.ref.key}...`, async () => {
								const { ciStatus } = await options.shepherd.getPrCiStatus(
									current.ref.key,
									{ refresh: true, includeLogs: true },
									BACKGROUND_CONTEXT,
								);
								return ciStatus.failed > 0
									? `${RED}CI failing on ${current.ref.key}: ${ciStatus.failed} check(s) failed.${RESET}`
									: `${GREEN}CI on ${current.ref.key}: ${ciStatus.overall} (${ciStatus.passed}/${ciStatus.total} passed).${RESET}`;
							});
						}
						if (detailTab === "comments" && current && !detailFor(current)?.commentsSnapshot) {
							runAsyncAction(`Fetching GitHub comments for ${current.ref.key}...`, async () => {
								const { comments } = await options.shepherd.getPrComments(
									current.ref.key,
									{ refresh: true },
									BACKGROUND_CONTEXT,
								);
								return `${CYAN}Loaded ${comments.comments.length} comment(s)/review(s) on ${current.ref.key}.${RESET}`;
							});
						}
						return;
					}
					if (str === "1") {
						detailTab = "findings";
						render();
						return;
					}
					if (str === "2") {
						detailTab = "draft";
						textScrollOffset = 0;
						render();
						if (current && pendingApprovalFor(current)?.kind === "push") {
							void refreshWorktreeChanges(current.ref.key);
						}
						return;
					}
					if (str === "3") {
						detailTab = "transcript";
						textScrollOffset = 0;
						render();
						return;
					}
					if (str === "4") {
						detailTab = "changes";
						textScrollOffset = 0;
						render();
						void refreshPrDiff(current?.ref.key);
						void refreshWorktreeChanges(current?.ref.key);
						return;
					}
					if (str === "v" && detailTab === "changes") {
						changesSubMode = changesSubMode === "pr-diff" ? "agent-edits" : "pr-diff";
						textScrollOffset = 0;
						statusMessage =
							changesSubMode === "pr-diff"
								? "Changes view: Full PR diff (base..head)"
								: "Changes view: Local agent edits";
						render();
						if (changesSubMode === "pr-diff") void refreshPrDiff(current?.ref.key);
						else void refreshWorktreeChanges(current?.ref.key);
						return;
					}
					if (str === "w" && detailTab === "changes") {
						diffLayout = diffLayout === "unified" ? "side-by-side" : "unified";
						statusMessage =
							diffLayout === "side-by-side"
								? `${CYAN}Diff layout: Side-by-Side${RESET}`
								: `${CYAN}Diff layout: Unified${RESET}`;
						render();
						return;
					}
					if (str === "5") {
						detailTab = "ci";
						textScrollOffset = 0;
						render();
						if (current && !detailFor(current)?.ciStatus) {
							runAsyncAction(`Fetching CI checks & failure logs for ${current.ref.key}...`, async () => {
								const { ciStatus } = await options.shepherd.getPrCiStatus(
									current.ref.key,
									{ refresh: true, includeLogs: true },
									BACKGROUND_CONTEXT,
								);
								return ciStatus.failed > 0
									? `${RED}CI failing on ${current.ref.key}: ${ciStatus.failed} check(s) failed.${RESET}`
									: `${GREEN}CI on ${current.ref.key}: ${ciStatus.overall} (${ciStatus.passed}/${ciStatus.total} passed).${RESET}`;
							});
						}
						return;
					}
					if (str === "6") {
						const alreadyOnComments = detailTab === "comments";
						detailTab = "comments";
						textScrollOffset = 0;
						render();
						if (current && (alreadyOnComments || !detailFor(current)?.commentsSnapshot)) {
							runAsyncAction(`Fetching GitHub comments for ${current.ref.key}...`, async () => {
								const { comments } = await options.shepherd.getPrComments(
									current.ref.key,
									{ refresh: true },
									BACKGROUND_CONTEXT,
								);
								return `${CYAN}Loaded ${comments.comments.length} comment(s)/review(s) on ${current.ref.key}.${RESET}`;
							});
						}
						return;
					}
					if (str === "e" && detailTab === "draft" && current) {
						const pending = pendingApprovalFor(current);
						if (!pending) {
							statusMessage = `${DIM}No pending approval draft to edit on ${current.ref.key}.${RESET}`;
							render();
							return;
						}
						editPendingApprovalInEditor(pending);
						return;
					}
					if (str === "w" && detailTab === "ci" && current) {
						runAsyncAction(`Sending failing CI logs on ${current.ref.key} to agent...`, async () => {
							const res = await options.shepherd.investigateCiFailure(current.ref.key, BACKGROUND_CONTEXT);
							return `${CYAN}Agent started investigating CI failure on ${res.ref.key} (${res.mode}).${RESET}`;
						});
						return;
					}
					if (str === "R" && detailTab === "ci" && current) {
						runAsyncAction(`Re-running failed GitHub Actions jobs on ${current.ref.key}...`, async () => {
							const res = await options.shepherd.rerunFailedCi(current.ref.key, BACKGROUND_CONTEXT);
							if (res.result.rerunIds.length === 0 && res.result.failed.length > 0) {
								throw new Error(res.result.failed[0]!.error);
							}
							const failedPart = res.result.failed.length > 0 ? ` (${res.result.failed.length} failed to trigger)` : "";
							return `${GREEN}Re-ran ${res.result.rerunIds.length} failed GitHub Actions workflow run(s) on ${res.ref.key}${failedPart}.${RESET}`;
						});
						return;
					}
					if (key.name === "up" || str === "k") {
						const curDetail = detailFor(current);
						if (detailTab === "findings" && (curDetail?.findings.length ?? 0) > 1) {
							const prevIdx = selectedFindingIndex;
							selectedFindingIndex = Math.max(0, selectedFindingIndex - 1);
							if (selectedFindingIndex !== prevIdx) textScrollOffset = 0;
						} else if (detailTab === "comments" && (curDetail?.commentsSnapshot?.comments.length ?? 0) > 0) {
							const total = curDetail!.commentsSnapshot!.comments.length;
							selectedCommentIndex = Math.max(0, Math.min(selectedCommentIndex, total - 1) - 1);
							const targetLine = lastDetailLinesMeta.sectionLines[selectedCommentIndex]?.line;
							if (targetLine !== undefined) textScrollOffset = Math.max(0, targetLine - 2);
						} else {
							textScrollOffset = Math.max(0, textScrollOffset - 1);
						}
						render();
						return;
					}
					if (key.name === "down" || str === "j") {
						const curDetail = detailFor(current);
						if (detailTab === "findings" && (curDetail?.findings.length ?? 0) > 1) {
							const prevIdx = selectedFindingIndex;
							const maxIdx = Math.max(0, (curDetail?.findings.length ?? 1) - 1);
							selectedFindingIndex = Math.min(maxIdx, selectedFindingIndex + 1);
							if (selectedFindingIndex !== prevIdx) textScrollOffset = 0;
						} else if (detailTab === "comments" && (curDetail?.commentsSnapshot?.comments.length ?? 0) > 0) {
							const maxIdx = Math.max(0, curDetail!.commentsSnapshot!.comments.length - 1);
							selectedCommentIndex = Math.min(maxIdx, selectedCommentIndex + 1);
							const targetLine = lastDetailLinesMeta.sectionLines[selectedCommentIndex]?.line;
							if (targetLine !== undefined) textScrollOffset = Math.max(0, targetLine - 2);
						} else {
							textScrollOffset += 1;
						}
						render();
						return;
					}
					if (key.name === "pageup" || str === "u" || (key.ctrl && key.name === "u")) {
						textScrollOffset = Math.max(0, textScrollOffset - (detailTab === "findings" ? 6 : 12));
						render();
						return;
					}
					if (key.name === "pagedown" || str === " " || (key.ctrl && key.name === "d")) {
						textScrollOffset += detailTab === "findings" ? 6 : 12;
						render();
						return;
					}
					if (key.name === "home") {
						if (detailTab === "findings" && textScrollOffset === 0) {
							selectedFindingIndex = 0;
						} else if (detailTab === "comments") {
							selectedCommentIndex = 0;
						}
						textScrollOffset = 0;
						render();
						return;
					}
					if (key.name === "end") {
						if (detailTab === "comments") {
							const count = detailFor(current)?.commentsSnapshot?.comments.length ?? 0;
							if (count > 0) selectedCommentIndex = count - 1;
						}
						textScrollOffset = Number.MAX_SAFE_INTEGER;
						render();
						return;
					}
					if (str === "[" || str === "]") {
						const list = filteredRows();
						if (list.length === 0) return;
						const curIdx = current ? list.findIndex((r) => r.ref.key === current.ref.key) : selectedPrIndex;
						const baseIdx = curIdx >= 0 ? curIdx : Math.min(selectedPrIndex, list.length - 1);
						const nextIdx = str === "[" ? baseIdx - 1 : baseIdx + 1;
						if (nextIdx < 0 || nextIdx >= list.length) {
							statusMessage = `${DIM}${str === "[" ? "Already at first" : "Already at last"} PR (${baseIdx + 1}/${list.length}).${RESET}`;
							render();
							return;
						}
						const nextRow = list[nextIdx]!;
						selectedPrIndex = nextIdx;
						activeDetailPrKey = nextRow.ref.key;
						selectedFindingIndex = 0;
						findingScrollOffset = 0;
						selectedCommentIndex = 0;
						textScrollOffset = 0;
						if (nextRow.ref.hasUnreadComments || nextRow.state?.hasUnreadComments) {
							void options.shepherd.markCommentsSeen(nextRow.ref.key, BACKGROUND_CONTEXT).catch(() => {});
						}
						void ensurePrWatch(nextRow.ref.key);
						statusMessage = `${CYAN}PR ${nextIdx + 1}/${list.length}:${RESET} ${nextRow.ref.key} — ${truncatePlain(nextRow.ref.title, 50)}`;
						render();
						void refreshDetail();
						if (detailTab === "changes") {
							void refreshPrDiff(nextRow.ref.key);
							void refreshWorktreeChanges(nextRow.ref.key);
						} else if (detailTab === "draft" && pendingApprovalFor(nextRow)?.kind === "push") {
							void refreshWorktreeChanges(nextRow.ref.key);
						}
						return;
					}
					const curDetailForAction = detailFor(current);
					const commentList = curDetailForAction?.commentsSnapshot?.comments ?? [];
					const clampedCommentIdx = Math.max(0, Math.min(selectedCommentIndex, Math.max(0, commentList.length - 1)));
					const selectedComment = detailTab === "comments" ? commentList[clampedCommentIdx] : undefined;
					if (detailTab === "comments" && current && selectedComment) {
						if (str === "w" || key.name === "return" || key.name === "enter") {
							const loc = selectedComment.path
								? `${selectedComment.path}${selectedComment.line ? `:${selectedComment.line}` : ""}`
								: `@${selectedComment.author}`;
							promptState = {
								kind: "address-comment",
								label: `Address @${selectedComment.author} (${truncatePlain(loc, 36)}) [Enter for default]`,
								targetPrKey: current.ref.key,
								targetCommentId: selectedComment.id,
								value: "",
							};
							render();
							return;
						}
						if (str === "R") {
							const targetLabel =
								selectedComment.kind === "review_comment"
									? `Reply to @${selectedComment.author} inline thread`
									: `Reply on PR #${current.ref.number}`;
							promptState = {
								kind: "reply-comment",
								label: targetLabel,
								targetPrKey: current.ref.key,
								targetCommentId: selectedComment.id,
								value: "",
							};
							render();
							return;
						}
						if (str === "d") {
							if (!selectedComment.threadId) {
								statusMessage = `${YELLOW}Only inline GitHub review threads can be resolved/unresolved.${RESET}`;
								render();
								return;
							}
							const verb = selectedComment.isResolved ? "Unresolving" : "Resolving";
							runAsyncAction(`${verb} review thread on ${current.ref.key}...`, async () => {
								const res = await options.shepherd.toggleReviewThreadResolved(
									current.ref.key,
									selectedComment.id,
									undefined,
									BACKGROUND_CONTEXT,
								);
								if (detail && detail.prKey === res.ref.key) {
									detail = { ...detail, commentsSnapshot: res.comments };
								}
								return `${GREEN}${res.isResolved ? "Resolved" : "Unresolved"} review thread on ${res.ref.key}.${RESET}`;
							});
							return;
						}
						if (str === "y") {
							const header = selectedComment.path
								? `@${selectedComment.author} (${selectedComment.path}${selectedComment.line ? `:${selectedComment.line}` : ""})`
								: `@${selectedComment.author}`;
							const textToCopy = `${header}\n\n${selectedComment.body}${selectedComment.url ? `\n\n${selectedComment.url}` : ""}`;
							const res = copyToClipboard(textToCopy);
							statusMessage = res.ok
								? `${GREEN}Copied comment from @${selectedComment.author} to clipboard.${RESET}`
								: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
							render();
							return;
						}
						if (str === "O" && selectedComment.path) {
							const worktreePath = current.state?.worktreePath || current.ref.worktreePath;
							if (!worktreePath || !fs.existsSync(worktreePath)) {
								statusMessage = `${YELLOW}Worktree not prepared yet for ${current.ref.key} — start a review first (r).${RESET}`;
								render();
								return;
							}
							const absPath = resolveWorktreeFilePath(worktreePath, selectedComment.path);
							if (!absPath || !fs.existsSync(absPath)) {
								statusMessage = `${RED}File not found in worktree: ${selectedComment.path}${RESET}`;
								render();
								return;
							}
							const locLabel = selectedComment.line
								? `${selectedComment.path}:${selectedComment.line}`
								: selectedComment.path;
							openPathInEditor(absPath, locLabel, selectedComment.line);
							return;
						}
					}
					if (
						(key.name === "return" || key.name === "enter" || str === "w") &&
						detailTab === "findings" &&
						current &&
						curDetailForAction?.findings[selectedFindingIndex]
					) {
						const finding = curDetailForAction.findings[selectedFindingIndex]!;
						promptState = {
							kind: "answer-finding",
							label: `Answer ${finding.id} (${truncatePlain(finding.title, 45)})`,
							targetPrKey: current.ref.key,
							targetFindingId: finding.id,
							value: "",
						};
						render();
						return;
					}
					if (
						str === "d" &&
						detailTab === "findings" &&
						current &&
						curDetailForAction?.findings[selectedFindingIndex]
					) {
						const finding = curDetailForAction.findings[selectedFindingIndex]!;
						const nextStatus: FindingStatus =
							finding.status === "open" ? "dismissed" : finding.status === "dismissed" ? "resolved" : "open";
						runAsyncAction(`Marking ${finding.id} as ${nextStatus}...`, async () => {
							await options.shepherd.updateFindingStatus(current.ref.key, finding.id, nextStatus, BACKGROUND_CONTEXT);
							return `${GREEN}Updated finding ${finding.id} -> ${nextStatus}.${RESET}`;
						});
						return;
					}
					if (
						str === "y" &&
						detailTab === "findings" &&
						current &&
						curDetailForAction?.findings[selectedFindingIndex]
					) {
						const finding = curDetailForAction.findings[selectedFindingIndex]!;
						const md = formatFindingMarkdown(finding, { prKey: current.ref.key, prUrl: current.ref.url });
						const res = copyToClipboard(md);
						statusMessage = res.ok
							? `${GREEN}Copied finding ${finding.id} Markdown to clipboard (${md.length} chars).${RESET}`
							: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
						render();
						return;
					}
					if (str === "y" && detailTab === "draft" && current) {
						const pending = pendingApprovalFor(current);
						if (pending) {
							const md = formatApprovalMarkdown(pending);
							const res = copyToClipboard(md);
							statusMessage = res.ok
								? `${GREEN}Copied approval draft for ${current.ref.key} to clipboard (${md.length} chars).${RESET}`
								: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
							render();
							return;
						}
					}
					if (
						str === "O" &&
						detailTab === "findings" &&
						current &&
						curDetailForAction?.findings[selectedFindingIndex]
					) {
						const finding = curDetailForAction.findings[selectedFindingIndex]!;
						const worktreePath = current.state?.worktreePath || current.ref.worktreePath;
						if (!worktreePath || !fs.existsSync(worktreePath)) {
							statusMessage = `${YELLOW}Worktree not prepared yet for ${current.ref.key} — start a review first (r).${RESET}`;
							render();
							return;
						}
						if (!finding.file) {
							const inv = buildEditorInvocation(worktreePath);
							if (inv.mode === "gui") {
								openPathInEditor(worktreePath, current.ref.key);
							} else {
								statusMessage = `${YELLOW}Finding ${finding.id} has no file path; open a file-anchored finding or set PR_SHEPHERD_EDITOR=cursor.${RESET}`;
								render();
							}
							return;
						}
						const absPath = resolveWorktreeFilePath(worktreePath, finding.file);
						if (!absPath || !fs.existsSync(absPath)) {
							statusMessage = `${RED}File not found in worktree: ${finding.file}${RESET}`;
							render();
							return;
						}
						const locLabel = finding.line ? `${finding.file}:${finding.line}` : finding.file;
						openPathInEditor(absPath, locLabel, finding.line);
						return;
					}
					if (
						str === "P" &&
						detailTab === "findings" &&
						current &&
						curDetailForAction?.findings[selectedFindingIndex]
					) {
						const finding = curDetailForAction.findings[selectedFindingIndex]!;
						runAsyncAction(
							`Drafting approval-gated GitHub review for ${finding.id} on ${current.ref.key}...`,
							async () => {
								const res = await options.shepherd.draftReviewForPr(
									current.ref.key,
									{ findingId: finding.id },
									BACKGROUND_CONTEXT,
								);
								return `${CYAN}Agent drafting GitHub comment for ${res.findingId} on ${res.ref.key} (${res.mode}) — check 2:Approval to approve/edit.${RESET}`;
							},
						);
						return;
					}
				}

				// Batch actions when 1+ PRs are multi-selected in table view
				if (mode === "table" && selectedPrKeys.size > 0) {
					const batchRows = rows.filter((r) => selectedPrKeys.has(r.ref.key));
					const batchKeys = batchRows.map((r) => r.ref.key);
					if (batchKeys.length > 0) {
						if (str === "r") {
							selectedPrKeys.clear();
							runAsyncAction(`Starting reviews for ${batchKeys.length} selected PR(s)...`, async () => {
								let ok = 0;
								const errors: string[] = [];
								for (const prKey of batchKeys) {
									try {
										await options.shepherd.reviewPrNow(prKey, BACKGROUND_CONTEXT);
										ok++;
									} catch (err) {
										errors.push(`${prKey}: ${err instanceof Error ? err.message : String(err)}`);
									}
								}
								return errors.length > 0
									? `${YELLOW}Queued ${ok}/${batchKeys.length} PR(s) (${errors.length} failed: ${errors[0]}).${RESET}`
									: `${CYAN}Queued reviews for ${ok} selected PR(s).${RESET}`;
							});
							return;
						}
						if (str === "a") {
							const batchApprovals = batchRows
								.map((r) => pendingApprovalFor(r))
								.filter((a): a is PendingApproval => Boolean(a));
							if (batchApprovals.length > 0) {
								selectedPrKeys.clear();
								runAsyncAction(`Approving ${batchApprovals.length} pending approval(s)...`, async () => {
									let ok = 0;
									const errors: string[] = [];
									for (const appr of batchApprovals) {
										try {
											await options.shepherd.decideApproval(String(appr.taskId), { allow: true }, BACKGROUND_CONTEXT);
											ok++;
										} catch (err) {
											errors.push(`${appr.prKey}: ${err instanceof Error ? err.message : String(err)}`);
										}
									}
									return errors.length > 0
										? `${YELLOW}Approved ${ok}/${batchApprovals.length} pending approval(s) (${errors.length} failed: ${errors[0]}).${RESET}`
										: `${GREEN}Approved ${ok} pending approval(s).${RESET}`;
								});
							} else {
								promptState = {
									kind: "batch-approve-pr",
									label: `Approve ${batchKeys.length} selected PR(s) on GitHub (optional comment, Enter to approve)`,
									targetPrKeys: batchKeys,
									value: "",
								};
								render();
							}
							return;
						}
						if (str === "s") {
							promptState = {
								kind: "batch-steer",
								label: `Steer / message ${batchKeys.length} selected PR(s)`,
								targetPrKeys: batchKeys,
								value: "",
							};
							render();
							return;
						}
						if (str === "K") {
							promptState = {
								kind: "confirm-batch-abort",
								label: `Abort active agent runs/approvals on ${batchKeys.length} selected PR(s)?`,
								targetPrKeys: batchKeys,
								value: "",
							};
							render();
							return;
						}
						if (str === "U") {
							promptState = {
								kind: "confirm-batch-rebase",
								label: `Rebase ${batchKeys.length} selected PR(s) onto their base branches & force-push with lease?`,
								targetPrKeys: batchKeys,
								value: "",
							};
							render();
							return;
						}
						if (str === "y") {
							const urls = batchRows.map((r) => r.ref.url).join("\n");
							const res = copyToClipboard(urls);
							statusMessage = res.ok
								? `${GREEN}Copied ${batchRows.length} PR URL(s) to clipboard.${RESET}`
								: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
							render();
							return;
						}
						if (str === "o") {
							selectedPrKeys.clear();
							runAsyncAction(`Opening ${batchKeys.length} selected PR(s) in browser...`, async () => {
								let ok = 0;
								for (const prKey of batchKeys) {
									try {
										await options.shepherd.openPr(prKey, BACKGROUND_CONTEXT);
										ok++;
									} catch {
										// keep opening remaining PRs
									}
								}
								return `${GREEN}Opened ${ok}/${batchKeys.length} PR(s) in browser.${RESET}`;
							});
							return;
						}
					}
				}

				// Actions on the selected PR (work in both table and detail views!)
				if (!current) return;

				if (str === "y") {
					const res = copyToClipboard(current.ref.url);
					statusMessage = res.ok
						? `${GREEN}Copied PR URL to clipboard: ${current.ref.url}${RESET}`
						: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
					render();
					return;
				}
				if (str === "Y") {
					runAsyncAction(`Copying full Markdown review for ${current.ref.key}...`, async () => {
						const { ref, markdown } = await options.shepherd.exportPrMarkdown(current.ref.key, BACKGROUND_CONTEXT);
						const res = copyToClipboard(markdown);
						if (!res.ok) throw new Error(res.error ?? "Clipboard copy failed.");
						return `${GREEN}Copied full Markdown review for ${ref.key} to clipboard (${markdown.length} chars).${RESET}`;
					});
					return;
				}
				if (str === "P") {
					runAsyncAction(`Drafting approval-gated GitHub review for ${current.ref.key}...`, async () => {
						const res = await options.shepherd.draftReviewForPr(current.ref.key, undefined, BACKGROUND_CONTEXT);
						return `${CYAN}Agent drafting GitHub review for ${res.ref.key} (${res.mode}) — check 2:Approval to approve/edit.${RESET}`;
					});
					return;
				}

				if (str === "O") {
					const worktreePath = current.state?.worktreePath || current.ref.worktreePath;
					if (!worktreePath || !fs.existsSync(worktreePath)) {
						statusMessage = `${YELLOW}Worktree not prepared yet for ${current.ref.key} — start a review first (r).${RESET}`;
						render();
						return;
					}
					const inv = buildEditorInvocation(worktreePath);
					if (inv.mode === "gui") {
						openPathInEditor(worktreePath, current.ref.key);
					} else {
						statusMessage = `${YELLOW}Open a file-anchored finding in 1:Findings with O (or set PR_SHEPHERD_EDITOR=cursor to open the worktree folder).${RESET}`;
						render();
					}
					return;
				}

				if (str === "!") {
					const worktreePath = current.state?.worktreePath || current.ref.worktreePath;
					if (!worktreePath || !fs.existsSync(worktreePath)) {
						statusMessage = `${YELLOW}Worktree not prepared yet for ${current.ref.key} — start a review first (r).${RESET}`;
						render();
						return;
					}
					openWorktreeShell(worktreePath, current.ref.key);
					return;
				}

				if (str === "o") {
					runAsyncAction(`Opening ${current.ref.key} in browser...`, async () => {
						const opened = await options.shepherd.openPr(current.ref.key, BACKGROUND_CONTEXT);
						return `${GREEN}Opened ${opened.url}${RESET}`;
					});
					return;
				}
				if (str === "D") {
					const dDetail = detailFor(current);
					const jumpFile =
						mode === "detail" && detailTab === "findings"
							? dDetail?.findings[selectedFindingIndex]?.file
							: mode === "detail" && detailTab === "comments"
								? dDetail?.commentsSnapshot?.comments[
										Math.max(
											0,
											Math.min(
												selectedCommentIndex,
												Math.max(0, (dDetail?.commentsSnapshot?.comments.length ?? 1) - 1),
											),
										)
									]?.path
								: undefined;
					const prIdx = filteredRows().findIndex((r) => r.ref.key === current.ref.key);
					if (prIdx >= 0) {
						selectedPrIndex = prIdx;
					} else {
						filterMode = "all";
						const allIdx = rows.findIndex((r) => r.ref.key === current.ref.key);
						if (allIdx >= 0) selectedPrIndex = allIdx;
					}
					mode = "detail";
					activeDetailPrKey = current.ref.key;
					detailTab = "changes";
					if (jumpFile) {
						changesSubMode = "pr-diff";
						pendingDiffJumpFile = jumpFile;
					}
					textScrollOffset = 0;
					void ensurePrWatch(current.ref.key);
					render();
					void refreshDetail();
					void refreshPrDiff(current.ref.key);
					void refreshWorktreeChanges(current.ref.key);
					return;
				}
				if (str === "i") {
					const prIdx = filteredRows().findIndex((r) => r.ref.key === current.ref.key);
					if (prIdx >= 0) {
						selectedPrIndex = prIdx;
					} else {
						filterMode = "all";
						const allIdx = rows.findIndex((r) => r.ref.key === current.ref.key);
						if (allIdx >= 0) selectedPrIndex = allIdx;
					}
					mode = "detail";
					activeDetailPrKey = current.ref.key;
					detailTab = "ci";
					textScrollOffset = 0;
					void ensurePrWatch(current.ref.key);
					runAsyncAction(`Fetching CI checks & failure logs for ${current.ref.key}...`, async () => {
						const { ciStatus } = await options.shepherd.getPrCiStatus(
							current.ref.key,
							{ refresh: true, includeLogs: true },
							BACKGROUND_CONTEXT,
						);
						return ciStatus.failed > 0
							? `${RED}CI failing on ${current.ref.key}: ${ciStatus.failed} check(s) failed.${RESET}`
							: `${GREEN}CI on ${current.ref.key}: ${ciStatus.overall} (${ciStatus.passed}/${ciStatus.total} passed).${RESET}`;
					});
					return;
				}
				if (str === "c") {
					promptState = {
						kind: "close-pr",
						label: `Close ${current.ref.key} on GitHub (optional comment, Enter to close)`,
						targetPrKey: current.ref.key,
						value: "",
					};
					render();
					return;
				}
				if (str === "U") {
					const isBot = /^(renovate|dependabot)\//i.test(current.ref.headRef);
					promptState = {
						kind: "rebase-pr",
						label: `Rebase ${current.ref.key} onto origin/<branch> & force-push with lease (Enter = ${current.ref.baseRef}${isBot ? " · ⚠ bot branch" : ""}, Esc = cancel)`,
						targetPrKey: current.ref.key,
						value: current.ref.baseRef,
					};
					render();
					return;
				}
				if (str === "G") {
					promptState = {
						kind: "merge-pr",
						label: `Merge ${current.ref.key} [squash|rebase|merge] [auto] [delete] (Enter = squash)`,
						targetPrKey: current.ref.key,
						value: "squash",
					};
					render();
					return;
				}
				if (str === "K") {
					promptState = {
						kind: "confirm-abort",
						label: `Abort active agent run/approval on ${current.ref.key}?`,
						targetPrKey: current.ref.key,
						value: "",
					};
					render();
					return;
				}
				if (str === "X") {
					promptState = {
						kind: "confirm-reset",
						label: `Discard ALL uncommitted worktree edits on ${current.ref.key}?`,
						targetPrKey: current.ref.key,
						value: "",
					};
					render();
					return;
				}
				if (str === "r") {
					startPrReview(current.ref.key, `Submitting review for ${current.ref.key}...`, "Queued review");
					return;
				}
				if (str === "s") {
					promptState = {
						kind: "steer",
						label: `Steer / message ${current.ref.key}`,
						targetPrKey: current.ref.key,
						value: "",
					};
					render();
					return;
				}
				if (str === "f") {
					promptState = {
						kind: "fork",
						label: `Fork question for ${current.ref.key}`,
						targetPrKey: current.ref.key,
						value: "",
					};
					render();
					return;
				}
				if (str === "a") {
					const pending = pendingApprovalFor(current);
					if (pending) {
						const actionLabel =
							pending.kind === "push"
								? `git push to ${pending.headRef ?? current.ref.headRef}`
								: `${pending.event} review`;
						runAsyncAction(`Approving ${actionLabel} on ${current.ref.key}...`, async () => {
							const res = await options.shepherd.decideApproval(
								String(pending.taskId),
								{ allow: true },
								BACKGROUND_CONTEXT,
							);
							const what = res.approval.kind === "push" ? "git push" : `${res.approval.event} review`;
							return `${GREEN}Approved ${what} on ${res.approval.prKey} (${res.result}).${RESET}`;
						});
					} else {
						promptState = {
							kind: "approve-pr",
							label: `Approve ${current.ref.key} on GitHub (optional comment, Enter to approve)`,
							targetPrKey: current.ref.key,
							value: "",
						};
						render();
					}
					return;
				}
				if (str === "x") {
					const pending = pendingApprovalFor(current);
					if (!pending) {
						statusMessage = `${DIM}No pending review or git push approval on ${current.ref.key}.${RESET}`;
						render();
						return;
					}
					const what = pending.kind === "push" ? "git push" : "review draft";
					promptState = {
						kind: "reject",
						label: `Reject ${what} on ${current.ref.key} (optional feedback)`,
						targetPrKey: current.ref.key,
						targetTaskId: String(pending.taskId),
						value: "",
					};
					render();
					return;
				}
			};

			input.on("keypress", onKeypress);
			void refreshData();
		});

		await done;
	} finally {
		// Restore terminal cleanly even on unexpected errors
		closed = true;
		if (onKeypress) input.off("keypress", onKeypress);
		if (refreshTimer) clearTimeout(refreshTimer);
		if (detailTimer) clearTimeout(detailTimer);
		if (spinnerTimer) clearInterval(spinnerTimer);
		if (workingRefreshTimer) clearInterval(workingRefreshTimer);
		output.off("resize", onResize);
		unsubEvents?.();
		await stopPrWatch();
		await stopRepoRunWatch();
		await registryWatch?.stop().catch(() => {});
		await taskWatch?.stop().catch(() => {});
		if (input.isTTY && typeof input.setRawMode === "function") {
			input.setRawMode(false);
		}
		output.write(`${ESC}[?25h${ESC}[?1049l`);
	}

	return exitAction;
}
