import type { ModelRef } from "@earendil-works/pi-durable";
import type { SelectableModel } from "../../config.ts";
import { BOLD, CYAN, DIM, GREEN, INVERSE, MAGENTA, RESET, truncateAnsi, YELLOW } from "../ansi.ts";
import { applySelectedRowBg, BG_PILL_ACTIVE, FG_BORDER, FG_MUTED, FG_TEXT } from "../theme.ts";

export function renderModelPickerPane(
	items: readonly SelectableModel[],
	selectedIndex: number,
	current: ModelRef,
	scope: "all" | "pr",
	targetPrKey: string | undefined,
	query: string,
	totalCount: number,
	cols: number,
	height: number,
): string[] {
	const scopeBadge =
		scope === "pr" && targetPrKey
			? `${BG_PILL_ACTIVE}${MAGENTA}${BOLD} Scope: This PR (${targetPrKey}) ${RESET} ${FG_MUTED}[Tab: All PRs + Default]${RESET}`
			: `${BG_PILL_ACTIVE}${CYAN}${BOLD} Scope: All PRs + Default ${RESET}${targetPrKey ? ` ${FG_MUTED}[Tab: This PR (${targetPrKey})]${RESET}` : ""}`;
	const searchLine = ` ${YELLOW}${BOLD}Filter:${RESET} ${FG_TEXT}${query}${RESET}${INVERSE} ${RESET}  ${FG_MUTED}(${items.length}/${totalCount} models — type to filter, ↑/↓ to move, Enter to apply)${RESET}`;
	const lines: string[] = [
		truncateAnsi(` ${FG_TEXT}${BOLD}Select Model${RESET}   ${scopeBadge}`, cols),
		truncateAnsi(searchLine, cols),
		`${FG_BORDER}${"─".repeat(cols)}${RESET}`,
	];
	const viewport = Math.max(1, height - 3);
	if (items.length === 0) {
		lines.push(`  ${DIM}No models match "${query}". Press Backspace or Esc to clear filter.${RESET}`);
	} else {
		const start = Math.max(
			0,
			Math.min(selectedIndex - Math.floor(viewport / 2), Math.max(0, items.length - viewport)),
		);
		for (let i = start; i < Math.min(items.length, start + viewport); i++) {
			const item = items[i]!;
			const isCur = item.provider === current.provider && item.modelId === current.modelId;
			const isSel = i === selectedIndex;
			const curMark = isCur ? `${GREEN}${BOLD}●${RESET} ` : "  ";
			const reasoningTag = item.reasoning ? ` ${MAGENTA}· reasoning${RESET}` : "";
			const body = `${curMark}${FG_TEXT}${isSel ? BOLD : ""}${item.provider}/${item.modelId}${RESET}  ${FG_MUTED}[${item.tag}${reasoningTag}${FG_MUTED}]${RESET}`;
			lines.push(isSel ? applySelectedRowBg(body, cols) : truncateAnsi(`  ${body}`, cols));
		}
	}
	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}
