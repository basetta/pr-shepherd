import type { ConversationId } from "@earendil-works/pi-durable";
import { extractLiveDetail, formatLiveActivity, type PendingApproval, type PrSummaryRow } from "../../shepherd.ts";
import {
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	formatAge,
	formatElapsed,
	formatSeverity,
	GREEN,
	MAGENTA,
	RED,
	RESET,
	truncateAnsi,
	YELLOW,
} from "../ansi.ts";
import { renderMarkdownLines } from "../markdown.ts";
import { BG_BANNER, BG_ERR_TINT, BG_WARN_TINT, FG_BORDER, FG_MUTED, FG_TEXT, padAnsiRight } from "../theme.ts";
import type { DetailSnapshot } from "../types.ts";
import { getRowApprovers, isRowApprovedOnGitHub, isViewerRequestedReviewer } from "./table-filter.ts";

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
		const apprText = padAnsiRight(
			` ${BRIGHT_GREEN}${BOLD}✓ APPROVED ON GITHUB${RESET}${GREEN}${whoStr}${RESET}${skipNote}`,
			cols,
		);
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
