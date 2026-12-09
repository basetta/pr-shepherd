import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import readline from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { collectAvailableModels, type SelectableModel } from "../config.ts";
import { ShepherdRegistryDoc } from "../state.ts";
import { BOLD, DIM, ESC, RESET, YELLOW } from "./ansi.ts";
import * as controllerActions from "./controller/actions.ts";
import * as controllerNavigation from "./controller/navigation.ts";
import * as controllerRefresh from "./controller/refresh.ts";
import * as controllerRender from "./controller/render.ts";
import * as controllerSelectors from "./controller/selectors.ts";
import * as controllerWatches from "./controller/watches.ts";
import { handleAgentsKey } from "./handlers/agents.ts";
import { handleBatchKey } from "./handlers/batch.ts";
import type { TuiContext } from "./handlers/context.ts";
import { handleDetailKey } from "./handlers/detail.ts";
import { handleEventsKey } from "./handlers/events.ts";
import { handleGlobalActionKeys, handleGlobalKeys } from "./handlers/global.ts";
import { handleModalKeys } from "./handlers/modals.ts";
import { handleModelPickerKey } from "./handlers/models.ts";
import { handlePaletteKey } from "./handlers/palette.ts";
import { handlePrActionKey } from "./handlers/pr-actions.ts";
import { handlePromptKey } from "./handlers/prompts.ts";
import { handleRepoDetailKey } from "./handlers/repo-detail.ts";
import { handleReposKey } from "./handlers/repos.ts";
import { handleSkillPickerKey } from "./handlers/skills.ts";
import * as handlersSubmitPrompt from "./handlers/submit-prompt.ts";
import { handleTableKey } from "./handlers/table.ts";
import { createTuiRuntime, createTuiState } from "./state.ts";
import type { RunTuiOptions } from "./types.ts";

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
export { renderDetailPane } from "./views/detail.ts";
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
export { renderSideBySideDiffLines } from "./widgets/diff-view.ts";

export async function runInteractiveTui(options: RunTuiOptions): Promise<"quit" | "repl"> {
	const input = options.input ?? defaultInput;
	const output = options.output ?? defaultOutput;
	if (!input.isTTY || !output.isTTY) {
		throw new Error("Interactive TUI requires a TTY terminal.");
	}

	const availableModels: SelectableModel[] = await collectAvailableModels(
		options.models,
		options.piConfig,
		options.currentModel(),
	);

	const rt = createTuiRuntime();
	const ui = createTuiState({
		notifyEnabled: Boolean(options.initialNotify),
		eventHistory: options.getEventHistory?.() ?? [],
	});
	const finish = (action: "quit" | "repl") => {
		if (rt.closed) return;
		rt.closed = true;
		rt.exitAction = action;
		rt.resolveDone?.(action);
	};

	const ctx: TuiContext = {
		dispatchKey: (str, key) => onKeypress?.(str, key),
		activeModelForPicker: () => controllerSelectors.activeModelForPicker(ctx),
		activeRepoForDetail: () => controllerSelectors.activeRepoForDetail(ctx),
		applyLiveView: (prKey, view) => controllerWatches.applyLiveView(ctx, prKey, view),
		applyRepoRunLiveView: (runId, view) => controllerWatches.applyRepoRunLiveView(ctx, runId, view),
		applyTaskGraph: (graph) => controllerWatches.applyTaskGraph(ctx, graph),
		availableFilterRepos: () => controllerSelectors.availableFilterRepos(ctx),
		availableModels,
		detailFor: (row) => controllerSelectors.detailFor(ctx, row),
		editPendingApprovalInEditor: (pending) => controllerActions.editPendingApprovalInEditor(ctx, pending),
		ensurePrWatch: (prKey) => controllerWatches.ensurePrWatch(ctx, prKey),
		ensureRepoRunWatch: (runId) => controllerWatches.ensureRepoRunWatch(ctx, runId),
		filteredAgents: () => controllerSelectors.filteredAgents(ctx),
		filteredModels: () => controllerSelectors.filteredModels(ctx),
		filteredRows: () => controllerSelectors.filteredRows(ctx),
		finish,
		input,
		launchRepoRun: (ownerRepo, taskPrompt, skills, ignoreBudget) =>
			controllerActions.launchRepoRun(ctx, ownerRepo, taskPrompt, skills, ignoreBudget),
		loadSkillsForRepo: (ownerRepo) => controllerRefresh.loadSkillsForRepo(ctx, ownerRepo),
		notifyIfEnabled: (title, message) => controllerActions.notifyIfEnabled(ctx, title, message),
		openAgentsView: () => controllerNavigation.openAgentsView(ctx),
		openModelPicker: (scope) => controllerNavigation.openModelPicker(ctx, scope),
		openPathInEditor: (targetPath, displayLabel, line) =>
			controllerActions.openPathInEditor(ctx, targetPath, displayLabel, line),
		openRepoDetail: (ownerRepo, opts) => controllerNavigation.openRepoDetail(ctx, ownerRepo, opts),
		openReposHub: () => controllerNavigation.openReposHub(ctx),
		openSkillPicker: (ownerRepo, returnMode, preselected) =>
			controllerNavigation.openSkillPicker(ctx, ownerRepo, returnMode, preselected),
		openWorktreeShell: (worktreePath, prKey) => controllerActions.openWorktreeShell(ctx, worktreePath, prKey),
		options,
		output,
		pendingApprovalFor: (row) => controllerSelectors.pendingApprovalFor(ctx, row),
		recordLocalEvent: (msg) => controllerActions.recordLocalEvent(ctx, msg),
		refreshData: () => controllerRefresh.refreshData(ctx),
		refreshDetail: (knownApprovals) => controllerRefresh.refreshDetail(ctx, knownApprovals),
		refreshPrDiff: (targetKey) => controllerRefresh.refreshPrDiff(ctx, targetKey),
		refreshRepoRunDetail: (explicitRunId) => controllerRefresh.refreshRepoRunDetail(ctx, explicitRunId),
		refreshWorktreeChanges: (targetKey) => controllerRefresh.refreshWorktreeChanges(ctx, targetKey),
		render: () => controllerRender.render(ctx),
		rt,
		runAsyncAction: (label, fn) => controllerActions.runAsyncAction(ctx, label, fn),
		runsForRepo: (ownerRepo) => controllerSelectors.runsForRepo(ctx, ownerRepo),
		scheduleDataRefresh: (delayMs) => controllerRefresh.scheduleDataRefresh(ctx, delayMs),
		scheduleDetailRefresh: (delayMs) => controllerRefresh.scheduleDetailRefresh(ctx, delayMs),
		selectedAgent: () => controllerSelectors.selectedAgent(ctx),
		selectedRepoRun: () => controllerSelectors.selectedRepoRun(ctx),
		selectedRow: () => controllerSelectors.selectedRow(ctx),
		selectedWatchedRepo: () => controllerSelectors.selectedWatchedRepo(ctx),
		startPrReview: (targetKey, label, successVerb) =>
			controllerActions.startPrReview(ctx, targetKey, label, successVerb),
		stopPrWatch: () => controllerWatches.stopPrWatch(ctx),
		stopRepoRunWatch: () => controllerWatches.stopRepoRunWatch(ctx),
		submitPrompt: (state) => handlersSubmitPrompt.submitPrompt(ctx, state),
		syncActivityTimers: () => controllerWatches.syncActivityTimers(ctx),
		syncWorkingSince: (workingIds, agents) => controllerWatches.syncWorkingSince(ctx, workingIds, agents),
		ui,
	};
	const {
		applyTaskGraph,
		notifyIfEnabled,
		recordLocalEvent,
		refreshData,
		render,
		scheduleDataRefresh,
		selectedAgent,
		selectedRow,
		stopPrWatch,
		stopRepoRunWatch,
	} = ctx;

	const DEFAULT_READY_STATUS =
		"Ready. Use ↑/↓ to browse PRs, Enter to inspect findings, m to choose model, ? for help.";
	const initialSandboxNotice = options.shepherd.sandboxNotice?.();
	if (initialSandboxNotice) {
		recordLocalEvent(initialSandboxNotice);
	}
	ui.statusMessage = initialSandboxNotice ? `${YELLOW}${initialSandboxNotice}${RESET}` : DEFAULT_READY_STATUS;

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

	rt.taskWatch = await options.shepherd.harness.watchTaskGraph(BACKGROUND_CONTEXT);
	applyTaskGraph(rt.taskWatch.value);
	rt.taskWatch.start(async (call) => {
		if (rt.closed || call.kind !== "value") return;
		applyTaskGraph(call.value);
		scheduleDataRefresh();
	});

	rt.registryWatch = await options.shepherd.harness.watchDoc(ShepherdRegistryDoc, BACKGROUND_CONTEXT);
	rt.registryWatch?.start(async (call) => {
		if (rt.closed || call.kind !== "value") return;
		scheduleDataRefresh();
	});

	const onResize = () => render();
	output.on("resize", onResize);

	if (options.updateCheck) {
		void options.updateCheck
			.then((update) => {
				if (rt.closed || !update) return;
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

	let onKeypress: ((str: string, key: readline.Key) => void) | undefined;

	try {
		const done = new Promise<"quit" | "repl">((resolve) => {
			rt.resolveDone = resolve;
			let lastCtrlCAt = 0;

			onKeypress = (str: string, rawKey?: readline.Key) => {
				if (rt.closed) return;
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

				// Command palette (Ctrl+K)
				if (handlePaletteKey(ctx, str, key)) return;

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
		rt.closed = true;
		if (onKeypress) input.off("keypress", onKeypress);
		if (rt.refreshTimer) clearTimeout(rt.refreshTimer);
		if (rt.detailTimer) clearTimeout(rt.detailTimer);
		if (rt.spinnerTimer) clearInterval(rt.spinnerTimer);
		if (rt.workingRefreshTimer) clearInterval(rt.workingRefreshTimer);
		output.off("resize", onResize);
		unsubEvents?.();
		await stopPrWatch();
		await stopRepoRunWatch();
		await rt.registryWatch?.stop().catch(() => {});
		await rt.taskWatch?.stop().catch(() => {});
		if (input.isTTY && typeof input.setRawMode === "function") {
			input.setRawMode(false);
		}
		output.write(`${ESC}[?25h${ESC}[?1049l`);
	}

	return rt.exitAction;
}
