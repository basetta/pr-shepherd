import {
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	charDisplayWidth,
	DIM,
	GREEN,
	highlightSearchMatches,
	MAGENTA,
	RED,
	RESET,
	stripAnsi,
	truncateAnsi,
	visibleLength,
	YELLOW,
} from "../ansi.ts";
import { renderMarkdownLines } from "../markdown.ts";
import {
	BG_KEYCAP,
	BG_MODAL,
	BG_PILL_ACTIVE,
	BG_PILL_SUBTLE,
	BG_WARN_TINT,
	FG_ACCENT,
	FG_BORDER,
	FG_BORDER_ACTIVE,
	FG_MUTED,
	FG_TEXT,
	type KeycapItem,
	renderKeycaps,
} from "../theme.ts";
import type { DetailTab, EventLogEntry, RepoDetailTab, ViewMode } from "../types.ts";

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

export type HelpCategory = "all" | "current" | "inspector" | "badges";

export const HELP_CATEGORIES: readonly HelpCategory[] = ["all", "current", "inspector", "badges"];

export interface HelpModalOptions {
	readonly cols: number;
	readonly rows: number;
	readonly activeMode?: ViewMode;
	readonly category?: HelpCategory;
	readonly searchQuery?: string;
	readonly searchFocused?: boolean;
	readonly scrollOffset?: number;
	readonly setScrollOffset?: (next: number) => void;
}

interface HelpEntry {
	readonly key: string;
	readonly desc: string;
	readonly accent?: "cyan" | "yellow" | "green" | "red";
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
			{ key: "Enter", desc: "Inspect PR (starts idle REVIEWING)", accent: "green" },
			{ key: "→ / l", desc: "Inspect PR (read-only)" },
			{ key: "Esc/←/b/q", desc: "Back to previous view" },
			{ key: "PgUp/Dn ^U/^D", desc: "Fast-scroll (Space/u, Home/End)" },
			{ key: "w / n", desc: "Repos Hub / Fuzzy Skill Picker + repo run", accent: "cyan" },
			{ key: "g / L / z", desc: "Agents / Event log / Zoom split pane" },
			{ key: "Ctrl+K", desc: "Command palette: search and run any action", accent: "cyan" },
			{ key: ": / Ctrl+C", desc: "Command REPL / Quit (2x if working)" },
		],
	},
	{
		id: "filters",
		title: "PR TABLE FILTERS & SORT",
		activeIn: ["table"],
		entries: [
			{ key: "1–7  8–9", desc: "All/Attn/Active/CI/Ready/Human/Bots + Mine/Req" },
			{ key: "Tab/S-Tab/v", desc: "Cycle PR filter pills" },
			{ key: "t / R / S", desc: "Cycle status / repository / sort order" },
			{ key: "Space / A", desc: "Toggle PR multi-select / select all visible", accent: "cyan" },
			{ key: "/", desc: "Live search (filters PRs as you type)" },
			{ key: "Esc", desc: "Clear selection -> search -> all filters" },
		],
	},
	{
		id: "search",
		title: "SEARCH SYNTAX  (press /)",
		activeIn: ["table"],
		entries: [
			{ key: "status:/st:", desc: "working|approval|reviewing|approved", accent: "yellow" },
			{ key: "repo: @me", desc: "Match repo, @me (own PRs), or @user", accent: "yellow" },
			{ key: "ci: label:", desc: "CI (pass|fail|pending) or PR label", accent: "yellow" },
			{ key: "is:", desc: "mine|requested|draft|bot|human|unread|approved|open", accent: "yellow" },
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
			{ key: "Enter / w", desc: "Answer finding (1), split diff (4), fix CI (5), address (6)", accent: "green" },
			{ key: "R / d", desc: "Re-run CI (5), reply GH (6) / Status or resolve" },
			{ key: "O / ! / D", desc: "Open in editor / Worktree shell / Jump to file diff" },
			{ key: "y / Y", desc: "Copy finding/comment/draft/URL / Full Markdown" },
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
			{ key: "r", desc: "Queue or review PR (incl. peer-appr)" },
			{ key: "s / f", desc: "Steer agent / Fork isolated question" },
			{ key: "o / O", desc: "Open PR in browser / Open in editor" },
			{ key: "U / G / c", desc: "Rebase onto base / Merge PR / Close PR" },
			{ key: "K / X", desc: "Abort active run / Reset local edits", accent: "red" },
		],
	},
	{
		id: "settings",
		title: "SETTINGS & REPOS",
		entries: [
			{ key: "m / M", desc: "Model picker (m: global, M: this PR/run)" },
			{ key: "T / B", desc: "Cycle thinking level / Live budget limits" },
			{ key: "C / N", desc: "Toggle GH comments / Desktop & bell" },
			{ key: "p / + / -", desc: "Poll GitHub now / Add or remove repo" },
			{ key: "w / n  1–6", desc: "Repos Hub / Skill Picker / Repo Inspector tabs", accent: "cyan" },
		],
	},
];

const BADGE_LEGEND_SECTIONS: readonly HelpSection[] = [
	{
		id: "badges",
		title: "STATUS & APPROVAL SIGNS",
		entries: [
			{ key: "[👀 req]", desc: "Your GitHub review is explicitly requested on this PR", accent: "cyan" },
			{
				key: "✓ GH APPR",
				desc: "Approved on GitHub by another reviewer (auto-review skipped; press r to review)",
				accent: "green",
			},
			{ key: "[✓ @me/@user]", desc: "Who approved this PR on GitHub (@me = you, @user = teammate)", accent: "green" },
			{ key: "✓ APPROVED", desc: "Approved on this commit via PR Shepherd", accent: "green" },
			{ key: "◆ APPROVAL", desc: "Agent review or git push parked awaiting your approval (a/e/x)", accent: "yellow" },
			{ key: "⠋ WORKING", desc: "Agent is actively reviewing or investigating this PR", accent: "cyan" },
			{ key: "[💬 new]", desc: "New unread GitHub comments or reviews since you last opened the PR", accent: "cyan" },
			{
				key: "✗ FAIL",
				desc: "Failing GitHub Actions CI check (press i for logs, w to ask agent to fix)",
				accent: "red",
			},
		],
	},
];

function paintModalLine(content: string, innerWidth: number): string {
	const padded = padAnsiRight(content, innerWidth).replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`);
	return `${BG_MODAL}${FG_BORDER_ACTIVE}│${RESET}${BG_MODAL} ${padded} ${FG_BORDER_ACTIVE}│${RESET}`;
}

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
		case "repos":
			return "Repos Hub";
		case "repo-detail":
			return "Repo Inspector";
		case "skills":
			return "Skill Picker";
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

function filterHelpSections(sections: readonly HelpSection[], query: string): HelpSection[] {
	const q = query.trim().toLowerCase();
	if (!q) return [...sections];
	const terms = q.split(/\s+/).filter(Boolean);
	const filtered: HelpSection[] = [];
	for (const section of sections) {
		const secTitleLow = section.title.toLowerCase();
		const matchingEntries = section.entries.filter((entry) => {
			const hay = `${secTitleLow} ${entry.key.toLowerCase()} ${entry.desc.toLowerCase()}`;
			return terms.every((t) => hay.includes(t));
		});
		if (matchingEntries.length > 0) {
			filtered.push({ ...section, entries: matchingEntries });
		}
	}
	return filtered;
}

function renderHelpSectionLines(
	sections: readonly HelpSection[],
	colWidth: number,
	activeMode: ViewMode | undefined,
	searchQuery?: string,
): string[] {
	const out: string[] = [];
	const keySlotW = Math.min(15, Math.max(13, Math.floor(colWidth * 0.27)));
	const q = searchQuery?.trim() ?? "";

	for (let sIdx = 0; sIdx < sections.length; sIdx++) {
		const section = sections[sIdx]!;
		if (sIdx > 0) out.push("");
		const isActive = Boolean(activeMode && section.activeIn?.includes(activeMode));
		const activeBadge = isActive ? ` ${BG_PILL_SUBTLE}${CYAN} current ${RESET}` : "";
		const titleColor = isActive ? FG_ACCENT : YELLOW;
		const headerText = `${titleColor}${BOLD}${section.title}${RESET}${activeBadge}`;
		const ruleWidth = Math.max(0, colWidth - visibleLength(headerText) - 1);
		const rule = ruleWidth >= 2 ? ` ${FG_BORDER}${"─".repeat(ruleWidth)}${RESET}` : "";
		out.push(padAnsiRight(`${headerText}${rule}`, colWidth));

		for (const entry of section.entries) {
			const keyColor =
				entry.accent === "yellow"
					? YELLOW
					: entry.accent === "green"
						? BRIGHT_GREEN
						: entry.accent === "red"
							? RED
							: CYAN;
			const maxKeyText = Math.max(6, keySlotW - 2);
			const keyText = entry.key.length > maxKeyText ? `${entry.key.slice(0, maxKeyText - 1)}…` : entry.key;
			const keyRendered = q ? highlightSearchMatches(keyText, q) : keyText;
			const keyPill = `${BG_KEYCAP}${keyColor}${BOLD} ${keyRendered.replace(/\x1b\[0m/g, `${RESET}${BG_KEYCAP}${keyColor}${BOLD}`)} ${RESET}`;
			const keyPad = " ".repeat(Math.max(1, keySlotW - visibleLength(keyPill) + 1));
			const descBudget = Math.max(8, colWidth - keySlotW - 2);
			const descClipped = truncateAnsi(entry.desc, descBudget);
			const descStyled = q
				? highlightSearchMatches(`${FG_TEXT}${descClipped}${RESET}`, q)
				: `${FG_TEXT}${descClipped}${RESET}`;
			out.push(padAnsiRight(`${keyPill}${keyPad}${descStyled}`, colWidth));
		}
	}
	return out;
}

export function renderHelpModal(options: HelpModalOptions): FloatingBox {
	const { cols, rows, activeMode, setScrollOffset } = options;
	const category: HelpCategory = options.category ?? "all";
	const searchQuery = options.searchQuery ?? "";
	const searchFocused = Boolean(options.searchFocused);
	const maxBoxWidth = cols >= 64 ? cols - 4 : Math.max(40, cols - 2);
	const boxWidth = Math.min(120, maxBoxWidth);
	const innerWidth = Math.max(36, boxWidth - 4);
	const twoColumn = innerWidth >= 104 && category === "all" && !searchQuery.trim();

	// Category pills + live search strip at the top of the modal
	const catTabs: Array<{ id: HelpCategory; label: string }> = [
		{ id: "all", label: "1:All" },
		{ id: "current", label: `2:${activeMode ? formatModeLabel(activeMode) : "Current"}` },
		{ id: "inspector", label: "3:Inspector & Actions" },
		{ id: "badges", label: "4:Search & Badges" },
	];
	const pillsStr = catTabs
		.map((t) =>
			category === t.id && !searchQuery.trim()
				? `${BG_PILL_ACTIVE}${FG_TEXT}${BOLD} ${t.label} ${RESET}`
				: `${FG_MUTED} ${t.label} ${RESET}`,
		)
		.join(" ");

	const searchBoxStr = searchFocused
		? `${BG_WARN_TINT}${YELLOW}${BOLD} /${searchQuery}▌ ${RESET}`
		: searchQuery.trim()
			? `${BG_WARN_TINT}${YELLOW}${BOLD} /${searchQuery} ${RESET}`
			: `${BG_PILL_SUBTLE}${FG_MUTED} /:filter keys ${RESET}`;
	const navBarGap = Math.max(1, innerWidth - visibleLength(pillsStr) - visibleLength(searchBoxStr));
	const navBarLine =
		visibleLength(pillsStr) + visibleLength(searchBoxStr) + 1 <= innerWidth
			? `${pillsStr}${" ".repeat(navBarGap)}${searchBoxStr}`
			: truncateAnsi(`${searchBoxStr}  ${pillsStr}`, innerWidth);
	const navDivider = `${FG_BORDER}${"─".repeat(innerWidth)}${RESET}`;

	let bodyLines: string[];
	if (searchQuery.trim()) {
		const allSections = [...LEFT_HELP_SECTIONS, ...RIGHT_HELP_SECTIONS, ...BADGE_LEGEND_SECTIONS];
		const matched = filterHelpSections(allSections, searchQuery);
		const matchCount = matched.reduce((acc, s) => acc + s.entries.length, 0);
		if (matched.length === 0) {
			bodyLines = [
				"",
				`${FG_MUTED}No keybindings match "${searchQuery}". Press Esc or Backspace to clear filter.${RESET}`,
			];
		} else {
			bodyLines = [
				`${FG_MUTED}Showing ${matchCount} matching keybinding${matchCount === 1 ? "" : "s"} for "${searchQuery}"${RESET}`,
				"",
				...renderHelpSectionLines(matched, innerWidth, activeMode, searchQuery),
			];
		}
	} else if (twoColumn) {
		const gap = 3; // " │ "
		const leftW = Math.floor((innerWidth - gap) / 2);
		const rightW = innerWidth - gap - leftW;
		const leftLines = renderHelpSectionLines(LEFT_HELP_SECTIONS, leftW, activeMode);
		const rightLines = renderHelpSectionLines(RIGHT_HELP_SECTIONS, rightW, activeMode);
		const maxLen = Math.max(leftLines.length, rightLines.length);
		bodyLines = [];
		for (let i = 0; i < maxLen; i++) {
			const l = leftLines[i] ? padAnsiRight(leftLines[i]!, leftW) : " ".repeat(leftW);
			const r = rightLines[i] ? padAnsiRight(rightLines[i]!, rightW) : " ".repeat(rightW);
			bodyLines.push(`${l} ${FG_BORDER}│${RESET} ${r}`);
		}
	} else {
		let chosenSections: readonly HelpSection[];
		if (category === "current") {
			const all = [...LEFT_HELP_SECTIONS, ...RIGHT_HELP_SECTIONS];
			const matching = activeMode ? all.filter((s) => s.activeIn?.includes(activeMode)) : all;
			chosenSections = matching.length > 0 ? matching : all;
		} else if (category === "inspector") {
			chosenSections = RIGHT_HELP_SECTIONS;
		} else if (category === "badges") {
			chosenSections = [
				...BADGE_LEGEND_SECTIONS,
				...LEFT_HELP_SECTIONS.filter((s) => s.id === "search" || s.id === "filters"),
			];
		} else {
			chosenSections = [...LEFT_HELP_SECTIONS, ...RIGHT_HELP_SECTIONS];
		}
		bodyLines = renderHelpSectionLines(chosenSections, innerWidth, activeMode);
	}

	// Reserve 2 border lines + 2 top nav bar lines = 4 chrome rows
	const maxBoxHeight = Math.max(8, Math.min(rows, bodyLines.length + 4));
	const viewport = Math.max(1, maxBoxHeight - 4);
	const maxScroll = Math.max(0, bodyLines.length - viewport);
	const offset = Math.max(0, Math.min(options.scrollOffset ?? 0, maxScroll));
	setScrollOffset?.(offset);
	const visibleSlice = bodyLines.slice(offset, offset + viewport);

	const modeBadge = activeMode ? ` ${FG_MUTED}·${RESET} ${MAGENTA}${BOLD}${formatModeLabel(activeMode)}${RESET}` : "";
	const rawTopTitle = ` ${FG_TEXT}${BOLD}PR Shepherd Help${RESET}${modeBadge} `;
	const topTitle = visibleLength(rawTopTitle) > boxWidth - 3 ? truncateAnsi(rawTopTitle, boxWidth - 3) : rawTopTitle;
	const topFill = Math.max(0, boxWidth - 3 - visibleLength(topTitle));
	const topTitleStyled = topTitle.replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`);
	const topBorder = `${BG_MODAL}${FG_BORDER_ACTIVE}╭─${RESET}${BG_MODAL}${topTitleStyled}${FG_BORDER_ACTIVE}${"─".repeat(topFill)}╮${RESET}`;

	const scrollHint =
		maxScroll > 0
			? `${YELLOW}↑/↓ scroll (${offset + 1}-${Math.min(bodyLines.length, offset + viewport)}/${bodyLines.length})${RESET} ${FG_BORDER}·${RESET} `
			: "";
	const navHints = searchFocused
		? `${CYAN}type to filter${RESET} ${FG_BORDER}·${RESET} ${FG_MUTED}Enter: done  Esc: clear${RESET}`
		: `${CYAN}/${RESET} ${FG_MUTED}filter${RESET} ${FG_BORDER}·${RESET} ${CYAN}Tab/1-4${RESET} ${FG_MUTED}section${RESET} ${FG_BORDER}·${RESET} ${FG_MUTED}Esc/?/q: close${RESET}`;
	const rawBottomHint = ` ${scrollHint}${navHints} `;
	const bottomHint =
		visibleLength(rawBottomHint) > boxWidth - 3 ? truncateAnsi(rawBottomHint, boxWidth - 3) : rawBottomHint;
	const bottomFill = Math.max(0, boxWidth - 3 - visibleLength(bottomHint));
	const bottomHintStyled = bottomHint.replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`);
	const bottomBorder = `${BG_MODAL}${FG_BORDER_ACTIVE}╰─${RESET}${BG_MODAL}${bottomHintStyled}${FG_BORDER_ACTIVE}${"─".repeat(bottomFill)}╯${RESET}`;

	const lines: string[] = [topBorder, paintModalLine(navBarLine, innerWidth), paintModalLine(navDivider, innerWidth)];
	for (const line of visibleSlice) {
		lines.push(paintModalLine(line, innerWidth));
	}
	while (lines.length < maxBoxHeight - 1) {
		lines.push(paintModalLine("", innerWidth));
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
		contentLines.push(`${FG_MUTED}${truncateAnsi(subtitle, innerWidth)}${RESET}`);
		contentLines.push(`${FG_BORDER}${"─".repeat(Math.min(innerWidth, 64))}${RESET}`);
	}
	contentLines.push(...renderMarkdownLines(markdown, innerWidth));

	const maxBoxHeight = Math.max(8, Math.min(rows, contentLines.length + 4));
	const viewport = Math.max(1, maxBoxHeight - 4);
	const maxScroll = Math.max(0, contentLines.length - viewport);
	const offset = Math.max(0, Math.min(options.scrollOffset ?? 0, maxScroll));
	setScrollOffset?.(offset);
	const visibleSlice = contentLines.slice(offset, offset + viewport);

	const rawTopTitle = ` ${FG_TEXT}${BOLD}${title}${RESET} `;
	const topTitle = visibleLength(rawTopTitle) > boxWidth - 3 ? truncateAnsi(rawTopTitle, boxWidth - 3) : rawTopTitle;
	const topFill = Math.max(0, boxWidth - 3 - visibleLength(topTitle));
	const topTitleStyled = topTitle.replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`);
	const topBorder = `${BG_MODAL}${FG_BORDER_ACTIVE}╭─${RESET}${BG_MODAL}${topTitleStyled}${FG_BORDER_ACTIVE}${"─".repeat(topFill)}╮${RESET}`;

	const scrollHint =
		maxScroll > 0
			? `${YELLOW}↑/↓ scroll (${offset + 1}-${Math.min(contentLines.length, offset + viewport)}/${contentLines.length})${RESET} ${FG_BORDER}·${RESET} `
			: "";
	const rawBottomHint = ` ${scrollHint}${CYAN}y: copy${RESET} ${FG_BORDER}·${RESET} ${FG_MUTED}Esc / Enter / q: close${RESET} `;
	const bottomHint =
		visibleLength(rawBottomHint) > boxWidth - 3 ? truncateAnsi(rawBottomHint, boxWidth - 3) : rawBottomHint;
	const bottomFill = Math.max(0, boxWidth - 3 - visibleLength(bottomHint));
	const bottomHintStyled = bottomHint.replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`);
	const bottomBorder = `${BG_MODAL}${FG_BORDER_ACTIVE}╰─${RESET}${BG_MODAL}${bottomHintStyled}${FG_BORDER_ACTIVE}${"─".repeat(bottomFill)}╯${RESET}`;

	const lines: string[] = [topBorder, paintModalLine("", innerWidth)];
	for (const line of visibleSlice) {
		lines.push(paintModalLine(line, innerWidth));
	}
	while (lines.length < maxBoxHeight - 1) {
		lines.push(paintModalLine("", innerWidth));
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

export function renderKeyLegend(
	mode: ViewMode,
	tab: DetailTab,
	hasApproval: boolean,
	cols = 120,
	selectedCount = 0,
	repoTab: RepoDetailTab = "prs",
): string {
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
	} else if (mode === "skills") {
		items = [
			{ key: "type", label: "filter" },
			{ key: "↑/↓", label: "move" },
			{ key: "Space", label: "toggle", accent: CYAN },
			{ key: "c", label: "clear" },
			{ key: "Enter", label: "confirm & prompt", accent: GREEN },
			{ key: "Esc", label: "cancel" },
		];
	} else if (mode === "repos") {
		items = [
			{ key: "Enter", label: "inspect", accent: GREEN },
			{ key: "n", label: "run agent", accent: CYAN },
			{ key: "+/-", label: "add/rm repo" },
			{ key: "p", label: "poll" },
			{ key: "g", label: "agents" },
			{ key: "z", label: "zoom" },
			{ key: "Esc/w", label: "PRs" },
			{ key: "?", label: "help" },
		];
	} else if (mode === "repo-detail") {
		const tabSpecific: KeycapItem[] =
			repoTab === "prs"
				? [
						{ key: "Enter", label: "open PR", accent: GREEN },
						{ key: "n", label: "new run", accent: CYAN },
					]
				: repoTab === "runs"
					? [
							{ key: "n", label: "new run", accent: GREEN },
							{ key: "Enter/w", label: "reply", accent: CYAN },
							{ key: "d", label: "status" },
							{ key: "D", label: "diff" },
							{ key: "O", label: "editor" },
							{ key: "y/Y", label: "copy" },
							{ key: "[/]", label: "run" },
							{ key: "X", label: "delete", accent: RED },
						]
					: repoTab === "approval"
						? [
								{ key: "a", label: "approve PR", accent: GREEN },
								{ key: "e", label: "edit($EDITOR)" },
								{ key: "x", label: "reject", accent: RED },
								{ key: "/", label: "find" },
							]
						: repoTab === "live"
							? [
									{ key: "s", label: "steer", accent: CYAN },
									{ key: "K", label: "abort", accent: RED },
									{ key: "M", label: "model" },
									{ key: "{/}", label: "msg" },
									{ key: "/", label: "find" },
									{ key: "[/]", label: "run" },
								]
							: repoTab === "changes"
								? [
										{ key: "w", label: "split diff", accent: CYAN },
										{ key: "!", label: "shell" },
										{ key: "{/}", label: "file" },
										{ key: "/", label: "find" },
										{ key: "[/]", label: "run" },
									]
								: [
										{ key: "Enter", label: "run skill", accent: GREEN },
										{ key: "n", label: "multi-select", accent: CYAN },
										{ key: "r", label: "reload" },
									];
		items = [{ key: "Esc", label: "back" }, { key: "1-6", label: "tabs" }, ...tabSpecific, { key: "?", label: "help" }];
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
			{ key: "B", label: "budget" },
			{ key: "?", label: "help" },
		];
	} else if (mode === "table") {
		items =
			selectedCount > 0
				? [
						{ key: "Space/A", label: `select (${selectedCount})`, accent: CYAN },
						{ key: "r", label: "batch review", accent: CYAN },
						{ key: "a", label: "batch approve", accent: GREEN },
						{ key: "s", label: "batch steer" },
						{ key: "U", label: "batch rebase" },
						{ key: "K", label: "batch abort", accent: RED },
						{ key: "y/o", label: "copy/open" },
						{ key: "Esc", label: "clear sel" },
					]
				: [
						{ key: "Enter", label: "inspect", accent: GREEN },
						{ key: "Space/A", label: "select" },
						{ key: "/", label: "search" },
						{ key: "1-7", label: "filter" },
						{ key: "t/R/S", label: "status/repo/sort" },
						{ key: "a", label: "approve", accent: GREEN },
						...(hasApproval ? [{ key: "x", label: "reject", accent: RED }] : []),
						{ key: "i", label: "CI" },
						{ key: "w", label: "repos", accent: CYAN },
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
								{ key: "w", label: "split diff", accent: CYAN },
								{ key: "!", label: "shell" },
								{ key: "{/}", label: "file" },
								{ key: "/", label: "find" },
							]
						: tab === "ci"
							? [
									{ key: "i", label: "refresh" },
									{ key: "R", label: "re-run", accent: YELLOW },
									{ key: "w", label: "fix CI", accent: GREEN },
									{ key: "{/}", label: "check" },
									{ key: "/", label: "find" },
								]
							: tab === "comments"
								? [
										{ key: "w", label: "address", accent: GREEN },
										{ key: "R", label: "reply", accent: CYAN },
										{ key: "d", label: "resolve" },
										{ key: "D", label: "diff" },
										{ key: "6", label: "refresh" },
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
	if (mode !== "models" && mode !== "skills") {
		// First, so it stays visible when the legend is clipped on narrow terminals.
		items.unshift({ key: "^K", label: "palette", accent: CYAN });
	}
	return renderKeycaps(items, cols);
}
