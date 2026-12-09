import type readline from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { PrSummaryRow } from "../../shepherd.ts";
import { CYAN, DIM, RESET } from "../ansi.ts";
import type { FilterMode, SortMode, StatusFilterMode } from "../types.ts";
import { getEffectivePrStatus } from "../views/table.ts";
import type { TuiContext } from "./context.ts";

export function handleTableKey(
	ctx: TuiContext,
	str: string,
	key: readline.Key,
	current: PrSummaryRow | undefined,
): boolean {
	const {
		availableFilterRepos,
		detailFor,
		ensurePrWatch,
		filteredRows,
		options,
		pendingApprovalFor,
		refreshDetail,
		refreshWorktreeChanges,
		render,
		scheduleDetailRefresh,
		startPrReview,
		ui,
	} = ctx;
	const list = filteredRows();
	if (key.name === "up" || str === "k") {
		if (list.length > 0) {
			ui.selectedPrIndex = Math.max(0, ui.selectedPrIndex - 1);
			ui.selectedFindingIndex = 0;
			ui.findingScrollOffset = 0;
			ui.textScrollOffset = 0;
			render();
			scheduleDetailRefresh();
		}
		return true;
	}
	if (key.name === "down" || str === "j") {
		if (list.length > 0) {
			ui.selectedPrIndex = Math.min(list.length - 1, ui.selectedPrIndex + 1);
			ui.selectedFindingIndex = 0;
			ui.findingScrollOffset = 0;
			ui.textScrollOffset = 0;
			render();
			scheduleDetailRefresh();
		}
		return true;
	}
	if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
		if (list.length > 0) {
			ui.selectedPrIndex = Math.max(0, ui.selectedPrIndex - 10);
			ui.selectedFindingIndex = 0;
			ui.findingScrollOffset = 0;
			ui.textScrollOffset = 0;
			render();
		}
		return true;
	}
	if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
		if (list.length > 0) {
			ui.selectedPrIndex = Math.min(list.length - 1, ui.selectedPrIndex + 10);
			ui.selectedFindingIndex = 0;
			ui.findingScrollOffset = 0;
			ui.textScrollOffset = 0;
			render();
		}
		return true;
	}
	if (key.name === "home") {
		if (list.length > 0) {
			ui.selectedPrIndex = 0;
			ui.selectedFindingIndex = 0;
			ui.findingScrollOffset = 0;
			ui.textScrollOffset = 0;
			render();
		}
		return true;
	}
	if (key.name === "end") {
		if (list.length > 0) {
			ui.selectedPrIndex = list.length - 1;
			ui.selectedFindingIndex = 0;
			ui.findingScrollOffset = 0;
			ui.textScrollOffset = 0;
			render();
		}
		return true;
	}
	const filterOrder: readonly FilterMode[] = ui.viewerLogin
		? ["all", "attention", "active", "ci-fail", "ready", "human", "bots", "mine", "requested"]
		: ["all", "attention", "active", "ci-fail", "ready", "human", "bots"];
	if (str >= "1" && str <= "9") {
		const nextFilter = filterOrder[Number(str) - 1];
		if (nextFilter) {
			ui.filterMode = nextFilter;
			ui.selectedPrIndex = 0;
			ui.prScrollOffset = 0;
			ui.statusMessage = `Filter: ${ui.filterMode} (${filteredRows().length} PR(s))`;
			render();
			scheduleDetailRefresh(0);
			return true;
		}
	}
	if (str === "v" || key.name === "tab") {
		const delta = key.name === "tab" && key.shift ? -1 : 1;
		ui.filterMode =
			filterOrder[(filterOrder.indexOf(ui.filterMode) + delta + filterOrder.length) % filterOrder.length]!;
		ui.selectedPrIndex = 0;
		ui.prScrollOffset = 0;
		ui.statusMessage = `Filter: ${ui.filterMode} (${filteredRows().length} PR(s))`;
		render();
		scheduleDetailRefresh(0);
		return true;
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
		ui.statusFilter = statusOrder[(statusOrder.indexOf(ui.statusFilter) + 1) % statusOrder.length]!;
		ui.selectedPrIndex = 0;
		ui.prScrollOffset = 0;
		ui.statusMessage =
			ui.statusFilter === "all"
				? `Status filter: all (${filteredRows().length} PR(s))`
				: `Status filter: ${ui.statusFilter} (${filteredRows().length} PR(s))`;
		render();
		scheduleDetailRefresh(0);
		return true;
	}
	if (str === "R") {
		const repoList = availableFilterRepos();
		if (repoList.length > 0) {
			const idx = ui.repoFilter ? repoList.indexOf(ui.repoFilter) : -1;
			ui.repoFilter = idx === repoList.length - 1 ? undefined : repoList[idx + 1];
			ui.selectedPrIndex = 0;
			ui.prScrollOffset = 0;
			ui.statusMessage = ui.repoFilter
				? `Repo filter: ${ui.repoFilter} (${filteredRows().length} PR(s))`
				: `Repo filter: all (${filteredRows().length} PR(s))`;
			render();
			scheduleDetailRefresh(0);
		}
		return true;
	}
	if (str === "S") {
		const order: readonly SortMode[] = ["default", "updated", "oldest", "newest", "findings", "status"];
		ui.sortMode = order[(order.indexOf(ui.sortMode) + 1) % order.length]!;
		ui.selectedPrIndex = 0;
		ui.prScrollOffset = 0;
		ui.statusMessage = `Sort: ${ui.sortMode}`;
		render();
		scheduleDetailRefresh(0);
		return true;
	}
	if (str === "/") {
		ui.promptState = {
			kind: "search",
			label: "Search PRs (text, -negate, status:, repo:, @author, ci:, label:, is:draft|bot|human|stalled)",
			previousValue: ui.searchQuery,
			value: ui.searchQuery,
		};
		render();
		return true;
	}
	if (str === " " || key.name === "space") {
		if (current) {
			if (ui.selectedPrKeys.has(current.ref.key)) {
				ui.selectedPrKeys.delete(current.ref.key);
			} else {
				ui.selectedPrKeys.add(current.ref.key);
			}
			if (ui.selectedPrIndex < list.length - 1) {
				ui.selectedPrIndex++;
			}
			ui.statusMessage =
				ui.selectedPrKeys.size > 0
					? `${CYAN}Selected ${ui.selectedPrKeys.size} PR(s)${RESET} ${DIM}(r:review · a:approve · s:steer · U:rebase · K:abort · Esc:clear)${RESET}`
					: "Cleared PR selection.";
			render();
			scheduleDetailRefresh();
		}
		return true;
	}
	if (str === "A") {
		if (list.length > 0) {
			const allVisibleSelected = list.every((r) => ui.selectedPrKeys.has(r.ref.key));
			if (allVisibleSelected) {
				for (const r of list) ui.selectedPrKeys.delete(r.ref.key);
			} else {
				for (const r of list) ui.selectedPrKeys.add(r.ref.key);
			}
			ui.statusMessage =
				ui.selectedPrKeys.size > 0
					? `${CYAN}Selected ${ui.selectedPrKeys.size} PR(s)${RESET} ${DIM}(r:review · a:approve · s:steer · U:rebase · K:abort · Esc:clear)${RESET}`
					: "Cleared PR selection.";
			render();
		}
		return true;
	}
	if (key.name === "escape") {
		if (ui.selectedPrKeys.size > 0) {
			ui.selectedPrKeys.clear();
			ui.statusMessage = "Cleared PR selection.";
			render();
			return true;
		}
		if (ui.searchQuery) {
			ui.searchQuery = "";
			ui.selectedPrIndex = 0;
			ui.prScrollOffset = 0;
			ui.statusMessage = "Cleared search filter.";
			render();
			scheduleDetailRefresh(0);
			return true;
		}
		if (ui.filterMode !== "all" || ui.statusFilter !== "all" || ui.repoFilter !== undefined) {
			ui.filterMode = "all";
			ui.statusFilter = "all";
			ui.repoFilter = undefined;
			ui.selectedPrIndex = 0;
			ui.prScrollOffset = 0;
			ui.statusMessage = "Cleared all filters.";
			render();
			scheduleDetailRefresh(0);
			return true;
		}
	}
	if ((key.name === "return" || key.name === "enter" || key.name === "right" || str === "l") && current) {
		const isEnterKey = key.name === "return" || key.name === "enter";
		const shouldStartReview = isEnterKey && getEffectivePrStatus(current) === "reviewing";
		ui.prDetailReturnMode = "table";
		ui.mode = "detail";
		ui.activeDetailPrKey = current.ref.key;
		const curDetail = detailFor(current);
		const curApproval = pendingApprovalFor(current);
		ui.detailTab =
			curApproval && (curDetail?.findings.length ?? 0) === 0
				? "draft"
				: shouldStartReview && (curDetail?.findings.length ?? 0) === 0
					? "transcript"
					: "findings";
		ui.selectedFindingIndex = 0;
		ui.findingScrollOffset = 0;
		ui.selectedCommentIndex = 0;
		ui.textScrollOffset = 0;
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
		if (ui.detailTab === "draft" && curApproval?.kind === "push") {
			void refreshWorktreeChanges(current.ref.key);
		}
		return true;
	}
	if (str === "q") {
		ui.statusMessage = `${DIM}Press Ctrl+C to quit.${RESET}`;
		render();
		return true;
	}
	return false;
}
