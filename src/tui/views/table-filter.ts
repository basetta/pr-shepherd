import { isPrApprovedOnGitHub } from "../../extension/filters.ts";
import type { PrSummaryRow } from "../../shepherd.ts";
import { parseTimestampMs } from "../ansi.ts";
import type { FilterMode, SortMode, StatusFilterMode } from "../types.ts";

export function isBotPr(row: PrSummaryRow): boolean {
	return /renovate|dependabot/i.test(row.ref.author) || /^(renovate|dependabot)\//i.test(row.ref.headRef);
}

export function getRowApprovers(row: PrSummaryRow): readonly string[] {
	return row.ref.approvedBy ?? row.state?.approvedBy ?? [];
}

export function getRowRequestedReviewers(row: PrSummaryRow): readonly string[] {
	return row.ref.requestedReviewers ?? row.state?.requestedReviewers ?? [];
}

export function isViewerOwnPr(row: PrSummaryRow, viewerLogin?: string): boolean {
	if (!viewerLogin) return false;
	return row.ref.author.trim().toLowerCase() === viewerLogin.trim().toLowerCase();
}

export function isViewerRequestedReviewer(row: PrSummaryRow, viewerLogin?: string): boolean {
	if (!viewerLogin) return false;
	const norm = viewerLogin.trim().toLowerCase();
	return getRowRequestedReviewers(row).some((u) => u.trim().toLowerCase() === norm);
}

export function isRowApprovedOnGitHub(row: PrSummaryRow): boolean {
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
			matched =
				val === "me" || val === "@me" ? isViewerOwnPr(row, viewerLogin) : row.ref.author.toLowerCase().includes(val);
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
				matched = row.state?.findings.some((f) => f.status === "open") ?? false;
			} else {
				matched = false;
			}
		} else {
			const hay =
				`${row.ref.number} #${row.ref.number} ${row.ref.key} ${row.ref.title} ${row.ref.author} ${row.ref.headRef} ${(row.ref.labels ?? []).join(" ")} ${getRowApprovers(row).join(" ")} ${getRowRequestedReviewers(row).join(" ")} ${status} ${ci} ${row.ref.mergeStateStatus ?? ""} ${row.ref.reviewDecision ?? ""} ${normViewer && isViewerOwnPr(row, viewerLogin) ? "mine" : ""}`.toLowerCase();
			matched = hay.includes(term);
		}
	} else {
		const hay =
			`${row.ref.number} #${row.ref.number} ${row.ref.key} ${row.ref.title} ${row.ref.author} ${row.ref.headRef} ${(row.ref.labels ?? []).join(" ")} ${getRowApprovers(row).join(" ")} ${getRowRequestedReviewers(row).join(" ")} ${status} ${ci} ${row.ref.mergeStateStatus ?? ""} ${row.ref.reviewDecision ?? ""}`.toLowerCase();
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
