import type readline from "node:readline";
import { RESET, YELLOW } from "../ansi.ts";
import type { TuiContext } from "./context.ts";

export function handleReposKey(ctx: TuiContext, str: string, key: readline.Key): boolean {
	const { loadSkillsForRepo, openRepoDetail, openSkillPicker, render, selectedWatchedRepo, ui } = ctx;
	if (key.name === "escape" || key.name === "left" || str === "h" || str === "b" || str === "q") {
		ui.mode = "table";
		render();
		return true;
	}
	if (key.name === "up" || str === "k") {
		if (ui.watchedRepos.length > 0) {
			ui.reposSelectedIndex = Math.max(0, ui.reposSelectedIndex - 1);
			const focused = selectedWatchedRepo();
			if (focused && !ui.repoSkillsCache.has(focused.ownerRepo)) {
				void loadSkillsForRepo(focused.ownerRepo);
			}
			render();
		}
		return true;
	}
	if (key.name === "down" || str === "j") {
		if (ui.watchedRepos.length > 0) {
			ui.reposSelectedIndex = Math.min(ui.watchedRepos.length - 1, ui.reposSelectedIndex + 1);
			const focused = selectedWatchedRepo();
			if (focused && !ui.repoSkillsCache.has(focused.ownerRepo)) {
				void loadSkillsForRepo(focused.ownerRepo);
			}
			render();
		}
		return true;
	}
	if (key.name === "home") {
		ui.reposSelectedIndex = 0;
		render();
		return true;
	}
	if (key.name === "end") {
		ui.reposSelectedIndex = Math.max(0, ui.watchedRepos.length - 1);
		render();
		return true;
	}
	if (str === "n") {
		const focused = selectedWatchedRepo();
		if (focused) {
			openSkillPicker(focused.ownerRepo, "repos");
		} else {
			ui.statusMessage = `${YELLOW}No watched repository selected. Press '+' to add one.${RESET}`;
			render();
		}
		return true;
	}
	if (key.name === "return" || key.name === "enter" || key.name === "right" || str === "l") {
		const focused = selectedWatchedRepo();
		if (focused) {
			openRepoDetail(focused.ownerRepo, { tab: "prs", returnMode: "repos" });
		}
		return true;
	}
	return true;
}
