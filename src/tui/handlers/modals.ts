import type readline from "node:readline";
import { copyToClipboard } from "../../notify.ts";
import { GREEN, RED, RESET } from "../ansi.ts";
import { HELP_CATEGORIES } from "../views/events.ts";
import type { TuiContext } from "./context.ts";

export function handleModalKeys(ctx: TuiContext, str: string, key: readline.Key): boolean {
	const { render, ui } = ctx;
	if (ui.textModal) {
		if (key.name === "escape" || str === "q" || key.name === "return" || key.name === "enter") {
			ui.textModal = undefined;
			render();
			return true;
		}
		if (str === "y") {
			const res = copyToClipboard(ui.textModal.rawText);
			ui.statusMessage = res.ok
				? `${GREEN}Copied modal content to clipboard (${ui.textModal.rawText.length} chars).${RESET}`
				: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
			render();
			return true;
		}
		if (key.name === "up" || str === "k") {
			ui.textModal.scrollOffset = Math.max(0, ui.textModal.scrollOffset - 1);
			render();
			return true;
		}
		if (key.name === "down" || str === "j") {
			ui.textModal.scrollOffset += 1;
			render();
			return true;
		}
		if (key.name === "pageup" || str === "u" || (key.ctrl && key.name === "u")) {
			ui.textModal.scrollOffset = Math.max(0, ui.textModal.scrollOffset - 8);
			render();
			return true;
		}
		if (key.name === "pagedown" || str === " " || (key.ctrl && key.name === "d")) {
			ui.textModal.scrollOffset += 8;
			render();
			return true;
		}
		if (key.name === "home" || str === "g") {
			ui.textModal.scrollOffset = 0;
			render();
			return true;
		}
		if (key.name === "end") {
			ui.textModal.scrollOffset = Number.MAX_SAFE_INTEGER;
			render();
			return true;
		}
		return true;
	}

	if (ui.showHelpOverlay) {
		if (ui.helpSearchFocused) {
			if (key.name === "escape") {
				if (ui.helpSearchQuery.length > 0) {
					ui.helpSearchQuery = "";
					ui.helpScrollOffset = 0;
				} else {
					ui.helpSearchFocused = false;
				}
				render();
				return true;
			}
			if (key.name === "return" || key.name === "enter") {
				ui.helpSearchFocused = false;
				render();
				return true;
			}
			if (key.name === "backspace") {
				ui.helpSearchQuery = ui.helpSearchQuery.slice(0, -1);
				ui.helpScrollOffset = 0;
				render();
				return true;
			}
			if (key.ctrl && key.name === "u") {
				ui.helpSearchQuery = "";
				ui.helpScrollOffset = 0;
				render();
				return true;
			}
			if (str && !key.ctrl && !key.meta && str.length === 1 && str >= " ") {
				ui.helpSearchQuery += str;
				ui.helpScrollOffset = 0;
				render();
				return true;
			}
			return true;
		}
		if (str === "/") {
			ui.helpSearchFocused = true;
			ui.helpScrollOffset = 0;
			render();
			return true;
		}
		if (key.name === "escape") {
			if (ui.helpSearchQuery.length > 0) {
				ui.helpSearchQuery = "";
				ui.helpScrollOffset = 0;
			} else {
				ui.showHelpOverlay = false;
			}
			render();
			return true;
		}
		if (str === "?" || str === "q" || key.name === "return" || key.name === "enter") {
			ui.showHelpOverlay = false;
			ui.helpSearchQuery = "";
			ui.helpSearchFocused = false;
			render();
			return true;
		}
		if (key.name === "tab") {
			const idx = HELP_CATEGORIES.indexOf(ui.helpCategory);
			const delta = key.shift ? -1 : 1;
			ui.helpCategory = HELP_CATEGORIES[(idx + delta + HELP_CATEGORIES.length) % HELP_CATEGORIES.length]!;
			ui.helpSearchQuery = "";
			ui.helpScrollOffset = 0;
			render();
			return true;
		}
		if (str === "1" || str === "2" || str === "3" || str === "4") {
			ui.helpCategory = HELP_CATEGORIES[Number(str) - 1] ?? "all";
			ui.helpSearchQuery = "";
			ui.helpScrollOffset = 0;
			render();
			return true;
		}
		if (key.name === "up" || str === "k") {
			ui.helpScrollOffset = Math.max(0, ui.helpScrollOffset - 1);
			render();
			return true;
		}
		if (key.name === "down" || str === "j") {
			ui.helpScrollOffset += 1;
			render();
			return true;
		}
		if (key.name === "pageup" || str === "u" || (key.ctrl && key.name === "u")) {
			ui.helpScrollOffset = Math.max(0, ui.helpScrollOffset - 8);
			render();
			return true;
		}
		if (key.name === "pagedown" || str === " " || (key.ctrl && key.name === "d")) {
			ui.helpScrollOffset += 8;
			render();
			return true;
		}
		if (key.name === "home" || str === "g") {
			ui.helpScrollOffset = 0;
			render();
			return true;
		}
		if (key.name === "end") {
			ui.helpScrollOffset = Number.MAX_SAFE_INTEGER;
			render();
			return true;
		}
		return true;
	}

	if (str === "?") {
		ui.showHelpOverlay = true;
		ui.helpScrollOffset = 0;
		ui.helpCategory = "all";
		ui.helpSearchQuery = "";
		ui.helpSearchFocused = false;
		render();
		return true;
	}
	return false;
}
