import type readline from "node:readline";
import { filterSkills } from "../views/skills.ts";
import type { TuiContext } from "./context.ts";

export function handleSkillPickerKey(ctx: TuiContext, str: string, key: readline.Key): boolean {
	const { render, ui } = ctx;
	if (ui.mode === "skills") {
		const list = filterSkills(ui.skillPickerSkills, ui.skillPickerQuery);
		if (key.name === "escape") {
			if (ui.skillPickerQuery.length > 0) {
				ui.skillPickerQuery = "";
				ui.skillPickerIndex = 0;
			} else {
				ui.mode = ui.skillPickerReturnMode;
			}
			render();
			return true;
		}
		if (key.name === "up" || (key.ctrl && key.name === "p")) {
			ui.skillPickerIndex = Math.max(0, ui.skillPickerIndex - 1);
			render();
			return true;
		}
		if (key.name === "down" || (key.ctrl && key.name === "n")) {
			ui.skillPickerIndex = Math.min(Math.max(0, list.length - 1), ui.skillPickerIndex + 1);
			render();
			return true;
		}
		if (key.name === "home") {
			ui.skillPickerIndex = 0;
			render();
			return true;
		}
		if (key.name === "end") {
			ui.skillPickerIndex = Math.max(0, list.length - 1);
			render();
			return true;
		}
		if (key.ctrl && key.name === "u") {
			ui.skillPickerQuery = "";
			ui.skillPickerIndex = 0;
			render();
			return true;
		}
		if (key.name === "backspace") {
			ui.skillPickerQuery = ui.skillPickerQuery.slice(0, -1);
			ui.skillPickerIndex = 0;
			render();
			return true;
		}
		if (str === " " || key.name === "space") {
			const item = list[ui.skillPickerIndex];
			if (item) {
				if (ui.skillPickerSelected.has(item.name)) {
					ui.skillPickerSelected.delete(item.name);
				} else {
					ui.skillPickerSelected.add(item.name);
				}
			}
			render();
			return true;
		}
		if ((str === "c" && ui.skillPickerQuery.length === 0) || (key.ctrl && key.name === "x")) {
			ui.skillPickerSelected.clear();
			ui.statusMessage = "Cleared selected skills.";
			render();
			return true;
		}
		if (key.name === "return" || key.name === "enter") {
			const targetRepo = ui.skillPickerRepo;
			const chosenSkills = [...ui.skillPickerSelected];
			ui.mode = ui.skillPickerReturnMode;
			if (targetRepo) {
				const skillTag = chosenSkills.length > 0 ? ` [${chosenSkills.join(", ")}]` : " (no skills — ad-hoc)";
				ui.promptState = {
					kind: "repo-run-prompt",
					label: `Task for ${targetRepo}${skillTag}`,
					targetOwnerRepo: targetRepo,
					targetSkills: chosenSkills,
					value: "",
				};
			}
			render();
			return true;
		}
		if (str && !key.ctrl && !key.meta && str >= " ") {
			ui.skillPickerQuery += str;
			ui.skillPickerIndex = 0;
			render();
		}
		return true;
	}
	return false;
}
