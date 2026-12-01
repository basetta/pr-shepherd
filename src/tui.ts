import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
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
import { collectAvailableModels, type SelectableModel } from "./config.ts";
import type { WorktreeChangesResult } from "./git.ts";
import { sendDesktopNotification } from "./notify.ts";
import type { LoadedPiConfig } from "./pi-models.ts";
import {
	extractAssistantText,
	extractLiveDetail,
	formatLiveActivity,
	summarizeTaskActivity,
	type AgentActivity,
	type AgentRunRow,
	type AgentsOverview,
	type PendingApproval,
	type PrShepherd,
	type PrSummaryRow,
	type TranscriptMessage,
	type UsageSummary,
} from "./shepherd.ts";
import {
	ShepherdRegistryDoc,
	type FindingStatus,
	type MergeMethod,
	type PrCiStatus,
	type PrFinding,
	type ReviewEvent,
	type ShepherdRegistryState,
} from "./state.ts";

const THINKING_LEVEL_CYCLE: readonly (ModelThinkingLevel | undefined)[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	undefined,
];

function nextThinkingLevel(current: ModelThinkingLevel | undefined): ModelThinkingLevel | undefined {
	const idx = THINKING_LEVEL_CYCLE.indexOf(current);
	if (idx < 0) return THINKING_LEVEL_CYCLE[0];
	return THINKING_LEVEL_CYCLE[(idx + 1) % THINKING_LEVEL_CYCLE.length];
}

const ESC = "\x1b";
const RESET = `${ESC}[0m`;
const BOLD = `${ESC}[1m`;
const DIM = `${ESC}[2m`;
const INVERSE = `${ESC}[7m`;
const RED = `${ESC}[31m`;
const GREEN = `${ESC}[32m`;
const BRIGHT_GREEN = `${ESC}[92m`;
const YELLOW = `${ESC}[33m`;
const BLUE = `${ESC}[34m`;
const MAGENTA = `${ESC}[35m`;
const CYAN = `${ESC}[36m`;
const BG_BLUE = `${ESC}[44m`;
const WHITE = `${ESC}[37m`;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

type ViewMode = "table" | "detail" | "models" | "agents" | "events";
type DetailTab = "findings" | "draft" | "transcript" | "changes" | "ci";
type FilterMode = "all" | "attention" | "active" | "ci-fail" | "ready" | "bots";
type AgentsFilterMode = "running" | "all";

export interface EventLogEntry {
	readonly at: number;
	readonly message: string;
}

interface InputPromptState {
	readonly kind:
		| "add-repo"
		| "remove-repo"
		| "search"
		| "steer"
		| "fork"
		| "reject"
		| "answer-finding"
		| "approve-pr"
		| "close-pr"
		| "merge-pr"
		| "rebase-pr";
	readonly label: string;
	readonly targetPrKey?: string;
	readonly targetTaskId?: string;
	readonly targetFindingId?: string;
	value: string;
}

interface DetailSnapshot {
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
	readonly ciStatus?: PrCiStatus;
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
}

export async function runInteractiveTui(options: RunTuiOptions): Promise<"quit" | "repl"> {
	if (!input.isTTY || !output.isTTY) {
		throw new Error("Interactive TUI requires a TTY terminal.");
	}

	let mode: ViewMode = "table";
	let detailTab: DetailTab = "findings";
	let filterMode: FilterMode = "all";
	let searchQuery = "";
	let selectedPrIndex = 0;
	let prScrollOffset = 0;
	let selectedFindingIndex = 0;
	let findingScrollOffset = 0;
	let textScrollOffset = 0;
	let modelPickerIndex = 0;
	let modelPickerReturnMode: "table" | "detail" | "agents" = "table";
	let modelPickerScope: "all" | "pr" = "all";
	let modelPickerTargetPrKey: string | undefined;
	let modelPickerQuery = "";
	let agentsFilter: AgentsFilterMode = "running";
	let agentsReturnMode: "table" | "detail" = "table";
	let selectedAgentIndex = 0;
	let agentsScrollOffset = 0;
	let eventsReturnMode: "table" | "detail" | "agents" = "table";
	let eventsScrollOffset = 0;
	let notifyEnabled = Boolean(options.initialNotify);
	const localEventLog: EventLogEntry[] = [...(options.getEventHistory?.() ?? [])];
	let seenApprovalTaskIds = new Set<string>();
	let seenCriticalFindingKeys = new Set<string>();
	let initializedApprovals = false;

	const recordLocalEvent = (msg: string) => {
		const clean = stripAnsi(msg).replace(/[\r\n]+/g, " ").trim();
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
	let repoCount = 0;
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
	let statusMessage = "Ready. Use ↑/↓ to browse PRs, Enter to inspect findings, m to choose model, ? for help.";
	let showHelpOverlay = false;
	let promptState: InputPromptState | undefined;
	let busyAction = false;

	let taskWatch: TaskGraphWatch | undefined;
	let registryWatch: DocumentWatch<ShepherdRegistryState> | undefined;
	let activePrWatch: ConversationWatch | undefined;
	let watchedPrKey: string | undefined;
	let refreshTimer: NodeJS.Timeout | undefined;
	let refreshSeq = 0;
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
		if (modelPickerScope === "pr" && modelPickerTargetPrKey) {
			if (detail?.prKey === modelPickerTargetPrKey && detail.model) return detail.model;
			const found = rows.find((r) => r.ref.key === modelPickerTargetPrKey);
			if (found?.model) return found.model;
		}
		return options.currentModel();
	};

	const filteredAgents = (): readonly AgentRunRow[] => {
		if (agentsFilter === "running") {
			return agentsOverview.agents.filter((a) => a.status === "working");
		}
		return agentsOverview.agents;
	};

	const selectedAgent = (): AgentRunRow | undefined => {
		const list = filteredAgents();
		if (list.length === 0) return undefined;
		selectedAgentIndex = Math.max(0, Math.min(selectedAgentIndex, list.length - 1));
		return list[selectedAgentIndex];
	};

	const openAgentsView = () => {
		agentsReturnMode = mode === "detail" ? "detail" : "table";
		agentsFilter = agentActivity.workingCount > 0 ? "running" : "all";
		selectedAgentIndex = 0;
		agentsScrollOffset = 0;
		mode = "agents";
		render();
		void refreshData();
	};

	const openModelPicker = (scope: "all" | "pr") => {
		modelPickerReturnMode = mode === "detail" ? "detail" : mode === "agents" ? "agents" : "table";
		const targetPr =
			mode === "agents"
				? selectedAgent()?.prKey && rows.some((r) => r.ref.key === selectedAgent()?.prKey)
					? selectedAgent()?.prKey
					: undefined
				: selectedRow()?.ref.key;
		modelPickerTargetPrKey = targetPr;
		modelPickerScope = scope === "pr" && modelPickerTargetPrKey ? "pr" : "all";
		modelPickerQuery = "";
		const cur = activeModelForPicker();
		const list = filteredModels();
		const idx = list.findIndex((m) => m.provider === cur.provider && m.modelId === cur.modelId);
		modelPickerIndex = idx >= 0 ? idx : 0;
		mode = "models";
		render();
	};

	const filteredRows = (): PrSummaryRow[] => {
		let list: PrSummaryRow[];
		if (filterMode === "all") {
			list = rows;
		} else if (filterMode === "attention") {
			list = rows.filter(
				(r) =>
					r.awaitingApproval ||
					r.ref.ciOverall === "fail" ||
					r.ref.mergeable === "CONFLICTING" ||
					r.ref.mergeStateStatus === "BLOCKED" ||
					r.ref.mergeStateStatus === "DIRTY" ||
					Boolean(r.ref.hasUnreadComments || r.state?.hasUnreadComments) ||
					(r.state?.findings.some((f) => f.status === "open") ?? false),
			);
		} else if (filterMode === "active") {
			list = rows.filter((r) => r.busy);
		} else if (filterMode === "ci-fail") {
			list = rows.filter((r) => r.ref.ciOverall === "fail");
		} else if (filterMode === "ready") {
			list = rows.filter((r) => {
				const approved =
					r.ref.reviewDecision === "APPROVED" ||
					Boolean(r.state?.postedReviews.some((p) => p.sha === r.ref.headSha && p.event === "APPROVE"));
				const ciOk = r.ref.ciOverall === "pass";
				const notBlocked = r.ref.mergeable !== "CONFLICTING" && r.ref.mergeStateStatus !== "BLOCKED";
				return approved && ciOk && notBlocked;
			});
		} else {
			list = rows.filter(
				(r) =>
					/renovate|dependabot/i.test(r.ref.author) || /^(renovate|dependabot)\//i.test(r.ref.headRef),
			);
		}

		const q = searchQuery.trim().toLowerCase();
		if (!q) return list;
		return list.filter((r) => {
			const hay = `${r.ref.number} #${r.ref.number} ${r.ref.key} ${r.ref.title} ${r.ref.author} ${r.ref.headRef} ${r.ref.mergeStateStatus ?? ""} ${r.ref.reviewDecision ?? ""}`.toLowerCase();
			return q.split(/\s+/).every((term) => hay.includes(term));
		});
	};

	const selectedRow = (): PrSummaryRow | undefined => {
		const list = filteredRows();
		if (list.length === 0) return undefined;
		selectedPrIndex = Math.max(0, Math.min(selectedPrIndex, list.length - 1));
		return list[selectedPrIndex];
	};

	const detailFor = (row: PrSummaryRow | undefined): DetailSnapshot | undefined => {
		if (!row || !detail || detail.prKey !== row.ref.key) return undefined;
		return detail;
	};

	const pendingApprovalFor = (row: PrSummaryRow | undefined): PendingApproval | undefined => {
		if (!row) return undefined;
		const matchedDetail = detailFor(row);
		if (matchedDetail?.pendingApproval) return matchedDetail.pendingApproval;
		return pendingApprovals.find(
			(a) => a.conversationId === row.ref.conversationId || a.prKey === row.ref.key,
		);
	};

	const stopPrWatch = async () => {
		const prev = activePrWatch;
		activePrWatch = undefined;
		watchedPrKey = undefined;
		if (prev) {
			await prev.stop().catch(() => {});
		}
	};

	const ensurePrWatch = async (prKey: string | undefined) => {
		if (prKey === watchedPrKey) return;
		await stopPrWatch();
		if (!prKey || closed) return;
		try {
			const { watch } = await options.shepherd.watchPr(prKey, BACKGROUND_CONTEXT);
			if (closed) {
				await watch.stop().catch(() => {});
				return;
			}
			activePrWatch = watch;
			watchedPrKey = prKey;
			applyLiveView(prKey, watch.value);
			watch.start(async (call) => {
				if (closed || call.kind !== "value") return;
				applyLiveView(prKey, call.value);
				scheduleDataRefresh();
			});
		} catch {
			// Ignore if conversation disappeared
		}
	};

	const applyLiveView = (prKey: string, view: ConversationView) => {
		if (detail && detail.prKey === prKey) {
			detail = {
				...detail,
				live: view.docs["pi.live"] as LiveState | undefined,
			};
			render();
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

	const refreshData = async () => {
		if (closed) return;
		const seq = ++refreshSeq;
		try {
			const prevSelectedKey = selectedRow()?.ref.key;
			const prevDetailKey = mode === "detail" ? detail?.prKey : undefined;
			const [nextRows, repos, approvals, nextActivity, nextOverview] = await Promise.all([
				options.shepherd.listPrs(BACKGROUND_CONTEXT),
				options.shepherd.listRepos(BACKGROUND_CONTEXT),
				options.shepherd.listPendingApprovals(BACKGROUND_CONTEXT),
				options.shepherd.getAgentActivity(BACKGROUND_CONTEXT),
				options.shepherd.getAgentsOverview(BACKGROUND_CONTEXT),
			]);
			if (closed || seq !== refreshSeq) return;
			rows = nextRows;
			repoCount = repos.length;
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
			if (initializedApprovals) {
				for (const approval of approvals) {
					if (!seenApprovalTaskIds.has(String(approval.taskId))) {
						const kindLabel = approval.kind === "push" ? "Push approval" : `${approval.event} review approval`;
						notifyIfEnabled("PR Shepherd — Approval Needed", `${kindLabel} on ${approval.prKey}: ${approval.prTitle}`);
						break;
					}
				}
				for (const row of nextRows) {
					const newCrit = (row.state?.findings ?? []).find(
						(f) => f.severity === "critical" && f.status === "open" && !seenCriticalFindingKeys.has(`${row.ref.key}:${f.id}`),
					);
					if (newCrit) {
						notifyIfEnabled("PR Shepherd — Critical Finding", `${row.ref.key}: ${newCrit.title}`);
						break;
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
			if (prevSelectedKey) {
				const nextFiltered = filteredRows();
				const sameIdx = nextFiltered.findIndex((r) => r.ref.key === prevSelectedKey);
				if (sameIdx >= 0) {
					selectedPrIndex = sameIdx;
				}
			}

			// If the PR currently open in Detail view was closed/merged and removed, return cleanly to table
			if (mode === "detail" && prevDetailKey && !rows.some((r) => r.ref.key === prevDetailKey)) {
				mode = "table";
				statusMessage = `PR ${prevDetailKey} was closed/merged and removed.`;
				void stopPrWatch();
			}

			const current = selectedRow();
			if (current) {
				const d = await options.shepherd.getPrDetails(current.ref.key, BACKGROUND_CONTEXT);
				if (closed || seq !== refreshSeq) return;
				const prevLive = detail?.prKey === current.ref.key ? detail.live : undefined;
				detail = {
					prKey: current.ref.key,
					model: d.model,
					usage: d.usage,
					summary: d.state?.summary,
					findings: d.state?.findings ?? [],
					pendingApproval: d.pendingApproval,
					recentMessages: d.recentMessages,
					live: d.live ?? prevLive,
					lastReviewedSha: d.state?.lastReviewedSha,
					agentChanges: d.agentChanges,
					ciStatus: d.ciStatus,
				};
				if (selectedFindingIndex >= detail.findings.length) {
					selectedFindingIndex = Math.max(0, detail.findings.length - 1);
				}
				if (mode === "detail" || current.busy) {
					void ensurePrWatch(current.ref.key);
				}
			} else {
				detail = undefined;
				void stopPrWatch();
			}
		} catch (error) {
			statusMessage = `Refresh error: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (!closed && seq === refreshSeq) {
			render();
		}
	};

	const scheduleDataRefresh = () => {
		if (closed || refreshTimer) return;
		refreshTimer = setTimeout(() => {
			refreshTimer = undefined;
			void refreshData();
		}, 120);
	};

	const render = () => {
		if (closed) return;
		const cols = Math.max(60, output.columns || 100);
		const termRows = Math.max(18, output.rows || 30);
		const spin = SPINNER_FRAMES[spinnerFrame]!;
		const now = Date.now();

		const lines: string[] = [];

		// 1. Header bar
		const model = options.currentModel();
		const workingBadge =
			agentActivity.workingCount > 0
				? ` ${BRIGHT_GREEN}${BOLD}${spin} [${agentActivity.workingCount} working]${RESET}${BG_BLUE}${WHITE}${BOLD}`
				: ` ${DIM}working:0${RESET}${BG_BLUE}${WHITE}${BOLD}`;
		const pollingBadge = agentActivity.polling
			? ` ${CYAN}${BOLD}${spin} [polling]${RESET}${BG_BLUE}${WHITE}${BOLD}`
			: "";
		const approvalBadge =
			pendingApprovals.length > 0
				? ` ${YELLOW}${BOLD}[${pendingApprovals.length} approval${pendingApprovals.length === 1 ? "" : "s"}]${RESET}${BG_BLUE}${WHITE}${BOLD}`
				: "";
		const costBadge = ` ${GREEN}cost:${formatCost(agentsOverview.sessionUsage.totalCost)}${RESET}${BG_BLUE}${WHITE}${BOLD}`;
		const curThinking = options.shepherd.getThinkingLevel();
		const thinkingBadge = curThinking
			? ` ${CYAN}[thinking:${curThinking}]${RESET}${BG_BLUE}${WHITE}${BOLD}`
			: "";
		const commentsBadge = !options.shepherd.getPostComments()
			? ` ${YELLOW}[no-comment]${RESET}${BG_BLUE}${WHITE}${BOLD}`
			: "";
		const bellBadge = notifyEnabled ? ` ${YELLOW}[bell]${RESET}${BG_BLUE}${WHITE}${BOLD}` : "";
		const headerLeft = ` PR Shepherd  ${model.provider}/${model.modelId}  repos:${repoCount}  prs:${rows.length}`;
		const headerBadges = `${workingBadge}${pollingBadge}${approvalBadge}${costBadge}${thinkingBadge}${commentsBadge}${bellBadge}`;
		const searchChip = searchQuery ? `/${searchQuery} ` : "";
		const headerRight =
			mode === "agents"
				? `agents:${agentsFilter} `
				: mode === "events"
					? `events:${localEventLog.length} `
					: `${searchChip}filter:${filterMode} `;
		const maxLeftWidth = Math.max(20, cols - visibleLength(headerBadges) - visibleLength(headerRight) - 1);
		const clippedLeft = truncateAnsi(headerLeft, maxLeftWidth);
		const padLen = Math.max(1, cols - visibleLength(clippedLeft) - visibleLength(headerBadges) - visibleLength(headerRight));
		lines.push(
			`${BG_BLUE}${WHITE}${BOLD}${clippedLeft}${headerBadges}${" ".repeat(padLen)}${headerRight}${RESET}`,
		);

		// 2. Live working-agents banner (visible across Table and Detail views whenever 1+ agents are running)
		const showActivityBanner =
			!showHelpOverlay && mode !== "models" && mode !== "agents" && mode !== "events" && agentActivity.workingCount > 0;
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
		const currentApproval = pendingApprovalFor(currentRow);

		if (showHelpOverlay) {
			lines.push(...renderHelpPane(cols, bodyHeight));
		} else if (mode === "events") {
			lines.push(...renderEventsPane(localEventLog, eventsScrollOffset, cols, bodyHeight));
		} else if (mode === "models") {
			const filtered = filteredModels();
			modelPickerIndex = Math.max(0, Math.min(modelPickerIndex, Math.max(0, filtered.length - 1)));
			lines.push(
				...renderModelPickerPane(
					filtered,
					modelPickerIndex,
					activeModelForPicker(),
					modelPickerScope,
					modelPickerTargetPrKey,
					modelPickerQuery,
					availableModels.length,
					cols,
					bodyHeight,
				),
			);
		} else if (mode === "agents") {
			const list = filteredAgents();
			selectedAgentIndex = Math.max(0, Math.min(selectedAgentIndex, Math.max(0, list.length - 1)));
			lines.push(
				...renderAgentsPane(
					agentsOverview,
					list,
					selectedAgentIndex,
					agentsScrollOffset,
					agentsFilter,
					options.currentModel(),
					workingSince,
					spin,
					now,
					cols,
					bodyHeight,
					(nextOffset) => {
						agentsScrollOffset = nextOffset;
					},
				),
			);
		} else if (mode === "table") {
			const list = filteredRows();
			const hasPreview = bodyHeight >= 14 && list.length > 0;
			const previewHeight = hasPreview ? Math.min(10, Math.floor(bodyHeight * 0.44)) : 0;
			const tableHeight = bodyHeight - previewHeight;

			const tableLines = renderPrTable(list, selectedPrIndex, prScrollOffset, spin, cols, tableHeight, (nextOffset) => {
				prScrollOffset = nextOffset;
			});
			lines.push(...tableLines);

			if (hasPreview) {
				lines.push(
					...renderTablePreviewPane(currentRow, currentDetail, currentApproval, workingSince, spin, now, cols, previewHeight),
				);
			}
		} else {
			lines.push(
				...renderDetailPane(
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
					cols,
					bodyHeight,
					(nextOffset) => {
						findingScrollOffset = nextOffset;
					},
				),
			);
		}

		// Pad body if short
		while (lines.length < headerRows + bodyHeight) {
			lines.push("");
		}

		// Status bar
		const statusPrefix = busyAction ? `${CYAN}${spin} ${RESET}` : "";
		lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
		if (promptState) {
			lines.push(`${YELLOW}${BOLD}${promptState.label}:${RESET} ${promptState.value}${INVERSE} ${RESET}`);
			lines.push(`${DIM}Enter: submit   Esc: cancel${RESET}`);
		} else {
			const cleanStatus = statusMessage.replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
			lines.push(truncateAnsi(`${statusPrefix}${cleanStatus}`, cols));
			lines.push(truncateAnsi(renderKeyLegend(mode, detailTab, Boolean(currentApproval)), cols));
		}

		// Write full frame in one synchronized buffer write to prevent flicker
		const frame = `${ESC}[H${lines
			.slice(0, termRows)
			.map((l) => `${l.replace(/[\r\n]+/g, " ")}${ESC}[K`)
			.join("\n")}${ESC}[J`;
		output.write(frame);
	};

	// Setup alternate screen + raw mode
	output.write(`${ESC}[?1049h${ESC}[?25l`);
	readline.emitKeypressEvents(input);
	input.setRawMode(true);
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

	await refreshData();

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

	const editPendingApprovalInEditor = (pending: PendingApproval) => {
		const editorCmd = process.env.VISUAL?.trim() || process.env.EDITOR?.trim() || "vi";
		const tmpFile = path.join(os.tmpdir(), `pr-shepherd-approval-${pending.taskId}-${Date.now()}.md`);
		const initialContent =
			pending.kind === "push"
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

		let nextEvent: ReviewEvent = pending.event === "PUSH" ? "COMMENT" : pending.event;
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
		if (
			!text &&
			state.kind !== "reject" &&
			state.kind !== "approve-pr" &&
			state.kind !== "close-pr" &&
			state.kind !== "merge-pr" &&
			state.kind !== "rebase-pr"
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
			runAsyncAction(`Forking ${state.targetPrKey} for side investigation...`, async () => {
				const res = await options.shepherd.forkPr(state.targetPrKey!, text, BACKGROUND_CONTEXT);
				return `${GREEN}Fork answer:${RESET} ${res.answer.replace(/\s+/g, " ").slice(0, 140)}`;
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
			const method: MergeMethod = tokens.includes("rebase")
				? "rebase"
				: tokens.includes("merge")
					? "merge"
					: "squash";
			const auto = tokens.includes("auto") || tokens.includes("--auto");
			const deleteBranch = tokens.includes("delete") || tokens.includes("--delete-branch");
			runAsyncAction(
				`${auto ? "Enabling auto-merge" : "Merging"} ${state.targetPrKey} (${method})...`,
				async () => {
					const res = await options.shepherd.mergePr(
						state.targetPrKey!,
						{ method, auto, deleteBranch },
						BACKGROUND_CONTEXT,
					);
					return res.mergedImmediately
						? `${GREEN}Merged ${res.ref.key} (${method}) and removed from table.${RESET}`
						: `${GREEN}Enabled auto-merge (${method}) on ${res.ref.key}.${RESET}`;
				},
			);
		} else if (state.kind === "rebase-pr" && state.targetPrKey) {
			const targetBranch = text.replace(/^origin\//, "").trim() || undefined;
			runAsyncAction(
				`Rebasing ${state.targetPrKey} onto origin/${targetBranch ?? "base"}...`,
				async () => {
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
				},
			);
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

			onKeypress = (str: string, key: readline.Key) => {
				if (closed) return;

				if (key.ctrl && key.name === "c") {
					finish("quit");
					return;
				}

				// Inline text prompt input handling
				if (promptState) {
					if (key.name === "escape") {
						promptState = undefined;
						statusMessage = "Cancelled.";
						render();
						return;
					}
					if (key.name === "return" || key.name === "enter") {
						submitPrompt(promptState);
						return;
					}
					if (key.name === "backspace") {
						promptState.value = promptState.value.slice(0, -1);
						render();
						return;
					}
					if (str && !key.ctrl && !key.meta && str >= " ") {
						promptState.value += str;
						render();
					}
					return;
				}

				if (showHelpOverlay) {
					if (key.name === "escape" || str === "?" || str === "q" || key.name === "return") {
						showHelpOverlay = false;
						render();
					}
					return;
				}

				if (str === "?") {
					showHelpOverlay = true;
					render();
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
					if (key.name === "tab" && modelPickerTargetPrKey) {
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
						mode = modelPickerReturnMode;
						if (chosen) {
							const ref: ModelRef = { provider: chosen.provider, modelId: chosen.modelId };
							if (scope === "pr" && targetPr) {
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
				if (str === "q") {
					finish("quit");
					return;
				}
				if (str === ":") {
					finish("repl");
					return;
				}
				if (str === "L") {
					if (mode === "events") {
						mode = eventsReturnMode;
					} else {
						eventsReturnMode = mode === "detail" ? "detail" : mode === "agents" ? "agents" : "table";
						eventsScrollOffset = 0;
						mode = "events";
					}
					render();
					return;
				}
				if (mode === "events") {
					if (key.name === "escape" || key.name === "left" || str === "h" || str === "b") {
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
					if (key.name === "pageup" || str === "u") {
						eventsScrollOffset = Math.max(0, eventsScrollOffset - 12);
						render();
						return;
					}
					if (key.name === "pagedown" || str === " ") {
						eventsScrollOffset += 12;
						render();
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
				if (str === "N") {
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

				const current =
					mode === "agents"
						? (() => {
								const ag = selectedAgent();
								return ag?.prKey ? rows.find((r) => r.ref.key === ag.prKey) : undefined;
							})()
						: selectedRow();

				if (mode === "agents") {
					const list = filteredAgents();
					if (key.name === "escape" || key.name === "left" || str === "h" || str === "b") {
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
					if (key.name === "tab" || str === "v" || str === "/") {
						agentsFilter = agentsFilter === "running" ? "all" : "running";
						selectedAgentIndex = 0;
						agentsScrollOffset = 0;
						statusMessage =
							agentsFilter === "running" ? "Agents view: running agents only" : "Agents view: all agents & cost";
						render();
						return;
					}
					if (key.name === "return" || key.name === "enter" || key.name === "right" || str === "l") {
						const ag = selectedAgent();
						if (ag?.prKey) {
							const prIdx = filteredRows().findIndex((r) => r.ref.key === ag.prKey);
							if (prIdx >= 0) {
								selectedPrIndex = prIdx;
							} else {
								filterMode = "all";
								const allIdx = rows.findIndex((r) => r.ref.key === ag.prKey);
								if (allIdx >= 0) selectedPrIndex = allIdx;
							}
							mode = "detail";
							detailTab = ag.status === "working" ? "transcript" : ag.status === "approval" ? "draft" : "findings";
							selectedFindingIndex = 0;
							findingScrollOffset = 0;
							textScrollOffset = 0;
							void ensurePrWatch(ag.prKey);
							render();
							void refreshData();
						} else if (ag) {
							statusMessage = `${DIM}${ag.label} is not a tracked PR conversation.${RESET}`;
							render();
						}
						return;
					}
				} else if (mode === "table") {
					const list = filteredRows();
					if (key.name === "up" || str === "k") {
						if (list.length > 0) {
							selectedPrIndex = Math.max(0, selectedPrIndex - 1);
							selectedFindingIndex = 0;
							findingScrollOffset = 0;
							render();
							void refreshData();
						}
						return;
					}
					if (key.name === "down" || str === "j") {
						if (list.length > 0) {
							selectedPrIndex = Math.min(list.length - 1, selectedPrIndex + 1);
							selectedFindingIndex = 0;
							findingScrollOffset = 0;
							render();
							void refreshData();
						}
						return;
					}
					if (str === "v") {
						const order: readonly FilterMode[] = ["all", "attention", "active", "ci-fail", "ready", "bots"];
						filterMode = order[(order.indexOf(filterMode) + 1) % order.length]!;
						selectedPrIndex = 0;
						prScrollOffset = 0;
						statusMessage = `Filter: ${filterMode}`;
						render();
						void refreshData();
						return;
					}
					if (str === "/") {
						promptState = {
							kind: "search",
							label: "Search PRs (number, title, author, branch; empty to clear)",
							value: searchQuery,
						};
						render();
						return;
					}
					if (key.name === "escape" && searchQuery) {
						searchQuery = "";
						selectedPrIndex = 0;
						prScrollOffset = 0;
						statusMessage = "Cleared search filter.";
						render();
						void refreshData();
						return;
					}
					if ((key.name === "return" || key.name === "enter" || key.name === "right" || str === "l") && current) {
						mode = "detail";
						const curDetail = detailFor(current);
						const curApproval = pendingApprovalFor(current);
						detailTab = curApproval && (curDetail?.findings.length ?? 0) === 0 ? "draft" : "findings";
						selectedFindingIndex = 0;
						findingScrollOffset = 0;
						textScrollOffset = 0;
						if (current.ref.hasUnreadComments || current.state?.hasUnreadComments) {
							void options.shepherd.markCommentsSeen(current.ref.key, BACKGROUND_CONTEXT).catch(() => {});
						}
						void ensurePrWatch(current.ref.key);
						render();
						void refreshData();
						return;
					}
				} else if (mode === "detail") {
					if (key.name === "escape" || key.name === "left" || str === "h" || str === "b") {
						mode = "table";
						void stopPrWatch();
						render();
						return;
					}
					if (key.name === "tab") {
						detailTab =
							detailTab === "findings"
								? "draft"
								: detailTab === "draft"
									? "transcript"
									: detailTab === "transcript"
										? "changes"
										: detailTab === "changes"
											? "ci"
											: "findings";
						textScrollOffset = 0;
						render();
						if (detailTab === "changes") void refreshData();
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
						void refreshData();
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
					if (key.name === "up" || str === "k") {
						if (detailTab === "findings") {
							const prevIdx = selectedFindingIndex;
							selectedFindingIndex = Math.max(0, selectedFindingIndex - 1);
							if (selectedFindingIndex !== prevIdx) textScrollOffset = 0;
						} else {
							textScrollOffset = Math.max(0, textScrollOffset - 1);
						}
						render();
						return;
					}
					if (key.name === "down" || str === "j") {
						if (detailTab === "findings") {
							const prevIdx = selectedFindingIndex;
							const maxIdx = Math.max(0, (detail?.findings.length ?? 1) - 1);
							selectedFindingIndex = Math.min(maxIdx, selectedFindingIndex + 1);
							if (selectedFindingIndex !== prevIdx) textScrollOffset = 0;
						} else {
							textScrollOffset += 1;
						}
						render();
						return;
					}
					if (key.name === "pageup" || str === "u") {
						textScrollOffset = Math.max(0, textScrollOffset - (detailTab === "findings" ? 6 : 12));
						render();
						return;
					}
					if (key.name === "pagedown" || str === " ") {
						textScrollOffset += detailTab === "findings" ? 6 : 12;
						render();
						return;
					}
					if (str === "[") {
						textScrollOffset = Math.max(0, textScrollOffset - 2);
						render();
						return;
					}
					if (str === "]") {
						textScrollOffset += 2;
						render();
						return;
					}
					if (
						(key.name === "return" || key.name === "enter" || str === "w") &&
						detailTab === "findings" &&
						current &&
						detail &&
						detail.findings[selectedFindingIndex]
					) {
						const finding = detail.findings[selectedFindingIndex]!;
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
					if (str === "d" && detailTab === "findings" && current && detail && detail.findings[selectedFindingIndex]) {
						const finding = detail.findings[selectedFindingIndex]!;
						const nextStatus: FindingStatus =
							finding.status === "open" ? "dismissed" : finding.status === "dismissed" ? "resolved" : "open";
						runAsyncAction(`Marking ${finding.id} as ${nextStatus}...`, async () => {
							await options.shepherd.updateFindingStatus(current.ref.key, finding.id, nextStatus, BACKGROUND_CONTEXT);
							return `${GREEN}Updated finding ${finding.id} -> ${nextStatus}.${RESET}`;
						});
						return;
					}
				}

				// Actions on the selected PR (work in both table and detail views!)
				if (!current) return;

				if (str === "o") {
					runAsyncAction(`Opening ${current.ref.key} in browser...`, async () => {
						const opened = await options.shepherd.openPr(current.ref.key, BACKGROUND_CONTEXT);
						return `${GREEN}Opened ${opened.url}${RESET}`;
					});
					return;
				}
				if (str === "D") {
					const prIdx = filteredRows().findIndex((r) => r.ref.key === current.ref.key);
					if (prIdx >= 0) {
						selectedPrIndex = prIdx;
					} else {
						filterMode = "all";
						const allIdx = rows.findIndex((r) => r.ref.key === current.ref.key);
						if (allIdx >= 0) selectedPrIndex = allIdx;
					}
					mode = "detail";
					detailTab = "changes";
					textScrollOffset = 0;
					void ensurePrWatch(current.ref.key);
					render();
					void refreshData();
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
					runAsyncAction(`Aborting agent on ${current.ref.key}...`, async () => {
						const ref = await options.shepherd.abortPr(current.ref.key, BACKGROUND_CONTEXT);
						return `${YELLOW}Aborted active run/approval on ${ref.key}.${RESET}`;
					});
					return;
				}
				if (str === "X") {
					runAsyncAction(`Resetting local worktree changes on ${current.ref.key}...`, async () => {
						const ref = await options.shepherd.resetPrWorktree(current.ref.key, BACKGROUND_CONTEXT);
						return `${YELLOW}Discarded uncommitted worktree changes on ${ref.key}.${RESET}`;
					});
					return;
				}
				if (str === "r") {
					runAsyncAction(`Submitting review for ${current.ref.key}...`, async () => {
						const ref = await options.shepherd.reviewPrNow(current.ref.key, BACKGROUND_CONTEXT);
						return `${CYAN}Queued review for ${ref.key} @ ${ref.headSha.slice(0, 8)}.${RESET}`;
					});
					return;
				}
				if (str === "s") {
					promptState = { kind: "steer", label: `Steer / message ${current.ref.key}`, targetPrKey: current.ref.key, value: "" };
					render();
					return;
				}
				if (str === "f") {
					promptState = { kind: "fork", label: `Fork question for ${current.ref.key}`, targetPrKey: current.ref.key, value: "" };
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
		});

		await done;
	} finally {
		// Restore terminal cleanly even on unexpected errors
		closed = true;
		if (onKeypress) input.off("keypress", onKeypress);
		if (refreshTimer) clearTimeout(refreshTimer);
		if (spinnerTimer) clearInterval(spinnerTimer);
		if (workingRefreshTimer) clearInterval(workingRefreshTimer);
		output.off("resize", onResize);
		unsubEvents?.();
		await stopPrWatch();
		await registryWatch?.stop().catch(() => {});
		await taskWatch?.stop().catch(() => {});
		if (input.isTTY) {
			input.setRawMode(false);
		}
		output.write(`${ESC}[?25h${ESC}[?1049l`);
	}

	return exitAction;
}

function renderWorkingAgentsBanner(
	activity: AgentActivity,
	rows: readonly PrSummaryRow[],
	workingSince: ReadonlyMap<ConversationId, number>,
	spin: string,
	now: number,
	cols: number,
): string {
	const rowByConv = new Map<ConversationId, PrSummaryRow>();
	for (const r of rows) rowByConv.set(r.ref.conversationId, r);

	const items =
		activity.workingAgents.length > 0
			? activity.workingAgents.map((a) => {
					const since = a.startedAt ?? workingSince.get(a.conversationId);
					const elapsed = since !== undefined ? ` (${formatElapsed(now - since)})` : "";
					const snippet = activity.workingAgents.length === 1 && a.detail ? `  ${DIM}↳ ${a.detail}${RESET}` : "";
					return `${BOLD}${a.label}${RESET} ${CYAN}${a.activity}${RESET}${DIM}${elapsed}${RESET}${snippet}`;
				})
			: [...activity.workingConversationIds].map((convId) => {
					const row = rowByConv.get(convId);
					const since = workingSince.get(convId);
					const elapsed = since !== undefined ? ` (${formatElapsed(now - since)})` : "";
					const label = row ? `#${row.ref.number}` : `conv:${convId}`;
					return `${BOLD}${label}${RESET} ${CYAN}${row?.activity ?? "working"}${RESET}${DIM}${elapsed}${RESET}`;
				});

	const prefix = ` ${BRIGHT_GREEN}${BOLD}${spin} WORKING (${activity.workingCount}):${RESET} `;
	return truncateAnsi(`${prefix}${items.join(`  ${DIM}·${RESET}  `)}`, cols);
}

function formatElapsed(ms: number): string {
	const secs = Math.max(0, Math.floor(ms / 1000));
	if (secs < 60) return `${secs}s`;
	const mins = Math.floor(secs / 60);
	const rem = secs % 60;
	return `${mins}m${String(rem).padStart(2, "0")}s`;
}

function renderPrTable(
	list: readonly PrSummaryRow[],
	selectedIndex: number,
	scrollOffset: number,
	spin: string,
	cols: number,
	height: number,
	setScrollOffset: (next: number) => void,
): string[] {
	const lines: string[] = [];

	const colPr = 7;
	const colRepo = Math.min(20, Math.max(12, Math.floor(cols * 0.16)));
	const colStatus = 11;
	const colCi = 7;
	const colSha = 9;
	const colFindings = 15;
	const colAuthor = 12;
	const fixedWidth = 2 + colPr + 1 + colRepo + 1 + colStatus + 1 + colCi + 1 + colSha + 1 + colFindings + 1 + colAuthor + 1;
	const colTitle = Math.max(10, cols - fixedWidth);

	const header =
		"  " +
		padRight("PR", colPr) +
		" " +
		padRight("REPO", colRepo) +
		" " +
		padRight("STATUS", colStatus) +
		" " +
		padRight("CI", colCi) +
		" " +
		padRight("SHA", colSha) +
		" " +
		padRight("FINDINGS", colFindings) +
		" " +
		padRight("AUTHOR", colAuthor) +
		" " +
		padRight("TITLE", colTitle);

	lines.push(`${BOLD}${DIM}${truncatePlain(header, cols)}${RESET}`);
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);

	const viewportRows = Math.max(1, height - 2);
	if (list.length === 0) {
		lines.push("");
		lines.push(`  ${DIM}No pull requests match this view. Press '+' to add a repo or 'p' to poll.${RESET}`);
		while (lines.length < height) lines.push("");
		return lines;
	}

	let nextOffset = scrollOffset;
	if (selectedIndex < nextOffset) nextOffset = selectedIndex;
	if (selectedIndex >= nextOffset + viewportRows) nextOffset = selectedIndex - viewportRows + 1;
	nextOffset = Math.max(0, Math.min(nextOffset, Math.max(0, list.length - viewportRows)));
	setScrollOffset(nextOffset);

	const slice = list.slice(nextOffset, nextOffset + viewportRows);
	for (let i = 0; i < slice.length; i++) {
		const row = slice[i]!;
		const globalIdx = nextOffset + i;
		const isSelected = globalIdx === selectedIndex;

		const prStr = padRight(`#${row.ref.number}`, colPr);
		const repoShort = row.ref.ownerRepo.includes("/") ? row.ref.ownerRepo.split("/")[1]! : row.ref.ownerRepo;
		const repoStr = padRight(truncatePlain(repoShort, colRepo), colRepo);

		const isApproved = Boolean(
			row.state?.postedReviews.some((r) => r.sha === row.ref.headSha && r.event === "APPROVE"),
		);
		const statusRaw = row.busy
			? `${spin} WORKING`
			: row.awaitingApproval
				? row.approvalKind === "push"
					? "PUSH APPR"
					: "APPROVAL"
				: isApproved
					? "APPROVED"
					: (row.state?.status ?? "queued").toUpperCase();
		const statusColored = isSelected
			? padRight(statusRaw, colStatus)
			: row.busy
				? `${CYAN}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
				: row.awaitingApproval
					? `${YELLOW}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
					: isApproved
						? `${BRIGHT_GREEN}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
						: `${GREEN}${padRight(statusRaw, colStatus)}${RESET}`;

		const ciOverall = row.ref.ciOverall ?? row.state?.ciStatus?.overall;
		const ciFailedCount = row.ref.ciFailedCount ?? row.state?.ciStatus?.failed ?? 0;
		const ciRaw =
			ciOverall === "fail"
				? `✗ ${ciFailedCount > 0 ? `${ciFailedCount}FAIL` : "FAIL"}`
				: ciOverall === "pending"
					? "⋯ PEND"
					: ciOverall === "pass"
						? "✓ PASS"
						: "-";
		const ciColored = isSelected
			? padRight(truncatePlain(ciRaw, colCi), colCi)
			: ciOverall === "fail"
				? `${RED}${BOLD}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`
				: ciOverall === "pending"
					? `${YELLOW}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`
					: ciOverall === "pass"
						? `${GREEN}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`
						: `${DIM}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`;

		const reviewedMark = row.state?.lastReviewedSha === row.ref.headSha ? "✓" : "·";
		const shaStr = padRight(`${row.ref.headSha.slice(0, 7)}${reviewedMark}`, colSha);

		const openFindings = (row.state?.findings ?? []).filter((f) => f.status === "open");
		const crit = openFindings.filter((f) => f.severity === "critical").length;
		const maj = openFindings.filter((f) => f.severity === "major").length;
		const other = openFindings.length - crit - maj;
		const findingsRaw =
			openFindings.length === 0 ? "0 open" : `${openFindings.length} (${crit}C/${maj}M/${other}m)`;
		const findingsColored = isSelected
			? padRight(truncatePlain(findingsRaw, colFindings), colFindings)
			: crit > 0
				? `${RED}${BOLD}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`
				: maj > 0
					? `${YELLOW}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`
					: `${DIM}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`;

		const authorStr = padRight(truncatePlain(`@${row.ref.author}`, colAuthor), colAuthor);
		const hasUnread = Boolean(row.ref.hasUnreadComments || row.state?.hasUnreadComments);
		const titleDisplay = hasUnread ? `[💬 new] ${row.ref.title}` : row.ref.title;
		const titleStr = hasUnread
			? `${CYAN}${padRight(truncatePlain(titleDisplay, colTitle), colTitle)}${RESET}`
			: padRight(truncatePlain(titleDisplay, colTitle), colTitle);

		const pointer = isSelected ? "▸ " : "  ";
		const line = `${pointer}${prStr} ${repoStr} ${statusColored} ${ciColored} ${shaStr} ${findingsColored} ${authorStr} ${titleStr}`;
		lines.push(isSelected ? `${INVERSE}${BOLD}${truncatePlain(stripAnsi(line), cols)}${RESET}` : line);
	}

	while (lines.length < height) lines.push("");
	return lines;
}

function renderTablePreviewPane(
	row: PrSummaryRow | undefined,
	detail: DetailSnapshot | undefined,
	pendingApproval: PendingApproval | undefined,
	workingSince: ReadonlyMap<ConversationId, number>,
	spin: string,
	now: number,
	cols: number,
	height: number,
): string[] {
	const lines: string[] = [];
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
	if (!row) {
		while (lines.length < height) lines.push("");
		return lines;
	}

	const titleLine = ` ${BOLD}${row.ref.key}${RESET} — ${row.ref.title} ${DIM}(${row.ref.headRef} -> ${row.ref.baseRef})${RESET}`;
	lines.push(truncateAnsi(titleLine, cols));

	const isWorking = row.busy || (Boolean(detail?.live?.run) && !pendingApproval);
	if (isWorking) {
		const since = row.startedAt ?? workingSince.get(row.ref.conversationId);
		const elapsed = since !== undefined ? ` (${formatElapsed(now - since)})` : "";
		const liveAct = formatLiveActivity(detail?.live) ?? row.activity ?? "working";
		lines.push(
			truncateAnsi(
				` ${BRIGHT_GREEN}${BOLD}${spin} AGENT WORKING${elapsed}:${RESET} ${CYAN}${liveAct}${RESET} ${DIM}(Enter → tab 3 for full stream)${RESET}`,
				cols,
			),
		);
		const liveDet = extractLiveDetail(detail?.live) ?? row.activityDetail;
		if (liveDet) {
			lines.push(truncateAnsi(`   ${DIM}↳ ${liveDet}${RESET}`, cols));
		}
	}

	if (pendingApproval) {
		const isPush = pendingApproval.kind === "push";
		const pendingText = isPush
			? ` ${YELLOW}${BOLD}PENDING PUSH APPROVAL (origin/${pendingApproval.headRef ?? row.ref.headRef}):${RESET} press ${BOLD}Enter${RESET} to inspect, ${BOLD}a${RESET} to approve & push, ${BOLD}x${RESET} to reject`
			: ` ${YELLOW}${BOLD}PENDING APPROVAL [${pendingApproval.event}]:${RESET} press ${BOLD}Enter${RESET} to read draft, ${BOLD}a${RESET} to approve, ${BOLD}x${RESET} to reject`;
		lines.push(truncateAnsi(pendingText, cols));
	}

	const ciOverall = row.ref.ciOverall ?? detail?.ciStatus?.overall;
	const mergeState = row.ref.mergeStateStatus ?? row.state?.mergeStateStatus;
	const reviewDec = row.ref.reviewDecision ?? row.state?.reviewDecision;
	const mergeable = row.ref.mergeable ?? row.state?.mergeable;
	if (mergeable === "CONFLICTING" || mergeState === "DIRTY") {
		lines.push(
			truncateAnsi(
				` ${RED}${BOLD}MERGE CONFLICTS:${RESET} ${RED}branch conflicts with ${row.ref.baseRef}${RESET}  ${DIM}(press ${BOLD}U${RESET}${DIM} to rebase / hand conflicts to agent)${RESET}`,
				cols,
			),
		);
	} else if (mergeState === "BLOCKED" && (ciOverall === "none" || !ciOverall)) {
		lines.push(
			truncateAnsi(
				` ${YELLOW}${BOLD}MERGE BLOCKED:${RESET} ${YELLOW}no CI checks reported${reviewDec ? ` (review: ${reviewDec})` : ""}${RESET}  ${DIM}(press ${BOLD}U${RESET}${DIM} to rebase & trigger CI)${RESET}`,
				cols,
			),
		);
	} else if (mergeState === "BEHIND") {
		lines.push(
			truncateAnsi(
				` ${YELLOW}BEHIND ${row.ref.baseRef}${reviewDec ? ` · ${reviewDec}` : ""}${RESET}  ${DIM}(press ${BOLD}U${RESET}${DIM} to rebase onto ${row.ref.baseRef})${RESET}`,
				cols,
			),
		);
	} else if (reviewDec === "APPROVED" && ciOverall === "pass" && mergeState !== "BLOCKED") {
		lines.push(
			truncateAnsi(
				` ${BRIGHT_GREEN}${BOLD}READY TO MERGE:${RESET} ${GREEN}approved & CI green${RESET}  ${DIM}(press ${BOLD}G${RESET}${DIM} to merge on GitHub)${RESET}`,
				cols,
			),
		);
	}

	if (ciOverall === "fail") {
		const failedNames =
			row.ref.ciFailedNames && row.ref.ciFailedNames.length > 0
				? row.ref.ciFailedNames.slice(0, 3).join(", ")
				: (detail?.ciStatus?.checks
						.filter((c) => c.bucket === "fail")
						.slice(0, 3)
						.map((c) => c.name)
						.join(", ") ?? "checks failed");
		lines.push(
			truncateAnsi(
				` ${RED}${BOLD}CI FAILING:${RESET} ${RED}${failedNames}${RESET}  ${DIM}(press ${BOLD}i${RESET}${DIM} to view failure logs & why)${RESET}`,
				cols,
			),
		);
	}

	const summary = detail?.summary ?? row.state?.summary;
	if (summary) {
		lines.push(truncateAnsi(` ${DIM}Summary:${RESET} ${summary.replace(/\s+/g, " ")}`, cols));
	}

	const findings = detail?.findings ?? row.state?.findings ?? [];
	if (findings.length === 0) {
		lines.push(` ${DIM}No findings recorded yet.${RESET}`);
	} else {
		const remaining = Math.max(1, height - lines.length);
		for (const f of findings.slice(0, remaining)) {
			const sevBadge = formatSeverity(f.severity);
			const loc = f.file ? ` ${DIM}${f.file}${f.line ? `:${f.line}` : ""}${RESET}` : "";
			const st = f.status === "open" ? "" : ` ${DIM}[${f.status}]${RESET}`;
			lines.push(truncateAnsi(`  ${sevBadge} ${BOLD}${f.id}${RESET} ${f.title}${loc}${st}`, cols));
		}
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}

function renderDetailPane(
	row: PrSummaryRow | undefined,
	detail: DetailSnapshot | undefined,
	defaultModel: ModelRef,
	workingSince: ReadonlyMap<ConversationId, number>,
	spin: string,
	now: number,
	tab: DetailTab,
	selectedFindingIdx: number,
	findingScrollOffset: number,
	textScrollOffset: number,
	cols: number,
	height: number,
	setFindingScroll: (next: number) => void,
): string[] {
	const lines: string[] = [];
	if (!row || !detail) {
		lines.push(` ${DIM}No PR selected.${RESET}`);
		while (lines.length < height) lines.push("");
		return lines;
	}

	const liveActivity = formatLiveActivity(detail.live) ?? row.activity;
	const liveDetail = extractLiveDetail(detail.live) ?? row.activityDetail;
	const isWorkingNow = row.busy || (Boolean(detail.live?.run) && !detail.pendingApproval);
	const prModel = detail.model ?? row.model;
	const isCustomModel =
		prModel && (prModel.provider !== defaultModel.provider || prModel.modelId !== defaultModel.modelId);
	const modelBadge = prModel
		? isCustomModel
			? `  ${MAGENTA}[model: ${prModel.provider}/${prModel.modelId}]${RESET}`
			: `  ${DIM}model:${prModel.modelId}${RESET}`
		: "";
	const prUsage = detail.usage ?? row.usage;
	const costBadge =
		prUsage && prUsage.totalTokens > 0
			? `  ${GREEN}${formatCost(prUsage.totalCost)}${RESET} ${DIM}(${formatTokens(prUsage.totalTokens)} tok)${RESET}`
			: "";

	const ghMergeBadge = formatMergeBadge(
		row.ref.mergeable ?? row.state?.mergeable,
		row.ref.mergeStateStatus ?? row.state?.mergeStateStatus,
		row.ref.reviewDecision ?? row.state?.reviewDecision,
	);
	lines.push(
		truncateAnsi(
			` ${BOLD}${row.ref.key}${RESET}: ${row.ref.title}  ${DIM}(@${row.ref.author} | ${row.ref.headRef} -> ${row.ref.baseRef} | sha ${row.ref.headSha.slice(0, 8)})${RESET}${ghMergeBadge}${modelBadge}${costBadge}`,
			cols,
		),
	);

	const openCount = detail.findings.filter((f) => f.status === "open").length;
	const tab1 =
		tab === "findings"
			? `${INVERSE}${BOLD} 1:Findings (${openCount}/${detail.findings.length}) ${RESET}`
			: ` ${DIM}1:Findings (${openCount}/${detail.findings.length})${RESET} `;
	const tab2Label = detail.pendingApproval
		? detail.pendingApproval.kind === "push"
			? `2:Push Approval [!]`
			: `2:Approval Draft [!]`
		: `2:Approval`;
	const tab2 =
		tab === "draft"
			? `${INVERSE}${BOLD} ${tab2Label} ${RESET}`
			: detail.pendingApproval
				? ` ${YELLOW}${tab2Label}${RESET} `
				: ` ${DIM}${tab2Label}${RESET} `;
	const tab3Label = isWorkingNow ? `3:Transcript & Live [${spin}]` : `3:Transcript & Live`;
	const tab3 =
		tab === "transcript"
			? `${INVERSE}${BOLD} ${tab3Label} ${RESET}`
			: isWorkingNow
				? ` ${CYAN}${BOLD}${tab3Label}${RESET} `
				: ` ${DIM}${tab3Label}${RESET} `;
	const hasUnpushedChanges = Boolean(detail.agentChanges?.hasChanges && detail.agentChanges.source === "worktree");
	const tab4Label = hasUnpushedChanges ? `4:Changes [!]` : `4:Changes`;
	const tab4 =
		tab === "changes"
			? `${INVERSE}${BOLD} ${tab4Label} ${RESET}`
			: hasUnpushedChanges
				? ` ${BRIGHT_GREEN}${BOLD}${tab4Label}${RESET} `
				: ` ${DIM}${tab4Label}${RESET} `;
	const ciOverall = detail.ciStatus?.overall ?? row.ref.ciOverall;
	const tab5Label =
		ciOverall === "fail"
			? `5:CI [FAIL]`
			: ciOverall === "pending"
				? `5:CI [PEND]`
				: ciOverall === "pass"
					? `5:CI [✓]`
					: `5:CI`;
	const tab5 =
		tab === "ci"
			? `${INVERSE}${BOLD} ${tab5Label} ${RESET}`
			: ciOverall === "fail"
				? ` ${RED}${BOLD}${tab5Label}${RESET} `
				: ciOverall === "pending"
					? ` ${YELLOW}${tab5Label}${RESET} `
					: ciOverall === "pass"
						? ` ${GREEN}${tab5Label}${RESET} `
						: ` ${DIM}${tab5Label}${RESET} `;

	lines.push(truncateAnsi(` ${tab1} ${tab2} ${tab3} ${tab4} ${tab5}`, cols));
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);

	// Dedicated live-working strip shown on ALL tabs (never truncated off the end of the title line!)
	if (isWorkingNow) {
		const since = row.startedAt ?? workingSince.get(row.ref.conversationId);
		const elapsed = since !== undefined ? ` (${formatElapsed(now - since)})` : "";
		const toolsSummary =
			detail.live?.tools && detail.live.tools.length > 0
				? `  ${DIM}[${detail.live.tools.map((t) => `${t.name}:${t.status}`).join(", ")}]${RESET}`
				: "";
		lines.push(
			truncateAnsi(
				` ${BRIGHT_GREEN}${BOLD}${spin} AGENT WORKING${elapsed}${RESET}  ${CYAN}${liveActivity ?? "working"}${RESET}${toolsSummary}`,
				cols,
			),
		);
		if (liveDetail) {
			lines.push(truncateAnsi(`   ${DIM}↳ ${liveDetail}${RESET}`, cols));
		}
		lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
	}

	const contentHeight = Math.max(4, height - lines.length);

	if (tab === "findings") {
		if (detail.summary) {
			const wrappedSummary = wrapText(`Summary: ${detail.summary}`, cols - 2).slice(0, 2);
			for (const s of wrappedSummary) lines.push(` ${DIM}${s}${RESET}`);
			lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
		}

		const remainingHeight = Math.max(4, height - lines.length);
		if (detail.findings.length === 0) {
			lines.push(` ${DIM}No structured findings recorded for this PR yet.${RESET}`);
			while (lines.length < height) lines.push("");
			return lines;
		}

		const activeForSizing = detail.findings[selectedFindingIdx];
		const hasConversationOnFinding = Boolean(activeForSizing?.agentResponse || activeForSizing?.userResponse);
		const desiredDetailHeight = hasConversationOnFinding
			? Math.max(8, Math.floor(remainingHeight * 0.62))
			: Math.max(5, Math.floor(remainingHeight * 0.45));
		const minListRows = Math.min(detail.findings.length, 3);
		const detailBoxHeight = Math.max(5, Math.min(desiredDetailHeight, remainingHeight - minListRows - 1));
		const listHeight = Math.max(1, remainingHeight - detailBoxHeight - 1);

		let nextScroll = findingScrollOffset;
		if (selectedFindingIdx < nextScroll) nextScroll = selectedFindingIdx;
		if (selectedFindingIdx >= nextScroll + listHeight) nextScroll = selectedFindingIdx - listHeight + 1;
		nextScroll = Math.max(0, Math.min(nextScroll, Math.max(0, detail.findings.length - listHeight)));
		setFindingScroll(nextScroll);

		const visibleFindings = detail.findings.slice(nextScroll, nextScroll + listHeight);
		for (let i = 0; i < visibleFindings.length; i++) {
			const f = visibleFindings[i]!;
			const isSel = nextScroll + i === selectedFindingIdx;
			const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "-";
			const rawLine = `${isSel ? "▸ " : "  "}${padRight(f.status.toUpperCase(), 9)} ${padRight(f.severity.toUpperCase(), 8)} ${padRight(f.id, 6)} ${padRight(truncatePlain(loc, 26), 26)} ${f.title}`;
			if (isSel) {
				lines.push(`${INVERSE}${BOLD}${truncatePlain(rawLine, cols)}${RESET}`);
			} else {
				const stColor = f.status === "open" ? "" : DIM;
				lines.push(
					truncateAnsi(
						`  ${stColor}${padRight(f.status.toUpperCase(), 9)} ${formatSeverity(f.severity)} ${padRight(f.id, 6)} ${DIM}${padRight(truncatePlain(loc, 26), 26)}${RESET} ${stColor}${f.title}${RESET}`,
						cols,
					),
				);
			}
		}
		while (lines.length < height - detailBoxHeight - 1) lines.push("");

		lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
		const active = detail.findings[selectedFindingIdx];
		if (active) {
			const loc = active.file ? `${active.file}${active.line ? `:${active.line}` : ""}` : "(general)";
			lines.push(
				truncateAnsi(
					` ${formatSeverity(active.severity)} ${BOLD}${active.id}: ${active.title}${RESET}  ${DIM}[${active.status}] ${loc}${RESET}`,
					cols,
				),
			);
			const bodyLines: string[] = [];
			const hasReplyThread = Boolean(active.userResponse || active.agentResponse);
			if (active.userResponse) {
				for (const [idx, w] of wrapText(active.userResponse, cols - 15).entries()) {
					bodyLines.push(
						idx === 0
							? `  ${GREEN}${BOLD}Your reply:${RESET} ${GREEN}${w}${RESET}`
							: `              ${GREEN}${w}${RESET}`,
					);
				}
			}
			if (active.agentResponse) {
				bodyLines.push(`  ${CYAN}${BOLD}Agent reply:${RESET}`);
				for (const rawLine of active.agentResponse.split("\n")) {
					if (rawLine.trim().length === 0) {
						bodyLines.push("");
						continue;
					}
					for (const w of wrapText(rawLine, cols - 5)) {
						bodyLines.push(`    ${w}`);
					}
				}
			} else if (active.userResponse && isWorkingNow) {
				bodyLines.push(`  ${CYAN}${BOLD}Agent reply:${RESET} ${CYAN}${spin} Thinking...${RESET}`);
			}
			if (hasReplyThread) {
				bodyLines.push("");
				bodyLines.push(`  ${DIM}${BOLD}Finding details:${RESET}`);
			}
			for (const rawLine of active.details.split("\n")) {
				for (const w of wrapText(rawLine, cols - 3)) {
					bodyLines.push(hasReplyThread ? `  ${DIM}${w}${RESET}` : `  ${w}`);
				}
			}

			const availableBodyRows = Math.max(1, detailBoxHeight - 1);
			const needsScroll = bodyLines.length > availableBodyRows;
			const visibleBodyRows = needsScroll ? Math.max(1, availableBodyRows - 1) : availableBodyRows;
			const maxOffset = Math.max(0, bodyLines.length - visibleBodyRows);
			const offset = Math.min(textScrollOffset, maxOffset);
			for (const line of bodyLines.slice(offset, offset + visibleBodyRows)) {
				lines.push(truncateAnsi(line, cols));
			}
			if (needsScroll) {
				const end = Math.min(bodyLines.length, offset + visibleBodyRows);
				const moreBelow = bodyLines.length - end;
				const scrollHint =
					moreBelow > 0
						? `  ${DIM}↓ ${moreBelow} more line(s) (${offset + 1}-${end}/${bodyLines.length}) · Space/PgDn or [ / ] to scroll · 3:transcript${RESET}`
						: `  ${DIM}↑ end (${offset + 1}-${end}/${bodyLines.length}) · u/PgUp or [ / ] to scroll up · 3:transcript${RESET}`;
				lines.push(truncateAnsi(scrollHint, cols));
			}
		}
	} else if (tab === "draft") {
		if (!detail.pendingApproval) {
			lines.push(` ${DIM}No review or git push is currently awaiting approval for this PR.${RESET}`);
		} else {
			const a = detail.pendingApproval;
			const isPush = a.kind === "push";
			lines.push(
				truncateAnsi(
					isPush
						? a.forceWithLease
							? ` ${RED}${BOLD}FORCE PUSH APPROVAL (--force-with-lease)${RESET}  ${DIM}Branch: origin/${a.headRef ?? row.ref.headRef} | Task ${a.taskId}${a.until ? ` | expires ${new Date(a.until).toLocaleTimeString()}` : ""}${RESET}`
							: ` ${YELLOW}${BOLD}PUSH APPROVAL${RESET}  ${DIM}Branch: origin/${a.headRef ?? row.ref.headRef} | Task ${a.taskId}${a.until ? ` | expires ${new Date(a.until).toLocaleTimeString()}` : ""}${RESET}`
						: ` ${YELLOW}${BOLD}Event: ${a.event}${RESET}  ${DIM}Task ${a.taskId}${a.until ? ` | expires ${new Date(a.until).toLocaleTimeString()}` : ""}${RESET}`,
					cols,
				),
			);
			lines.push(
				isPush
					? ` ${GREEN}Press 'a' to approve & git push${RESET}   ${CYAN}'e' to edit commit msg in $EDITOR${RESET}   ${RED}'x' to reject${RESET}   ${CYAN}'4'/'D' diff${RESET}`
					: ` ${GREEN}Press 'a' to approve & post${RESET}   ${CYAN}'e' to edit in $EDITOR${RESET}   ${RED}'x' to reject with feedback${RESET}`,
			);
			lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
			const inlineCommentLines =
				!isPush && a.inlineComments && a.inlineComments.length > 0
					? [
							"",
							`Inline comments (${a.inlineComments.length}):`,
							...a.inlineComments.map((c) => `  • ${c.path}:${c.line} — ${c.body.replace(/\s+/g, " ")}`),
						]
					: [];
			const extraStatLines =
				isPush && detail.agentChanges?.diffStat
					? ["", "Changed files in worktree:", ...detail.agentChanges.diffStat.split("\n")]
					: [];
			const bodyLines = [...a.body.split("\n"), ...inlineCommentLines, ...extraStatLines].flatMap((line) =>
				wrapText(line, cols - 3),
			);
			const maxOffset = Math.max(0, bodyLines.length - Math.max(1, contentHeight - 3));
			const offset = Math.min(textScrollOffset, maxOffset);
			for (const b of bodyLines.slice(offset, offset + Math.max(1, contentHeight - 3))) {
				lines.push(`  ${b}`);
			}
		}
	} else if (tab === "changes") {
		const changes = detail.agentChanges;
		const diffLines: string[] = [];
		if (!changes) {
			diffLines.push(`${DIM}Loading worktree changes...${RESET}`);
		} else {
			const badge =
				changes.source === "worktree"
					? `${BRIGHT_GREEN}${BOLD}UNPUSHED AGENT CHANGES${RESET}`
					: changes.source === "pushed_commit"
						? `${CYAN}${BOLD}LATEST AGENT-PUSHED COMMIT${RESET}`
						: `${DIM}NO AGENT CHANGES${RESET}`;
			diffLines.push(`${badge}  ${DIM}worktree: ${changes.worktreePath}${RESET}`);
			if (changes.note) {
				diffLines.push(`${DIM}${changes.note}${RESET}`);
			}
			if (changes.localCommits.length > 0) {
				diffLines.push(`${YELLOW}${BOLD}Local unpushed commits (${changes.localCommits.length}):${RESET}`);
				for (const c of changes.localCommits) {
					diffLines.push(`  ${YELLOW}${c.sha.slice(0, 8)}${RESET} ${c.subject}`);
				}
			}
			if (changes.diffStat) {
				diffLines.push(`${BOLD}Summary:${RESET}`);
				for (const stLine of changes.diffStat.split("\n")) {
					diffLines.push(`  ${DIM}${stLine}${RESET}`);
				}
			}
			if (changes.hasChanges && changes.diff.trim().length > 0) {
				diffLines.push(`${DIM}${"─".repeat(Math.min(50, cols - 2))}${RESET}`);
				for (const rawLine of changes.diff.split("\n")) {
					diffLines.push(colorizeDiffLine(rawLine));
				}
			} else if (!changes.note) {
				diffLines.push(`${DIM}Working tree matches PR HEAD (${row.ref.headSha.slice(0, 8)}).${RESET}`);
			}
		}
		const maxOffset = Math.max(0, diffLines.length - contentHeight);
		const offset = Math.min(textScrollOffset, maxOffset);
		for (const dl of diffLines.slice(offset, offset + contentHeight)) {
			lines.push(` ${truncateAnsi(dl, cols - 1)}`);
		}
	} else if (tab === "ci") {
		const ci = detail.ciStatus;
		const ciLines: string[] = [];
		if (!ci) {
			ciLines.push(`${DIM}No detailed CI checks loaded yet. Press ${BOLD}i${RESET}${DIM} to fetch checks & failure logs.${RESET}`);
			if (row.ref.ciOverall === "fail" && row.ref.ciFailedNames?.length) {
				ciLines.push(`${RED}Failing checks from last poll: ${row.ref.ciFailedNames.join(", ")}${RESET}`);
			}
		} else {
			const fetchedStr = new Date(ci.fetchedAt).toLocaleTimeString();
			const overallBadge =
				ci.overall === "fail"
					? `${RED}${BOLD}✗ CI FAILING (${ci.failed} failed / ${ci.passed} passed / ${ci.pending} pending)${RESET}`
					: ci.overall === "pending"
						? `${YELLOW}${BOLD}⋯ CI PENDING (${ci.pending} running / ${ci.passed} passed)${RESET}`
						: ci.overall === "pass"
							? `${GREEN}${BOLD}✓ CI PASSING (${ci.passed}/${ci.total})${RESET}`
							: `${DIM}CI: ${ci.overall} (${ci.total} checks)${RESET}`;
			ciLines.push(`${overallBadge}  ${DIM}fetched ${fetchedStr}${RESET}`);
			ciLines.push(
				ci.failed > 0
					? `${DIM}Press ${BOLD}i${RESET}${DIM} to refresh logs   ${CYAN}${BOLD}w${RESET}${DIM}: ask agent to diagnose & fix CI failure   PgUp/PgDn: scroll${RESET}`
					: `${DIM}Press ${BOLD}i${RESET}${DIM} to refresh checks${RESET}`,
			);
			if (ci.error) {
				ciLines.push(`${YELLOW}${ci.error}${RESET}`);
			}
			ciLines.push(`${DIM}${"─".repeat(Math.min(60, cols - 2))}${RESET}`);

			if (ci.checks.length === 0) {
				ciLines.push(`${DIM}No CI checks reported on this PR.${RESET}`);
			} else {
				for (const check of ci.checks) {
					const icon =
						check.bucket === "fail"
							? `${RED}${BOLD}✗ FAIL${RESET}`
							: check.bucket === "pass"
								? `${GREEN}✓ PASS${RESET}`
								: check.bucket === "pending"
									? `${YELLOW}⋯ PEND${RESET}`
									: check.bucket === "cancel"
										? `${YELLOW}⊘ CANC${RESET}`
										: `${DIM}· ${check.bucket.toUpperCase()}${RESET}`;
					const wf = check.workflow ? ` ${DIM}(${check.workflow})${RESET}` : "";
					ciLines.push(`${icon}  ${BOLD}${check.name}${RESET}${wf}`);
					if (check.bucket === "fail") {
						if (check.description) {
							ciLines.push(`  ${YELLOW}${check.description}${RESET}`);
						}
						if (check.link) {
							ciLines.push(`  ${DIM}${check.link}${RESET}`);
						}
						if (check.failureLog) {
							ciLines.push(`  ${RED}${BOLD}Failure log:${RESET}`);
							for (const logLine of check.failureLog.split("\n")) {
								for (const w of wrapText(logLine, cols - 6)) {
									ciLines.push(`    ${colorizeCiLogLine(w)}`);
								}
							}
						} else {
							ciLines.push(`  ${DIM}(No log lines returned — press 'o' to open PR/check in browser)${RESET}`);
						}
						ciLines.push("");
					} else if (check.description) {
						ciLines.push(`  ${DIM}${check.description}${RESET}`);
					}
				}
			}
		}
		const maxOffset = Math.max(0, ciLines.length - contentHeight);
		const offset = Math.min(textScrollOffset, maxOffset);
		for (const cl of ciLines.slice(offset, offset + contentHeight)) {
			lines.push(` ${truncateAnsi(cl, cols - 1)}`);
		}
	} else {
		const streamLines: string[] = [];
		const live = detail.live;
		if (!isWorkingNow) {
			if (detail.pendingApproval) {
				streamLines.push(`${YELLOW}${BOLD}Paused awaiting human approval (${detail.pendingApproval.kind}).${RESET}`);
			} else {
				streamLines.push(`${DIM}Conversation idle.${RESET}`);
			}
		}
		if (live?.generation?.retry) {
			streamLines.push(
				`${YELLOW}Retrying (attempt ${live.generation.attempt}): ${live.generation.retry.error.replace(/\s+/g, " ")}${RESET}`,
			);
		}
		if (live?.tools && live.tools.length > 0) {
			streamLines.push(`${BOLD}Active Tools:${RESET}`);
			for (const tool of live.tools) {
				const stColor =
					tool.status === "running"
						? CYAN
						: tool.status === "sleeping" || tool.status === "waiting"
							? YELLOW
							: tool.status === "done"
								? GREEN
								: DIM;
				const prefix = tool.status === "running" ? `${spin} ` : "  ";
				streamLines.push(`  ${stColor}${prefix}${BOLD}${tool.name}${RESET} ${stColor}[${tool.status}]${RESET}`);
				if (tool.output) {
					const outLines = tool.output
						.split("\n")
						.map((l) => l.trimEnd())
						.filter((l) => l.trim().length > 0)
						.slice(-6);
					for (const ol of outLines) {
						for (const w of wrapText(ol, cols - 8)) {
							streamLines.push(`    ${DIM}│ ${w}${RESET}`);
						}
					}
				}
			}
		}
		const partial = live?.generation?.message as AssistantMessage | undefined;
		if (partial && Array.isArray(partial.content)) {
			const thinkingParts: string[] = [];
			for (const block of partial.content) {
				if (block && typeof block === "object" && block.type === "thinking" && "thinking" in block) {
					const t = String((block as { thinking: string }).thinking).trim();
					if (t) thinkingParts.push(t);
				}
			}
			if (thinkingParts.length > 0) {
				const thinkingWrapped = wrapText(thinkingParts.join("\n"), cols - 4).slice(-8);
				streamLines.push(`${MAGENTA}${DIM}Thinking:${RESET}`);
				for (const w of thinkingWrapped) {
					streamLines.push(`  ${DIM}${w}${RESET}`);
				}
			}
		}
		const partialText = partial ? extractAssistantText(partial) : "";
		if (partialText) {
			streamLines.push(`${CYAN}${BOLD}Streaming:${RESET}`);
			streamLines.push(...wrapText(partialText, cols - 3));
		}
		if (live?.runFailure) {
			streamLines.push(`${RED}Last run failure: ${live.runFailure.reason} ${live.runFailure.detail ?? ""}${RESET}`);
		}

		streamLines.push(
			`${DIM}── Recent activity (newest first · ${detail.recentMessages.length} items) ${"─".repeat(Math.max(4, cols - 50))}${RESET}`,
		);
		const newestFirst = [...detail.recentMessages].reverse();
		if (newestFirst.length === 0) {
			streamLines.push(`${DIM}No transcript entries yet.${RESET}`);
		}
		for (const msg of newestFirst) {
			const ts = msg.timestamp ? ` ${DIM}${new Date(msg.timestamp).toLocaleTimeString()}${RESET}` : "";
			if (msg.role === "tool") {
				const dur = msg.durationMs !== undefined ? ` ${DIM}(${msg.durationMs}ms)${RESET}` : "";
				if (msg.isError) {
					streamLines.push(`${RED}${BOLD}✗ ${msg.toolName ?? "tool"}${RESET}${dur}${ts}`);
					for (const w of wrapText(msg.text, cols - 5)) {
						streamLines.push(`   ${RED}${w}${RESET}`);
					}
				} else {
					const firstPreview = msg.text.replace(/\s+/g, " ");
					streamLines.push(
						`${GREEN}✓${RESET} ${DIM}${msg.toolName ?? "tool"}${dur}${ts}:${RESET} ${DIM}${firstPreview}${RESET}`,
					);
				}
			} else if (msg.role === "user") {
				streamLines.push(`${BLUE}${BOLD}you:${RESET}${ts}`);
				for (const w of wrapText(msg.text, cols - 4)) {
					streamLines.push(`  ${w}`);
				}
			} else {
				streamLines.push(`${GREEN}${BOLD}agent:${RESET}${ts}`);
				for (const rawLine of msg.text.split("\n")) {
					if (rawLine.startsWith("→ ")) {
						streamLines.push(`  ${CYAN}${rawLine}${RESET}`);
					} else {
						for (const w of wrapText(rawLine, cols - 4)) {
							streamLines.push(`  ${w}`);
						}
					}
				}
			}
			streamLines.push("");
		}
		const maxOffset = Math.max(0, streamLines.length - contentHeight);
		const offset = Math.min(textScrollOffset, maxOffset);
		for (const l of streamLines.slice(offset, offset + contentHeight)) {
			lines.push(` ${truncateAnsi(l, cols - 1)}`);
		}
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}

function renderAgentsPane(
	overview: AgentsOverview,
	list: readonly AgentRunRow[],
	selectedIndex: number,
	scrollOffset: number,
	filter: AgentsFilterMode,
	defaultModel: ModelRef,
	workingSince: ReadonlyMap<ConversationId, number>,
	spin: string,
	now: number,
	cols: number,
	height: number,
	setScrollOffset: (next: number) => void,
): string[] {
	const lines: string[] = [];
	const sess = overview.sessionUsage;

	const filterChip =
		filter === "running"
			? `${BRIGHT_GREEN}${BOLD}Running only (${list.length})${RESET} ${DIM}[Tab/v: All (${overview.agents.length})]${RESET}`
			: `${CYAN}${BOLD}All agents (${list.length})${RESET} ${DIM}[Tab/v: Running only (${overview.workingCount})]${RESET}`;
	lines.push(
		truncateAnsi(
			` ${BOLD}Agents & Cost${RESET}   ${filterChip}   ${GREEN}${BOLD}Total: ${formatCost(sess.totalCost)}${RESET} ${DIM}(${formatTokens(sess.totalTokens)} tok: in ${formatTokens(sess.inputTokens)} / out ${formatTokens(sess.outputTokens)}${sess.cacheReadTokens > 0 ? ` / cache ${formatTokens(sess.cacheReadTokens)}` : ""})${RESET}`,
			cols,
		),
	);
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);

	const colAgent = 12;
	const colState = 11;
	const colModel = Math.min(34, Math.max(18, Math.floor(cols * 0.28)));
	const colElapsed = 8;
	const colTokens = 9;
	const colCost = 10;
	const fixedWidth = 2 + colAgent + 1 + colState + 1 + colModel + 1 + colElapsed + 1 + colTokens + 1 + colCost + 1;
	const colActivity = Math.max(10, cols - fixedWidth);

	const header =
		"  " +
		padRight("AGENT", colAgent) +
		" " +
		padRight("STATE", colState) +
		" " +
		padRight("MODEL", colModel) +
		" " +
		padRight("ELAPSED", colElapsed) +
		" " +
		padRight("TOKENS", colTokens) +
		" " +
		padRight("COST", colCost) +
		" " +
		padRight("ACTIVITY", colActivity);
	lines.push(`${BOLD}${DIM}${truncatePlain(header, cols)}${RESET}`);
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);

	const detailHeight = height >= 16 ? Math.min(8, Math.max(5, Math.floor(height * 0.34))) : 0;
	const tableViewport = Math.max(2, height - lines.length - detailHeight);

	if (list.length === 0) {
		lines.push("");
		lines.push(
			truncateAnsi(
				filter === "running"
					? `  ${DIM}No agents are currently running. Press ${BOLD}Tab${RESET}${DIM} or ${BOLD}v${RESET}${DIM} to view all agents and their model/cost breakdown.${RESET}`
					: `  ${DIM}No agents tracked yet. Press '+' to add a repo or 'p' to poll PRs.${RESET}`,
				cols,
			),
		);
		while (lines.length < height - detailHeight) lines.push("");
	} else {
		let nextOffset = scrollOffset;
		if (selectedIndex < nextOffset) nextOffset = selectedIndex;
		if (selectedIndex >= nextOffset + tableViewport) nextOffset = selectedIndex - tableViewport + 1;
		nextOffset = Math.max(0, Math.min(nextOffset, Math.max(0, list.length - tableViewport)));
		setScrollOffset(nextOffset);

		const slice = list.slice(nextOffset, nextOffset + tableViewport);
		for (let i = 0; i < slice.length; i++) {
			const agent = slice[i]!;
			const isSelected = nextOffset + i === selectedIndex;

			const agentCol = padRight(truncatePlain(agent.label, colAgent), colAgent);
			const stateRaw =
				agent.status === "working"
					? `${spin} WORKING`
					: agent.status === "approval"
						? agent.approvalKind === "push"
							? "PUSH APPR"
							: "APPROVAL"
						: "IDLE";
			const stateCol = isSelected
				? padRight(stateRaw, colState)
				: agent.status === "working"
					? `${BRIGHT_GREEN}${BOLD}${padRight(stateRaw, colState)}${RESET}`
					: agent.status === "approval"
						? `${YELLOW}${BOLD}${padRight(stateRaw, colState)}${RESET}`
						: `${DIM}${padRight(stateRaw, colState)}${RESET}`;

			const modelRef = agent.model ?? defaultModel;
			const modelLabel = `${modelRef.provider}/${modelRef.modelId}`;
			const isCustomModel =
				agent.model !== undefined &&
				(agent.model.provider !== defaultModel.provider || agent.model.modelId !== defaultModel.modelId);
			const modelPadded = padRight(truncatePlain(modelLabel, colModel), colModel);
			const modelCol = isSelected
				? modelPadded
				: isCustomModel
					? `${MAGENTA}${modelPadded}${RESET}`
					: `${CYAN}${modelPadded}${RESET}`;

			const since = agent.status === "working" ? (agent.startedAt ?? workingSince.get(agent.conversationId)) : undefined;
			const elapsedRaw = since !== undefined ? formatElapsed(now - since) : "-";
			const elapsedCol = isSelected
				? padRight(elapsedRaw, colElapsed)
				: since !== undefined
					? `${WHITE}${padRight(elapsedRaw, colElapsed)}${RESET}`
					: `${DIM}${padRight(elapsedRaw, colElapsed)}${RESET}`;

			const tokRaw = agent.usage.totalTokens > 0 ? formatTokens(agent.usage.totalTokens) : "-";
			const tokCol = isSelected
				? padRight(tokRaw, colTokens)
				: agent.usage.totalTokens > 0
					? padRight(tokRaw, colTokens)
					: `${DIM}${padRight(tokRaw, colTokens)}${RESET}`;

			const costRaw = agent.usage.totalCost > 0 || agent.usage.totalTokens > 0 ? formatCost(agent.usage.totalCost) : "-";
			const costCol = isSelected
				? padRight(costRaw, colCost)
				: agent.usage.totalCost > 0
					? `${GREEN}${BOLD}${padRight(costRaw, colCost)}${RESET}`
					: `${DIM}${padRight(costRaw, colCost)}${RESET}`;

			const actCol = padRight(truncatePlain(agent.activity, colActivity), colActivity);
			const pointer = isSelected ? "▸ " : "  ";
			const line = `${pointer}${agentCol} ${stateCol} ${modelCol} ${elapsedCol} ${tokCol} ${costCol} ${actCol}`;
			lines.push(isSelected ? `${INVERSE}${BOLD}${truncatePlain(stripAnsi(line), cols)}${RESET}` : line);
		}
		while (lines.length < height - detailHeight) lines.push("");
	}

	if (detailHeight > 0) {
		lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
		const active = list[selectedIndex];
		if (active) {
			const m = active.model ?? defaultModel;
			const titlePart = active.title ? ` — ${active.title}` : "";
			lines.push(
				truncateAnsi(
					` ${BOLD}${active.prKey ?? active.label}${RESET}${titlePart}  ${DIM}(conv ${active.conversationId})${RESET}`,
					cols,
				),
			);
			lines.push(
				truncateAnsi(
					` ${DIM}Model:${RESET} ${CYAN}${m.provider}/${m.modelId}${RESET}   ${DIM}Agent Cost:${RESET} ${GREEN}${BOLD}${formatCost(active.usage.totalCost)}${RESET}  ${DIM}(in:${formatTokens(active.usage.inputTokens)} out:${formatTokens(active.usage.outputTokens)} cacheR:${formatTokens(active.usage.cacheReadTokens)} cacheW:${formatTokens(active.usage.cacheWriteTokens)})${RESET}`,
					cols,
				),
			);
			if (active.status === "working") {
				const liveSnippet = active.detail ? `  ${DIM}↳ ${active.detail}${RESET}` : "";
				lines.push(
					truncateAnsi(
						` ${BRIGHT_GREEN}${BOLD}${spin} Active:${RESET} ${CYAN}${active.activity}${RESET}${liveSnippet}`,
						cols,
					),
				);
			}
			if (active.usage.byModel.length > 1) {
				const perModel = active.usage.byModel
					.slice(0, 3)
					.map((entry) => `${entry.model}: ${formatCost(entry.cost)} (${formatTokens(entry.totalTokens)})`)
					.join("  ·  ");
				lines.push(truncateAnsi(` ${DIM}Models used on this PR:${RESET} ${perModel}`, cols));
			}
		}

		if (sess.byModel.length > 0 && lines.length < height) {
			const byModelStr = sess.byModel
				.slice(0, 4)
				.map((entry) => `${CYAN}${entry.model}${RESET} ${GREEN}${formatCost(entry.cost)}${RESET} ${DIM}(${formatTokens(entry.totalTokens)})${RESET}`)
				.join(`  ${DIM}|${RESET}  `);
			lines.push(truncateAnsi(` ${BOLD}Session by model:${RESET} ${byModelStr}`, cols));
		}
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}

function formatCost(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.0000";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	if (cost < 1) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

function formatTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens < 1000) return String(Math.round(tokens));
	if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
	return `${(tokens / 1_000_000).toFixed(2)}M`;
}

function renderModelPickerPane(
	items: readonly SelectableModel[],
	selectedIndex: number,
	current: ModelRef,
	scope: "all" | "pr",
	targetPrKey: string | undefined,
	query: string,
	totalCount: number,
	cols: number,
	height: number,
): string[] {
	const scopeBadge =
		scope === "pr" && targetPrKey
			? `${MAGENTA}${BOLD}Scope: This PR only (${targetPrKey})${RESET} ${DIM}[Tab: All PRs + Default]${RESET}`
			: `${CYAN}${BOLD}Scope: All PRs + Default${RESET}${targetPrKey ? ` ${DIM}[Tab: This PR only (${targetPrKey})]${RESET}` : ""}`;
	const searchLine = ` ${YELLOW}Filter:${RESET} ${query}${INVERSE} ${RESET}  ${DIM}(${items.length}/${totalCount} models — type to filter, ↑/↓ to move, Enter to apply)${RESET}`;
	const lines: string[] = [
		truncateAnsi(` ${BOLD}Select Model${RESET}   ${scopeBadge}`, cols),
		truncateAnsi(searchLine, cols),
		`${DIM}${"─".repeat(cols)}${RESET}`,
	];
	const viewport = Math.max(1, height - 3);
	if (items.length === 0) {
		lines.push(`  ${DIM}No models match "${query}". Press Backspace or Esc to clear filter.${RESET}`);
	} else {
		const start = Math.max(
			0,
			Math.min(selectedIndex - Math.floor(viewport / 2), Math.max(0, items.length - viewport)),
		);
		for (let i = start; i < Math.min(items.length, start + viewport); i++) {
			const item = items[i]!;
			const isCur = item.provider === current.provider && item.modelId === current.modelId;
			const isSel = i === selectedIndex;
			const reasoningTag = item.reasoning ? " · reasoning" : "";
			const raw = `${isSel ? "▸ " : "  "}${isCur ? "* " : "  "}${item.provider}/${item.modelId}  [${item.tag}${reasoningTag}]`;
			lines.push(isSel ? `${INVERSE}${BOLD}${truncatePlain(raw, cols)}${RESET}` : truncatePlain(raw, cols));
		}
	}
	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}

function renderEventsPane(
	events: readonly EventLogEntry[],
	scrollOffset: number,
	cols: number,
	height: number,
): string[] {
	const lines: string[] = [];
	lines.push(
		truncateAnsi(
			` ${BOLD}Event Log${RESET}  ${DIM}(${events.length} recent events, newest first — Esc/L to close, ↑/↓/PgUp/PgDn to scroll)${RESET}`,
			cols,
		),
	);
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);

	const viewport = Math.max(1, height - 2);
	if (events.length === 0) {
		lines.push(`  ${DIM}No events recorded yet.${RESET}`);
	} else {
		const newestFirst = [...events].reverse();
		const maxOffset = Math.max(0, newestFirst.length - viewport);
		const offset = Math.min(scrollOffset, maxOffset);
		for (const ev of newestFirst.slice(offset, offset + viewport)) {
			const ts = new Date(ev.at).toLocaleTimeString();
			const color = /error|fail/i.test(ev.message)
				? RED
				: /approv|pushed|merged|passed|rebased/i.test(ev.message)
					? GREEN
					: /warn|reject|closed|abort|dismiss/i.test(ev.message)
						? YELLOW
						: CYAN;
			lines.push(truncateAnsi(`  ${DIM}[${ts}]${RESET} ${color}${ev.message}${RESET}`, cols));
		}
	}
	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}

function formatMergeBadge(
	mergeable: string | undefined,
	mergeStateStatus: string | undefined,
	reviewDecision: string | undefined,
): string {
	const parts: string[] = [];
	if (mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY") {
		parts.push(`${RED}${BOLD}CONFLICTS${RESET}`);
	} else if (mergeStateStatus === "BLOCKED") {
		parts.push(`${YELLOW}BLOCKED${RESET}`);
	} else if (mergeStateStatus === "BEHIND") {
		parts.push(`${YELLOW}BEHIND${RESET}`);
	} else if (mergeStateStatus === "CLEAN") {
		parts.push(`${GREEN}CLEAN${RESET}`);
	}
	if (reviewDecision === "APPROVED") {
		parts.push(`${BRIGHT_GREEN}GH:APPR${RESET}`);
	} else if (reviewDecision === "CHANGES_REQUESTED") {
		parts.push(`${RED}GH:CHG${RESET}`);
	}
	return parts.length > 0 ? `  [${parts.join(" · ")}]` : "";
}

function renderHelpPane(cols: number, height: number): string[] {
	const entries = [
		`${BOLD}PR Shepherd Interactive TUI — Keybindings${RESET}`,
		"",
		`  ${BOLD}↑ / ↓  (or j / k)${RESET}   Move selection in PR table, findings list, or scroll text`,
		`  ${BOLD}Enter / →${RESET}           Inspect selected PR (findings, approval draft, live transcript)`,
		`  ${BOLD}Esc / ← / b${RESET}         Back to PR table (or clear active search filter)`,
		`  ${BOLD}Tab / 1 / 2 / 3 / 4 / 5${RESET} Switch tabs in PR inspector (Findings / Approval / Live / Changes / CI)`,
		`  ${BOLD}D${RESET}                   Inspect code changes / git diff made by the agent in the PR worktree`,
		`  ${BOLD}i${RESET}                   Inspect CI checks & failing job logs (press 'w' in CI tab to fix CI)`,
		`  ${BOLD}PgUp/PgDn (u/Space)${RESET} Fast-scroll long diffs, CI logs, approval drafts, events, or transcripts`,
		`  ${BOLD}Enter / w${RESET}           Answer / instruct agent on selected finding (starts working right away)`,
		`  ${BOLD}d${RESET}                   Cycle finding status (open → dismissed → resolved) durably in SQLite`,
		`  ${BOLD}a / e / x${RESET}           Approve parked review/push (or PR on GitHub) / Edit in $EDITOR (Tab 2) / Reject`,
		`  ${BOLD}U / G / c${RESET}           Rebase PR onto main/master (confirm) / Merge PR / Close PR`,
		`  ${BOLD}K / X${RESET}               Abort running agent on PR / Discard uncommitted worktree edits`,
		`  ${BOLD}s / f / r / o${RESET}       Steer agent / Fork question / Trigger review / Open PR in browser`,
		`  ${BOLD}g / L / N / C / T${RESET}   Agents & Cost / Event log / Toggle bell / Toggle comments / Cycle thinking level`,
		`  ${BOLD}v / /${RESET}               Cycle PR filter (all→attention→active→ci-fail→ready→bots) / Search PRs`,
		`  ${BOLD}+ / - / p${RESET}           Add watched repo / Remove watched repo / Poll now`,
		`  ${BOLD}m / M${RESET}               Choose model (m: default & all PRs, M: selected PR only)`,
		`  ${BOLD}: / q / Ctrl+C${RESET}      Switch to command REPL / Quit cleanly (state persists in SQLite)`,
		"",
		`  ${DIM}Press Esc, Enter, or ? to close help.${RESET}`,
	];
	const lines = entries.map((e) => truncateAnsi(e, cols));
	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}

function colorizeDiffLine(line: string): string {
	if (line.startsWith("diff --git ") || line.startsWith("index ") || line.startsWith("new file ")) {
		return `${YELLOW}${BOLD}${line}${RESET}`;
	}
	if (line.startsWith("+++ ") || line.startsWith("--- ")) {
		return `${BOLD}${line}${RESET}`;
	}
	if (line.startsWith("@@ ")) {
		return `${CYAN}${line}${RESET}`;
	}
	if (line.startsWith("+")) {
		return `${GREEN}${line}${RESET}`;
	}
	if (line.startsWith("-")) {
		return `${RED}${line}${RESET}`;
	}
	return line;
}

function colorizeCiLogLine(line: string): string {
	if (/(##\[error\]|\b(FAIL|FAILED|ERROR|Error:|AssertionError|panic:|fatal:|exit code [1-9])\b)/.test(line)) {
		return `${RED}${line}${RESET}`;
	}
	if (/(##\[warning\]|\bWARN(ING)?\b)/i.test(line)) {
		return `${YELLOW}${line}${RESET}`;
	}
	return `${DIM}${line}${RESET}`;
}

function renderKeyLegend(mode: ViewMode, tab: DetailTab, hasApproval: boolean): string {
	if (mode === "models") return `${DIM}type:filter  ↑/↓:select  Tab:all/this-PR  Enter:apply  Esc:clear/cancel${RESET}`;
	if (mode === "events") return `${DIM}Esc/L:back  ↑/↓/PgUp/PgDn:scroll  q:quit${RESET}`;
	if (mode === "agents") {
		return `${DIM}Esc/g:back  ↑/↓:nav  Tab/v:running/all  Enter:inspect  i:ci  D:diff  K:abort  M:pr-model  L:log  ?:help  q:quit${RESET}`;
	}
	if (mode === "table") {
		return `${DIM}↑/↓:nav  Enter:inspect  i:ci  D:diff  U:rebase  G:merge  a:approve  ${hasApproval ? "x:reject  " : ""}c:close  /:search  v:filter  g:agents  L:log  ?:help  q:quit${RESET}`;
	}
	const extra =
		tab === "findings"
			? "Enter/w:answer  Space/u:scroll  d:status  "
			: tab === "draft" && hasApproval
				? "e:edit($EDITOR)  PgUp/PgDn:scroll  "
				: tab === "ci"
					? "i:refresh-ci  w:fix-ci  PgUp/PgDn:scroll  "
					: "PgUp/PgDn:scroll  ";
	return `${DIM}Esc:back  Tab/1-5:tabs  ${extra}U:rebase  G:merge  K:abort  X:reset  a:approve  ${hasApproval ? "x:reject  " : ""}s:steer  L:log  ?:help${RESET}`;
}

function formatSeverity(sev: PrFinding["severity"]): string {
	switch (sev) {
		case "critical":
			return `${RED}${BOLD}CRITICAL${RESET}`;
		case "major":
			return `${YELLOW}${BOLD}MAJOR   ${RESET}`;
		case "minor":
			return `${CYAN}MINOR   ${RESET}`;
		case "question":
			return `${MAGENTA}QUESTION${RESET}`;
	}
}

function padRight(text: string, width: number): string {
	if (text.length >= width) return text.slice(0, width);
	return text + " ".repeat(width - text.length);
}

function truncatePlain(text: string, max: number): string {
	if (max <= 0) return "";
	if (text.length <= max) return text;
	return max <= 1 ? text.slice(0, max) : `${text.slice(0, max - 1)}…`;
}

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function visibleLength(text: string): number {
	return stripAnsi(text).length;
}

function truncateAnsi(text: string, max: number): string {
	if (visibleLength(text) <= max) return text;
	let out = "";
	let visible = 0;
	let i = 0;
	while (i < text.length && visible < Math.max(0, max - 1)) {
		if (text[i] === "\x1b" && text[i + 1] === "[") {
			const end = text.indexOf("m", i);
			if (end !== -1) {
				out += text.slice(i, end + 1);
				i = end + 1;
				continue;
			}
		}
		out += text[i];
		visible += 1;
		i += 1;
	}
	return `${out}…${RESET}`;
}

function wrapText(text: string, width: number): string[] {
	const safeWidth = Math.max(10, width);
	const result: string[] = [];
	for (const paragraph of text.split("\n")) {
		if (!paragraph.trim()) {
			result.push("");
			continue;
		}
		let current = "";
		for (const word of paragraph.split(/\s+/)) {
			if (!current) {
				current = word;
			} else if (current.length + 1 + word.length <= safeWidth) {
				current += ` ${word}`;
			} else {
				result.push(current);
				current = word;
			}
		}
		if (current) result.push(current);
	}
	return result;
}
