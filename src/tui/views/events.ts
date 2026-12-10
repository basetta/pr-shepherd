import { BOLD, CYAN, DIM, GREEN, RED, RESET, truncateAnsi, YELLOW } from "../ansi.ts";
import type { EventLogEntry } from "../types.ts";

export { HELP_CATEGORIES, type HelpCategory, type HelpModalOptions, renderHelpModal, renderHelpPane } from "./help.ts";
export { renderKeyLegend } from "./legend.ts";
export { compositeFloatingBox, type FloatingBox, renderTextModal, type TextModalOptions } from "./modals.ts";

export function renderEventsPane(
	events: readonly EventLogEntry[],
	scrollOffset: number,
	cols: number,
	height: number,
	setScrollOffset?: (next: number) => void,
): string[] {
	const lines: string[] = [];
	lines.push(
		truncateAnsi(
			` ${BOLD}Event Log${RESET}  ${DIM}(${events.length} recent events, newest first — Esc/L to close, ↑/↓/PgUp/PgDn to scroll)${RESET}`,
			cols,
		),
	);
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);

	const viewport = Math.max(1, height - 2);
	if (events.length === 0) {
		setScrollOffset?.(0);
		lines.push(`  ${DIM}No events recorded yet.${RESET}`);
	} else {
		const newestFirst = [...events].reverse();
		const maxOffset = Math.max(0, newestFirst.length - viewport);
		const offset = Math.min(scrollOffset, maxOffset);
		setScrollOffset?.(offset);
		for (const ev of newestFirst.slice(offset, offset + viewport)) {
			const ts = new Date(ev.at).toLocaleTimeString();
			const color = /error|fail/i.test(ev.message)
				? RED
				: /approv|pushed|merged|passed|rebased/i.test(ev.message)
					? GREEN
					: /warn|reject|closed|abort|dismiss/i.test(ev.message)
						? YELLOW
						: CYAN;
			lines.push(truncateAnsi(`  ${DIM}[${ts}]${RESET} ${color}${ev.message}${RESET}`, cols));
		}
	}
	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}
