import type { PrFilterConfig } from "../config.ts";

export function isPrApprovedOnGitHub(pr: {
	readonly reviewDecision?: string;
	readonly approvedBy?: readonly string[];
}): boolean {
	return pr.reviewDecision === "APPROVED" || (pr.approvedBy !== undefined && pr.approvedBy.length > 0);
}

export function shouldAutoReviewPr(
	pr: {
		readonly author: string;
		readonly labels?: readonly string[];
		readonly reviewDecision?: string;
		readonly approvedBy?: readonly string[];
	},
	filters?: PrFilterConfig,
	options?: { readonly viewerLogin?: string },
): { readonly autoReview: boolean; readonly reason?: string } {
	if (filters?.skipApproved !== false && isPrApprovedOnGitHub(pr)) {
		const approvers = (pr.approvedBy ?? []).filter(Boolean);
		const reason =
			approvers.length > 0
				? `approved on GitHub by ${approvers.map((a) => `@${a}`).join(", ")}`
				: "approved on GitHub";
		return { autoReview: false, reason };
	}
	if (!filters) return { autoReview: true };
	if (filters.autoReview === false) return { autoReview: false, reason: "auto_review disabled" };

	const normAuthor = pr.author.trim().toLowerCase();
	const normViewer = options?.viewerLogin?.trim().toLowerCase();
	if (filters.skipOwnPrs === true && normViewer && normAuthor === normViewer) {
		return { autoReview: false, reason: `own PR (@${pr.author})` };
	}
	if (filters.ignoreAuthors && filters.ignoreAuthors.length > 0) {
		const ignored = new Set(filters.ignoreAuthors.map((a) => a.trim().toLowerCase()).filter(Boolean));
		if (ignored.has(normAuthor)) return { autoReview: false, reason: `author @${pr.author} ignored` };
	}
	if (filters.includeAuthors && filters.includeAuthors.length > 0) {
		const allowed = new Set(filters.includeAuthors.map((a) => a.trim().toLowerCase()).filter(Boolean));
		if (allowed.size > 0 && !allowed.has(normAuthor)) {
			return { autoReview: false, reason: `author @${pr.author} not in include_authors` };
		}
	}

	const prLabelSet = new Set((pr.labels ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean));
	if (filters.ignoreLabels && filters.ignoreLabels.length > 0) {
		for (const raw of filters.ignoreLabels) {
			const norm = raw.trim().toLowerCase();
			if (norm && prLabelSet.has(norm)) return { autoReview: false, reason: `label "${raw.trim()}" ignored` };
		}
	}
	if (filters.includeLabels && filters.includeLabels.length > 0) {
		const required = filters.includeLabels.map((l) => l.trim().toLowerCase()).filter(Boolean);
		if (required.length > 0 && !required.some((l) => prLabelSet.has(l))) {
			return { autoReview: false, reason: "missing required include_labels" };
		}
	}
	return { autoReview: true };
}
