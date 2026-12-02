import type { ConversationId } from "@earendil-works/pi-durable";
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
	INVERSE,
	MAGENTA,
	padRight,
	parseTimestampMs,
	RED,
	RESET,
	stripAnsi,
	truncateAnsi,
	truncatePlain,
	YELLOW,
} from "../ansi.ts";
import type { DetailSnapshot, FilterMode, SortMode, StatusFilterMode } from "../types.ts";

export function isBotPr(row: PrSummaryRow): boolean {
	return /renovate|dependabot/i.test(row.ref.author) || /^(renovate|dependabot)\//i.test(row.ref.headRef);
}

export function getEffectivePrStatus(row: PrSummaryRow): Exclude<StatusFilterMode, "all"> {
	if (row.busy) return "working";
	if (row.awaitingApproval) return "approval";
	const isApproved = Boolean(
		row.state?.postedReviews.some((r) => r.sha === row.ref.headSha && r.event === "APPROVE"),
	);
	if (isApproved) return "approved";
	const raw = row.state?.status ?? "queued";
	if (raw === "reviewing") return "reviewing";
	if (raw === "reviewed") return "reviewed";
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

function matchesSearchToken(row: PrSummaryRow, rawTerm: string): boolean {
	const negated = rawTerm.startsWith("-") && rawTerm.length > 1;
	const term = negated ? rawTerm.slice(1) : rawTerm;
	const status = getEffectivePrStatus(row);
	const ci = row.ref.ciOverall ?? row.state?.ciStatus?.overall ?? "none";

	let matched: boolean;
	if (term.startsWith("@") && term.length > 1) {
		matched = row.ref.author.toLowerCase().includes(term.slice(1));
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
			matched = row.ref.author.toLowerCase().includes(val);
		} else if (field === "ci") {
			matched = ci.toLowerCase().includes(val);
		} else if (field === "label") {
			matched = (row.ref.labels ?? []).some((l) => l.toLowerCase().includes(val));
		} else if (field === "is") {
			if (val === "draft") matched = row.ref.isDraft;
			else if (val === "bot") matched = isBotPr(row);
			else if (val === "human") matched = !isBotPr(row);
			else if (val === "unread") matched = Boolean(row.ref.hasUnreadComments || row.state?.hasUnreadComments);
			else if (val === "approved") matched = status === "approved" || row.ref.reviewDecision === "APPROVED";
			else if (val === "stalled") matched = isStalledReviewing(row);
			else if (val === "open" || val === "findings") {
				matched = (row.state?.findings.some((f) => f.status === "open") ?? false);
			} else {
				matched = false;
			}
		} else {
			const hay = `${row.ref.number} #${row.ref.number} ${row.ref.key} ${row.ref.title} ${row.ref.author} ${row.ref.headRef} ${(row.ref.labels ?? []).join(" ")} ${status} ${ci} ${row.ref.mergeStateStatus ?? ""} ${row.ref.reviewDecision ?? ""}`.toLowerCase();
			matched = hay.includes(term);
		}
	} else {
		const hay = `${row.ref.number} #${row.ref.number} ${row.ref.key} ${row.ref.title} ${row.ref.author} ${row.ref.headRef} ${(row.ref.labels ?? []).join(" ")} ${status} ${ci} ${row.ref.mergeStateStatus ?? ""} ${row.ref.reviewDecision ?? ""}`.toLowerCase();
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
	},
): PrSummaryRow[] {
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
				r.ref.reviewDecision === "APPROVED" ||
				Boolean(r.state?.postedReviews.some((p) => p.sha === r.ref.headSha && p.event === "APPROVE"));
			const ciOk = r.ref.ciOverall === "pass";
			const notBlocked = r.ref.mergeable !== "CONFLICTING" && r.ref.mergeStateStatus !== "BLOCKED";
			return approved && ciOk && notBlocked;
		});
	} else if (filterMode === "human") {
		list = rows.filter((r) => !isBotPr(r));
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
	return list.filter((r) => terms.every((term) => matchesSearchToken(r, term)));
}

const FILTER_TABS: readonly { readonly key: string; readonly mode: FilterMode; readonly label: string }[] = [
	{ key: "1", mode: "all", label: "All" },
	{ key: "2", mode: "attention", label: "Attn" },
	{ key: "3", mode: "active", label: "Active" },
	{ key: "4", mode: "ci-fail", label: "CI-Fail" },
	{ key: "5", mode: "ready", label: "Ready" },
	{ key: "6", mode: "human", label: "Human" },
	{ key: "7", mode: "bots", label: "Bots" },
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
}): string {
	const baseOpts = {
		...(options.statusFilter !== "all" ? { statusFilter: options.statusFilter } : {}),
		...(options.repoFilter ? { repoFilter: options.repoFilter } : {}),
	};
	const pills = FILTER_TABS.map((t) => {
		const count = filterPrRows(options.allRows, t.mode, options.searchQuery, baseOpts).length;
		const text = `${t.key}:${t.label} ${count}`;
		if (options.filterMode === t.mode) {
			return `${INVERSE}${BOLD} ${text} ${RESET}`;
		}
		return count > 0 ? `${DIM}${t.key}:${RESET}${t.label} ${DIM}${count}${RESET}` : `${DIM}${text}${RESET}`;
	});

	const chips: string[] = [];
	if (options.statusFilter !== "all") {
		const c = statusFilterColor(options.statusFilter);
		chips.push(`${c}${BOLD}[t:${options.statusFilter}]${RESET}`);
	} else {
		chips.push(`${DIM}t:status${RESET}`);
	}

	if (options.repoFilter) {
		const shortRepo = options.repoFilter.includes("/") ? options.repoFilter.split("/")[1]! : options.repoFilter;
		chips.push(`${CYAN}${BOLD}[R:${shortRepo}]${RESET}`);
	} else if (options.repoCount > 1) {
		chips.push(`${DIM}R:repo${RESET}`);
	}

	if (options.sortMode !== "default") {
		chips.push(`${CYAN}[S:${options.sortMode}]${RESET}`);
	} else {
		chips.push(`${DIM}S:sort${RESET}`);
	}

	if (options.searchQuery.trim()) {
		chips.push(`${YELLOW}${BOLD}[/${options.searchQuery.trim()}]${RESET}`);
	}

	return truncateAnsi(` ${pills.join("  ")}  ${DIM}│${RESET}  ${chips.join(" ")}`, options.cols);
}

function statusSortRank(row: PrSummaryRow): number {
	if (row.busy) return 0;
	if (row.awaitingApproval) return 1;
	const isApproved = Boolean(
		row.state?.postedReviews.some((r) => r.sha === row.ref.headSha && r.event === "APPROVE"),
	);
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
					const snippet = activity.workingAgents.length === 1 && a.detail ? `  ${DIM}↳ ${a.detail}${RESET}` : "";
					return `${BOLD}${a.label}${RESET} ${CYAN}${a.activity}${RESET}${DIM}${elapsed}${RESET}${snippet}`;
				})
			: [...activity.workingConversationIds].map((convId) => {
					const row = rowByConv.get(convId);
					const since = workingSince.get(convId);
					const elapsed = since !== undefined ? ` (${formatElapsed(now - since)})` : "";
					const label = row ? `#${row.ref.number}` : `conv:${convId}`;
					return `${BOLD}${label}${RESET} ${CYAN}${row?.activity ?? "working"}${RESET}${DIM}${elapsed}${RESET}`;
				});

	const prefix = ` ${BRIGHT_GREEN}${BOLD}${spin} WORKING (${activity.workingCount}):${RESET} `;
	return truncateAnsi(`${prefix}${items.join(`  ${DIM}·${RESET}  `)}`, cols);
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
): string[] {
	const lines: string[] = [];

	const showFindings = cols >= 84;
	const showRepo = cols >= 96;
	const showAuthor = cols >= 112;

	const colPr = 7;
	const colRepo = showRepo ? Math.min(20, Math.max(12, Math.floor(cols * 0.16))) : 0;
	const colStatus = 11;
	const colCi = 7;
	const colAge = 5;
	const colFindings = showFindings ? 15 : 0;
	const colAuthor = showAuthor ? 12 : 0;
	const fixedWidth =
		2 +
		colPr +
		1 +
		(showRepo ? colRepo + 1 : 0) +
		colStatus +
		1 +
		colCi +
		1 +
		colAge +
		1 +
		(showFindings ? colFindings + 1 : 0) +
		(showAuthor ? colAuthor + 1 : 0);
	const colTitle = Math.max(12, cols - fixedWidth);

	const headerParts = [
		padRight("PR", colPr),
		...(showRepo ? [padRight("REPO", colRepo)] : []),
		padRight("STATUS", colStatus),
		padRight("CI", colCi),
		padRight("AGE", colAge),
		...(showFindings ? [padRight("FINDINGS", colFindings)] : []),
		...(showAuthor ? [padRight("AUTHOR", colAuthor)] : []),
		padRight("TITLE", colTitle),
	];
	const header = `  ${headerParts.join(" ")}`;

	lines.push(`${BOLD}${DIM}${truncatePlain(header, cols)}${RESET}`);
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);

	const viewportRows = Math.max(1, height - 2);
	if (list.length === 0) {
		lines.push("");
		lines.push(
			truncateAnsi(
				emptyHint
					? `  ${DIM}${emptyHint}${RESET}`
					: `  ${DIM}No pull requests match this view. Press '+' to add a repo or 'p' to poll.${RESET}`,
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

		const prStr = padRight(`#${row.ref.number}`, colPr);
		const repoShort = row.ref.ownerRepo.includes("/") ? row.ref.ownerRepo.split("/")[1]! : row.ref.ownerRepo;
		const repoStr = showRepo ? padRight(truncatePlain(repoShort, colRepo), colRepo) : "";

		const isApproved = Boolean(
			row.state?.postedReviews.some((r) => r.sha === row.ref.headSha && r.event === "APPROVE"),
		);
		const rawLifecycle = row.state?.status ?? "queued";
		const statusRaw = row.busy
			? `${spin} WORKING`
			: row.awaitingApproval
				? row.approvalKind === "push"
					? "PUSH APPR"
					: "APPROVAL"
				: isApproved
					? "APPROVED"
					: rawLifecycle.toUpperCase();
		const statusColored = isSelected
			? padRight(statusRaw, colStatus)
			: row.busy
				? `${CYAN}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
				: row.awaitingApproval
					? `${YELLOW}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
					: isApproved
						? `${BRIGHT_GREEN}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
						: rawLifecycle === "reviewing"
							? `${MAGENTA}${padRight(statusRaw, colStatus)}${RESET}`
							: rawLifecycle === "queued"
								? `${DIM}${padRight(statusRaw, colStatus)}${RESET}`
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
						: "-";
		const ciColored = isSelected
			? padRight(truncatePlain(ciRaw, colCi), colCi)
			: ciOverall === "fail"
				? `${RED}${BOLD}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`
				: ciOverall === "pending"
					? `${YELLOW}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`
					: ciOverall === "pass"
						? `${GREEN}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`
						: `${DIM}${padRight(truncatePlain(ciRaw, colCi), colCi)}${RESET}`;

		const ageColored = colorizeAge(row.ref.createdAt ?? row.ref.updatedAt, now, colAge, isSelected);

		const openFindings = (row.state?.findings ?? []).filter((f) => f.status === "open");
		const crit = openFindings.filter((f) => f.severity === "critical").length;
		const maj = openFindings.filter((f) => f.severity === "major").length;
		const other = openFindings.length - crit - maj;
		const findingsRaw =
			openFindings.length === 0 ? "0 open" : `${openFindings.length} (${crit}C/${maj}M/${other}m)`;
		const findingsColored = !showFindings
			? ""
			: isSelected
				? padRight(truncatePlain(findingsRaw, colFindings), colFindings)
				: crit > 0
					? `${RED}${BOLD}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`
					: maj > 0
						? `${YELLOW}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`
						: `${DIM}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`;

		const authorStr = showAuthor ? padRight(truncatePlain(`@${row.ref.author}`, colAuthor), colAuthor) : "";
		const hasUnread = Boolean(row.ref.hasUnreadComments || row.state?.hasUnreadComments);
		const draftPrefix = row.ref.isDraft ? "[DRAFT] " : "";
		const unreadPrefix = hasUnread ? "[💬 new] " : "";
		const titleDisplay = `${draftPrefix}${unreadPrefix}${row.ref.title}`;
		const titleStr = isSelected
			? padRight(truncatePlain(titleDisplay, colTitle), colTitle)
			: hasUnread
				? `${CYAN}${padRight(truncatePlain(titleDisplay, colTitle), colTitle)}${RESET}`
				: row.ref.isDraft
					? `${DIM}${padRight(truncatePlain(titleDisplay, colTitle), colTitle)}${RESET}`
					: padRight(truncatePlain(titleDisplay, colTitle), colTitle);

		const pointer = isSelected ? "▸ " : "  ";
		const rowParts = [
			prStr,
			...(showRepo ? [repoStr] : []),
			statusColored,
			ciColored,
			ageColored,
			...(showFindings ? [findingsColored] : []),
			...(showAuthor ? [authorStr] : []),
			titleStr,
		];
		const line = `${pointer}${rowParts.join(" ")}`;
		lines.push(isSelected ? `${INVERSE}${BOLD}${truncatePlain(stripAnsi(line), cols)}${RESET}` : line);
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
): string[] {
	const lines: string[] = [];
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
	if (!row) {
		while (lines.length < height) lines.push("");
		return lines;
	}

	const reviewedMark = row.state?.lastReviewedSha === row.ref.headSha ? "✓" : "·";
	const draftTag = row.ref.isDraft ? ` ${YELLOW}[DRAFT]${RESET}` : "";
	const openedStr = row.ref.createdAt ? `opened ${formatAge(row.ref.createdAt, now)} ago · ` : "";
	const updatedStr = row.ref.updatedAt ? `updated ${formatAge(row.ref.updatedAt, now)} ago` : "";
	const metaParts = [
		`${row.ref.headRef} -> ${row.ref.baseRef}`,
		`sha ${row.ref.headSha.slice(0, 7)}${reviewedMark}`,
		`${openedStr}${updatedStr}`.trim(),
	].filter(Boolean);
	const titleLine = ` ${BOLD}${row.ref.key}${RESET}${draftTag} — ${row.ref.title} ${DIM}(${metaParts.join(" · ")})${RESET}`;
	lines.push(truncateAnsi(titleLine, cols));

	const isWorking = row.busy || (Boolean(detail?.live?.run) && !pendingApproval);
	if (isWorking) {
		const since = row.startedAt ?? workingSince.get(row.ref.conversationId);
		const elapsed = since !== undefined ? ` (${formatElapsed(now - since)})` : "";
		const liveAct = formatLiveActivity(detail?.live) ?? row.activity ?? "working";
		lines.push(
			truncateAnsi(
				` ${BRIGHT_GREEN}${BOLD}${spin} AGENT WORKING${elapsed}:${RESET} ${CYAN}${liveAct}${RESET} ${DIM}(Enter → tab 3 for full stream)${RESET}`,
				cols,
			),
		);
		const liveDet = extractLiveDetail(detail?.live) ?? row.activityDetail;
		if (liveDet) {
			lines.push(truncateAnsi(`   ${DIM}↳ ${liveDet}${RESET}`, cols));
		}
	}

	if (pendingApproval) {
		const isPush = pendingApproval.kind === "push";
		const pendingText = isPush
			? ` ${YELLOW}${BOLD}PENDING PUSH APPROVAL (origin/${pendingApproval.headRef ?? row.ref.headRef}):${RESET} press ${BOLD}Enter${RESET} to inspect, ${BOLD}a${RESET} to approve & push, ${BOLD}x${RESET} to reject`
			: ` ${YELLOW}${BOLD}PENDING APPROVAL [${pendingApproval.event}]:${RESET} press ${BOLD}Enter${RESET} to read draft, ${BOLD}a${RESET} to approve, ${BOLD}x${RESET} to reject`;
		lines.push(truncateAnsi(pendingText, cols));
	}

	const ciOverall = row.ref.ciOverall ?? detail?.ciStatus?.overall;
	const mergeState = row.ref.mergeStateStatus ?? row.state?.mergeStateStatus;
	const reviewDec = row.ref.reviewDecision ?? row.state?.reviewDecision;
	const mergeable = row.ref.mergeable ?? row.state?.mergeable;
	if (mergeable === "CONFLICTING" || mergeState === "DIRTY") {
		lines.push(
			truncateAnsi(
				` ${RED}${BOLD}MERGE CONFLICTS:${RESET} ${RED}branch conflicts with ${row.ref.baseRef}${RESET}  ${DIM}(press ${BOLD}U${RESET}${DIM} to rebase / hand conflicts to agent)${RESET}`,
				cols,
			),
		);
	} else if (mergeState === "BLOCKED" && (ciOverall === "none" || !ciOverall)) {
		lines.push(
			truncateAnsi(
				` ${YELLOW}${BOLD}MERGE BLOCKED:${RESET} ${YELLOW}no CI checks reported${reviewDec ? ` (review: ${reviewDec})` : ""}${RESET}  ${DIM}(press ${BOLD}U${RESET}${DIM} to rebase & trigger CI)${RESET}`,
				cols,
			),
		);
	} else if (mergeState === "BEHIND") {
		lines.push(
			truncateAnsi(
				` ${YELLOW}BEHIND ${row.ref.baseRef}${reviewDec ? ` · ${reviewDec}` : ""}${RESET}  ${DIM}(press ${BOLD}U${RESET}${DIM} to rebase onto ${row.ref.baseRef})${RESET}`,
				cols,
			),
		);
	} else if (reviewDec === "APPROVED" && ciOverall === "pass" && mergeState !== "BLOCKED") {
		lines.push(
			truncateAnsi(
				` ${BRIGHT_GREEN}${BOLD}READY TO MERGE:${RESET} ${GREEN}approved & CI green${RESET}  ${DIM}(press ${BOLD}G${RESET}${DIM} to merge on GitHub)${RESET}`,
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
		lines.push(
			truncateAnsi(
				` ${RED}${BOLD}CI FAILING:${RESET} ${RED}${failedNames}${RESET}  ${DIM}(press ${BOLD}i${RESET}${DIM} to view failure logs & why)${RESET}`,
				cols,
			),
		);
	}

	const summary = detail?.summary ?? row.state?.summary;
	if (summary) {
		lines.push(truncateAnsi(` ${DIM}Summary:${RESET} ${summary.replace(/\s+/g, " ")}`, cols));
	}

	const findings = detail?.findings ?? row.state?.findings ?? [];
	if (findings.length === 0) {
		lines.push(` ${DIM}No findings recorded yet.${RESET}`);
	} else {
		const remaining = Math.max(1, height - lines.length);
		for (const f of findings.slice(0, remaining)) {
			const sevBadge = formatSeverity(f.severity);
			const loc = f.file ? ` ${DIM}${f.file}${f.line ? `:${f.line}` : ""}${RESET}` : "";
			const st = f.status === "open" ? "" : ` ${DIM}[${f.status}]${RESET}`;
			lines.push(truncateAnsi(`  ${sevBadge} ${BOLD}${f.id}${RESET} ${f.title}${loc}${st}`, cols));
		}
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}
