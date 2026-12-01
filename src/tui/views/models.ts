import type { ModelRef } from "@earendil-works/pi-durable";
import type { SelectableModel } from "../../config.ts";
import { BOLD, CYAN, DIM, INVERSE, MAGENTA, RESET, truncateAnsi, truncatePlain, YELLOW } from "../ansi.ts";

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
			? `${MAGENTA}${BOLD}Scope: This PR only (${targetPrKey})${RESET} ${DIM}[Tab: All PRs + Default]${RESET}`
			: `${CYAN}${BOLD}Scope: All PRs + Default${RESET}${targetPrKey ? ` ${DIM}[Tab: This PR only (${targetPrKey})]${RESET}` : ""}`;
	const searchLine = ` ${YELLOW}Filter:${RESET} ${query}${INVERSE} ${RESET}  ${DIM}(${items.length}/${totalCount} models — type to filter, ↑/↓ to move, Enter to apply)${RESET}`;
	const lines: string[] = [
		truncateAnsi(` ${BOLD}Select Model${RESET}   ${scopeBadge}`, cols),
		truncateAnsi(searchLine, cols),
		`${DIM}${"─".repeat(cols)}${RESET}`,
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
			const reasoningTag = item.reasoning ? " · reasoning" : "";
			const raw = `${isSel ? "▸ " : "  "}${isCur ? "* " : "  "}${item.provider}/${item.modelId}  [${item.tag}${reasoningTag}]`;
			lines.push(isSel ? `${INVERSE}${BOLD}${truncatePlain(raw, cols)}${RESET}` : truncatePlain(raw, cols));
		}
	}
	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}
