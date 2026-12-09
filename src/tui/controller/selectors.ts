import type { ModelRef } from "@earendil-works/pi-durable";
import type { SelectableModel } from "../../config.ts";
import type { AgentRunRow, PendingApproval, PrSummaryRow, RepoRunSummaryRow } from "../../shepherd.ts";
import type { WatchedRepo } from "../../state.ts";
import type { TuiContext } from "../handlers/context.ts";
import type { DetailSnapshot } from "../types.ts";
import { filterAgentRows } from "../views/agents.ts";
import { filterPrRows, sortPrRows } from "../views/table.ts";

export function filteredModels(ctx: TuiContext): SelectableModel[] {
	const { availableModels, ui } = ctx;

	const q = ui.modelPickerQuery.trim().toLowerCase();
	if (!q) return availableModels;
	return availableModels.filter((m) => `${m.provider}/${m.modelId} ${m.tag}`.toLowerCase().includes(q));
}

export function activeModelForPicker(ctx: TuiContext): ModelRef {
	const { options, ui } = ctx;

	if (ui.modelPickerScope === "pr" && ui.modelPickerTargetRunId) {
		if (ui.repoRunDetail?.runId === ui.modelPickerTargetRunId && ui.repoRunDetail.model) return ui.repoRunDetail.model;
		const foundRun = ui.repoRuns.find((r) => r.ref.id === ui.modelPickerTargetRunId);
		if (foundRun?.model) return foundRun.model;
	}
	if (ui.modelPickerScope === "pr" && ui.modelPickerTargetPrKey) {
		if (ui.detail?.prKey === ui.modelPickerTargetPrKey && ui.detail.model) return ui.detail.model;
		const found = ui.rows.find((r) => r.ref.key === ui.modelPickerTargetPrKey);
		if (found?.model) return found.model;
	}
	return options.currentModel();
}

export function filteredAgents(ctx: TuiContext): readonly AgentRunRow[] {
	const { ui } = ctx;

	return filterAgentRows(ui.agentsOverview.agents, ui.agentsFilter);
}

export function selectedAgent(ctx: TuiContext): AgentRunRow | undefined {
	const { filteredAgents, ui } = ctx;

	const list = filteredAgents();
	if (list.length === 0) return undefined;
	ui.selectedAgentIndex = Math.max(0, Math.min(ui.selectedAgentIndex, list.length - 1));
	return list[ui.selectedAgentIndex];
}

export function runsForRepo(ctx: TuiContext, ownerRepo: string | undefined): RepoRunSummaryRow[] {
	const { ui } = ctx;

	return ownerRepo ? ui.repoRuns.filter((r) => r.ref.ownerRepo === ownerRepo) : [];
}

export function selectedWatchedRepo(ctx: TuiContext): WatchedRepo | undefined {
	const { ui } = ctx;

	if (ui.watchedRepos.length === 0) return undefined;
	ui.reposSelectedIndex = Math.max(0, Math.min(ui.reposSelectedIndex, ui.watchedRepos.length - 1));
	return ui.watchedRepos[ui.reposSelectedIndex];
}

export function activeRepoForDetail(ctx: TuiContext): WatchedRepo | undefined {
	const { selectedWatchedRepo, ui } = ctx;

	if (ui.repoDetailOwnerRepo) {
		const exact = ui.watchedRepos.find((r) => r.ownerRepo === ui.repoDetailOwnerRepo);
		if (exact) return exact;
	}
	return selectedWatchedRepo();
}

export function selectedRepoRun(ctx: TuiContext): RepoRunSummaryRow | undefined {
	const { activeRepoForDetail, runsForRepo, ui } = ctx;

	const repo = activeRepoForDetail();
	const list = runsForRepo(repo?.ownerRepo);
	if (list.length === 0) return undefined;
	ui.repoDetailRunIndex = Math.max(0, Math.min(ui.repoDetailRunIndex, list.length - 1));
	return list[ui.repoDetailRunIndex];
}

export function availableFilterRepos(ctx: TuiContext): string[] {
	const { ui } = ctx;

	const set = new Set<string>(ui.watchedRepoNames);
	for (const r of ui.rows) set.add(r.ref.ownerRepo);
	return [...set].sort();
}

export function filteredRows(ctx: TuiContext): PrSummaryRow[] {
	const { ui } = ctx;

	return sortPrRows(
		filterPrRows(ui.rows, ui.filterMode, ui.searchQuery, {
			statusFilter: ui.statusFilter,
			...(ui.repoFilter ? { repoFilter: ui.repoFilter } : {}),
			...(ui.viewerLogin ? { viewerLogin: ui.viewerLogin } : {}),
		}),
		ui.sortMode,
	);
}

export function selectedRow(ctx: TuiContext): PrSummaryRow | undefined {
	const { filteredRows, ui } = ctx;

	if (ui.mode === "detail" && ui.activeDetailPrKey) {
		const pinned = ui.rows.find((r) => r.ref.key === ui.activeDetailPrKey);
		if (pinned) return pinned;
	}
	const list = filteredRows();
	if (list.length === 0) return undefined;
	ui.selectedPrIndex = Math.max(0, Math.min(ui.selectedPrIndex, list.length - 1));
	return list[ui.selectedPrIndex];
}

export function detailFor(ctx: TuiContext, row: PrSummaryRow | undefined): DetailSnapshot | undefined {
	const { ui } = ctx;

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
}

export function pendingApprovalFor(ctx: TuiContext, row: PrSummaryRow | undefined): PendingApproval | undefined {
	const { ui } = ctx;

	if (!row) return undefined;
	if (ui.detail && ui.detail.prKey === row.ref.key && ui.detail.pendingApproval) return ui.detail.pendingApproval;
	return ui.pendingApprovals.find((a) => a.conversationId === row.ref.conversationId || a.prKey === row.ref.key);
}
