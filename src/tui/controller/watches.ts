import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, ConversationView, LiveState, TaskGraph } from "@earendil-works/pi-durable";
import { type AgentActivity, summarizeTaskActivity } from "../../shepherd.ts";
import { SPINNER_FRAMES } from "../ansi.ts";
import type { TuiContext } from "../handlers/context.ts";

export async function stopPrWatch(ctx: TuiContext) {
	const { rt } = ctx;

	++rt.watchSeq;
	const prev = rt.activePrWatch;
	rt.activePrWatch = undefined;
	rt.watchedPrKey = undefined;
	if (prev) {
		await prev.stop().catch(() => {});
	}
}

export async function ensurePrWatch(ctx: TuiContext, prKey: string | undefined) {
	const { applyLiveView, options, rt, scheduleDataRefresh, stopPrWatch } = ctx;

	if (!prKey || rt.closed) {
		await stopPrWatch();
		return;
	}
	if (prKey === rt.watchedPrKey) return;
	const seq = ++rt.watchSeq;
	const prev = rt.activePrWatch;
	rt.activePrWatch = undefined;
	rt.watchedPrKey = prKey;
	if (prev) {
		await prev.stop().catch(() => {});
	}
	if (rt.closed || seq !== rt.watchSeq) return;
	try {
		const { watch } = await options.shepherd.watchPr(prKey, BACKGROUND_CONTEXT);
		if (rt.closed || seq !== rt.watchSeq || rt.watchedPrKey !== prKey) {
			await watch.stop().catch(() => {});
			return;
		}
		rt.activePrWatch = watch;
		applyLiveView(prKey, watch.value);
		watch.start(async (call) => {
			if (rt.closed || seq !== rt.watchSeq || call.kind !== "value") return;
			applyLiveView(prKey, call.value);
			scheduleDataRefresh(400);
		});
	} catch {
		if (seq === rt.watchSeq) {
			rt.watchedPrKey = undefined;
		}
	}
}

export function applyLiveView(ctx: TuiContext, prKey: string, view: ConversationView) {
	const { detailFor, render, selectedRow, ui } = ctx;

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
}

export async function stopRepoRunWatch(ctx: TuiContext) {
	const { rt } = ctx;

	++rt.repoWatchSeq;
	const prev = rt.activeRepoRunWatch;
	rt.activeRepoRunWatch = undefined;
	rt.watchedRepoRunId = undefined;
	if (prev) {
		await prev.stop().catch(() => {});
	}
}

export function applyRepoRunLiveView(ctx: TuiContext, runId: string, view: ConversationView) {
	const { render, ui } = ctx;

	const live = view.docs["pi.live"] as LiveState | undefined;
	if (ui.repoRunDetail && ui.repoRunDetail.runId === runId) {
		ui.repoRunDetail = { ...ui.repoRunDetail, live };
		render();
	}
}

export async function ensureRepoRunWatch(ctx: TuiContext, runId: string | undefined) {
	const { applyRepoRunLiveView, options, rt, scheduleDataRefresh, stopRepoRunWatch } = ctx;

	if (!runId || rt.closed || typeof options.shepherd.watchRepoRun !== "function") {
		await stopRepoRunWatch();
		return;
	}
	if (runId === rt.watchedRepoRunId) return;
	const seq = ++rt.repoWatchSeq;
	const prev = rt.activeRepoRunWatch;
	rt.activeRepoRunWatch = undefined;
	rt.watchedRepoRunId = runId;
	if (prev) {
		await prev.stop().catch(() => {});
	}
	if (rt.closed || seq !== rt.repoWatchSeq) return;
	try {
		const { watch } = await options.shepherd.watchRepoRun(runId, BACKGROUND_CONTEXT);
		if (rt.closed || seq !== rt.repoWatchSeq || rt.watchedRepoRunId !== runId) {
			await watch.stop().catch(() => {});
			return;
		}
		rt.activeRepoRunWatch = watch;
		applyRepoRunLiveView(runId, watch.value);
		watch.start(async (call) => {
			if (rt.closed || seq !== rt.repoWatchSeq || call.kind !== "value") return;
			applyRepoRunLiveView(runId, call.value);
			scheduleDataRefresh(400);
		});
	} catch {
		if (seq === rt.repoWatchSeq) {
			rt.watchedRepoRunId = undefined;
		}
	}
}

export function syncActivityTimers(ctx: TuiContext) {
	const { refreshData, render, rt, ui } = ctx;

	if (rt.closed) return;
	const hasMotion = ui.agentActivity.workingCount > 0 || ui.agentActivity.polling || ui.busyAction;
	if (hasMotion && !rt.spinnerTimer) {
		rt.spinnerTimer = setInterval(() => {
			rt.spinnerFrame = (rt.spinnerFrame + 1) % SPINNER_FRAMES.length;
			render();
		}, 140);
	} else if (!hasMotion && rt.spinnerTimer) {
		clearInterval(rt.spinnerTimer);
		rt.spinnerTimer = undefined;
	}

	const hasLiveAgents = ui.agentActivity.workingCount > 0 || ui.agentActivity.polling;
	if (hasLiveAgents && !rt.workingRefreshTimer) {
		rt.workingRefreshTimer = setInterval(() => {
			void refreshData();
		}, 1000);
	} else if (!hasLiveAgents && rt.workingRefreshTimer) {
		clearInterval(rt.workingRefreshTimer);
		rt.workingRefreshTimer = undefined;
	}
}

export function syncWorkingSince(
	ctx: TuiContext,
	workingIds: ReadonlySet<ConversationId>,
	agents?: AgentActivity["workingAgents"],
) {
	const { rt } = ctx;

	const now = Date.now();
	for (const id of workingIds) {
		const agentStart = agents?.find((a) => a.conversationId === id)?.startedAt;
		if (agentStart !== undefined) {
			rt.workingSince.set(id, agentStart);
		} else if (!rt.workingSince.has(id)) {
			rt.workingSince.set(id, now);
		}
	}
	for (const id of [...rt.workingSince.keys()]) {
		if (!workingIds.has(id)) rt.workingSince.delete(id);
	}
}

export function applyTaskGraph(ctx: TuiContext, graph: TaskGraph) {
	const { render, syncActivityTimers, syncWorkingSince, ui } = ctx;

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
}
