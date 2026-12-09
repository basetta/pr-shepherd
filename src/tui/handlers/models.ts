import type readline from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelRef } from "@earendil-works/pi-durable";
import { GREEN, RESET } from "../ansi.ts";
import type { TuiContext } from "./context.ts";

export function handleModelPickerKey(ctx: TuiContext, str: string, key: readline.Key): boolean {
	const { activeModelForPicker, filteredModels, options, render, runAsyncAction, ui } = ctx;
	if (ui.mode === "models") {
		const list = filteredModels();
		if (key.name === "escape") {
			if (ui.modelPickerQuery.length > 0) {
				ui.modelPickerQuery = "";
				ui.modelPickerIndex = 0;
			} else {
				ui.mode = ui.modelPickerReturnMode;
			}
			render();
			return true;
		}
		if (key.name === "tab" && (ui.modelPickerTargetPrKey || ui.modelPickerTargetRunId)) {
			ui.modelPickerScope = ui.modelPickerScope === "all" ? "pr" : "all";
			const cur = activeModelForPicker();
			const idx = list.findIndex((m) => m.provider === cur.provider && m.modelId === cur.modelId);
			if (idx >= 0) ui.modelPickerIndex = idx;
			render();
			return true;
		}
		if (key.name === "up" || (key.ctrl && key.name === "p")) {
			ui.modelPickerIndex = Math.max(0, ui.modelPickerIndex - 1);
			render();
			return true;
		}
		if (key.name === "down" || (key.ctrl && key.name === "n")) {
			ui.modelPickerIndex = Math.min(Math.max(0, list.length - 1), ui.modelPickerIndex + 1);
			render();
			return true;
		}
		if (key.name === "home") {
			ui.modelPickerIndex = 0;
			render();
			return true;
		}
		if (key.name === "end") {
			ui.modelPickerIndex = Math.max(0, list.length - 1);
			render();
			return true;
		}
		if (key.ctrl && key.name === "u") {
			ui.modelPickerQuery = "";
			ui.modelPickerIndex = 0;
			render();
			return true;
		}
		if (key.name === "backspace") {
			ui.modelPickerQuery = ui.modelPickerQuery.slice(0, -1);
			ui.modelPickerIndex = 0;
			render();
			return true;
		}
		if (key.name === "return" || key.name === "enter") {
			const chosen = list[ui.modelPickerIndex];
			const scope = ui.modelPickerScope;
			const targetPr = ui.modelPickerTargetPrKey;
			const targetRun = ui.modelPickerTargetRunId;
			ui.mode = ui.modelPickerReturnMode;
			if (chosen) {
				const ref: ModelRef = { provider: chosen.provider, modelId: chosen.modelId };
				if (scope === "pr" && targetRun) {
					runAsyncAction(`Setting model for repo run ${targetRun} to ${ref.provider}/${ref.modelId}...`, async () => {
						await options.shepherd.setRepoRunModel(targetRun, ref, BACKGROUND_CONTEXT);
						return `${GREEN}Model for repo run ${targetRun} set to ${ref.provider}/${ref.modelId}.${RESET}`;
					});
				} else if (scope === "pr" && targetPr) {
					runAsyncAction(`Setting model for ${targetPr} to ${ref.provider}/${ref.modelId}...`, async () => {
						await options.shepherd.setPrModel(targetPr, ref, BACKGROUND_CONTEXT);
						return `${GREEN}Model for ${targetPr} set to ${ref.provider}/${ref.modelId}.${RESET}`;
					});
				} else {
					runAsyncAction(`Switching default model to ${ref.provider}/${ref.modelId}...`, async () => {
						await options.shepherd.setModel(ref, BACKGROUND_CONTEXT);
						options.onModelChanged(ref);
						return `${GREEN}Default model set to ${ref.provider}/${ref.modelId} (saved & applied to all PRs).${RESET}`;
					});
				}
			} else {
				render();
			}
			return true;
		}
		if (str && !key.ctrl && !key.meta && str >= " ") {
			ui.modelPickerQuery += str;
			ui.modelPickerIndex = 0;
			render();
		}
		return true;
	}
	return false;
}
