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
	CYAN,
	DIM,
	formatElapsed,
	formatSeverity,
	GREEN,
	INVERSE,
	padRight,
	RED,
	RESET,
	stripAnsi,
	truncateAnsi,
	truncatePlain,
	YELLOW,
} from "../ansi.ts";
import type { DetailSnapshot, FilterMode } from "../types.ts";

export function filterPrRows(
	rows: readonly PrSummaryRow[],
	filterMode: FilterMode,
	searchQuery: string,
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
	} else {
		list = rows.filter(
			(r) => /renovate|dependabot/i.test(r.ref.author) || /^(renovate|dependabot)\//i.test(r.ref.headRef),
		);
	}

	const q = searchQuery.trim().toLowerCase();
	if (!q) return [...list];
	return list.filter((r) => {
		const hay = `${r.ref.number} #${r.ref.number} ${r.ref.key} ${r.ref.title} ${r.ref.author} ${r.ref.headRef} ${r.ref.mergeStateStatus ?? ""} ${r.ref.reviewDecision ?? ""}`.toLowerCase();
		return q.split(/\s+/).every((term) => hay.includes(term));
	});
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
): string[] {
	const lines: string[] = [];

	const colPr = 7;
	const colRepo = Math.min(20, Math.max(12, Math.floor(cols * 0.16)));
	const colStatus = 11;
	const colCi = 7;
	const colSha = 9;
	const colFindings = 15;
	const colAuthor = 12;
	const fixedWidth = 2 + colPr + 1 + colRepo + 1 + colStatus + 1 + colCi + 1 + colSha + 1 + colFindings + 1 + colAuthor + 1;
	const colTitle = Math.max(10, cols - fixedWidth);

	const header =
		"  " +
		padRight("PR", colPr) +
		" " +
		padRight("REPO", colRepo) +
		" " +
		padRight("STATUS", colStatus) +
		" " +
		padRight("CI", colCi) +
		" " +
		padRight("SHA", colSha) +
		" " +
		padRight("FINDINGS", colFindings) +
		" " +
		padRight("AUTHOR", colAuthor) +
		" " +
		padRight("TITLE", colTitle);

	lines.push(`${BOLD}${DIM}${truncatePlain(header, cols)}${RESET}`);
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);

	const viewportRows = Math.max(1, height - 2);
	if (list.length === 0) {
		lines.push("");
		lines.push(`  ${DIM}No pull requests match this view. Press '+' to add a repo or 'p' to poll.${RESET}`);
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
		const repoStr = padRight(truncatePlain(repoShort, colRepo), colRepo);

		const isApproved = Boolean(
			row.state?.postedReviews.some((r) => r.sha === row.ref.headSha && r.event === "APPROVE"),
		);
		const statusRaw = row.busy
			? `${spin} WORKING`
			: row.awaitingApproval
				? row.approvalKind === "push"
					? "PUSH APPR"
					: "APPROVAL"
				: isApproved
					? "APPROVED"
					: (row.state?.status ?? "queued").toUpperCase();
		const statusColored = isSelected
			? padRight(statusRaw, colStatus)
			: row.busy
				? `${CYAN}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
				: row.awaitingApproval
					? `${YELLOW}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
					: isApproved
						? `${BRIGHT_GREEN}${BOLD}${padRight(statusRaw, colStatus)}${RESET}`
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

		const reviewedMark = row.state?.lastReviewedSha === row.ref.headSha ? "✓" : "·";
		const shaStr = padRight(`${row.ref.headSha.slice(0, 7)}${reviewedMark}`, colSha);

		const openFindings = (row.state?.findings ?? []).filter((f) => f.status === "open");
		const crit = openFindings.filter((f) => f.severity === "critical").length;
		const maj = openFindings.filter((f) => f.severity === "major").length;
		const other = openFindings.length - crit - maj;
		const findingsRaw =
			openFindings.length === 0 ? "0 open" : `${openFindings.length} (${crit}C/${maj}M/${other}m)`;
		const findingsColored = isSelected
			? padRight(truncatePlain(findingsRaw, colFindings), colFindings)
			: crit > 0
				? `${RED}${BOLD}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`
				: maj > 0
					? `${YELLOW}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`
					: `${DIM}${padRight(truncatePlain(findingsRaw, colFindings), colFindings)}${RESET}`;

		const authorStr = padRight(truncatePlain(`@${row.ref.author}`, colAuthor), colAuthor);
		const hasUnread = Boolean(row.ref.hasUnreadComments || row.state?.hasUnreadComments);
		const titleDisplay = hasUnread ? `[💬 new] ${row.ref.title}` : row.ref.title;
		const titleStr = hasUnread
			? `${CYAN}${padRight(truncatePlain(titleDisplay, colTitle), colTitle)}${RESET}`
			: padRight(truncatePlain(titleDisplay, colTitle), colTitle);

		const pointer = isSelected ? "▸ " : "  ";
		const line = `${pointer}${prStr} ${repoStr} ${statusColored} ${ciColored} ${shaStr} ${findingsColored} ${authorStr} ${titleStr}`;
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

	const titleLine = ` ${BOLD}${row.ref.key}${RESET} — ${row.ref.title} ${DIM}(${row.ref.headRef} -> ${row.ref.baseRef})${RESET}`;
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
