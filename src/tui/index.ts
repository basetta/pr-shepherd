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
import { formatBudgetInline, isBudgetExceededError, parseBudgetInput } from "../extension.ts";
import { buildEditorInvocation, sendDesktopNotification, spawnDetachedEditor } from "../notify.ts";
import {
	type AgentActivity,
	type AgentRunRow,
	type PendingApproval,
	type PrSummaryRow,
	type RepoRunSummaryRow,
	summarizeTaskActivity,
} from "../shepherd.ts";
import type { DiscoveredSkill } from "../skills.ts";
import {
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
import { handleAgentsKey } from "./handlers/agents.ts";
import { handleBatchKey } from "./handlers/batch.ts";
import type { TuiContext } from "./handlers/context.ts";
import { handleDetailKey } from "./handlers/detail.ts";
import { handleEventsKey } from "./handlers/events.ts";
import { handleGlobalActionKeys, handleGlobalKeys } from "./handlers/global.ts";
import { handleModalKeys } from "./handlers/modals.ts";
import { handleModelPickerKey } from "./handlers/models.ts";
import { handlePrActionKey } from "./handlers/pr-actions.ts";
import { handlePromptKey } from "./handlers/prompts.ts";
import { handleRepoDetailKey } from "./handlers/repo-detail.ts";
import { handleReposKey } from "./handlers/repos.ts";
import { handleSkillPickerKey } from "./handlers/skills.ts";
import { handleTableKey } from "./handlers/table.ts";
import { renderInlinePromptLine } from "./prompt.ts";
import { createTuiState } from "./state.ts";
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
import type { DetailSnapshot, InputPromptState, RepoDetailTab, RunTuiOptions } from "./types.ts";
import { filterAgentRows, renderAgentsPane } from "./views/agents.ts";
import { renderDetailPane } from "./views/detail.ts";
import {
	compositeFloatingBox,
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

	const ui = createTuiState({
		notifyEnabled: Boolean(options.initialNotify),
		eventHistory: options.getEventHistory?.() ?? [],
	});

	const recordLocalEvent = (msg: string) => {
		const clean = stripAnsi(msg)
			.replace(/[\r\n]+/g, " ")
			.trim();
		if (!clean) return;
		ui.localEventLog.push({ at: Date.now(), message: clean });
		if (ui.localEventLog.length > 200) {
			ui.localEventLog.splice(0, ui.localEventLog.length - 200);
		}
	};

	const notifyIfEnabled = (title: string, message: string) => {
		if (!ui.notifyEnabled) return;
		sendDesktopNotification({
			title,
			message,
			bell: output.isTTY,
			writeBell: () => {
				if (output.isTTY) output.write("\x07");
			},
		});
	};
	const DEFAULT_READY_STATUS =
		"Ready. Use ↑/↓ to browse PRs, Enter to inspect findings, m to choose model, ? for help.";
	const initialSandboxNotice = options.shepherd.sandboxNotice?.();
	if (initialSandboxNotice) {
		recordLocalEvent(initialSandboxNotice);
	}
	ui.statusMessage = initialSandboxNotice ? `${YELLOW}${initialSandboxNotice}${RESET}` : DEFAULT_READY_STATUS;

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
		const q = ui.modelPickerQuery.trim().toLowerCase();
		if (!q) return availableModels;
		return availableModels.filter((m) => `${m.provider}/${m.modelId} ${m.tag}`.toLowerCase().includes(q));
	};

	const activeModelForPicker = (): ModelRef => {
		if (ui.modelPickerScope === "pr" && ui.modelPickerTargetRunId) {
			if (ui.repoRunDetail?.runId === ui.modelPickerTargetRunId && ui.repoRunDetail.model)
				return ui.repoRunDetail.model;
			const foundRun = ui.repoRuns.find((r) => r.ref.id === ui.modelPickerTargetRunId);
			if (foundRun?.model) return foundRun.model;
		}
		if (ui.modelPickerScope === "pr" && ui.modelPickerTargetPrKey) {
			if (ui.detail?.prKey === ui.modelPickerTargetPrKey && ui.detail.model) return ui.detail.model;
			const found = ui.rows.find((r) => r.ref.key === ui.modelPickerTargetPrKey);
			if (found?.model) return found.model;
		}
		return options.currentModel();
	};

	const filteredAgents = (): readonly AgentRunRow[] => filterAgentRows(ui.agentsOverview.agents, ui.agentsFilter);

	const selectedAgent = (): AgentRunRow | undefined => {
		const list = filteredAgents();
		if (list.length === 0) return undefined;
		ui.selectedAgentIndex = Math.max(0, Math.min(ui.selectedAgentIndex, list.length - 1));
		return list[ui.selectedAgentIndex];
	};

	const openAgentsView = () => {
		ui.agentsReturnMode =
			ui.mode === "detail"
				? "detail"
				: ui.mode === "repos"
					? "repos"
					: ui.mode === "repo-detail"
						? "repo-detail"
						: "table";
		const stalled = ui.agentsOverview.stalledCount ?? ui.agentsOverview.agents.filter((a) => a.isStalled).length;
		ui.agentsFilter =
			ui.agentActivity.workingCount > 0
				? "running"
				: ui.pendingApprovals.length > 0 || stalled > 0
					? "attention"
					: "all";
		ui.selectedAgentIndex = 0;
		ui.agentsScrollOffset = 0;
		ui.mode = "agents";
		render();
		void refreshData();
	};

	const runsForRepo = (ownerRepo: string | undefined): RepoRunSummaryRow[] =>
		ownerRepo ? ui.repoRuns.filter((r) => r.ref.ownerRepo === ownerRepo) : [];

	const selectedWatchedRepo = (): WatchedRepo | undefined => {
		if (ui.watchedRepos.length === 0) return undefined;
		ui.reposSelectedIndex = Math.max(0, Math.min(ui.reposSelectedIndex, ui.watchedRepos.length - 1));
		return ui.watchedRepos[ui.reposSelectedIndex];
	};

	const activeRepoForDetail = (): WatchedRepo | undefined => {
		if (ui.repoDetailOwnerRepo) {
			const exact = ui.watchedRepos.find((r) => r.ownerRepo === ui.repoDetailOwnerRepo);
			if (exact) return exact;
		}
		return selectedWatchedRepo();
	};

	const selectedRepoRun = (): RepoRunSummaryRow | undefined => {
		const repo = activeRepoForDetail();
		const list = runsForRepo(repo?.ownerRepo);
		if (list.length === 0) return undefined;
		ui.repoDetailRunIndex = Math.max(0, Math.min(ui.repoDetailRunIndex, list.length - 1));
		return list[ui.repoDetailRunIndex];
	};

	const loadSkillsForRepo = async (ownerRepo: string): Promise<readonly DiscoveredSkill[]> => {
		if (typeof options.shepherd.listRepoSkills !== "function") return [];
		try {
			const res = await options.shepherd.listRepoSkills(ownerRepo, BACKGROUND_CONTEXT);
			if (!closed) {
				ui.repoSkillsCache.set(ownerRepo, res.skills);
				if (
					ui.mode === "repos" ||
					ui.mode === "repo-detail" ||
					(ui.mode === "skills" && ui.skillPickerRepo === ownerRepo)
				) {
					if (ui.mode === "skills" && ui.skillPickerRepo === ownerRepo) {
						ui.skillPickerSkills = res.skills;
					}
					render();
				}
			}
			return res.skills;
		} catch {
			return ui.repoSkillsCache.get(ownerRepo) ?? [];
		}
	};

	const refreshRepoRunDetail = async (explicitRunId?: string) => {
		if (closed || typeof options.shepherd.getRepoRunDetails !== "function") return;
		const runId = explicitRunId ?? selectedRepoRun()?.ref.id;
		if (!runId) {
			ui.repoRunDetail = undefined;
			return;
		}
		const seq = ++ui.repoRunDetailSeq;
		try {
			const d = await options.shepherd.getRepoRunDetails(runId, BACKGROUND_CONTEXT, {
				includeWorktreeChanges: true,
				knownApprovals: ui.pendingApprovals,
			});
			if (closed || seq !== ui.repoRunDetailSeq) return;
			ui.repoRunDetail = {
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
			if (ui.repoDetailFindingIndex >= (d.state?.findings.length ?? 0)) {
				ui.repoDetailFindingIndex = Math.max(0, (d.state?.findings.length ?? 0) - 1);
			}
			render();
		} catch (error) {
			if (!closed && seq === ui.repoRunDetailSeq) {
				ui.statusMessage = `Repo run refresh error: ${error instanceof Error ? error.message : String(error)}`;
				render();
			}
		}
	};

	const openReposHub = () => {
		ui.mode = "repos";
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
		ui.repoDetailOwnerRepo = ownerRepo;
		const repoIdx = ui.watchedRepos.findIndex((r) => r.ownerRepo === ownerRepo);
		if (repoIdx >= 0) ui.reposSelectedIndex = repoIdx;
		ui.repoDetailReturnMode =
			opts?.returnMode ?? (ui.mode === "agents" ? "agents" : ui.mode === "table" ? "table" : "repos");
		ui.repoDetailTab = opts?.tab ?? "prs";
		ui.repoDetailPrIndex = 0;
		ui.repoDetailFindingIndex = 0;
		ui.repoDetailSkillIndex = 0;
		ui.repoDetailScrollOffset = 0;
		ui.repoDetailSearchQuery = "";
		ui.repoDetailSearchMatchIdx = 0;
		ui.pendingRepoDiffJumpFile = undefined;
		const runs = runsForRepo(ownerRepo);
		if (opts?.runId) {
			const idx = runs.findIndex((r) => r.ref.id === opts.runId);
			ui.repoDetailRunIndex = Math.max(idx, 0);
		} else {
			ui.repoDetailRunIndex = 0;
		}
		ui.mode = "repo-detail";
		const targetRunId = opts?.runId ?? runs[ui.repoDetailRunIndex]?.ref.id;
		void loadSkillsForRepo(ownerRepo);
		void refreshRepoRunDetail(targetRunId);
		void ensureRepoRunWatch(targetRunId);
		render();
	};

	const openSkillPicker = (ownerRepo: string, returnMode: "repos" | "repo-detail", preselected?: readonly string[]) => {
		ui.skillPickerRepo = ownerRepo;
		ui.skillPickerReturnMode = returnMode;
		ui.skillPickerQuery = "";
		ui.skillPickerIndex = 0;
		ui.skillPickerSelected.clear();
		const cached = ui.repoSkillsCache.get(ownerRepo) ?? [];
		ui.skillPickerSkills = cached;
		if (preselected && preselected.length > 0) {
			for (const name of preselected) ui.skillPickerSelected.add(name);
		} else {
			for (const sk of cached) {
				if (sk.isDefault) ui.skillPickerSelected.add(sk.name);
			}
		}
		ui.mode = "skills";
		render();
		void loadSkillsForRepo(ownerRepo).then((loaded) => {
			if (closed || ui.mode !== "skills" || ui.skillPickerRepo !== ownerRepo) return;
			ui.skillPickerSkills = loaded;
			if (!preselected && ui.skillPickerSelected.size === 0) {
				for (const sk of loaded) {
					if (sk.isDefault) ui.skillPickerSelected.add(sk.name);
				}
			}
			render();
		});
	};

	const openModelPicker = (scope: "all" | "pr") => {
		ui.modelPickerReturnMode =
			ui.mode === "detail"
				? "detail"
				: ui.mode === "agents"
					? "agents"
					: ui.mode === "repo-detail"
						? "repo-detail"
						: "table";
		let targetPr: string | undefined;
		let targetRun: string | undefined;
		if (ui.mode === "repo-detail") {
			targetRun = selectedRepoRun()?.ref.id;
		} else if (ui.mode === "agents") {
			const ag = selectedAgent();
			if (ag?.kind === "repo" && ag.runId) {
				targetRun = ag.runId;
			} else if (ag?.prKey && ui.rows.some((r) => r.ref.key === ag.prKey)) {
				targetPr = ag.prKey;
			}
		} else {
			targetPr = selectedRow()?.ref.key;
		}
		ui.modelPickerTargetPrKey = targetPr;
		ui.modelPickerTargetRunId = targetRun;
		ui.modelPickerScope = scope === "pr" && (ui.modelPickerTargetPrKey || ui.modelPickerTargetRunId) ? "pr" : "all";
		ui.modelPickerQuery = "";
		const cur = activeModelForPicker();
		const list = filteredModels();
		const idx = list.findIndex((m) => m.provider === cur.provider && m.modelId === cur.modelId);
		ui.modelPickerIndex = Math.max(idx, 0);
		ui.mode = "models";
		render();
	};

	const availableFilterRepos = (): string[] => {
		const set = new Set<string>(ui.watchedRepoNames);
		for (const r of ui.rows) set.add(r.ref.ownerRepo);
		return [...set].sort();
	};

	const filteredRows = (): PrSummaryRow[] =>
		sortPrRows(
			filterPrRows(ui.rows, ui.filterMode, ui.searchQuery, {
				statusFilter: ui.statusFilter,
				...(ui.repoFilter ? { repoFilter: ui.repoFilter } : {}),
				...(ui.viewerLogin ? { viewerLogin: ui.viewerLogin } : {}),
			}),
			ui.sortMode,
		);

	const selectedRow = (): PrSummaryRow | undefined => {
		if (ui.mode === "detail" && ui.activeDetailPrKey) {
			const pinned = ui.rows.find((r) => r.ref.key === ui.activeDetailPrKey);
			if (pinned) return pinned;
		}
		const list = filteredRows();
		if (list.length === 0) return undefined;
		ui.selectedPrIndex = Math.max(0, Math.min(ui.selectedPrIndex, list.length - 1));
		return list[ui.selectedPrIndex];
	};

	const detailFor = (row: PrSummaryRow | undefined): DetailSnapshot | undefined => {
		if (!row) return undefined;
		if (ui.detail && ui.detail.prKey === row.ref.key) return ui.detail;
		const approval = ui.pendingApprovals.find(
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
		if (ui.detail && ui.detail.prKey === row.ref.key && ui.detail.pendingApproval) return ui.detail.pendingApproval;
		return ui.pendingApprovals.find((a) => a.conversationId === row.ref.conversationId || a.prKey === row.ref.key);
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
		if (ui.detail && ui.detail.prKey === prKey) {
			ui.detail = { ...ui.detail, live };
			render();
			return;
		}
		const current = selectedRow();
		if (current?.ref.key === prKey) {
			const base = detailFor(current);
			if (base) {
				ui.detail = { ...base, live };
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
		if (ui.repoRunDetail && ui.repoRunDetail.runId === runId) {
			ui.repoRunDetail = { ...ui.repoRunDetail, live };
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
		const hasMotion = ui.agentActivity.workingCount > 0 || ui.agentActivity.polling || ui.busyAction;
		if (hasMotion && !spinnerTimer) {
			spinnerTimer = setInterval(() => {
				spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
				render();
			}, 140);
		} else if (!hasMotion && spinnerTimer) {
			clearInterval(spinnerTimer);
			spinnerTimer = undefined;
		}

		const hasLiveAgents = ui.agentActivity.workingCount > 0 || ui.agentActivity.polling;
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
		syncWorkingSince(summary.workingConversationIds, ui.agentActivity.workingAgents);
		ui.agentActivity = {
			...ui.agentActivity,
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
			const base = ui.detail?.prKey === key ? ui.detail : detailFor(current);
			if (base) {
				ui.detail = { ...base, prDiff: diff };
				render();
			}
		} catch (error) {
			if (!closed && seq === prDiffSeq) {
				ui.statusMessage = `PR diff error: ${error instanceof Error ? error.message : String(error)}`;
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
			const base = ui.detail?.prKey === key ? ui.detail : detailFor(current);
			if (base) {
				ui.detail = { ...base, agentChanges: changes };
				render();
			}
		} catch (error) {
			if (!closed && seq === changesSeq) {
				ui.statusMessage = `Changes refresh error: ${error instanceof Error ? error.message : String(error)}`;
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
			ui.detail = undefined;
			void stopPrWatch();
			render();
			return;
		}
		// Table preview renders directly from `rows` + `pendingApprovals`; only query full
		// conversation transcript entries when the user is actually inspecting a PR in Detail view.
		if (ui.mode !== "detail") {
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
			const prevLive = ui.detail?.prKey === targetKey ? ui.detail.live : undefined;
			const prevAgentChanges = ui.detail?.prKey === targetKey ? ui.detail.agentChanges : undefined;
			const prevPrDiff = ui.detail?.prKey === targetKey ? ui.detail.prDiff : undefined;
			ui.detail = {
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
			if (ui.selectedFindingIndex >= ui.detail.findings.length) {
				ui.selectedFindingIndex = Math.max(0, ui.detail.findings.length - 1);
			}
			if (ui.mode === "detail" || current.busy) {
				void ensurePrWatch(targetKey);
			}
			render();
		} catch (error) {
			if (!closed && seq === detailSeq) {
				ui.statusMessage = `Refresh error: ${error instanceof Error ? error.message : String(error)}`;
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
		if (closed || ui.mode !== "detail") return;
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

			ui.rows = nextRows;
			ui.watchedRepos = repos;
			ui.repoRuns = nextRepoRuns ?? [];
			if (ui.selectedPrKeys.size > 0) {
				const liveKeys = new Set(nextRows.map((r) => r.ref.key));
				for (const key of ui.selectedPrKeys) {
					if (!liveKeys.has(key)) ui.selectedPrKeys.delete(key);
				}
			}
			ui.repoCount = repos.length;
			ui.watchedRepoNames = repos.map((r) => r.ownerRepo);
			if (snapshotViewerLogin) {
				ui.viewerLogin = snapshotViewerLogin;
			} else if (
				!ui.viewerLogin &&
				!ui.viewerLookupAttempted &&
				repos.length > 0 &&
				typeof options.shepherd.getViewerLogin === "function"
			) {
				ui.viewerLookupAttempted = true;
				void options.shepherd
					.getViewerLogin(BACKGROUND_CONTEXT)
					.then((login) => {
						if (login && !closed) {
							ui.viewerLogin = login;
							render();
						}
					})
					.catch(() => {});
			}
			if (ui.repoFilter && !availableFilterRepos().includes(ui.repoFilter)) {
				ui.repoFilter = undefined;
			}
			ui.pendingApprovals = approvals;
			const nextApprovalIds = new Set(approvals.map((a) => String(a.taskId)));
			const nextCriticalKeys = new Set<string>();
			for (const row of nextRows) {
				for (const f of row.state?.findings ?? []) {
					if (f.severity === "critical" && f.status === "open") {
						nextCriticalKeys.add(`${row.ref.key}:${f.id}`);
					}
				}
			}
			for (const runRow of ui.repoRuns) {
				for (const f of runRow.state?.findings ?? []) {
					if (f.severity === "critical" && f.status === "open") {
						nextCriticalKeys.add(`run:${runRow.ref.id}:${f.id}`);
					}
				}
			}
			if (ui.initializedApprovals) {
				for (const approval of approvals) {
					if (!ui.seenApprovalTaskIds.has(String(approval.taskId))) {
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
							!ui.seenCriticalFindingKeys.has(`${row.ref.key}:${f.id}`),
					);
					if (newCrit) {
						notifyIfEnabled("PR Shepherd — Critical Finding", `${row.ref.key}: ${newCrit.title}`);
						notifiedCritical = true;
						break;
					}
				}
				if (!notifiedCritical) {
					for (const runRow of ui.repoRuns) {
						const newCrit = (runRow.state?.findings ?? []).find(
							(f) =>
								f.severity === "critical" &&
								f.status === "open" &&
								!ui.seenCriticalFindingKeys.has(`run:${runRow.ref.id}:${f.id}`),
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
			ui.seenApprovalTaskIds = nextApprovalIds;
			ui.seenCriticalFindingKeys = nextCriticalKeys;
			ui.initializedApprovals = true;
			ui.agentActivity = nextActivity;
			ui.agentsOverview = nextOverview;
			syncWorkingSince(nextActivity.workingConversationIds, nextActivity.workingAgents);
			syncActivityTimers();

			// Keep selection pinned to the same PR if other PRs were added or closed/removed
			if (currentSelectedKey) {
				const nextFiltered = filteredRows();
				const sameIdx = nextFiltered.findIndex((r) => r.ref.key === currentSelectedKey);
				if (sameIdx >= 0) {
					ui.selectedPrIndex = sameIdx;
				}
			}

			// If the PR currently open in Detail view was closed/merged and removed, return cleanly to table
			if (ui.mode === "detail" && ui.activeDetailPrKey && !ui.rows.some((r) => r.ref.key === ui.activeDetailPrKey)) {
				const closedKey = ui.activeDetailPrKey;
				ui.activeDetailPrKey = undefined;
				ui.mode = "table";
				ui.statusMessage = `PR ${closedKey} was closed/merged and removed.`;
				void stopPrWatch();
			}

			render();
			if (ui.mode === "detail") {
				await refreshDetail(approvals);
			} else if (ui.mode === "repo-detail") {
				await refreshRepoRunDetail();
			}
		} catch (error) {
			ui.statusMessage = `Refresh error: ${error instanceof Error ? error.message : String(error)}`;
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
		const maxSlots = ui.agentActivity.maxConcurrentReviews ?? ui.agentsOverview.maxConcurrentReviews ?? 3;
		const brandPill = `${BG_BRAND}${FG_TEXT}${BOLD} PR SHEPHERD ${RESET}${BG_HEADER}`;
		const modelText = ` ${CYAN}${formatCompactModel(model, 24)}${RESET}${BG_HEADER}`;
		const countsText = `  ${FG_MUTED}${ui.repoCount}r · ${ui.rows.length} PRs${RESET}${BG_HEADER}`;
		const headerLeft = `${brandPill}${modelText}${countsText}`;

		const workingBadge =
			ui.agentActivity.workingCount > 0
				? ` ${BRIGHT_GREEN}${BOLD}${spin} ${ui.agentActivity.workingCount}/${maxSlots} working${RESET}${BG_HEADER}`
				: ` ${FG_MUTED}0/${maxSlots} working${RESET}${BG_HEADER}`;
		const pollingBadge = ui.agentActivity.polling
			? ` ${CYAN}${BOLD}${spin} polling${RESET}${BG_HEADER}`
			: ui.agentActivity.lastPollError
				? ` ${RED}${BOLD}poll err${RESET}${BG_HEADER}`
				: ui.agentActivity.lastPollAt
					? ` ${FG_MUTED}polled ${formatAge(ui.agentActivity.lastPollAt, now)}${RESET}${BG_HEADER}`
					: "";
		const approvalBadge =
			ui.pendingApprovals.length > 0
				? ` ${YELLOW}${BOLD}◆ ${ui.pendingApprovals.length} approval${ui.pendingApprovals.length === 1 ? "" : "s"}${RESET}${BG_HEADER}`
				: "";
		const sessionCost = ui.agentsOverview.sessionUsage.totalCost;
		const dailyCost = ui.agentsOverview.dailyCostUsd ?? 0;
		const sessionCap = ui.agentsOverview.budget?.maxSessionCost;
		const dailyCap = ui.agentsOverview.budget?.maxDailyCost;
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
		const viewerBadge = ui.viewerLogin ? ` ${FG_MUTED}@${ui.viewerLogin}${RESET}${BG_HEADER}` : "";
		const bellBadge = ui.notifyEnabled ? ` ${YELLOW}bell${RESET}${BG_HEADER}` : "";
		const updateBadge = ui.availableUpdate
			? ` ${YELLOW}${BOLD}↑ v${ui.availableUpdate.latestVersion}${RESET}${BG_HEADER}`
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

		const searchChip = ui.searchQuery ? `/${ui.searchQuery} ` : "";
		const statusChip = ui.statusFilter !== "all" ? `status:${ui.statusFilter} ` : "";
		const repoChip = ui.repoFilter
			? `repo:${ui.repoFilter.includes("/") ? ui.repoFilter.split("/")[1]! : ui.repoFilter} `
			: "";
		const sortChip = ui.sortMode !== "default" ? `sort:${ui.sortMode} ` : "";
		const headerRightRaw =
			ui.mode === "agents"
				? `agents:${ui.agentsFilter} `
				: ui.mode === "events"
					? `events:${ui.localEventLog.length} `
					: `${searchChip}${statusChip}${repoChip}${sortChip}filter:${ui.filterMode} `;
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
			ui.mode !== "models" &&
			ui.mode !== "skills" &&
			ui.mode !== "agents" &&
			ui.mode !== "events" &&
			ui.agentActivity.workingCount > 0;
		if (showActivityBanner) {
			lines.push(renderWorkingAgentsBanner(ui.agentActivity, ui.rows, workingSince, spin, now, cols));
		}

		const headerRows = showActivityBanner ? 2 : 1;
		const footerHeight = 3;
		const bodyHeight = Math.max(6, termRows - headerRows - footerHeight);
		const currentRow =
			ui.mode === "agents"
				? (() => {
						const ag = selectedAgent();
						return ag?.prKey ? ui.rows.find((r) => r.ref.key === ag.prKey) : undefined;
					})()
				: selectedRow();
		const currentDetail = detailFor(currentRow);
		const currentApproval =
			ui.mode === "repo-detail"
				? (ui.repoRunDetail?.pendingApproval ??
					ui.pendingApprovals.find((a) => a.kind === "create_pr" && a.ownerRepo === activeRepoForDetail()?.ownerRepo))
				: ui.mode === "agents" && selectedAgent()?.kind === "repo"
					? ui.pendingApprovals.find((a) => a.conversationId === selectedAgent()?.conversationId)
					: pendingApprovalFor(currentRow);

		if (ui.mode === "events") {
			const innerW = Math.max(20, cols - 4);
			const innerH = Math.max(4, bodyHeight - 2);
			const content = renderEventsPane(ui.localEventLog, ui.eventsScrollOffset, innerW, innerH, (nextOffset) => {
				ui.eventsScrollOffset = nextOffset;
			});
			lines.push(
				...renderPanel({
					title: `Event Log (${ui.localEventLog.length})`,
					rightTitle: "Esc:back",
					lines: content,
					width: cols,
					height: bodyHeight,
					focused: true,
				}),
			);
		} else if (ui.mode === "skills") {
			const filtered = filterSkills(ui.skillPickerSkills, ui.skillPickerQuery);
			ui.skillPickerIndex = Math.max(0, Math.min(ui.skillPickerIndex, Math.max(0, filtered.length - 1)));
			const innerW = Math.max(20, cols - 4);
			const innerH = Math.max(4, bodyHeight - 2);
			const content = renderSkillPickerPane({
				ownerRepo: ui.skillPickerRepo ?? "(repo)",
				skills: filtered,
				totalCount: ui.skillPickerSkills.length,
				selectedIndex: ui.skillPickerIndex,
				selectedNames: ui.skillPickerSelected,
				query: ui.skillPickerQuery,
				cols: innerW,
				height: innerH,
			});
			lines.push(
				...renderPanel({
					title: `Skill Picker · ${ui.skillPickerRepo ?? ""}`,
					rightTitle: `${ui.skillPickerSelected.size} selected · Space:toggle · Enter:run`,
					lines: content,
					width: cols,
					height: bodyHeight,
					focused: true,
				}),
			);
		} else if (ui.mode === "repos") {
			const focusedRepo = selectedWatchedRepo();
			const focusedSkills = focusedRepo ? ui.repoSkillsCache.get(focusedRepo.ownerRepo) : undefined;
			const innerW = Math.max(20, cols - 4);
			const innerH = Math.max(4, bodyHeight - 2);
			const content = renderReposHub({
				repos: ui.watchedRepos,
				prRows: ui.rows,
				repoRuns: ui.repoRuns,
				...(ui.agentsOverview.usageByRepo ? { usageByRepo: ui.agentsOverview.usageByRepo } : {}),
				selectedIndex: ui.reposSelectedIndex,
				scrollOffset: ui.reposScrollOffset,
				...(focusedSkills ? { focusedSkills } : {}),
				spin,
				now,
				cols: innerW,
				height: innerH,
				zoomed: ui.zoomPane,
				setScrollOffset: (nextOffset) => {
					ui.reposScrollOffset = nextOffset;
				},
			});
			lines.push(
				...renderPanel({
					title: `Repos Hub (${ui.watchedRepos.length})`,
					rightTitle: "Enter:inspect · n:run agent · w:PRs",
					lines: content,
					width: cols,
					height: bodyHeight,
					focused: true,
				}),
			);
		} else if (ui.mode === "repo-detail") {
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
				const rPrs = ui.rows.filter((r) => r.ref.ownerRepo === activeRepo.ownerRepo);
				const rRuns = runsForRepo(activeRepo.ownerRepo);
				const rSkills = ui.repoSkillsCache.get(activeRepo.ownerRepo) ?? [];
				const activeRun = rRuns[Math.max(0, Math.min(ui.repoDetailRunIndex, Math.max(0, rRuns.length - 1)))];
				const detailForRun = activeRun && ui.repoRunDetail?.runId === activeRun.ref.id ? ui.repoRunDetail : undefined;
				const activeRepoMatchLine =
					ui.repoDetailSearchQuery.trim() && ui.lastRepoDetailLinesMeta.matchLines.length > 0
						? ui.lastRepoDetailLinesMeta.matchLines[
								Math.max(0, Math.min(ui.repoDetailSearchMatchIdx, ui.lastRepoDetailLinesMeta.matchLines.length - 1))
							]
						: undefined;
				const content = renderRepoDetailPane({
					repo: activeRepo,
					tab: ui.repoDetailTab,
					prRows: rPrs,
					runs: rRuns,
					skills: rSkills,
					selectedPrIndex: ui.repoDetailPrIndex,
					selectedRunIndex: ui.repoDetailRunIndex,
					selectedFindingIndex: ui.repoDetailFindingIndex,
					selectedSkillIndex: ui.repoDetailSkillIndex,
					...(detailForRun ? { runDetail: detailForRun } : {}),
					defaultModel: options.currentModel(),
					diffLayout: ui.diffLayout,
					scrollOffset: ui.repoDetailScrollOffset,
					spin,
					now,
					cols: innerW,
					height: innerH,
					setScrollOffset: (nextOffset) => {
						ui.repoDetailScrollOffset = nextOffset;
					},
					searchQuery: ui.repoDetailSearchQuery,
					activeMatchLine: activeRepoMatchLine,
					onLinesMeta: (meta) => {
						ui.lastRepoDetailLinesMeta = meta;
						if (ui.pendingRepoDiffJumpFile && ui.repoDetailTab === "changes" && meta.sectionLines.length > 0) {
							const needle = ui.pendingRepoDiffJumpFile.replace(/^\.?\//, "").toLowerCase();
							const found = meta.sectionLines.find(
								(s) => s.label.toLowerCase() === needle || s.label.toLowerCase().endsWith(`/${needle}`),
							);
							if (found) {
								ui.repoDetailScrollOffset = Math.max(0, found.line);
								ui.statusMessage = `${CYAN}Jumped to ${found.label} in 5:Changes.${RESET}`;
							}
							ui.pendingRepoDiffJumpFile = undefined;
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
		} else if (ui.mode === "models") {
			const filtered = filteredModels();
			ui.modelPickerIndex = Math.max(0, Math.min(ui.modelPickerIndex, Math.max(0, filtered.length - 1)));
			const innerW = Math.max(20, cols - 4);
			const innerH = Math.max(4, bodyHeight - 2);
			const content = renderModelPickerPane(
				filtered,
				ui.modelPickerIndex,
				activeModelForPicker(),
				ui.modelPickerScope,
				ui.modelPickerTargetRunId ? `run:${ui.modelPickerTargetRunId}` : ui.modelPickerTargetPrKey,
				ui.modelPickerQuery,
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
		} else if (ui.mode === "agents") {
			const list = filteredAgents();
			ui.selectedAgentIndex = Math.max(0, Math.min(ui.selectedAgentIndex, Math.max(0, list.length - 1)));
			const innerW = Math.max(20, cols - 4);
			const innerH = Math.max(4, bodyHeight - 2);
			const content = renderAgentsPane(
				ui.agentsOverview,
				list,
				ui.selectedAgentIndex,
				ui.agentsScrollOffset,
				ui.agentsFilter,
				options.currentModel(),
				workingSince,
				spin,
				now,
				innerW,
				innerH,
				(nextOffset) => {
					ui.agentsScrollOffset = nextOffset;
				},
			);
			lines.push(
				...renderPanel({
					title: `Agents & Cost (${list.length})`,
					rightTitle: `Total ${formatCost(ui.agentsOverview.sessionUsage.totalCost)}`,
					lines: content,
					width: cols,
					height: bodyHeight,
					focused: true,
				}),
			);
		} else if (ui.mode === "table") {
			const list = filteredRows();
			const filterBarLine = renderPrFilterBar({
				allRows: ui.rows,
				filterMode: ui.filterMode,
				statusFilter: ui.statusFilter,
				...(ui.repoFilter ? { repoFilter: ui.repoFilter } : {}),
				repoCount: Math.max(ui.repoCount, availableFilterRepos().length),
				sortMode: ui.sortMode,
				searchQuery: ui.searchQuery,
				cols,
				...(ui.viewerLogin ? { viewerLogin: ui.viewerLogin } : {}),
			});
			lines.push(filterBarLine);

			const tableAreaHeight = Math.max(5, bodyHeight - 1);
			const activeFilterParts: string[] = [];
			if (ui.filterMode !== "all") activeFilterParts.push(`filter:${ui.filterMode}`);
			if (ui.statusFilter !== "all") activeFilterParts.push(`status:${ui.statusFilter}`);
			if (ui.repoFilter) activeFilterParts.push(`repo:${ui.repoFilter}`);
			if (ui.searchQuery.trim()) activeFilterParts.push(`/${ui.searchQuery.trim()}`);
			const emptyHint =
				activeFilterParts.length > 0
					? `No PRs match (${activeFilterParts.join(" · ")}). Press Esc to clear filters.`
					: undefined;

			const useSplitTable = cols >= 120 && !ui.zoomPane && list.length > 0;
			if (useSplitTable) {
				const gap = 1;
				const leftW = Math.max(58, Math.floor((cols - gap) * 0.56));
				const rightW = cols - gap - leftW;
				const innerH = Math.max(3, tableAreaHeight - 2);

				const leftContent = renderPrTable(
					list,
					ui.selectedPrIndex,
					ui.prScrollOffset,
					spin,
					Math.max(20, leftW - 4),
					innerH,
					(nextOffset) => {
						ui.prScrollOffset = nextOffset;
					},
					now,
					emptyHint,
					ui.viewerLogin,
					ui.selectedPrKeys,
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
					{ omitTopRule: true, ...(ui.viewerLogin ? { viewerLogin: ui.viewerLogin } : {}) },
				);

				const leftPanel = renderPanel({
					title:
						ui.selectedPrKeys.size > 0
							? `Pull Requests (${list.length}) · ${ui.selectedPrKeys.size} selected`
							: `Pull Requests (${list.length})`,
					rightTitle:
						ui.selectedPrKeys.size > 0
							? "r:rev · a:appr · s:steer · K:abort · Esc:clear"
							: ui.sortMode !== "default"
								? `sort:${ui.sortMode}`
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
					ui.selectedPrIndex,
					ui.prScrollOffset,
					spin,
					Math.max(20, cols - 4),
					Math.max(3, tableHeight - 2),
					(nextOffset) => {
						ui.prScrollOffset = nextOffset;
					},
					now,
					emptyHint,
					ui.viewerLogin,
					ui.selectedPrKeys,
				);
				lines.push(
					...renderPanel({
						title:
							ui.selectedPrKeys.size > 0
								? `Pull Requests (${list.length}) · ${ui.selectedPrKeys.size} selected`
								: `Pull Requests (${list.length})`,
						rightTitle:
							ui.selectedPrKeys.size > 0
								? "r:review · a:approve · s:steer · K:abort · Esc:clear"
								: ui.zoomPane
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
						{ omitTopRule: true, ...(ui.viewerLogin ? { viewerLogin: ui.viewerLogin } : {}) },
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
			const useDetailSidebar = cols >= 128 && !ui.zoomPane && list.length > 1;
			const activeMatchLine =
				ui.detailSearchQuery.trim() && ui.lastDetailLinesMeta.matchLines.length > 0
					? ui.lastDetailLinesMeta.matchLines[
							Math.max(0, Math.min(ui.detailSearchMatchIdx, ui.lastDetailLinesMeta.matchLines.length - 1))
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
				ui.detailTab,
				ui.selectedFindingIndex,
				ui.findingScrollOffset,
				ui.textScrollOffset,
				detailInnerW,
				detailInnerH,
				(nextOffset) => {
					ui.findingScrollOffset = nextOffset;
				},
				(nextTextOffset) => {
					ui.textScrollOffset = nextTextOffset;
				},
				ui.changesSubMode,
				{
					searchQuery: ui.detailSearchQuery,
					activeMatchLine,
					selectedCommentIndex: ui.selectedCommentIndex,
					diffLayout: ui.diffLayout,
					onLinesMeta: (meta) => {
						ui.lastDetailLinesMeta = meta;
						if (ui.pendingDiffJumpFile && ui.detailTab === "changes" && meta.sectionLines.length > 0) {
							const target = ui.pendingDiffJumpFile.replace(/^\.?\//, "");
							const matched = meta.sectionLines.find(
								(s) => s.label === target || s.label.endsWith(`/${target}`) || target.endsWith(`/${s.label}`),
							);
							ui.pendingDiffJumpFile = undefined;
							if (matched) {
								ui.textScrollOffset = matched.line;
								ui.statusMessage = `${CYAN}Jumped to diff:${RESET} ${matched.label}`;
								queueMicrotask(() => render());
							}
						}
					},
				},
			);

			const detailPanel = renderPanel({
				title: currentRow ? `Inspector · ${currentRow.ref.key}` : "PR Inspector",
				rightTitle: ui.zoomPane ? "zoomed · z:split" : useDetailSidebar ? "z:zoom" : "[/]:PR",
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
					: ui.selectedPrIndex;
				const sidebarContent = renderPrSidebar(
					list,
					activeIdx,
					ui.prScrollOffset,
					spin,
					sidebarW - 4,
					detailInnerH,
					(nextOffset) => {
						ui.prScrollOffset = nextOffset;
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
		const statusPrefix = ui.busyAction ? `${CYAN}${spin} ${RESET}` : "";
		lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
		if (ui.promptState) {
			const isConfirm =
				ui.promptState.kind === "confirm-abort" ||
				ui.promptState.kind === "confirm-reset" ||
				ui.promptState.kind === "confirm-budget-override" ||
				ui.promptState.kind === "confirm-batch-abort" ||
				ui.promptState.kind === "confirm-batch-rebase" ||
				ui.promptState.kind === "confirm-abort-repo-run" ||
				ui.promptState.kind === "confirm-delete-repo-run" ||
				ui.promptState.kind === "confirm-repo-budget-override";
			if (isConfirm) {
				lines.push(truncateAnsi(` ${RED}${BOLD}${ui.promptState.label}${RESET} ${YELLOW}[y/N]${RESET}`, cols));
				lines.push(` ${FG_MUTED}y: confirm   n / Enter / Esc: cancel${RESET}`);
			} else {
				lines.push(renderInlinePromptLine(ui.promptState.label, ui.promptState.value, ui.promptState.cursor, cols));
				lines.push(
					truncateAnsi(
						` ${FG_MUTED}Enter: submit   Esc: cancel   ←/→ Ctrl+A/E: move   Ctrl+W/K/U: delete${RESET}`,
						cols,
					),
				);
			}
		} else {
			const cleanStatus = ui.statusMessage
				.replace(/[\r\n]+/g, " ")
				.replace(/\s{2,}/g, " ")
				.trim();
			lines.push(truncateAnsi(` ${statusPrefix}${cleanStatus}`, cols));
			lines.push(
				truncateAnsi(
					renderKeyLegend(
						ui.mode,
						ui.detailTab,
						Boolean(currentApproval),
						cols,
						ui.mode === "table" ? ui.selectedPrKeys.size : 0,
						ui.repoDetailTab,
					),
					cols,
				),
			);
		}

		let renderedLines = lines.slice(0, termRows);
		if (ui.textModal) {
			const activeModal = ui.textModal;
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
		} else if (ui.showHelpOverlay) {
			const helpBox = renderHelpModal({
				cols,
				rows: Math.max(8, termRows - 2),
				activeMode: ui.mode,
				category: ui.helpCategory,
				searchQuery: ui.helpSearchQuery,
				searchFocused: ui.helpSearchFocused,
				scrollOffset: ui.helpScrollOffset,
				setScrollOffset: (nextOffset) => {
					ui.helpScrollOffset = nextOffset;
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
		ui.statusMessage = msg;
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
				ui.availableUpdate = update;
				recordLocalEvent(
					`Update available: v${update.currentVersion} -> v${update.latestVersion} (${update.upgradeHint})`,
				);
				if (ui.statusMessage === DEFAULT_READY_STATUS) {
					ui.statusMessage = `${YELLOW}Update available: v${update.currentVersion} → v${update.latestVersion}${RESET} ${DIM}(run: ${update.upgradeHint})${RESET}`;
				}
				render();
			})
			.catch(() => {});
	}

	render();

	const runAsyncAction = (label: string, fn: () => Promise<string>) => {
		ui.busyAction = true;
		ui.statusMessage = label;
		syncActivityTimers();
		render();
		void fn()
			.then((msg) => {
				ui.statusMessage = msg;
				recordLocalEvent(msg);
			})
			.catch((err) => {
				const errMsg = `${RED}Error: ${err instanceof Error ? err.message : String(err)}${RESET}`;
				ui.statusMessage = errMsg;
				recordLocalEvent(errMsg);
			})
			.finally(() => {
				ui.busyAction = false;
				syncActivityTimers();
				void refreshData();
			});
	};

	const startPrReview = (targetKey: string, label: string, successVerb = "Queued review") => {
		ui.busyAction = true;
		ui.statusMessage = label;
		syncActivityTimers();
		render();
		void options.shepherd
			.reviewPrNow(targetKey, BACKGROUND_CONTEXT)
			.then((ref) => {
				const msg = `${CYAN}${successVerb} for ${ref.key} @ ${ref.headSha.slice(0, 8)}.${RESET}`;
				ui.statusMessage = msg;
				recordLocalEvent(msg);
			})
			.catch((err) => {
				if (isBudgetExceededError(err)) {
					const reason = err.check.reason ?? "Budget limit reached";
					ui.promptState = {
						kind: "confirm-budget-override",
						label: `${reason} — force review ${targetKey} anyway?`,
						targetPrKey: targetKey,
						value: "",
					};
					ui.statusMessage = `${YELLOW}${reason}. Press y to override once, or B to adjust limits.${RESET}`;
					recordLocalEvent(`Budget guardrail paused manual review for ${targetKey}: ${reason}`);
				} else {
					const errMsg = `${RED}Error: ${err instanceof Error ? err.message : String(err)}${RESET}`;
					ui.statusMessage = errMsg;
					recordLocalEvent(errMsg);
				}
			})
			.finally(() => {
				ui.busyAction = false;
				syncActivityTimers();
				void refreshData();
			});
	};

	const openPathInEditor = (targetPath: string, displayLabel: string, line?: number) => {
		const invocation = buildEditorInvocation(targetPath, line);
		if (invocation.mode === "gui") {
			void spawnDetachedEditor(invocation)
				.then(() => {
					ui.statusMessage = `${GREEN}Opened ${displayLabel} in ${invocation.label}.${RESET}`;
					render();
				})
				.catch((err) => {
					ui.statusMessage = `${RED}Could not open ${invocation.label}: ${err instanceof Error ? err.message : String(err)}${RESET}`;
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

		ui.statusMessage = editorErr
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

		ui.statusMessage = shellErr
			? `${YELLOW}Shell returned (${prKey}): ${shellErr}${RESET}`
			: `${GREEN}Returned from shell in ${prKey}.${RESET}`;
		render();
		void refreshData();
		void refreshWorktreeChanges(prKey);
		if (ui.mode === "detail" && ui.detailTab === "changes" && ui.changesSubMode === "pr-diff") {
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
			ui.statusMessage = `${RED}Editor error: ${editorErr}${RESET}`;
			render();
			return;
		}
		if (edited === undefined) {
			ui.statusMessage = "Edit cancelled.";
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
				ui.statusMessage = "PR creation edit cancelled (empty title).";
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
				ui.statusMessage = "Push approval edit cancelled (empty commit message).";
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
			ui.statusMessage = "Review approval edit cancelled (empty body).";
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
					ui.promptState = {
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
		ui.promptState = undefined;
		if (state.kind === "search") {
			ui.searchQuery = text;
			ui.selectedPrIndex = 0;
			ui.prScrollOffset = 0;
			ui.statusMessage = text ? `Search: "${text}" (press '/' then Enter to clear)` : "Cleared search filter.";
			render();
			void refreshData();
			return;
		}
		if (state.kind === "detail-search") {
			if (ui.mode === "repo-detail") {
				ui.repoDetailSearchQuery = text;
				ui.repoDetailSearchMatchIdx = 0;
				if (!text) {
					ui.statusMessage = "Cleared in-tab search.";
					render();
					return;
				}
				render();
				if (ui.lastRepoDetailLinesMeta.matchLines.length > 0) {
					ui.repoDetailScrollOffset = Math.max(0, ui.lastRepoDetailLinesMeta.matchLines[0]! - 2);
					ui.statusMessage = `${YELLOW}Match 1/${ui.lastRepoDetailLinesMeta.matchLines.length} for "${text}"${RESET} ${DIM}(n/N: next/prev · Esc: clear)${RESET}`;
					render();
				} else {
					ui.statusMessage = `${YELLOW}No matches for "${text}" in this tab.${RESET}`;
					render();
				}
				return;
			}
			ui.detailSearchQuery = text;
			ui.detailSearchMatchIdx = 0;
			if (!text) {
				ui.statusMessage = "Cleared in-tab search.";
				render();
				return;
			}
			// Render once to compute fresh matchLines, then jump to first match if found
			render();
			if (ui.lastDetailLinesMeta.matchLines.length > 0) {
				ui.textScrollOffset = Math.max(0, ui.lastDetailLinesMeta.matchLines[0]! - 2);
				ui.statusMessage = `${YELLOW}Match 1/${ui.lastDetailLinesMeta.matchLines.length} for "${text}"${RESET} ${DIM}(n/N: next/prev · Esc: clear)${RESET}`;
				render();
			} else {
				ui.statusMessage = `${YELLOW}No matches for "${text}" in this tab.${RESET}`;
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
			ui.statusMessage = "Cancelled (empty input).";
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
				ui.textModal = {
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
				ui.statusMessage = "Cancelled abort.";
				render();
				return;
			}
			runAsyncAction(`Aborting agent on ${state.targetPrKey}...`, async () => {
				const ref = await options.shepherd.abortPr(state.targetPrKey!, BACKGROUND_CONTEXT);
				return `${YELLOW}Aborted active run/approval on ${ref.key}.${RESET}`;
			});
		} else if (state.kind === "confirm-reset" && state.targetPrKey) {
			if (!/^y(es)?$/i.test(text)) {
				ui.statusMessage = "Cancelled worktree reset.";
				render();
				return;
			}
			runAsyncAction(`Resetting local worktree changes on ${state.targetPrKey}...`, async () => {
				const ref = await options.shepherd.resetPrWorktree(state.targetPrKey!, BACKGROUND_CONTEXT);
				return `${YELLOW}Discarded uncommitted worktree changes on ${ref.key}.${RESET}`;
			});
		} else if (state.kind === "confirm-budget-override" && state.targetPrKey) {
			if (!/^y(es)?$/i.test(text)) {
				ui.statusMessage = "Cancelled review (budget cap kept).";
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
				ui.statusMessage = `${RED}${parsed.error}${RESET}`;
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
				if (ui.detail && ui.detail.prKey === res.ref.key) {
					ui.detail = { ...ui.detail, commentsSnapshot: res.comments };
				}
				return `${GREEN}Posted reply on ${res.ref.key} (${res.comments.comments.length} comment(s)).${RESET}`;
			});
		} else if (state.kind === "batch-steer" && state.targetPrKeys && state.targetPrKeys.length > 0) {
			const keys = [...state.targetPrKeys];
			ui.selectedPrKeys.clear();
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
			ui.selectedPrKeys.clear();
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
				ui.statusMessage = "Cancelled batch abort.";
				render();
				return;
			}
			const keys = [...state.targetPrKeys];
			ui.selectedPrKeys.clear();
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
				ui.statusMessage = "Cancelled batch rebase.";
				render();
				return;
			}
			const keys = [...state.targetPrKeys];
			ui.selectedPrKeys.clear();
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
				ui.statusMessage = "Repo run cancelled (provide a task prompt or select at least one skill).";
				render();
				return;
			}
			launchRepoRun(ownerRepo, text, skills, false);
		} else if (state.kind === "confirm-repo-budget-override" && state.targetOwnerRepo) {
			if (text.toLowerCase() !== "y") {
				ui.statusMessage = "Repo run cancelled (budget cap kept).";
				render();
				return;
			}
			launchRepoRun(state.targetOwnerRepo, state.targetPrompt ?? "", state.targetSkills ?? [], true);
		} else if (state.kind === "steer-repo-run" && state.targetRunId) {
			const runId = state.targetRunId;
			if (!text) {
				ui.statusMessage = "Steer cancelled (empty prompt).";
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
				ui.statusMessage = "Finding reply cancelled (empty answer).";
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
				ui.statusMessage = "Abort cancelled.";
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
				ui.statusMessage = "Delete cancelled.";
				render();
				return;
			}
			runAsyncAction(`Deleting repo run ${runId} and its worktree...`, async () => {
				await options.shepherd.deleteRepoRun(runId, BACKGROUND_CONTEXT);
				ui.repoRunDetail = undefined;
				ui.repoDetailRunIndex = Math.max(0, ui.repoDetailRunIndex - 1);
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

			const ctx: TuiContext = {
				options,
				activeModelForPicker,
				activeRepoForDetail,
				availableFilterRepos,
				detailFor,
				editPendingApprovalInEditor,
				ensurePrWatch,
				ensureRepoRunWatch,
				filteredAgents,
				filteredModels,
				filteredRows,
				finish,
				loadSkillsForRepo,
				openAgentsView,
				openModelPicker,
				openPathInEditor,
				openRepoDetail,
				openReposHub,
				openSkillPicker,
				openWorktreeShell,
				pendingApprovalFor,
				refreshDetail,
				refreshPrDiff,
				refreshRepoRunDetail,
				refreshWorktreeChanges,
				render,
				runAsyncAction,
				runsForRepo,
				scheduleDetailRefresh,
				selectedAgent,
				selectedRepoRun,
				selectedWatchedRepo,
				startPrReview,
				stopPrWatch,
				stopRepoRunWatch,
				submitPrompt,
				ui,
			};

			onKeypress = (str: string, rawKey?: readline.Key) => {
				if (closed) return;
				const key: readline.Key = rawKey ?? {};

				if (key.ctrl && key.name === "c") {
					const nowTs = Date.now();
					if (ui.agentActivity.workingCount > 0 && nowTs - lastCtrlCAt > 2_000) {
						lastCtrlCAt = nowTs;
						ui.statusMessage = `${YELLOW}${BOLD}${ui.agentActivity.workingCount} agent(s) still working — press Ctrl+C again within 2s to quit (state persists in SQLite).${RESET}`;
						render();
						return;
					}
					finish("quit");
					return;
				}
				lastCtrlCAt = 0;

				// Inline text prompt input handling
				if (handlePromptKey(ctx, str, key)) return;

				if (handleModalKeys(ctx, str, key)) return;

				// Skill picker overlay
				if (handleSkillPickerKey(ctx, str, key)) return;

				// Model picker overlay
				if (handleModelPickerKey(ctx, str, key)) return;

				// Shared global actions
				if (handleGlobalKeys(ctx, str, key)) return;
				if (handleEventsKey(ctx, str, key)) return;
				if (handleGlobalActionKeys(ctx, str, key)) return;

				const current =
					ui.mode === "agents"
						? (() => {
								const ag = selectedAgent();
								return ag?.prKey ? ui.rows.find((r) => r.ref.key === ag.prKey) : undefined;
							})()
						: selectedRow();

				if (ui.mode === "agents") {
					if (handleAgentsKey(ctx, str, key)) return;
				} else if (ui.mode === "repos") {
					if (handleReposKey(ctx, str, key)) return;
				} else if (ui.mode === "repo-detail") {
					if (handleRepoDetailKey(ctx, str, key)) return;
				} else if (ui.mode === "table") {
					if (handleTableKey(ctx, str, key, current)) return;
				} else if (ui.mode === "detail") {
					if (handleDetailKey(ctx, str, key, current)) return;
				}

				// Batch actions when 1+ PRs are multi-selected in table view
				if (handleBatchKey(ctx, str, key)) return;

				// Actions on the selected PR (work in both table and detail views!)
				if (handlePrActionKey(ctx, str, key, current)) return;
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
