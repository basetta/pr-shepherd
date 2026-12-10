import { BOLD, CYAN, DIM, GREEN, RED, RESET, truncateAnsi, visibleLength, YELLOW } from "../ansi.ts";
import {
	BG_KEYCAP,
	BG_MODAL,
	BG_SELECTED,
	FG_BORDER,
	FG_BORDER_ACTIVE,
	FG_MUTED,
	FG_TEXT,
	padAnsiRight,
} from "../theme.ts";
import type { FloatingBox } from "../views/modals.ts";
import type { PaletteAction } from "./actions.ts";

export interface PaletteModalOptions {
	readonly query: string;
	readonly items: readonly PaletteAction[];
	readonly selectedIndex: number;
	readonly totalCount: number;
	readonly viewLabel: string;
	readonly cols: number;
	readonly rows: number;
}

const accentColor = (accent: PaletteAction["accent"]): string =>
	accent === "green" ? GREEN : accent === "red" ? RED : accent === "yellow" ? YELLOW : CYAN;

function paintLine(content: string, innerWidth: number): string {
	const padded = padAnsiRight(content, innerWidth).replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`);
	return `${BG_MODAL}${FG_BORDER_ACTIVE}│${RESET}${BG_MODAL} ${padded} ${FG_BORDER_ACTIVE}│${RESET}`;
}

/** Renders the palette as a floating box: title, query line, a scrolling action list, and a key hint. */
export function renderPaletteModal(options: PaletteModalOptions): FloatingBox {
	const { query, items, totalCount, viewLabel } = options;
	const boxWidth = Math.min(84, options.cols >= 64 ? options.cols - 6 : Math.max(40, options.cols - 2));
	const innerWidth = Math.max(32, boxWidth - 4);
	const listRows = Math.max(3, Math.min(14, options.rows - 8));
	const selected = items.length === 0 ? 0 : Math.max(0, Math.min(options.selectedIndex, items.length - 1));
	const start = Math.max(0, Math.min(selected - Math.floor(listRows / 2), Math.max(0, items.length - listRows)));

	const title = ` ${FG_TEXT}${BOLD}Command palette${RESET} ${FG_MUTED}· ${viewLabel}${RESET} `;
	const topFill = Math.max(0, boxWidth - 3 - visibleLength(title));
	const top = `${BG_MODAL}${FG_BORDER_ACTIVE}╭─${RESET}${BG_MODAL}${title.replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`)}${FG_BORDER_ACTIVE}${"─".repeat(topFill)}╮${RESET}`;

	const lines: string[] = [top];
	lines.push(paintLine(`${CYAN}${BOLD}›${RESET} ${FG_TEXT}${query}${RESET}${FG_MUTED}▏${RESET}`, innerWidth));
	lines.push(paintLine(`${FG_BORDER}${"─".repeat(innerWidth)}${RESET}`, innerWidth));

	if (items.length === 0) {
		lines.push(paintLine(`${DIM}No matching action. Esc closes the palette.${RESET}`, innerWidth));
	} else {
		const keySlot = Math.min(10, Math.max(6, Math.floor(innerWidth * 0.16)));
		for (let i = start; i < Math.min(items.length, start + listRows); i++) {
			const item = items[i]!;
			const isSel = i === selected;
			const keycap = `${BG_KEYCAP}${accentColor(item.accent)}${BOLD} ${item.hotkey} ${RESET}`;
			const pad = " ".repeat(Math.max(1, keySlot - visibleLength(keycap) + 1));
			const labelBudget = Math.max(8, innerWidth - keySlot - 3);
			const label = `${FG_TEXT}${isSel ? BOLD : ""}${truncateAnsi(item.label, labelBudget)}${RESET}`;
			const row = `${isSel ? `${CYAN}${BOLD}▸${RESET}` : " "} ${keycap}${pad}${label}`;
			lines.push(
				isSel
					? paintLine(`${BG_SELECTED}${row.replace(/\x1b\[0m/g, `${RESET}${BG_SELECTED}`)}${RESET}`, innerWidth)
					: paintLine(row, innerWidth),
			);
		}
	}
	while (lines.length < 3 + listRows) lines.push(paintLine("", innerWidth));

	const count = query.trim() ? `${items.length}/${totalCount}` : `${totalCount}`;
	const hint = ` ${CYAN}↑/↓${RESET} ${FG_MUTED}select${RESET} ${FG_BORDER}·${RESET} ${GREEN}Enter${RESET} ${FG_MUTED}run${RESET} ${FG_BORDER}·${RESET} ${FG_MUTED}Esc close${RESET} ${FG_BORDER}·${RESET} ${FG_MUTED}${count} actions${RESET} `;
	const bottomHint = visibleLength(hint) > boxWidth - 3 ? truncateAnsi(hint, boxWidth - 3) : hint;
	const bottomFill = Math.max(0, boxWidth - 3 - visibleLength(bottomHint));
	const bottom = `${BG_MODAL}${FG_BORDER_ACTIVE}╰─${RESET}${BG_MODAL}${bottomHint.replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`)}${FG_BORDER_ACTIVE}${"─".repeat(bottomFill)}╯${RESET}`;
	lines.push(bottom);
	return { lines, width: boxWidth, height: lines.length };
}
