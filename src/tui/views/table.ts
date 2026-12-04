import type { ConversationId } from "@earendil-works/pi-durable";
import { isPrApprovedOnGitHub } from "../../extension/filters.ts";
import {
	extractLiveDetail,
	formatLiveActivity,
	type AgentActivity,
	type PendingApproval,
	type PrSummaryRow,
} from "../../shepherd.ts";
import {
	BOLD,
	BRIGHT_GREEN,
	colorizeAge,
	CYAN,
	DIM,
	formatAge,
	formatElapsed,
	formatSeverity,
	GREEN,
	MAGENTA,
	padRight,
	parseTimestampMs,
	RED,
	RESET,
	truncateAnsi,
	truncatePlain,
	YELLOW,
} from "../ansi.ts";
import { renderMarkdownLines } from "../markdown.ts";
import {
	applySelectedRowBg,
	BG_BANNER,
	BG_ERR_TINT,
	BG_PILL_ACTIVE,
	BG_WARN_TINT,
	FG_ACCENT,
	FG_BORDER,
	FG_MUTED,
	FG_TEXT,
	padAnsiRight,
} from "../theme.ts";
import type { DetailSnapshot, FilterMode, SortMode, StatusFilterMode } from "../types.ts";

export function isBotPr(row: PrSummaryRow): boolean {
	return /renovate|dependabot/i.test(row.ref.author) || /^(renovate|dependabot)\//i.test(row.ref.headRef);
}

function getRowApprovers(row: PrSummaryRow): readonly string[] {
	return row.ref.approvedBy ?? row.state?.approvedBy ?? [];
}

function getRowRequestedReviewers(row: PrSummaryRow): readonly string[] {
	return row.ref.requestedReviewers ?? row.state?.requestedReviewers ?? [];
}

function isViewerOwnPr(row: PrSummaryRow, viewerLogin?: string): boolean {
	if (!viewerLogin) return false;
	return row.ref.author.trim().toLowerCase() === viewerLogin.trim().toLowerCase();
}

function isViewerRequestedReviewer(row: PrSummaryRow, viewerLogin?: string): boolean {
	if (!viewerLogin) return false;
	const norm = viewerLogin.trim().toLowerCase();
	return getRowRequestedReviewers(row).some((u) => u.trim().toLowerCase() === norm);
}

function isRowApprovedOnGitHub(row: PrSummaryRow): boolean {
	return isPrApprovedOnGitHub({
		reviewDecision: row.ref.reviewDecision ?? row.state?.reviewDecision,
		approvedBy: getRowApprovers(row),
	});
}

export function getEffectivePrStatus(row: PrSummaryRow): Exclude<StatusFilterMode, "all"> {
	if (row.busy) return "working";
	if (row.awaitingApproval) return "approval";
	const isLocallyApproved = Boolean(
		row.state?.postedReviews.some((r) => r.sha === row.ref.headSha && r.event === "APPROVE"),
	);
	if (isLocallyApproved) return "approved";
	const raw = row.state?.status ?? "queued";
	if (raw === "reviewing") return "reviewing";
	if (raw === "reviewed") return "reviewed";
	if (isRowApprovedOnGitHub(row)) return "approved";
	return "queued";
}

function isStalledReviewing(row: PrSummaryRow): boolean {
	return (
		!row.busy &&
		!row.awaitingApproval &&
		row.state?.status === "reviewing" &&
		row.state.lastReviewedSha !== row.ref.headSha
	);
}

function matchesSearchToken(row: PrSummaryRow, rawTerm: string, viewerLogin?: string): boolean {
	const negated = rawTerm.startsWith("-") && rawTerm.length > 1;
	const term = negated ? rawTerm.slice(1) : rawTerm;
	const status = getEffectivePrStatus(row);
	const ci = row.ref.ciOverall ?? row.state?.ciStatus?.overall ?? "none";
	const normViewer = viewerLogin?.trim().toLowerCase();

	let matched: boolean;
	if (term.startsWith("@") && term.length > 1) {
		const target = term.slice(1);
		if (target === "me") {
			matched = isViewerOwnPr(row, viewerLogin);
		} else {
			matched = row.ref.author.toLowerCase().includes(target);
		}
	} else if (term.includes(":")) {
		const colon = term.indexOf(":");
		const field = term.slice(0, colon);
		const val = term.slice(colon + 1);
		if (!val) {
			matched = true;
		} else if (field === "status" || field === "st") {
			matched = status.includes(val);
		} else if (field === "repo") {
			matched = row.ref.ownerRepo.toLowerCase().includes(val);
		} else if (field === "author") {
			matched = val === "me" || val === "@me" ? isViewerOwnPr(row, viewerLogin) : row.ref.author.toLowerCase().includes(val);
		} else if (field === "ci") {
			matched = ci.toLowerCase().includes(val);
		} else if (field === "label") {
			matched = (row.ref.labels ?? []).some((l) => l.toLowerCase().includes(val));
		} else if (field === "is") {
			if (val === "draft") matched = row.ref.isDraft;
			else if (val === "bot") matched = isBotPr(row);
			else if (val === "human") matched = !isBotPr(row);
			else if (val === "mine" || val === "own") matched = isViewerOwnPr(row, viewerLogin);
			else if (val === "requested" || val === "req") matched = isViewerRequestedReviewer(row, viewerLogin);
			else if (val === "unread") matched = Boolean(row.ref.hasUnreadComments || row.state?.hasUnreadComments);
			else if (val === "approved") matched = status === "approved" || isRowApprovedOnGitHub(row);
			else if (val === "stalled") matched = isStalledReviewing(row);
			else if (val === "open" || val === "findings") {
				matched = (row.state?.findings.some((f) => f.status === "open") ?? false);
			} else {
				matched = false;
			}
		} else {
			const hay = `${row.ref.number} #${row.ref.number} ${row.ref.key} ${row.ref.title} ${row.ref.author} ${row.ref.headRef} ${(row.ref.labels ?? []).join(" ")} ${getRowApprovers(row).join(" ")} ${getRowRequestedReviewers(row).join(" ")} ${status} ${ci} ${row.ref.mergeStateStatus ?? ""} ${row.ref.reviewDecision ?? ""} ${normViewer && isViewerOwnPr(row, viewerLogin) ? "mine" : ""}`.toLowerCase();
			matched = hay.includes(term);
		}
	} else {
		const hay = `${row.ref.number} #${row.ref.number} ${row.ref.key} ${row.ref.title} ${row.ref.author} ${row.ref.headRef} ${(row.ref.labels ?? []).join(" ")} ${getRowApprovers(row).join(" ")} ${getRowRequestedReviewers(row).join(" ")} ${status} ${ci} ${row.ref.mergeStateStatus ?? ""} ${row.ref.reviewDecision ?? ""}`.toLowerCase();
		matched = hay.includes(term);
	}
	return negated ? !matched : matched;
}

export function filterPrRows(
	rows: readonly PrSummaryRow[],
	filterMode: FilterMode,
	searchQuery: string,
	options?: {
		readonly statusFilter?: StatusFilterMode;
		readonly repoFilter?: string;
		readonly viewerLogin?: string;
	},
): PrSummaryRow[] {
	const viewerLogin = options?.viewerLogin;
	let list: readonly PrSummaryRow[];
	if (filterMode === "all") {
		list = rows;
	} else if (filterMode === "attention") {
		list = rows.filter(
			(r) =>
				r.awaitingApproval ||
				r.ref.ciOverall === "fail" ||
				r.ref.mergeable === "CONFLICTING" ||
				r.ref.mergeStateStatus === "BLOCKED" ||
				r.ref.mergeStateStatus === "DIRTY" ||
				Boolean(r.ref.hasUnreadComments || r.state?.hasUnreadComments) ||
				isStalledReviewing(r) ||
				(r.state?.findings.some((f) => f.status === "open") ?? false),
		);
	} else if (filterMode === "active") {
		list = rows.filter((r) => r.busy);
	} else if (filterMode === "ci-fail") {
		list = rows.filter((r) => r.ref.ciOverall === "fail");
	} else if (filterMode === "ready") {
		list = rows.filter((r) => {
			const approved =
				isRowApprovedOnGitHub(r) ||
				Boolean(r.state?.postedReviews.some((p) => p.sha === r.ref.headSha && p.event === "APPROVE"));
			const ciOk = r.ref.ciOverall === "pass";
			const notBlocked = r.ref.mergeable !== "CONFLICTING" && r.ref.mergeStateStatus !== "BLOCKED";
			return approved && ciOk && notBlocked;
		});
	} else if (filterMode === "human") {
		list = rows.filter((r) => !isBotPr(r));
	} else if (filterMode === "mine") {
		list = rows.filter((r) => isViewerOwnPr(r, viewerLogin));
	} else if (filterMode === "requested") {
		list = rows.filter((r) => isViewerRequestedReviewer(r, viewerLogin));
	} else {
		list = rows.filter((r) => isBotPr(r));
	}

	if (options?.statusFilter && options.statusFilter !== "all") {
		const targetStatus = options.statusFilter;
		list = list.filter((r) => getEffectivePrStatus(r) === targetStatus);
	}

	if (options?.repoFilter) {
		const targetRepo = options.repoFilter;
		list = list.filter((r) => r.ref.ownerRepo === targetRepo);
	}

	const q = searchQuery.trim().toLowerCase();
	if (!q) return [...list];
	const terms = q.split(/\s+/).filter(Boolean);
	return list.filter((r) => terms.every((term) => matchesSearchToken(r, term, viewerLogin)));
}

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

function statusSortRank(row: PrSummaryRow): number {
	if (row.busy) return 0;
	if (row.awaitingApproval) return 1;
	const isApproved =
		Boolean(row.state?.postedReviews.some((r) => r.sha === row.ref.headSha && r.event === "APPROVE")) ||
		isRowApprovedOnGitHub(row);
	if (isApproved) return 5;
	const st = row.state?.status ?? "queued";
	if (st === "reviewing") return 2;
	if (st === "queued") return 3;
	return 4;
}

export function sortPrRows(rows: readonly PrSummaryRow[], sortMode: SortMode): PrSummaryRow[] {
	const copy = [...rows];
	if (sortMode === "default") return copy;
	if (sortMode === "updated") {
		return copy.sort((a, b) => (parseTimestampMs(b.ref.updatedAt) ?? 0) - (parseTimestampMs(a.ref.updatedAt) ?? 0));
	}
	if (sortMode === "oldest") {
		return copy.sort(
			(a, b) =>
				(parseTimestampMs(a.ref.createdAt ?? a.ref.updatedAt) ?? Number.MAX_SAFE_INTEGER) -
				(parseTimestampMs(b.ref.createdAt ?? b.ref.updatedAt) ?? Number.MAX_SAFE_INTEGER),
		);
	}
	if (sortMode === "newest") {
		return copy.sort(
			(a, b) =>
				(parseTimestampMs(b.ref.createdAt ?? b.ref.updatedAt) ?? 0) -
				(parseTimestampMs(a.ref.createdAt ?? a.ref.updatedAt) ?? 0),
		);
	}
	if (sortMode === "findings") {
		const score = (row: PrSummaryRow) => {
			const open = (row.state?.findings ?? []).filter((f) => f.status === "open");
			const crit = open.filter((f) => f.severity === "critical").length;
			const maj = open.filter((f) => f.severity === "major").length;
			return crit * 1000 + maj * 100 + open.length;
		};
		return copy.sort((a, b) => score(b) - score(a) || b.ref.number - a.ref.number);
	}
	return copy.sort(
		(a, b) =>
			statusSortRank(a) - statusSortRank(b) ||
			(parseTimestampMs(b.ref.updatedAt) ?? 0) - (parseTimestampMs(a.ref.updatedAt) ?? 0),
	);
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
		const findingsRaw =
			openFindings.length === 0 ? "0 open" : `${openFindings.length} (${crit}C/${maj}M/${other}m)`;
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
		const selectStr = hasMultiSelect
			? isMarked
				? `${CYAN}${BOLD}[✓]${RESET}`
				: `${FG_MUTED}[ ]${RESET}`
			: "";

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

export function renderTablePreviewPane(
	row: PrSummaryRow | undefined,
	detail: DetailSnapshot | undefined,
	pendingApproval: PendingApproval | undefined,
	workingSince: ReadonlyMap<ConversationId, number>,
	spin: string,
	now: number,
	cols: number,
	height: number,
	options?: { readonly omitTopRule?: boolean; readonly viewerLogin?: string },
): string[] {
	const lines: string[] = [];
	if (!options?.omitTopRule) {
		lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
	}
	if (!row) {
		lines.push(`${FG_MUTED}Select a pull request to preview its summary, CI status, and findings.${RESET}`);
		while (lines.length < height) lines.push("");
		return lines.slice(0, height);
	}

	const reviewedMark = row.state?.lastReviewedSha === row.ref.headSha ? `${GREEN}✓${RESET}` : `${FG_MUTED}·${RESET}`;
	const draftTag = row.ref.isDraft ? ` ${YELLOW}[DRAFT]${RESET}` : "";
	const openedStr = row.ref.createdAt ? `opened ${formatAge(row.ref.createdAt, now)} ago` : "";
	const updatedStr = row.ref.updatedAt ? `upd ${formatAge(row.ref.updatedAt, now)}` : "";

	lines.push(truncateAnsi(`${FG_TEXT}${BOLD}${row.ref.title}${RESET}${draftTag}`, cols));
	const metaParts = [
		`${CYAN}@${row.ref.author}${RESET}`,
		`${FG_MUTED}${row.ref.headRef} → ${row.ref.baseRef}${RESET}`,
		`${FG_MUTED}${row.ref.headSha.slice(0, 7)}${RESET}${reviewedMark}`,
		...[openedStr, updatedStr].filter(Boolean).map((s) => `${FG_MUTED}${s}${RESET}`),
	];
	lines.push(truncateAnsi(metaParts.join(` ${FG_BORDER}·${RESET} `), cols));

	const isWorking = row.busy || (Boolean(detail?.live?.run) && !pendingApproval);
	if (isWorking) {
		const since = row.startedAt ?? workingSince.get(row.ref.conversationId);
		const elapsed = since !== undefined ? ` (${formatElapsed(now - since)})` : "";
		const liveAct = formatLiveActivity(detail?.live) ?? row.activity ?? "working";
		const workText = padAnsiRight(
			` ${BRIGHT_GREEN}${BOLD}${spin} AGENT WORKING${elapsed}:${RESET} ${CYAN}${liveAct}${RESET}`,
			cols,
		);
		lines.push(`${BG_BANNER}${workText.replace(/\x1b\[0m/g, `${RESET}${BG_BANNER}`)}${RESET}`);
		const liveDet = extractLiveDetail(detail?.live) ?? row.activityDetail;
		if (liveDet) {
			lines.push(truncateAnsi(`  ${FG_MUTED}↳ ${liveDet}${RESET}`, cols));
		}
	}

	if (pendingApproval) {
		const isPush = pendingApproval.kind === "push";
		const pendingText = isPush
			? ` ${YELLOW}${BOLD}◆ PUSH APPROVAL${RESET} ${FG_MUTED}(origin/${pendingApproval.headRef ?? row.ref.headRef})${RESET}  ${GREEN}a${RESET}${FG_MUTED}:push  ${RED}x${RESET}${FG_MUTED}:reject${RESET}`
			: ` ${YELLOW}${BOLD}◆ APPROVAL [${pendingApproval.event}]${RESET}  ${GREEN}a${RESET}${FG_MUTED}:approve  ${CYAN}e${RESET}${FG_MUTED}:edit  ${RED}x${RESET}${FG_MUTED}:reject${RESET}`;
		const tinted = padAnsiRight(pendingText, cols);
		lines.push(`${BG_WARN_TINT}${tinted.replace(/\x1b\[0m/g, `${RESET}${BG_WARN_TINT}`)}${RESET}`);
	}

	const viewerLogin = options?.viewerLogin;
	const normViewer = viewerLogin?.trim().toLowerCase();
	const ciOverall = row.ref.ciOverall ?? detail?.ciStatus?.overall;
	const mergeState = row.ref.mergeStateStatus ?? row.state?.mergeStateStatus;
	const reviewDec = row.ref.reviewDecision ?? row.state?.reviewDecision;
	const mergeable = row.ref.mergeable ?? row.state?.mergeable;
	const approvers = getRowApprovers(row);
	const isGhApproved = isRowApprovedOnGitHub(row);
	const isQueuedPeerApproved = isGhApproved && (row.state?.status ?? "queued") === "queued";
	if (isViewerRequestedReviewer(row, viewerLogin)) {
		const reqText = padAnsiRight(
			` ${MAGENTA}${BOLD}👀 REVIEW REQUESTED${RESET} ${FG_TEXT}from @${viewerLogin}${RESET}  ${FG_MUTED}(Enter: inspect · r: review)${RESET}`,
			cols,
		);
		lines.push(`${BG_BANNER}${reqText.replace(/\x1b\[0m/g, `${RESET}${BG_BANNER}`)}${RESET}`);
	}
	if (isGhApproved) {
		const whoStr =
			approvers.length > 0
				? ` by ${approvers
						.map((u) => (normViewer && u.trim().toLowerCase() === normViewer ? `you (@${u})` : `@${u}`))
						.join(", ")}`
				: "";
		const skipNote = isQueuedPeerApproved ? `  ${FG_MUTED}(auto-review skipped · r: review)${RESET}` : "";
		const apprText = padAnsiRight(` ${BRIGHT_GREEN}${BOLD}✓ APPROVED ON GITHUB${RESET}${GREEN}${whoStr}${RESET}${skipNote}`, cols);
		lines.push(`${BG_BANNER}${apprText.replace(/\x1b\[0m/g, `${RESET}${BG_BANNER}`)}${RESET}`);
	}
	if (mergeable === "CONFLICTING" || mergeState === "DIRTY") {
		const conflictText = padAnsiRight(
			` ${RED}${BOLD}✗ MERGE CONFLICTS${RESET} ${RED}with ${row.ref.baseRef}${RESET}  ${FG_MUTED}(U: rebase)${RESET}`,
			cols,
		);
		lines.push(`${BG_ERR_TINT}${conflictText.replace(/\x1b\[0m/g, `${RESET}${BG_ERR_TINT}`)}${RESET}`);
	} else if (mergeState === "BLOCKED" && (ciOverall === "none" || !ciOverall)) {
		lines.push(
			truncateAnsi(
				`${YELLOW}${BOLD}◆ MERGE BLOCKED:${RESET} ${YELLOW}no CI checks reported${reviewDec ? ` (${reviewDec})` : ""}${RESET} ${FG_MUTED}(U: rebase)${RESET}`,
				cols,
			),
		);
	} else if (mergeState === "BEHIND") {
		lines.push(
			truncateAnsi(
				`${YELLOW}↓ BEHIND ${row.ref.baseRef}${reviewDec ? ` · ${reviewDec}` : ""}${RESET} ${FG_MUTED}(U: rebase)${RESET}`,
				cols,
			),
		);
	} else if (isGhApproved && ciOverall === "pass" && mergeState !== "BLOCKED") {
		lines.push(
			truncateAnsi(
				`${BRIGHT_GREEN}${BOLD}✓ READY TO MERGE:${RESET} ${GREEN}approved & CI green${RESET} ${FG_MUTED}(G: merge)${RESET}`,
				cols,
			),
		);
	}

	if (ciOverall === "fail") {
		const failedNames =
			row.ref.ciFailedNames && row.ref.ciFailedNames.length > 0
				? row.ref.ciFailedNames.slice(0, 3).join(", ")
				: (detail?.ciStatus?.checks
						.filter((c) => c.bucket === "fail")
						.slice(0, 3)
						.map((c) => c.name)
						.join(", ") ?? "checks failed");
		const ciText = padAnsiRight(
			` ${RED}${BOLD}✗ CI FAILING:${RESET} ${RED}${failedNames}${RESET} ${FG_MUTED}(i: logs)${RESET}`,
			cols,
		);
		lines.push(`${BG_ERR_TINT}${ciText.replace(/\x1b\[0m/g, `${RESET}${BG_ERR_TINT}`)}${RESET}`);
	}

	const summary = detail?.summary ?? row.state?.summary;
	if (summary && lines.length < height - 2) {
		lines.push(`${FG_BORDER}${"─".repeat(Math.min(cols, 60))}${RESET}`);
		const maxSummaryLines = height >= 16 ? 4 : 2;
		const rendered = renderMarkdownLines(summary, cols - 1, { dimBase: false }).slice(0, maxSummaryLines);
		for (const sl of rendered) {
			if (lines.length < height - 1) lines.push(truncateAnsi(sl, cols));
		}
	}

	const findings = detail?.findings ?? row.state?.findings ?? [];
	if (lines.length < height) {
		const openCount = findings.filter((f) => f.status === "open").length;
		if (height >= 12) {
			lines.push("");
			lines.push(
				truncateAnsi(
					`${FG_MUTED}${BOLD}FINDINGS${RESET} ${FG_MUTED}(${openCount} open / ${findings.length} total)${RESET}`,
					cols,
				),
			);
		}
		if (findings.length === 0) {
			if (lines.length < height) lines.push(`${FG_MUTED}No findings recorded yet.${RESET}`);
		} else {
			const remaining = Math.max(1, height - lines.length);
			for (const f of findings.slice(0, remaining)) {
				const sevBadge = formatSeverity(f.severity);
				const loc = f.file ? ` ${FG_MUTED}${f.file}${f.line ? `:${f.line}` : ""}${RESET}` : "";
				const st = f.status === "open" ? "" : ` ${FG_MUTED}[${f.status}]${RESET}`;
				lines.push(truncateAnsi(`${sevBadge} ${BOLD}${f.id}${RESET} ${FG_TEXT}${f.title}${RESET}${loc}${st}`, cols));
			}
		}
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}
