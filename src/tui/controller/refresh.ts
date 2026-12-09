import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { PendingApproval, RepoRunSummaryRow } from "../../shepherd.ts";
import type { DiscoveredSkill } from "../../skills.ts";
import type { TuiContext } from "../handlers/context.ts";

export async function loadSkillsForRepo(ctx: TuiContext, ownerRepo: string): Promise<readonly DiscoveredSkill[]> {
	const { options, render, rt, ui } = ctx;

	if (typeof options.shepherd.listRepoSkills !== "function") return [];
	try {
		const res = await options.shepherd.listRepoSkills(ownerRepo, BACKGROUND_CONTEXT);
		if (!rt.closed) {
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
}

export async function refreshRepoRunDetail(ctx: TuiContext, explicitRunId?: string) {
	const { options, render, rt, selectedRepoRun, ui } = ctx;

	if (rt.closed || typeof options.shepherd.getRepoRunDetails !== "function") return;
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
		if (rt.closed || seq !== ui.repoRunDetailSeq) return;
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
		if (!rt.closed && seq === ui.repoRunDetailSeq) {
			ui.statusMessage = `Repo run refresh error: ${error instanceof Error ? error.message : String(error)}`;
			render();
		}
	}
}

export async function refreshPrDiff(ctx: TuiContext, targetKey?: string) {
	const { detailFor, options, render, rt, selectedRow, ui } = ctx;

	if (rt.closed) return;
	const key = targetKey ?? selectedRow()?.ref.key;
	if (!key) return;
	if (typeof options.shepherd.getPrDiff !== "function") return;
	if (rt.prDiffInFlightKey === key) return;
	const seq = ++rt.prDiffSeq;
	rt.prDiffInFlightKey = key;
	try {
		const { diff } = await options.shepherd.getPrDiff(key, undefined, BACKGROUND_CONTEXT);
		if (rt.closed || seq !== rt.prDiffSeq) return;
		const current = selectedRow();
		if (current?.ref.key !== key) return;
		const base = ui.detail?.prKey === key ? ui.detail : detailFor(current);
		if (base) {
			ui.detail = { ...base, prDiff: diff };
			render();
		}
	} catch (error) {
		if (!rt.closed && seq === rt.prDiffSeq) {
			ui.statusMessage = `PR diff error: ${error instanceof Error ? error.message : String(error)}`;
			render();
		}
	} finally {
		if (rt.prDiffInFlightKey === key) {
			rt.prDiffInFlightKey = undefined;
		}
	}
}

export async function refreshWorktreeChanges(ctx: TuiContext, targetKey?: string) {
	const { detailFor, options, render, rt, selectedRow, ui } = ctx;

	if (rt.closed) return;
	const key = targetKey ?? selectedRow()?.ref.key;
	if (!key) return;
	if (rt.changesInFlightKey === key) return;
	const seq = ++rt.changesSeq;
	rt.changesInFlightKey = key;
	try {
		const { changes } = await options.shepherd.getAgentChanges(key, BACKGROUND_CONTEXT);
		if (rt.closed || seq !== rt.changesSeq) return;
		const current = selectedRow();
		if (current?.ref.key !== key) return;
		const base = ui.detail?.prKey === key ? ui.detail : detailFor(current);
		if (base) {
			ui.detail = { ...base, agentChanges: changes };
			render();
		}
	} catch (error) {
		if (!rt.closed && seq === rt.changesSeq) {
			ui.statusMessage = `Changes refresh error: ${error instanceof Error ? error.message : String(error)}`;
			render();
		}
	} finally {
		if (rt.changesInFlightKey === key) {
			rt.changesInFlightKey = undefined;
		}
	}
}

export async function refreshDetail(ctx: TuiContext, knownApprovals?: readonly PendingApproval[]) {
	const { ensurePrWatch, options, refreshDetail, render, rt, selectedRow, stopPrWatch, ui } = ctx;

	if (rt.closed) return;
	if (rt.detailTimer) {
		clearTimeout(rt.detailTimer);
		rt.detailTimer = undefined;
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
	if (rt.detailInFlightKey === targetKey) {
		rt.detailQueued = true;
		return;
	}
	const seq = ++rt.detailSeq;
	rt.detailInFlightKey = targetKey;
	try {
		const d = await options.shepherd.getPrDetails(targetKey, BACKGROUND_CONTEXT, {
			includeWorktreeChanges: false,
			...(knownApprovals ? { knownApprovals } : {}),
		});
		if (rt.closed || seq !== rt.detailSeq) return;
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
		if (!rt.closed && seq === rt.detailSeq) {
			ui.statusMessage = `Refresh error: ${error instanceof Error ? error.message : String(error)}`;
			render();
		}
	} finally {
		if (rt.detailInFlightKey === targetKey) {
			rt.detailInFlightKey = undefined;
		}
		if (rt.detailQueued && !rt.closed) {
			rt.detailQueued = false;
			void refreshDetail();
		}
	}
}

export function scheduleDetailRefresh(ctx: TuiContext, delayMs = 60) {
	const { refreshDetail, rt, ui } = ctx;

	if (rt.closed || ui.mode !== "detail") return;
	if (rt.detailTimer) clearTimeout(rt.detailTimer);
	rt.detailTimer = setTimeout(() => {
		rt.detailTimer = undefined;
		void refreshDetail();
	}, delayMs);
}

export async function refreshData(ctx: TuiContext) {
	const {
		availableFilterRepos,
		filteredRows,
		notifyIfEnabled,
		options,
		refreshData,
		refreshDetail,
		refreshRepoRunDetail,
		render,
		rt,
		selectedRow,
		stopPrWatch,
		syncActivityTimers,
		syncWorkingSince,
		ui,
	} = ctx;

	if (rt.closed) return;
	if (rt.refreshInFlight) {
		rt.refreshQueued = true;
		return;
	}
	rt.refreshInFlight = true;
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
		if (rt.closed) return;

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
					if (login && !rt.closed) {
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
		if (!rt.closed) render();
	} finally {
		rt.refreshInFlight = false;
		if (rt.refreshQueued && !rt.closed) {
			rt.refreshQueued = false;
			void refreshData();
		}
	}
}

export function scheduleDataRefresh(ctx: TuiContext, delayMs = 120) {
	const { refreshData, rt } = ctx;

	if (rt.closed || rt.refreshTimer) return;
	rt.refreshTimer = setTimeout(() => {
		rt.refreshTimer = undefined;
		void refreshData();
	}, delayMs);
}
