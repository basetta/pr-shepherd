import type readline from "node:readline";
import type { TuiContext } from "./context.ts";

export function handleEventsKey(ctx: TuiContext, str: string, key: readline.Key): boolean {
	const { openReposHub, render, ui } = ctx;
	if (ui.mode === "events") {
		if (key.name === "escape" || key.name === "left" || str === "h" || str === "b" || str === "q") {
			ui.mode = ui.eventsReturnMode;
			render();
			return true;
		}
		if (key.name === "up" || str === "k") {
			ui.eventsScrollOffset = Math.max(0, ui.eventsScrollOffset - 1);
			render();
			return true;
		}
		if (key.name === "down" || str === "j") {
			ui.eventsScrollOffset += 1;
			render();
			return true;
		}
		if (key.name === "pageup" || str === "u" || (key.ctrl && key.name === "u")) {
			ui.eventsScrollOffset = Math.max(0, ui.eventsScrollOffset - 12);
			render();
			return true;
		}
		if (key.name === "pagedown" || str === " " || (key.ctrl && key.name === "d")) {
			ui.eventsScrollOffset += 12;
			render();
			return true;
		}
		if (key.name === "home") {
			ui.eventsScrollOffset = 0;
			render();
			return true;
		}
		if (key.name === "end") {
			ui.eventsScrollOffset = Number.MAX_SAFE_INTEGER;
			render();
			return true;
		}
		if (str === "w") {
			openReposHub();
			return true;
		}
		return true;
	}
	return false;
}
