import type readline from "node:readline";
import {
	availablePaletteActions,
	PALETTE_VIEWS,
	type PaletteAction,
	type PaletteEnv,
	rankPaletteActions,
} from "../palette.ts";
import type { TuiContext } from "./context.ts";

/** What is selected right now, so the palette lists only actions that can run. */
export function buildPaletteEnv(ctx: TuiContext): PaletteEnv {
	const { ui, selectedRow, selectedAgent, pendingApprovalFor, selectedRepoRun, activeRepoForDetail } = ctx;
	const current =
		ui.mode === "agents"
			? (() => {
					const ag = selectedAgent();
					return ag?.prKey ? ui.rows.find((r) => r.ref.key === ag.prKey) : undefined;
				})()
			: selectedRow();
	const run = ui.mode === "repo-detail" ? selectedRepoRun() : undefined;
	const approval =
		ui.mode === "repo-detail"
			? (ui.repoRunDetail?.pendingApproval ??
				ui.pendingApprovals.find((a) => a.kind === "create_pr" && a.ownerRepo === activeRepoForDetail()?.ownerRepo))
			: ui.mode === "agents" && selectedAgent()?.kind === "repo"
				? ui.pendingApprovals.find((a) => a.conversationId === selectedAgent()?.conversationId)
				: pendingApprovalFor(current);
	return {
		mode: ui.mode,
		detailTab: ui.detailTab,
		repoDetailTab: ui.repoDetailTab,
		hasPr: Boolean(current),
		hasApproval: Boolean(approval),
		hasRun: Boolean(run),
		hasRepo: Boolean(ui.mode === "repo-detail" && activeRepoForDetail()),
		multiSelected: ui.mode === "table" ? ui.selectedPrKeys.size : 0,
	};
}

/** Actions currently shown in the palette (filtered by the typed query). */
export function visiblePaletteActions(ctx: TuiContext): { all: PaletteAction[]; shown: PaletteAction[] } {
	const all = availablePaletteActions(buildPaletteEnv(ctx));
	const shown = rankPaletteActions(all, ctx.ui.palette?.query ?? "").map((r) => r.action);
	return { all, shown };
}

/**
 * Ctrl+K opens the palette in the main views. While it is open it owns every key:
 * type to filter, ↑/↓ to move, Enter to run, Esc or Ctrl+K to close.
 * Running an action sends the action's own key through the normal dispatcher.
 */
export function handlePaletteKey(ctx: TuiContext, str: string, key: readline.Key): boolean {
	const { ui, render } = ctx;
	if (!ui.palette) {
		if (key.ctrl && key.name === "k" && PALETTE_VIEWS.includes(ui.mode)) {
			ui.palette = { query: "", index: 0 };
			render();
			return true;
		}
		return false;
	}

	const palette = ui.palette;
	const close = () => {
		ui.palette = undefined;
		render();
	};
	if (key.name === "escape" || (key.ctrl && key.name === "k")) {
		close();
		return true;
	}

	const { shown } = visiblePaletteActions(ctx);
	if (key.name === "return" || key.name === "enter") {
		const action = shown[Math.max(0, Math.min(palette.index, shown.length - 1))];
		if (!action) return true;
		ui.palette = undefined;
		render();
		ctx.dispatchKey(action.send.str, action.send.key ?? {});
		return true;
	}
	if (key.name === "up" || (key.ctrl && key.name === "p")) {
		palette.index = Math.max(0, palette.index - 1);
	} else if (key.name === "down" || (key.ctrl && key.name === "n")) {
		palette.index = Math.min(Math.max(0, shown.length - 1), palette.index + 1);
	} else if (key.name === "pageup") {
		palette.index = Math.max(0, palette.index - 5);
	} else if (key.name === "pagedown") {
		palette.index = Math.min(Math.max(0, shown.length - 1), palette.index + 5);
	} else if (key.name === "home") {
		palette.index = 0;
	} else if (key.name === "end") {
		palette.index = Math.max(0, shown.length - 1);
	} else if (key.name === "backspace") {
		palette.query = palette.query.slice(0, -1);
		palette.index = 0;
	} else if (key.ctrl && key.name === "u") {
		palette.query = "";
		palette.index = 0;
	} else if (key.ctrl && key.name === "w") {
		palette.query = palette.query.replace(/\s*\S+\s*$/, "");
		palette.index = 0;
	} else if (str && !key.ctrl && !key.meta && str >= " " && str !== "\x7f") {
		palette.query += str;
		palette.index = 0;
	}
	render();
	return true;
}
