import type { PrCommentEntry, PrCommentsSnapshot } from "../state.ts";

export interface RawGitHubReviewRequestEntry {
	readonly __typename?: string;
	readonly login?: string;
	readonly slug?: string;
	readonly name?: string;
}

/**
 * Extract unique GitHub user logins from `gh pr list --json reviewRequests`.
 * Team review requests (which have `slug`/`name` instead of `login`) are omitted.
 */
export function extractRequestedReviewers(
	reviewRequests: readonly RawGitHubReviewRequestEntry[] | undefined,
): string[] {
	if (!Array.isArray(reviewRequests) || reviewRequests.length === 0) return [];
	const seen = new Set<string>();
	const users: string[] = [];
	for (const req of reviewRequests) {
		const login = typeof req?.login === "string" ? req.login.trim() : "";
		if (!login) continue;
		const norm = login.toLowerCase();
		if (seen.has(norm)) continue;
		seen.add(norm);
		users.push(login);
	}
	return users;
}

export interface RawGitHubReviewEntry {
	readonly author?: { readonly login?: string } | null;
	readonly state?: string;
	readonly submittedAt?: string;
}

/**
 * Extract unique reviewer logins whose latest decisive GitHub review state is `APPROVED`.
 * Follow-up `COMMENTED` or `PENDING` reviews do not clear an earlier approval;
 * a later `CHANGES_REQUESTED` or `DISMISSED` from the same reviewer does.
 */
export function extractApproversFromReviews(
	reviews: readonly RawGitHubReviewEntry[] | undefined,
	prAuthor?: string,
): string[] {
	if (!Array.isArray(reviews) || reviews.length === 0) return [];
	const normalizedPrAuthor = prAuthor?.trim().toLowerCase();
	const indexed = reviews.map((r, index) => ({
		review: r,
		index,
		ts: r?.submittedAt ? Date.parse(r.submittedAt) : Number.NaN,
	}));
	indexed.sort((a, b) => {
		const aValid = Number.isFinite(a.ts);
		const bValid = Number.isFinite(b.ts);
		if (aValid && bValid && a.ts !== b.ts) return a.ts - b.ts;
		return a.index - b.index;
	});

	const latestByReviewer = new Map<string, { login: string; state: string }>();
	for (const { review } of indexed) {
		const login = typeof review?.author?.login === "string" ? review.author.login.trim() : "";
		const state = typeof review?.state === "string" ? review.state.toUpperCase() : "";
		if (!login || !state) continue;
		const key = login.toLowerCase();
		if (normalizedPrAuthor && key === normalizedPrAuthor) continue;
		if (state === "APPROVED" || state === "CHANGES_REQUESTED" || state === "DISMISSED") {
			latestByReviewer.delete(key);
			latestByReviewer.set(key, { login, state });
		}
	}

	const approvers: string[] = [];
	for (const entry of latestByReviewer.values()) {
		if (entry.state === "APPROVED") approvers.push(entry.login);
	}
	return approvers;
}

export interface RawPrViewComments {
	readonly comments?: ReadonlyArray<{
		readonly id?: string;
		readonly author?: { readonly login?: string };
		readonly body?: string;
		readonly createdAt?: string;
		readonly url?: string;
	}>;
	readonly reviews?: ReadonlyArray<{
		readonly id?: string;
		readonly author?: { readonly login?: string };
		readonly state?: string;
		readonly body?: string;
		readonly submittedAt?: string;
		readonly url?: string;
	}>;
}

export interface RawInlineReviewComment {
	readonly id?: number | string;
	readonly user?: { readonly login?: string };
	readonly body?: string;
	readonly path?: string;
	readonly line?: number | null;
	readonly original_line?: number | null;
	readonly created_at?: string;
	readonly in_reply_to_id?: number | string | null;
	readonly html_url?: string;
}

export function parsePaginatedJsonArray<T>(stdout: string): T[] {
	const trimmed = stdout.trim();
	if (!trimmed) return [];
	// `gh api --paginate` concatenates JSON arrays when multiple pages exist: `[...][...]`
	const normalized = trimmed.replace(/\]\s*\[/g, ",");
	const parsed = JSON.parse(normalized);
	return Array.isArray(parsed) ? (parsed as T[]) : [];
}

export interface ReviewThreadMeta {
	readonly threadId: string;
	readonly isResolved: boolean;
	readonly isOutdated: boolean;
}

export function extractReviewThreadMap(graphqlStdout: string): Map<number, ReviewThreadMeta> {
	const map = new Map<number, ReviewThreadMeta>();
	if (!graphqlStdout.trim()) return map;
	try {
		const parsed = JSON.parse(graphqlStdout) as {
			data?: {
				repository?: {
					pullRequest?: {
						reviewThreads?: {
							nodes?: Array<{
								id?: string;
								isResolved?: boolean;
								isOutdated?: boolean;
								comments?: {
									nodes?: Array<{ databaseId?: number | null }>;
								};
							}>;
						};
					};
				};
			};
		};
		const nodes = parsed.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
		for (const node of nodes) {
			if (!node?.id) continue;
			const meta: ReviewThreadMeta = {
				threadId: node.id,
				isResolved: Boolean(node.isResolved),
				isOutdated: Boolean(node.isOutdated),
			};
			for (const c of node.comments?.nodes ?? []) {
				if (typeof c?.databaseId === "number" && Number.isFinite(c.databaseId)) {
					map.set(c.databaseId, meta);
				}
			}
		}
	} catch {
		// Soft-fail on malformed GraphQL output
	}
	return map;
}

export function parsePrCommentsSnapshot(
	view: RawPrViewComments,
	inlineComments: readonly RawInlineReviewComment[],
	fetchedAt = Date.now(),
	threadMap?: ReadonlyMap<number, ReviewThreadMeta>,
): PrCommentsSnapshot {
	const entries: PrCommentEntry[] = [];

	for (let i = 0; i < (view.comments ?? []).length; i++) {
		const c = view.comments![i]!;
		const body = (c.body ?? "").trim();
		if (!body) continue;
		entries.push({
			id: c.id ?? `issue-${i}`,
			kind: "issue_comment",
			author: c.author?.login ?? "unknown",
			body,
			createdAt: c.createdAt ?? "",
			...(c.url !== undefined ? { url: c.url } : {}),
		});
	}

	for (let i = 0; i < (view.reviews ?? []).length; i++) {
		const r = view.reviews![i]!;
		const body = (r.body ?? "").trim();
		const state = r.state ?? "COMMENTED";
		// Skip empty COMMENTED review wrappers (their inline comments are shown individually)
		if (!body && state === "COMMENTED") continue;
		entries.push({
			id: r.id ?? `review-${i}`,
			kind: "review",
			author: r.author?.login ?? "unknown",
			body: body || `Submitted review: ${state}`,
			createdAt: r.submittedAt ?? "",
			state,
			...(r.url !== undefined ? { url: r.url } : {}),
		});
	}

	for (let i = 0; i < inlineComments.length; i++) {
		const ic = inlineComments[i]!;
		const body = (ic.body ?? "").trim();
		if (!body) continue;
		const line =
			typeof ic.line === "number" ? ic.line : typeof ic.original_line === "number" ? ic.original_line : undefined;
		const numericId =
			typeof ic.id === "number" ? ic.id : typeof ic.id === "string" && /^\d+$/.test(ic.id) ? Number(ic.id) : undefined;
		const threadMeta = numericId !== undefined ? threadMap?.get(numericId) : undefined;
		entries.push({
			id: ic.id !== undefined ? String(ic.id) : `inline-${i}`,
			kind: "review_comment",
			author: ic.user?.login ?? "unknown",
			body,
			createdAt: ic.created_at ?? "",
			...(ic.path !== undefined ? { path: ic.path } : {}),
			...(line !== undefined ? { line } : {}),
			...(ic.in_reply_to_id != null ? { inReplyToId: String(ic.in_reply_to_id) } : {}),
			...(numericId !== undefined ? { databaseId: numericId } : {}),
			...(threadMeta
				? {
						threadId: threadMeta.threadId,
						isResolved: threadMeta.isResolved,
						isOutdated: threadMeta.isOutdated,
					}
				: {}),
			...(ic.html_url !== undefined ? { url: ic.html_url } : {}),
		});
	}

	entries.sort((a, b) => {
		const ta = a.createdAt ? Date.parse(a.createdAt) : 0;
		const tb = b.createdAt ? Date.parse(b.createdAt) : 0;
		if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
		return a.id.localeCompare(b.id);
	});

	return { fetchedAt, comments: entries };
}
