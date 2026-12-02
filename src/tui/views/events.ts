import { BOLD, CYAN, DIM, GREEN, RED, RESET, truncateAnsi, YELLOW } from "../ansi.ts";
import type { DetailTab, EventLogEntry, ViewMode } from "../types.ts";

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

export function renderHelpPane(cols: number, height: number): string[] {
	const entries = [
		`${BOLD}PR Shepherd Interactive TUI — Keybindings${RESET}`,
		"",
		`  ${BOLD}↑ / ↓  (or j / k)${RESET}   Move selection in PR table, findings list, or scroll text`,
		`  ${BOLD}Enter / →${RESET}           Inspect selected PR (Enter also starts review on idle REVIEWING PRs)`,
		`  ${BOLD}Esc / ← / b / q${RESET}     Back to previous view (or clear active search filter)`,
		`  ${BOLD}Tab / 1 / 2 / 3 / 4 / 5 / 6${RESET} Switch tabs in PR inspector (Findings / Approval / Live / Changes / CI / Comments)`,
		`  ${BOLD}D${RESET}                   Inspect code changes / git diff made by the agent in the PR worktree`,
		`  ${BOLD}i${RESET}                   Inspect CI checks & failing job logs (press 'w' in CI tab to fix CI)`,
		`  ${BOLD}PgUp/PgDn (u/Space)${RESET} Fast-scroll long diffs, CI logs, approval drafts, events, or transcripts`,
		`  ${BOLD}Enter / w${RESET}           Answer / instruct agent on selected finding (starts working right away)`,
		`  ${BOLD}d${RESET}                   Cycle finding status (open → dismissed → resolved) durably in SQLite`,
		`  ${BOLD}a / e / x${RESET}           Approve parked review/push (or PR on GitHub) / Edit in $EDITOR (Tab 2) / Reject`,
		`  ${BOLD}U / G / c${RESET}           Rebase PR onto main/master (confirm) / Merge PR / Close PR`,
		`  ${BOLD}K / X${RESET}               Abort running agent on PR / Discard uncommitted worktree edits`,
		`  ${BOLD}s / f / r / o${RESET}       Steer agent / Fork question / Trigger review / Open PR in browser`,
		`  ${BOLD}g / L / N / C / T${RESET}   Agents & Cost / Event log / Toggle bell / Toggle comments / Cycle thinking level`,
		`  ${BOLD}1-7 / Tab / v${RESET}       Filter PRs (All / Attn / Active / CI-Fail / Ready / Human / Bots)`,
		`  ${BOLD}t / R / S / /${RESET}       Filter by status / Filter by repo / Cycle sort / Live search (status:, repo:, -negate)`,
		`  ${BOLD}+ / - / p${RESET}           Add watched repo / Remove watched repo / Poll now`,
		`  ${BOLD}m / M${RESET}               Choose model (m: default & all PRs, M: selected PR only)`,
		`  ${BOLD}: / Ctrl+C${RESET}          Switch to command REPL / Quit cleanly (twice within 2s if agents are working)`,
		"",
		`  ${DIM}Press Esc, Enter, or ? to close help.${RESET}`,
	];
	const lines = entries.map((e) => truncateAnsi(e, cols));
	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}

export function renderKeyLegend(mode: ViewMode, tab: DetailTab, hasApproval: boolean): string {
	if (mode === "models") return `${DIM}type:filter  ↑/↓:select  Tab:all/this-PR  Enter:apply  Esc:clear/cancel${RESET}`;
	if (mode === "events") return `${DIM}Esc/L/q:back  ↑/↓/PgUp/PgDn:scroll  Ctrl+C:quit${RESET}`;
	if (mode === "agents") {
		return `${DIM}Esc/g/q:back  ↑/↓:nav  Tab/v:filter  Enter:inspect/start  r:retry  s:steer  a:approve  ${hasApproval ? "x:reject  " : ""}K:abort  M:model  ?:help  Ctrl+C:quit${RESET}`;
	}
	if (mode === "table") {
		return `${DIM}↑/↓:nav  Enter:inspect  1-7/Tab:filter  t:status  R:repo  S:sort  /:search  i:ci  a:approve  ${hasApproval ? "x:reject  " : ""}g:agents  L:log  ?:help  Ctrl+C:quit${RESET}`;
	}
	const extra =
		tab === "findings"
			? "Enter/w:answer  Space/u:scroll  d:status  "
			: tab === "draft" && hasApproval
				? "e:edit($EDITOR)  PgUp/PgDn:scroll  "
				: tab === "ci"
					? "i:refresh-ci  w:fix-ci  PgUp/PgDn:scroll  "
					: tab === "comments"
						? "6:refresh-comments  o:github  PgUp/PgDn:scroll  "
						: "PgUp/PgDn:scroll  ";
	return `${DIM}Esc:back  Tab/1-6:tabs  ${extra}U:rebase  G:merge  K:abort  X:reset  a:approve  ${hasApproval ? "x:reject  " : ""}s:steer  L:log  ?:help${RESET}`;
}
