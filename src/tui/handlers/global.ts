import type readline from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { formatBudgetInline } from "../../extension.ts";
import { BOLD, CYAN, DIM, GREEN, RESET, YELLOW } from "../ansi.ts";
import { nextThinkingLevel } from "../types.ts";
import type { TuiContext } from "./context.ts";

export function handleGlobalKeys(ctx: TuiContext, str: string, _key: readline.Key): boolean {
	const { finish, render, ui } = ctx;
	if (str === ":") {
		finish("repl");
		return true;
	}
	if (str === "L") {
		if (ui.mode === "events") {
			ui.mode = ui.eventsReturnMode;
		} else {
			ui.eventsReturnMode =
				ui.mode === "detail"
					? "detail"
					: ui.mode === "agents"
						? "agents"
						: ui.mode === "repos"
							? "repos"
							: ui.mode === "repo-detail"
								? "repo-detail"
								: "table";
			ui.eventsScrollOffset = 0;
			ui.mode = "events";
		}
		render();
		return true;
	}
	return false;
}

export function handleGlobalActionKeys(ctx: TuiContext, str: string, _key: readline.Key): boolean {
	const { openAgentsView, openModelPicker, openReposHub, options, render, runAsyncAction, ui } = ctx;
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
		return true;
	}
	if (str === "B") {
		const currentSpec = formatBudgetInline(options.shepherd.getBudget());
		ui.promptState = {
			kind: "set-budget",
			label: "Budget caps USD (session=<$> daily=<$> pr=<$> or 'clear')",
			value: currentSpec,
			cursor: currentSpec.length,
		};
		render();
		return true;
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
		return true;
	}
	if (
		str === "N" &&
		!(ui.mode === "detail" && ui.detailSearchQuery.trim()) &&
		!(ui.mode === "repo-detail" && ui.repoDetailSearchQuery.trim())
	) {
		ui.notifyEnabled = !ui.notifyEnabled;
		ui.statusMessage = ui.notifyEnabled
			? `${GREEN}Desktop & bell notifications enabled (approvals, critical findings & CI changes).${RESET}`
			: `${DIM}Desktop & bell notifications disabled.${RESET}`;
		render();
		return true;
	}
	if (str === "p") {
		runAsyncAction("Waking poller task...", async () => {
			const res = await options.shepherd.triggerPoll("tui-manual", BACKGROUND_CONTEXT);
			return `${CYAN}Poll triggered (${res}).${RESET}`;
		});
		return true;
	}
	if (str === "+") {
		ui.promptState = { kind: "add-repo", label: "Add local git repo path", value: "" };
		render();
		return true;
	}
	if (str === "-") {
		ui.promptState = { kind: "remove-repo", label: "Remove watched repo (owner/repo or path)", value: "" };
		render();
		return true;
	}
	if (str === "m") {
		openModelPicker("all");
		return true;
	}
	if (str === "M") {
		openModelPicker("pr");
		return true;
	}
	if (str === "g") {
		if (ui.mode === "agents") {
			ui.mode = ui.agentsReturnMode;
			render();
		} else {
			openAgentsView();
		}
		return true;
	}
	if (str === "z" && (ui.mode === "table" || ui.mode === "detail" || ui.mode === "repos")) {
		ui.zoomPane = !ui.zoomPane;
		ui.statusMessage = ui.zoomPane
			? `${CYAN}Full-width zoom enabled${RESET} ${DIM}(press 'z' to restore split-pane layout)${RESET}`
			: `${CYAN}Split-pane layout enabled${RESET} ${DIM}(press 'z' to zoom)${RESET}`;
		render();
		return true;
	}
	if (str === "w" && (ui.mode === "table" || ui.mode === "repos" || ui.mode === "agents")) {
		if (ui.mode === "repos") {
			ui.mode = "table";
			render();
		} else {
			openReposHub();
		}
		return true;
	}
	return false;
}
