import {
	BOLD,
	charDisplayWidth,
	CYAN,
	DIM,
	GREEN,
	MAGENTA,
	RED,
	RESET,
	stripAnsi,
	truncateAnsi,
	visibleLength,
	YELLOW,
} from "../ansi.ts";
import { renderMarkdownLines } from "../markdown.ts";
import { renderKeycaps, type KeycapItem } from "../theme.ts";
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

export interface FloatingBox {
	readonly lines: readonly string[];
	readonly width: number;
	readonly height: number;
}

export interface HelpModalOptions {
	readonly cols: number;
	readonly rows: number;
	readonly activeMode?: ViewMode;
	readonly scrollOffset?: number;
	readonly setScrollOffset?: (next: number) => void;
}

interface HelpEntry {
	readonly key: string;
	readonly desc: string;
	readonly accent?: "cyan" | "yellow" | "green";
}

interface HelpSection {
	readonly id: string;
	readonly title: string;
	readonly activeIn?: readonly ViewMode[];
	readonly entries: readonly HelpEntry[];
}

const LEFT_HELP_SECTIONS: readonly HelpSection[] = [
	{
		id: "nav",
		title: "NAVIGATION & VIEWS",
		activeIn: ["agents", "events", "models"],
		entries: [
			{ key: "↑/↓  j/k", desc: "Move selection or scroll content" },
			{ key: "Enter", desc: "Inspect PR (starts idle REVIEWING)" },
			{ key: "→ / l", desc: "Inspect PR (read-only)" },
			{ key: "Esc/←/b/q", desc: "Back to previous view" },
			{ key: "PgUp/Dn ^U/^D", desc: "Fast-scroll (Space/u, Home/End)" },
			{ key: "g / L / z", desc: "Agents / Event log / Zoom split pane" },
			{ key: ": / Ctrl+C", desc: "Command REPL / Quit (2x if working)" },
		],
	},
	{
		id: "filters",
		title: "PR TABLE FILTERS & SORT",
		activeIn: ["table"],
		entries: [
			{ key: "1–7", desc: "All/Attn/Active/CI/Ready/Human/Bots" },
			{ key: "Tab/S-Tab/v", desc: "Cycle PR filter pills" },
			{ key: "t", desc: "Cycle status (working/approval/…)" },
			{ key: "R", desc: "Cycle watched repository filter" },
			{ key: "S", desc: "Cycle sort (updated/oldest/findings/…)" },
			{ key: "/", desc: "Live search (filters as you type)" },
			{ key: "Esc", desc: "Clear search first, then all filters" },
		],
	},
	{
		id: "search",
		title: "SEARCH SYNTAX  (press /)",
		activeIn: ["table"],
		entries: [
			{ key: "status:/st:", desc: "working|approval|reviewing|reviewed|…", accent: "yellow" },
			{ key: "repo: @user", desc: "Match repo or PR author (author:)", accent: "yellow" },
			{ key: "ci: label:", desc: "CI (pass|fail|pending) or PR label", accent: "yellow" },
			{ key: "is:", desc: "draft|bot|human|unread|stalled|open", accent: "yellow" },
			{ key: "-term -is:bot", desc: "Negate / exclude matching PRs", accent: "yellow" },
		],
	},
];

const RIGHT_HELP_SECTIONS: readonly HelpSection[] = [
	{
		id: "inspector",
		title: "PR INSPECTOR  (TABS 1–6)",
		activeIn: ["detail"],
		entries: [
			{ key: "Tab/S-Tab 1–6", desc: "Findings/Appr/Live/Changes/CI/Comments" },
			{ key: "[ / ]", desc: "Previous / Next PR (stays in inspector)" },
			{ key: "/  n / N", desc: "Search inside active tab (next / prev)" },
			{ key: "{ / }", desc: "Jump prev / next file, check, or entry" },
			{ key: "Enter / w", desc: "Answer or ask about finding (Tab 1)" },
			{ key: "d / O / D", desc: "Status / Open editor / Jump to diff" },
			{ key: "y / Y", desc: "Copy finding/draft/URL / Full Markdown" },
			{ key: "e / v / i / 6", desc: "Edit draft / Diff mode / CI / Comments" },
		],
	},
	{
		id: "actions",
		title: "PR & AGENT ACTIONS",
		activeIn: ["table", "detail", "agents"],
		entries: [
			{ key: "a / x", desc: "Approve (review/push/PR) / Reject", accent: "green" },
			{ key: "P", desc: "Draft approval-gated GH review/comment", accent: "cyan" },
			{ key: "r", desc: "Queue or retry PR review" },
			{ key: "s / f", desc: "Steer agent / Fork isolated question" },
			{ key: "o / O", desc: "Open PR in browser / Open in editor" },
			{ key: "U / G / c", desc: "Rebase onto base / Merge / Close PR" },
			{ key: "K / X", desc: "Abort active run / Reset local edits" },
		],
	},
	{
		id: "settings",
		title: "SETTINGS & REPOS",
		entries: [
			{ key: "m / M", desc: "Model picker (m: global, M: this PR)" },
			{ key: "T", desc: "Cycle reasoning / thinking level" },
			{ key: "C / N", desc: "Toggle GH comments / Desktop & bell" },
			{ key: "p", desc: "Poll GitHub immediately" },
			{ key: "+ / -", desc: "Add or remove watched repository" },
		],
	},
];

function padAnsiRight(text: string, width: number): string {
	const clipped = truncateAnsi(text, width);
	const rem = Math.max(0, width - visibleLength(clipped));
	return `${clipped}${" ".repeat(rem)}`;
}

function slicePlainColumns(plain: string, startCol: number, endCol: number, padToWidth: boolean): string {
	const targetWidth = Math.max(0, endCol - startCol);
	if (targetWidth === 0) return "";
	let col = 0;
	let out = "";
	let outWidth = 0;
	for (const ch of plain) {
		const w = charDisplayWidth(ch);
		if (col + w <= startCol) {
			col += w;
			continue;
		}
		if (col < startCol) {
			// Wide character straddles startCol — fill trailing half with space
			out += " ";
			outWidth += 1;
			col += w;
			continue;
		}
		if (col >= endCol) break;
		if (col + w > endCol) {
			// Wide character straddles endCol — fill remaining single column cleanly
			out += " ";
			outWidth += 1;
			break;
		}
		out += ch;
		outWidth += w;
		col += w;
	}
	if (padToWidth && outWidth < targetWidth) {
		out += " ".repeat(targetWidth - outWidth);
	}
	return out;
}

function formatModeLabel(mode: ViewMode | undefined): string {
	switch (mode) {
		case "table":
			return "PR Table";
		case "detail":
			return "PR Inspector";
		case "agents":
			return "Agents & Cost";
		case "events":
			return "Event Log";
		case "models":
			return "Model Picker";
		default:
			return "Keybindings";
	}
}

function renderHelpSectionLines(
	sections: readonly HelpSection[],
	colWidth: number,
	activeMode: ViewMode | undefined,
): string[] {
	const out: string[] = [];
	const keyWidth = Math.min(14, Math.max(12, Math.floor(colWidth * 0.28)));
	for (let sIdx = 0; sIdx < sections.length; sIdx++) {
		const section = sections[sIdx]!;
		if (sIdx > 0) out.push("");
		const isActive = Boolean(activeMode && section.activeIn?.includes(activeMode));
		const activeTag = isActive ? ` ${CYAN}●${RESET}` : "";
		const headerText = `${YELLOW}${BOLD}${section.title}${RESET}${activeTag}`;
		const ruleWidth = Math.max(0, colWidth - visibleLength(headerText) - 1);
		const rule = ruleWidth >= 2 ? ` ${DIM}${"─".repeat(ruleWidth)}${RESET}` : "";
		out.push(padAnsiRight(`${headerText}${rule}`, colWidth));

		for (const entry of section.entries) {
			const keyColor = entry.accent === "yellow" ? YELLOW : entry.accent === "green" ? GREEN : CYAN;
			const paddedKey = entry.key.length >= keyWidth ? `${entry.key.slice(0, keyWidth - 1)}…` : entry.key.padEnd(keyWidth);
			const descBudget = Math.max(8, colWidth - keyWidth - 1);
			const line = `${keyColor}${BOLD}${paddedKey}${RESET} ${truncateAnsi(entry.desc, descBudget)}`;
			out.push(padAnsiRight(line, colWidth));
		}
	}
	return out;
}

export function renderHelpModal(options: HelpModalOptions): FloatingBox {
	const { cols, rows, activeMode, setScrollOffset } = options;
	const maxBoxWidth = cols >= 64 ? cols - 4 : Math.max(40, cols - 2);
	const boxWidth = Math.min(120, maxBoxWidth);
	const innerWidth = Math.max(36, boxWidth - 4);
	const twoColumn = innerWidth >= 104;

	let contentLines: string[];
	if (twoColumn) {
		const gap = 3; // " │ "
		const leftW = Math.floor((innerWidth - gap) / 2);
		const rightW = innerWidth - gap - leftW;
		const leftLines = renderHelpSectionLines(LEFT_HELP_SECTIONS, leftW, activeMode);
		const rightLines = renderHelpSectionLines(RIGHT_HELP_SECTIONS, rightW, activeMode);
		const maxLen = Math.max(leftLines.length, rightLines.length);
		contentLines = [];
		for (let i = 0; i < maxLen; i++) {
			const l = leftLines[i] ? padAnsiRight(leftLines[i]!, leftW) : " ".repeat(leftW);
			const r = rightLines[i] ? padAnsiRight(rightLines[i]!, rightW) : " ".repeat(rightW);
			contentLines.push(`${l} ${DIM}│${RESET} ${r}`);
		}
	} else {
		contentLines = renderHelpSectionLines(
			[...LEFT_HELP_SECTIONS, ...RIGHT_HELP_SECTIONS],
			innerWidth,
			activeMode,
		);
	}

	const maxBoxHeight = Math.max(8, Math.min(rows, contentLines.length + 4));
	const viewport = Math.max(1, maxBoxHeight - 4);
	const maxScroll = Math.max(0, contentLines.length - viewport);
	const offset = Math.max(0, Math.min(options.scrollOffset ?? 0, maxScroll));
	setScrollOffset?.(offset);
	const visibleSlice = contentLines.slice(offset, offset + viewport);

	const modeBadge = activeMode ? ` ${DIM}·${RESET} ${MAGENTA}${formatModeLabel(activeMode)}${RESET}` : "";
	const rawTopTitle = ` ${BOLD}PR Shepherd Help${RESET}${modeBadge} `;
	const topTitle = visibleLength(rawTopTitle) > boxWidth - 3 ? truncateAnsi(rawTopTitle, boxWidth - 3) : rawTopTitle;
	const topFill = Math.max(0, boxWidth - 3 - visibleLength(topTitle));
	const topBorder = `${CYAN}╭─${RESET}${topTitle}${CYAN}${"─".repeat(topFill)}╮${RESET}`;

	const scrollHint =
		maxScroll > 0
			? `${YELLOW}↑/↓ scroll (${offset + 1}-${Math.min(contentLines.length, offset + viewport)}/${contentLines.length})${RESET} ${DIM}·${RESET} `
			: "";
	const rawBottomHint = ` ${scrollHint}${DIM}Esc / ? / Enter / q: close${RESET} `;
	const bottomHint =
		visibleLength(rawBottomHint) > boxWidth - 3 ? truncateAnsi(rawBottomHint, boxWidth - 3) : rawBottomHint;
	const bottomFill = Math.max(0, boxWidth - 3 - visibleLength(bottomHint));
	const bottomBorder = `${CYAN}╰─${RESET}${bottomHint}${CYAN}${"─".repeat(bottomFill)}╯${RESET}`;

	const blankRow = `${CYAN}│${RESET} ${" ".repeat(innerWidth)} ${CYAN}│${RESET}`;
	const lines: string[] = [topBorder, blankRow];
	for (const line of visibleSlice) {
		lines.push(`${CYAN}│${RESET} ${padAnsiRight(line, innerWidth)} ${CYAN}│${RESET}`);
	}
	while (lines.length < maxBoxHeight - 1) {
		lines.push(blankRow);
	}
	lines.push(bottomBorder);

	return {
		lines,
		width: boxWidth,
		height: lines.length,
	};
}

export interface TextModalOptions {
	readonly title: string;
	readonly subtitle?: string;
	readonly markdown: string;
	readonly cols: number;
	readonly rows: number;
	readonly scrollOffset?: number;
	readonly setScrollOffset?: (next: number) => void;
}

export function renderTextModal(options: TextModalOptions): FloatingBox {
	const { title, subtitle, markdown, cols, rows, setScrollOffset } = options;
	const maxBoxWidth = cols >= 64 ? cols - 6 : Math.max(40, cols - 2);
	const boxWidth = Math.min(110, maxBoxWidth);
	const innerWidth = Math.max(32, boxWidth - 4);

	const contentLines: string[] = [];
	if (subtitle) {
		contentLines.push(`${DIM}${truncateAnsi(subtitle, innerWidth)}${RESET}`);
		contentLines.push(`${DIM}${"─".repeat(Math.min(innerWidth, 64))}${RESET}`);
	}
	contentLines.push(...renderMarkdownLines(markdown, innerWidth));

	const maxBoxHeight = Math.max(8, Math.min(rows, contentLines.length + 4));
	const viewport = Math.max(1, maxBoxHeight - 4);
	const maxScroll = Math.max(0, contentLines.length - viewport);
	const offset = Math.max(0, Math.min(options.scrollOffset ?? 0, maxScroll));
	setScrollOffset?.(offset);
	const visibleSlice = contentLines.slice(offset, offset + viewport);

	const rawTopTitle = ` ${BOLD}${title}${RESET} `;
	const topTitle = visibleLength(rawTopTitle) > boxWidth - 3 ? truncateAnsi(rawTopTitle, boxWidth - 3) : rawTopTitle;
	const topFill = Math.max(0, boxWidth - 3 - visibleLength(topTitle));
	const topBorder = `${CYAN}╭─${RESET}${topTitle}${CYAN}${"─".repeat(topFill)}╮${RESET}`;

	const scrollHint =
		maxScroll > 0
			? `${YELLOW}↑/↓ scroll (${offset + 1}-${Math.min(contentLines.length, offset + viewport)}/${contentLines.length})${RESET} ${DIM}·${RESET} `
			: "";
	const rawBottomHint = ` ${scrollHint}${CYAN}y: copy${RESET} ${DIM}· Esc / Enter / q: close${RESET} `;
	const bottomHint =
		visibleLength(rawBottomHint) > boxWidth - 3 ? truncateAnsi(rawBottomHint, boxWidth - 3) : rawBottomHint;
	const bottomFill = Math.max(0, boxWidth - 3 - visibleLength(bottomHint));
	const bottomBorder = `${CYAN}╰─${RESET}${bottomHint}${CYAN}${"─".repeat(bottomFill)}╯${RESET}`;

	const blankRow = `${CYAN}│${RESET} ${" ".repeat(innerWidth)} ${CYAN}│${RESET}`;
	const lines: string[] = [topBorder, blankRow];
	for (const line of visibleSlice) {
		lines.push(`${CYAN}│${RESET} ${padAnsiRight(line, innerWidth)} ${CYAN}│${RESET}`);
	}
	while (lines.length < maxBoxHeight - 1) {
		lines.push(blankRow);
	}
	lines.push(bottomBorder);

	return {
		lines,
		width: boxWidth,
		height: lines.length,
	};
}

export function compositeFloatingBox(
	backgroundLines: readonly string[],
	box: FloatingBox,
	cols: number,
	options?: { readonly minTop?: number; readonly dimStartRow?: number },
): string[] {
	const totalRows = backgroundLines.length;
	const minTop = Math.max(0, Math.min(options?.minTop ?? 1, Math.max(0, totalRows - box.height)));
	const dimStartRow = options?.dimStartRow ?? 1;
	const top = Math.max(minTop, Math.floor((totalRows - box.height) / 2));
	const left = Math.max(0, Math.floor((cols - box.width) / 2));

	return backgroundLines.map((rawLine, rowIdx) => {
		const boxIdx = rowIdx - top;
		if (boxIdx >= 0 && boxIdx < box.lines.length) {
			const plainBg = stripAnsi(rawLine);
			const leftBg = slicePlainColumns(plainBg, 0, left, true);
			const rightBg = slicePlainColumns(plainBg, left + box.width, cols, false);
			const leftPart = left > 0 ? `${DIM}${leftBg}${RESET}` : "";
			const rightPart = rightBg.length > 0 ? `${DIM}${rightBg}${RESET}` : "";
			return `${leftPart}${box.lines[boxIdx]!}${rightPart}`;
		}
		if (rowIdx < dimStartRow) {
			return rawLine;
		}
		const plainBg = stripAnsi(rawLine);
		return plainBg.length > 0 ? `${DIM}${slicePlainColumns(plainBg, 0, cols, false)}${RESET}` : "";
	});
}

export function renderHelpPane(
	cols: number,
	height: number,
	options?: {
		readonly activeMode?: ViewMode;
		readonly scrollOffset?: number;
		readonly setScrollOffset?: (next: number) => void;
	},
): string[] {
	const box = renderHelpModal({
		cols,
		rows: height,
		activeMode: options?.activeMode,
		scrollOffset: options?.scrollOffset,
		setScrollOffset: options?.setScrollOffset,
	});
	const bg = Array.from({ length: height }, () => "");
	return compositeFloatingBox(bg, box, cols, { minTop: 0, dimStartRow: 0 });
}

export function renderKeyLegend(mode: ViewMode, tab: DetailTab, hasApproval: boolean, cols = 120): string {
	let items: KeycapItem[];
	if (mode === "models") {
		items = [
			{ key: "type", label: "filter" },
			{ key: "↑/↓", label: "select" },
			{ key: "Tab", label: "all/PR" },
			{ key: "Enter", label: "apply", accent: GREEN },
			{ key: "Ctrl+U", label: "clear" },
			{ key: "Esc", label: "cancel" },
		];
	} else if (mode === "events") {
		items = [
			{ key: "Esc/L", label: "back" },
			{ key: "↑/↓", label: "scroll" },
			{ key: "PgUp/Dn", label: "page" },
			{ key: "Home/End", label: "jump" },
			{ key: "Ctrl+C", label: "quit" },
		];
	} else if (mode === "agents") {
		items = [
			{ key: "Esc/g", label: "back" },
			{ key: "Tab/v", label: "filter" },
			{ key: "Enter", label: "inspect", accent: GREEN },
			{ key: "r", label: "retry" },
			{ key: "s", label: "steer" },
			{ key: "a", label: "approve", accent: GREEN },
			...(hasApproval ? [{ key: "x", label: "reject", accent: RED }] : []),
			{ key: "K", label: "abort", accent: YELLOW },
			{ key: "M", label: "model" },
			{ key: "?", label: "help" },
		];
	} else if (mode === "table") {
		items = [
			{ key: "Enter", label: "inspect", accent: GREEN },
			{ key: "/", label: "search" },
			{ key: "1-7", label: "filter" },
			{ key: "t/R/S", label: "status/repo/sort" },
			{ key: "a", label: "approve", accent: GREEN },
			...(hasApproval ? [{ key: "x", label: "reject", accent: RED }] : []),
			{ key: "i", label: "CI" },
			{ key: "g", label: "agents" },
			{ key: "z", label: "zoom" },
			{ key: "L", label: "log" },
			{ key: "?", label: "help" },
		];
	} else {
		const tabSpecific: KeycapItem[] =
			tab === "findings"
				? [
						{ key: "Enter/w", label: "reply", accent: GREEN },
						{ key: "D", label: "diff" },
						{ key: "O", label: "editor" },
						{ key: "y", label: "copy" },
						{ key: "P", label: "draft GH" },
						{ key: "d", label: "status" },
					]
				: tab === "draft" && hasApproval
					? [
							{ key: "a", label: "approve", accent: GREEN },
							{ key: "e", label: "edit($EDITOR)" },
							{ key: "x", label: "reject", accent: RED },
							{ key: "y", label: "copy" },
						]
					: tab === "changes"
						? [
								{ key: "v", label: "PR/agent" },
								{ key: "{/}", label: "file" },
								{ key: "/", label: "find" },
							]
						: tab === "ci"
							? [
									{ key: "i", label: "refresh" },
									{ key: "w", label: "fix CI", accent: GREEN },
									{ key: "{/}", label: "check" },
									{ key: "/", label: "find" },
								]
							: tab === "comments"
								? [
										{ key: "6", label: "refresh" },
										{ key: "o", label: "GitHub" },
										{ key: "{/}", label: "entry" },
										{ key: "/", label: "find" },
									]
								: [
										{ key: "{/}", label: "msg" },
										{ key: "/", label: "find" },
									];
		items = [
			{ key: "Esc", label: "back" },
			{ key: "[/]", label: "PR" },
			{ key: "1-6", label: "tabs" },
			...tabSpecific,
			...(tab !== "draft" ? [{ key: "a", label: "approve", accent: GREEN }] : []),
			...(tab !== "draft" && hasApproval ? [{ key: "x", label: "reject", accent: RED }] : []),
			{ key: "s", label: "steer" },
			{ key: "z", label: "zoom" },
			{ key: "?", label: "help" },
		];
	}
	return renderKeycaps(items, cols);
}
