import type readline from "node:readline";
import { applyPromptKey } from "../prompt.ts";
import type { TuiContext } from "./context.ts";

export function handlePromptKey(ctx: TuiContext, str: string, key: readline.Key): boolean {
	const { render, submitPrompt, ui } = ctx;
	if (ui.promptState) {
		const isConfirmPrompt =
			ui.promptState.kind === "confirm-abort" ||
			ui.promptState.kind === "confirm-reset" ||
			ui.promptState.kind === "confirm-budget-override" ||
			ui.promptState.kind === "confirm-batch-abort" ||
			ui.promptState.kind === "confirm-batch-rebase" ||
			ui.promptState.kind === "confirm-abort-repo-run" ||
			ui.promptState.kind === "confirm-delete-repo-run" ||
			ui.promptState.kind === "confirm-repo-budget-override";
		if (isConfirmPrompt) {
			if (str === "y" || str === "Y") {
				const active = ui.promptState;
				active.value = "y";
				submitPrompt(active);
				return true;
			}
			if (str === "n" || str === "N" || key.name === "escape" || key.name === "return" || key.name === "enter") {
				ui.promptState = undefined;
				ui.statusMessage = "Cancelled.";
				render();
				return true;
			}
			return true;
		}
		const outcome = applyPromptKey(ui.promptState, str, key);
		if (outcome === "cancel") {
			if (ui.promptState.kind === "search") {
				ui.searchQuery = ui.promptState.previousValue ?? "";
				ui.selectedPrIndex = 0;
				ui.prScrollOffset = 0;
			} else if (ui.promptState.kind === "detail-search") {
				if (ui.mode === "repo-detail") {
					ui.repoDetailSearchQuery = ui.promptState.previousValue ?? "";
					ui.repoDetailSearchMatchIdx = 0;
				} else {
					ui.detailSearchQuery = ui.promptState.previousValue ?? "";
					ui.detailSearchMatchIdx = 0;
				}
			}
			ui.promptState = undefined;
			ui.statusMessage = "Cancelled.";
			render();
			return true;
		}
		if (outcome === "submit") {
			submitPrompt(ui.promptState);
			return true;
		}
		if (outcome === "updated") {
			if (ui.promptState.kind === "search") {
				ui.searchQuery = ui.promptState.value;
				ui.selectedPrIndex = 0;
				ui.prScrollOffset = 0;
			} else if (ui.promptState.kind === "detail-search") {
				if (ui.mode === "repo-detail") {
					ui.repoDetailSearchQuery = ui.promptState.value;
					ui.repoDetailSearchMatchIdx = 0;
					render();
					if (ui.repoDetailSearchQuery.trim() && ui.lastRepoDetailLinesMeta.matchLines.length > 0) {
						ui.repoDetailScrollOffset = Math.max(0, ui.lastRepoDetailLinesMeta.matchLines[0]! - 2);
					}
				} else {
					ui.detailSearchQuery = ui.promptState.value;
					ui.detailSearchMatchIdx = 0;
					render();
					if (ui.detailSearchQuery.trim() && ui.lastDetailLinesMeta.matchLines.length > 0) {
						ui.textScrollOffset = Math.max(0, ui.lastDetailLinesMeta.matchLines[0]! - 2);
					}
				}
			}
			render();
		}
		return true;
	}
	return false;
}
