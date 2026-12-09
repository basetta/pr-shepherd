import type { TuiContext } from "../handlers/context.ts";
import type { RepoDetailTab } from "../types.ts";

export function openAgentsView(ctx: TuiContext) {
	const { refreshData, render, ui } = ctx;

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
		ui.agentActivity.workingCount > 0 ? "running" : ui.pendingApprovals.length > 0 || stalled > 0 ? "attention" : "all";
	ui.selectedAgentIndex = 0;
	ui.agentsScrollOffset = 0;
	ui.mode = "agents";
	render();
	void refreshData();
}

export function openReposHub(ctx: TuiContext) {
	const { loadSkillsForRepo, refreshData, render, selectedWatchedRepo, ui } = ctx;

	ui.mode = "repos";
	const focused = selectedWatchedRepo();
	if (focused) {
		void loadSkillsForRepo(focused.ownerRepo);
	}
	render();
	void refreshData();
}

export function openRepoDetail(
	ctx: TuiContext,
	ownerRepo: string,
	opts?: {
		readonly tab?: RepoDetailTab;
		readonly runId?: string;
		readonly returnMode?: "repos" | "agents" | "table";
	},
) {
	const { ensureRepoRunWatch, loadSkillsForRepo, refreshRepoRunDetail, render, runsForRepo, ui } = ctx;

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
}

export function openSkillPicker(
	ctx: TuiContext,
	ownerRepo: string,
	returnMode: "repos" | "repo-detail",
	preselected?: readonly string[],
) {
	const { loadSkillsForRepo, render, rt, ui } = ctx;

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
		if (rt.closed || ui.mode !== "skills" || ui.skillPickerRepo !== ownerRepo) return;
		ui.skillPickerSkills = loaded;
		if (!preselected && ui.skillPickerSelected.size === 0) {
			for (const sk of loaded) {
				if (sk.isDefault) ui.skillPickerSelected.add(sk.name);
			}
		}
		render();
	});
}

export function openModelPicker(ctx: TuiContext, scope: "all" | "pr") {
	const { activeModelForPicker, filteredModels, render, selectedAgent, selectedRepoRun, selectedRow, ui } = ctx;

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
}
