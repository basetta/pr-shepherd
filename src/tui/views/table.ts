import type { ConversationId } from "@earendil-works/pi-durable";
import type { AgentActivity, PrSummaryRow } from "../../shepherd.ts";
import {
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	colorizeAge,
	DIM,
	formatElapsed,
	GREEN,
	MAGENTA,
	padRight,
	RED,
	RESET,
	truncateAnsi,
	truncatePlain,
	YELLOW,
} from "../ansi.ts";
import {
	applySelectedRowBg,
	BG_BANNER,
	BG_PILL_ACTIVE,
	BG_WARN_TINT,
	FG_ACCENT,
	FG_BORDER,
	FG_MUTED,
	FG_TEXT,
	padAnsiRight,
} from "../theme.ts";
import type { FilterMode, SortMode, StatusFilterMode } from "../types.ts";
import {
	filterPrRows,
	getEffectivePrStatus,
	getRowApprovers,
	isBotPr,
	isRowApprovedOnGitHub,
	isViewerOwnPr,
	isViewerRequestedReviewer,
	sortPrRows,
} from "./table-filter.ts";

export { renderTablePreviewPane } from "./table-preview.ts";
export { filterPrRows, getEffectivePrStatus, isBotPr, sortPrRows };

const BASE_FILTER_TABS: readonly { readonly key: string; readonly mode: FilterMode; readonly label: string }[] = [
	{ key: "1", mode: "all", label: "All" },
	{ key: "2", mode: "attention", label: "Attn" },
	{ key: "3", mode: "active", label: "Active" },
	{ key: "4", mode: "ci-fail", label: "CI-Fail" },
	{ key: "5", mode: "ready", label: "Ready" },
	{ key: "6", mode: "human", label: "Human" },
	{ key: "7", mode: "bots", label: "Bots" },
];

const IDENTITY_FILTER_TABS: readonly { readonly key: string; readonly mode: FilterMode; readonly label: string }[] = [
	{ key: "8", mode: "mine", label: "Mine" },
	{ key: "9", mode: "requested", label: "Req" },
];

function statusFilterColor(status: StatusFilterMode): string {
	switch (status) {
		case "working":
			return CYAN;
		case "approval":
			return YELLOW;
		case "reviewing":
			return MAGENTA;
		case "approved":
			return BRIGHT_GREEN;
		case "reviewed":
			return GREEN;
		default:
			return DIM;
	}
}

export function renderPrFilterBar(options: {
	readonly allRows: readonly PrSummaryRow[];
	readonly filterMode: FilterMode;
	readonly statusFilter: StatusFilterMode;
	readonly repoFilter?: string;
	readonly repoCount: number;
	readonly sortMode: SortMode;
	readonly searchQuery: string;
	readonly cols: number;
	readonly viewerLogin?: string;
}): string {
	const baseOpts = {
		...(options.statusFilter !== "all" ? { statusFilter: options.statusFilter } : {}),
		...(options.repoFilter ? { repoFilter: options.repoFilter } : {}),
		...(options.viewerLogin ? { viewerLogin: options.viewerLogin } : {}),
	};
	const tabs = options.viewerLogin ? [...BASE_FILTER_TABS, ...IDENTITY_FILTER_TABS] : BASE_FILTER_TABS;
	const pills = tabs.map((t) => {
		const count = filterPrRows(options.allRows, t.mode, options.searchQuery, baseOpts).length;
		const text = `${t.key}:${t.label} ${count}`;
		if (options.filterMode === t.mode) {
			return `${BG_PILL_ACTIVE}${FG_TEXT}${BOLD} ${text} ${RESET}`;
		}
		return count > 0
			? `${FG_MUTED}${t.key}:${RESET}${FG_TEXT}${t.label}${RESET} ${FG_MUTED}${count}${RESET}`
			: `${FG_MUTED}${text}${RESET}`;
	});

	const chips: string[] = [];
	if (options.statusFilter !== "all") {
		const c = statusFilterColor(options.statusFilter);
		chips.push(`${BG_PILL_ACTIVE}${c}${BOLD} t:${options.statusFilter} ${RESET}`);
	} else {
		chips.push(`${FG_MUTED}t:status${RESET}`);
	}

	if (options.repoFilter) {
		const shortRepo = options.repoFilter.includes("/") ? options.repoFilter.split("/")[1]! : options.repoFilter;
		chips.push(`${BG_PILL_ACTIVE}${CYAN}${BOLD} R:${shortRepo} ${RESET}`);
	} else if (options.repoCount > 1) {
		chips.push(`${FG_MUTED}R:repo${RESET}`);
	}

	if (options.sortMode !== "default") {
		chips.push(`${BG_PILL_ACTIVE}${CYAN} S:${options.sortMode} ${RESET}`);
	} else {
		chips.push(`${FG_MUTED}S:sort${RESET}`);
	}

	if (options.searchQuery.trim()) {
		chips.push(`${BG_WARN_TINT}${YELLOW}${BOLD} /${options.searchQuery.trim()} ${RESET}`);
	}

	return truncateAnsi(` ${pills.join("  ")}  ${FG_BORDER}│${RESET}  ${chips.join("  ")}`, options.cols);
}

export function renderWorkingAgentsBanner(
	activity: AgentActivity,
	rows: readonly PrSummaryRow[],
	workingSince: ReadonlyMap<ConversationId, number>,
	spin: string,
	now: number,
	cols: number,
): string {
	const rowByConv = new Map<ConversationId, PrSummaryRow>();
	for (const r of rows) rowByConv.set(r.ref.conversationId, r);

	const items =
		activity.workingAgents.length > 0
			? activity.workingAgents.map((a) => {
					const since = a.startedAt ?? workingSince.get(a.conversationId);
					const elapsed = since !== undefined ? ` (${formatElapsed(now - since)})` : "";
					const snippet = activity.workingAgents.length === 1 && a.detail ? `  ${FG_MUTED}↳ ${a.detail}${RESET}` : "";
					return `${FG_TEXT}${BOLD}${a.label}${RESET} ${CYAN}${a.activity}${RESET}${FG_MUTED}${elapsed}${RESET}${snippet}`;
				})
			: [...activity.workingConversationIds].map((convId) => {
					const row = rowByConv.get(convId);
					const since = workingSince.get(convId);
					const elapsed = since !== undefined ? ` (${formatElapsed(now - since)})` : "";
					const label = row ? `#${row.ref.number}` : `conv:${convId}`;
					return `${FG_TEXT}${BOLD}${label}${RESET} ${CYAN}${row?.activity ?? "working"}${RESET}${FG_MUTED}${elapsed}${RESET}`;
				});

	const prefix = ` ${BRIGHT_GREEN}${BOLD}${spin} WORKING (${activity.workingCount}):${RESET} `;
	const body = padAnsiRight(`${prefix}${items.join(`  ${FG_BORDER}·${RESET}  `)}`, cols);
	return `${BG_BANNER}${body.replace(/\x1b\[0m/g, `${RESET}${BG_BANNER}`)}${RESET}`;
}

export function renderPrSidebar(
	list: readonly PrSummaryRow[],
	selectedIndex: number,
	scrollOffset: number,
	spin: string,
	cols: number,
	height: number,
	setScrollOffset: (next: number) => void,
): string[] {
	const lines: string[] = [];
	const viewportRows = Math.max(1, height);
	if (list.length === 0) {
		lines.push(`${FG_MUTED}No PRs in filter.${RESET}`);
		while (lines.length < height) lines.push("");
		return lines;
	}

	let nextOffset = scrollOffset;
	if (selectedIndex < nextOffset) nextOffset = selectedIndex;
	if (selectedIndex >= nextOffset + viewportRows) nextOffset = selectedIndex - viewportRows + 1;
	nextOffset = Math.max(0, Math.min(nextOffset, Math.max(0, list.length - viewportRows)));
	setScrollOffset(nextOffset);

	const slice = list.slice(nextOffset, nextOffset + viewportRows);
	for (let i = 0; i < slice.length; i++) {
		const row = slice[i]!;
		const isSelected = nextOffset + i === selectedIndex;
		const isApproved =
			Boolean(row.state?.postedReviews.some((r) => r.sha === row.ref.headSha && r.event === "APPROVE")) ||
			isRowApprovedOnGitHub(row);
		const stDot = row.busy
			? `${CYAN}${spin}${RESET}`
			: row.awaitingApproval
				? `${YELLOW}${BOLD}◆${RESET}`
				: isApproved
					? `${BRIGHT_GREEN}✓${RESET}`
					: (row.state?.status ?? "queued") === "reviewed"
						? `${GREEN}●${RESET}`
						: `${FG_MUTED}○${RESET}`;
		const ciOverall = row.ref.ciOverall ?? row.state?.ciStatus?.overall;
		const ciDot =
			ciOverall === "fail"
				? `${RED}✗${RESET}`
				: ciOverall === "pending"
					? `${YELLOW}⋯${RESET}`
					: ciOverall === "pass"
						? `${GREEN}✓${RESET}`
						: `${FG_MUTED}·${RESET}`;
		const numRaw = `#${row.ref.number}`;
		const numStr = `${isSelected ? `${FG_TEXT}${BOLD}` : FG_ACCENT}${numRaw}${RESET}`;
		const titleBudget = Math.max(8, cols - 5 - numRaw.length);
		const title = truncatePlain(row.ref.title, titleBudget);
		const content = `${stDot}${ciDot} ${numStr} ${isSelected ? FG_TEXT : FG_MUTED}${title}${RESET}`;
		lines.push(isSelected ? applySelectedRowBg(content, cols) : truncateAnsi(`  ${content}`, cols));
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}

export function renderPrTable(
	list: readonly PrSummaryRow[],
	selectedIndex: number,
	scrollOffset: number,
	spin: string,
	cols: number,
	height: number,
	setScrollOffset: (next: number) => void,
	now = Date.now(),
	emptyHint?: string,
	viewerLogin?: string,
	selectedKeys?: ReadonlySet<string>,
): string[] {
	const lines: string[] = [];

	const hasMultiSelect = Boolean(selectedKeys && selectedKeys.size > 0);
	const showFindings = cols >= 84;
	const showRepo = cols >= 66;
	const showAge = cols >= 58;
	const showAuthor = cols >= 106;

	const colSelect = hasMultiSelect ? 4 : 0;
	const colPr = 6;
	const colRepo = showRepo ? Math.min(18, Math.max(10, Math.floor(cols * 0.18))) : 0;
	const colStatus = 11;
	const colCi = 7;
	const colAge = showAge ? 5 : 0;
	const colFindings = showFindings ? 14 : 0;
	const colAuthor = showAuthor ? 12 : 0;
	const fixedWidth =
		2 +
		colSelect +
		colPr +
		1 +
		(showRepo ? colRepo + 1 : 0) +
		colStatus +
		1 +
		colCi +
		1 +
		(showAge ? colAge + 1 : 0) +
		(showFindings ? colFindings + 1 : 0) +
		(showAuthor ? colAuthor + 1 : 0);
	const colTitle = Math.max(10, cols - fixedWidth);

	const headerParts = [
		...(hasMultiSelect ? [padRight("SEL", 3)] : []),
		padRight("PR", colPr),
		...(showRepo ? [padRight("REPO", colRepo)] : []),
		padRight("STATUS", colStatus),
		padRight("CI", colCi),
		...(showAge ? [padRight("AGE", colAge)] : []),
		...(showFindings ? [padRight("FINDINGS", colFindings)] : []),
		...(showAuthor ? [padRight("AUTHOR", colAuthor)] : []),
		padRight("TITLE", colTitle),
	];
	const header = `  ${headerParts.join(" ")}`;

	lines.push(`${FG_MUTED}${BOLD}${truncatePlain(header, cols)}${RESET}`);
	lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);

	const viewportRows = Math.max(1, height - 2);
	if (list.length === 0) {
		lines.push("");
		lines.push(
			truncateAnsi(
				emptyHint
					? `  ${FG_MUTED}${emptyHint}${RESET}`
					: `  ${FG_MUTED}No pull requests match this view. Press '+' to add a repo or 'p' to poll.${RESET}`,
				cols,
			),
		);
		while (lines.length < height) lines.push("");
		return lines;
	}

	let nextOffset = scrollOffset;
	if (selectedIndex < nextOffset) nextOffset = selectedIndex;
	if (selectedIndex >= nextOffset + viewportRows) nextOffset = selectedIndex - viewportRows + 1;
	nextOffset = Math.max(0, Math.min(nextOffset, Math.max(0, list.length - viewportRows)));
	setScrollOffset(nextOffset);

	const slice = list.slice(nextOffset, nextOffset + viewportRows);
	for (let i = 0; i < slice.length; i++) {
		const row = slice[i]!;
		const globalIdx = nextOffset + i;
		const isSelected = globalIdx === selectedIndex;

		const prStr = `${isSelected ? `${FG_TEXT}${BOLD}` : FG_ACCENT}${padRight(`#${row.ref.number}`, colPr)}${RESET}`;
		const repoShort = row.ref.ownerRepo.includes("/") ? row.ref.ownerRepo.split("/")[1]! : row.ref.ownerRepo;
		const repoStr = showRepo ? `${FG_MUTED}${padRight(truncatePlain(repoShort, colRepo), colRepo)}${RESET}` : "";

		const isLocallyApproved = Boolean(
			row.state?.postedReviews.some((r) => r.sha === row.ref.headSha && r.event === "APPROVE"),
		);
		const approvers = getRowApprovers(row);
		const isGhApproved = isRowApprovedOnGitHub(row);
		const rawLifecycle = row.state?.status ?? "queued";
		const isPeerApprovedQueued = !isLocallyApproved && isGhApproved && rawLifecycle === "queued";
		const statusRaw = row.busy
			? `${spin} WORKING`
			: row.awaitingApproval
				? row.approvalKind === "push"
					? "◆ PUSH APPR"
					: "◆ APPROVAL"
				: isLocallyApproved
					? "✓ APPROVED"
					: isPeerApprovedQueued
						? "✓ GH APPR"
						: rawLifecycle === "reviewed"
							? "✓ REVIEWED"
							: rawLifecycle === "reviewing"
								? "● REVIEWING"
								: `○ ${rawLifecycle.toUpperCase()}`;
		const statusColored = row.busy
			? `${CYAN}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
			: row.awaitingApproval
				? `${YELLOW}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
				: isLocallyApproved || isPeerApprovedQueued
					? `${BRIGHT_GREEN}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
					: rawLifecycle === "reviewing"
						? `${MAGENTA}${padRight(statusRaw, colStatus)}${RESET}`
						: rawLifecycle === "queued"
							? `${FG_MUTED}${padRight(statusRaw, colStatus)}${RESET}`
							: `${GREEN}${padRight(statusRaw, colStatus)}${RESET}`;

		const ciOverall = row.ref.ciOverall ?? row.state?.ciStatus?.overall;
		const ciFailedCount = row.ref.ciFailedCount ?? row.state?.ciStatus?.failed ?? 0;
		const ciRaw =
			ciOverall === "fail"
				? `✗ ${ciFailedCount > 0 ? `${ciFailedCount}FAIL` : "FAIL"}`
				: ciOverall === "pending"
					? "⋯ PEND"
					: ciOverall === "pass"
						? "✓ PASS"
						: "·";
		const ciColored =
			ciOverall === "fail"
				? `${RED}${BOLD}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`
				: ciOverall === "pending"
					? `${YELLOW}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`
					: ciOverall === "pass"
						? `${GREEN}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`
						: `${FG_MUTED}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`;

		const ageColored = showAge ? colorizeAge(row.ref.createdAt ?? row.ref.updatedAt, now, colAge, false) : "";

		const openFindings = (row.state?.findings ?? []).filter((f) => f.status === "open");
		const crit = openFindings.filter((f) => f.severity === "critical").length;
		const maj = openFindings.filter((f) => f.severity === "major").length;
		const other = openFindings.length - crit - maj;
		const findingsRaw = openFindings.length === 0 ? "0 open" : `${openFindings.length} (${crit}C/${maj}M/${other}m)`;
		const findingsColored = !showFindings
			? ""
			: crit > 0
				? `${RED}${BOLD}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`
				: maj > 0
					? `${YELLOW}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`
					: `${FG_MUTED}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`;

		const isOwnPr = isViewerOwnPr(row, viewerLogin);
		const isReviewRequested = isViewerRequestedReviewer(row, viewerLogin);
		const authorDisplay = isOwnPr ? `@${row.ref.author}★` : `@${row.ref.author}`;
		const authorStr = showAuthor
			? `${isOwnPr ? CYAN : FG_MUTED}${padRight(truncatePlain(authorDisplay, colAuthor), colAuthor)}${RESET}`
			: "";
		const hasUnread = Boolean(row.ref.hasUnreadComments || row.state?.hasUnreadComments);
		const draftPrefix = row.ref.isDraft ? "[DRAFT] " : "";
		const unreadPrefix = hasUnread ? "[💬 new] " : "";
		const normViewer = viewerLogin?.trim().toLowerCase();
		const formatApproverLabel = (login: string): string =>
			normViewer && login.trim().toLowerCase() === normViewer ? "@me" : `@${login}`;
		const peerApprovalTagPlain = isGhApproved
			? approvers.length > 0
				? `[✓ ${formatApproverLabel(approvers[0]!)}${approvers.length > 1 ? ` +${approvers.length - 1}` : ""}] `
				: !isLocallyApproved && !isPeerApprovedQueued
					? "[✓ GH] "
					: ""
			: "";
		const styledPrefixes: string[] = [];
		if (isReviewRequested) {
			styledPrefixes.push(`${MAGENTA}${BOLD}[👀 req]${RESET}`);
		}
		if (peerApprovalTagPlain) {
			styledPrefixes.push(`${BRIGHT_GREEN}${BOLD}${peerApprovalTagPlain.trimEnd()}${RESET}`);
		}
		if (draftPrefix) {
			styledPrefixes.push(`${YELLOW}[DRAFT]${RESET}`);
		}
		if (unreadPrefix) {
			styledPrefixes.push(`${CYAN}${BOLD}[💬 new]${RESET}`);
		}
		const titleColor = hasUnread
			? `${CYAN}${isSelected ? BOLD : ""}`
			: row.ref.isDraft
				? FG_MUTED
				: `${isSelected ? `${FG_TEXT}${BOLD}` : FG_TEXT}`;
		const titleStyled = `${styledPrefixes.length > 0 ? `${styledPrefixes.join(" ")} ` : ""}${titleColor}${row.ref.title}${RESET}`;
		const titleStr = padAnsiRight(truncateAnsi(titleStyled, colTitle), colTitle);

		const isMarked = hasMultiSelect && Boolean(selectedKeys?.has(row.ref.key));
		const selectStr = hasMultiSelect ? (isMarked ? `${CYAN}${BOLD}[✓]${RESET}` : `${FG_MUTED}[ ]${RESET}`) : "";

		const rowParts = [
			...(hasMultiSelect ? [selectStr] : []),
			prStr,
			...(showRepo ? [repoStr] : []),
			statusColored,
			ciColored,
			...(showAge ? [ageColored] : []),
			...(showFindings ? [findingsColored] : []),
			...(showAuthor ? [authorStr] : []),
			titleStr,
		];
		const rowBody = rowParts.join(" ");
		lines.push(isSelected ? applySelectedRowBg(rowBody, cols) : truncateAnsi(`  ${rowBody}`, cols));
	}

	while (lines.length < height) lines.push("");
	return lines;
}
