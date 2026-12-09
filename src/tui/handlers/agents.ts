import type readline from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DIM, GREEN, RESET } from "../ansi.ts";
import type { AgentsFilterMode, RepoDetailTab } from "../types.ts";
import type { TuiContext } from "./context.ts";

export function handleAgentsKey(ctx: TuiContext, str: string, key: readline.Key): boolean {
	const {
		ensurePrWatch,
		filteredAgents,
		filteredRows,
		openRepoDetail,
		options,
		refreshDetail,
		render,
		runAsyncAction,
		selectedAgent,
		startPrReview,
		ui,
	} = ctx;
	const list = filteredAgents();
	if (key.name === "escape" || key.name === "left" || str === "h" || str === "b" || str === "q") {
		ui.mode = ui.agentsReturnMode;
		render();
		return true;
	}
	if (key.name === "up" || str === "k") {
		if (list.length > 0) {
			ui.selectedAgentIndex = Math.max(0, ui.selectedAgentIndex - 1);
			render();
		}
		return true;
	}
	if (key.name === "down" || str === "j") {
		if (list.length > 0) {
			ui.selectedAgentIndex = Math.min(list.length - 1, ui.selectedAgentIndex + 1);
			render();
		}
		return true;
	}
	if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
		if (list.length > 0) {
			ui.selectedAgentIndex = Math.max(0, ui.selectedAgentIndex - 10);
			render();
		}
		return true;
	}
	if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
		if (list.length > 0) {
			ui.selectedAgentIndex = Math.min(list.length - 1, ui.selectedAgentIndex + 10);
			render();
		}
		return true;
	}
	if (key.name === "home") {
		if (list.length > 0) {
			ui.selectedAgentIndex = 0;
			render();
		}
		return true;
	}
	if (key.name === "end") {
		if (list.length > 0) {
			ui.selectedAgentIndex = list.length - 1;
			render();
		}
		return true;
	}
	if (key.name === "tab" || str === "v" || str === "/") {
		const order: readonly AgentsFilterMode[] = ["running", "attention", "all"];
		ui.agentsFilter = order[(order.indexOf(ui.agentsFilter) + 1) % order.length]!;
		ui.selectedAgentIndex = 0;
		ui.agentsScrollOffset = 0;
		ui.statusMessage =
			ui.agentsFilter === "running"
				? "Agents view: running agents only"
				: ui.agentsFilter === "attention"
					? "Agents view: working, pending approval, and stalled agents"
					: "Agents view: all agents & cost";
		render();
		return true;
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
			return true;
		}
		if (ag?.prKey) {
			const prIdx = filteredRows().findIndex((r) => r.ref.key === ag.prKey);
			if (prIdx >= 0) {
				ui.selectedPrIndex = prIdx;
			} else {
				ui.filterMode = "all";
				const allIdx = ui.rows.findIndex((r) => r.ref.key === ag.prKey);
				if (allIdx >= 0) ui.selectedPrIndex = allIdx;
			}
			const shouldStartReview = isEnterKey && Boolean(ag.isStalled);
			ui.prDetailReturnMode = "table";
			ui.mode = "detail";
			ui.activeDetailPrKey = ag.prKey;
			ui.detailTab =
				ag.status === "working" || shouldStartReview ? "transcript" : ag.status === "approval" ? "draft" : "findings";
			ui.selectedFindingIndex = 0;
			ui.findingScrollOffset = 0;
			ui.textScrollOffset = 0;
			void ensurePrWatch(ag.prKey);
			if (shouldStartReview) {
				startPrReview(ag.prKey, `Starting review for ${ag.prKey}...`, "Started review");
			} else {
				render();
			}
			void refreshDetail();
		} else if (ag) {
			ui.statusMessage = `${DIM}${ag.label} is not a tracked PR conversation.${RESET}`;
			render();
		}
		return true;
	}
	const agRepo = selectedAgent();
	if (agRepo?.kind === "repo" && agRepo.runId) {
		const runId = agRepo.runId;
		if (str === "s") {
			ui.promptState = {
				kind: "steer-repo-run",
				label: `Steer repo run ${runId}`,
				targetRunId: runId,
				value: "",
			};
			render();
			return true;
		}
		if (str === "K") {
			ui.promptState = {
				kind: "confirm-abort-repo-run",
				label: `Abort repo run ${runId}?`,
				targetRunId: runId,
				value: "",
			};
			render();
			return true;
		}
		if (str === "a") {
			const pending = ui.pendingApprovals.find((p) => p.conversationId === agRepo.conversationId);
			if (pending) {
				runAsyncAction(`Approving PR creation for ${runId}...`, async () => {
					const res = await options.shepherd.decideApproval(
						String(pending.taskId),
						{ allow: true },
						BACKGROUND_CONTEXT,
					);
					return `${GREEN}Approved PR creation for ${res.approval.prKey} (${res.result}).${RESET}`;
				});
				return true;
			}
		}
		if (str === "x") {
			const pending = ui.pendingApprovals.find((p) => p.conversationId === agRepo.conversationId);
			if (pending) {
				ui.promptState = {
					kind: "reject",
					label: `Reject PR creation for ${runId} (optional feedback)`,
					targetTaskId: String(pending.taskId),
					value: "",
				};
				render();
				return true;
			}
		}
	}
	return false;
}
