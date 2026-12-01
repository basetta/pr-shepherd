import type { PrFilterConfig } from "../config.ts";

export function shouldAutoReviewPr(
	pr: { readonly author: string; readonly labels?: readonly string[] },
	filters?: PrFilterConfig,
): { readonly autoReview: boolean; readonly reason?: string } {
	if (!filters) return { autoReview: true };
	if (filters.autoReview === false) return { autoReview: false, reason: "auto_review disabled" };

	const normAuthor = pr.author.trim().toLowerCase();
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
