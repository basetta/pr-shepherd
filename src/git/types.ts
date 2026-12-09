import type {
	CiOverallStatus,
	InlineReviewComment,
	MergeMethod,
	PrCiStatus,
	PrCommentsSnapshot,
	ReviewEvent,
} from "../state.ts";

export interface GitHubPrSummary {
	readonly number: number;
	readonly title: string;
	readonly author: string;
	readonly url: string;
	readonly baseRefName: string;
	readonly headRefName: string;
	readonly headRefOid: string;
	readonly isDraft: boolean;
	readonly createdAt?: string;
	readonly updatedAt: string;
	readonly ciOverall?: CiOverallStatus;
	readonly ciFailedCount?: number;
	readonly ciFailedNames?: readonly string[];
	readonly mergeable?: string;
	readonly mergeStateStatus?: string;
	readonly reviewDecision?: string;
	readonly approvedBy?: readonly string[];
	readonly requestedReviewers?: readonly string[];
	readonly labels?: readonly string[];
	readonly commentCount?: number;
}

export interface RebasePrResult {
	readonly status: "rebased" | "up_to_date" | "conflict";
	readonly headSha: string;
	readonly output: string;
	readonly pushed?: boolean;
	readonly conflictFiles?: readonly string[];
}

export interface PrDiffResult {
	readonly mode: "full" | "incremental";
	readonly range: string;
	readonly commits?: string;
	readonly changedFiles: string;
	readonly diff: string;
	readonly truncated: boolean;
	readonly excludedFiles?: readonly string[];
	readonly filterPath?: string;
}

export interface PushPrChangesResult {
	readonly pushedSha: string;
	readonly committed: boolean;
	readonly forcePushed?: boolean;
	readonly output: string;
}

export interface WorktreeChangesResult {
	readonly worktreePath: string;
	readonly baseHeadSha: string;
	readonly currentHeadSha: string;
	readonly hasChanges: boolean;
	readonly localCommits: readonly { readonly sha: string; readonly subject: string }[];
	readonly statusShort: string;
	readonly diffStat: string;
	readonly diff: string;
	readonly untrackedFiles: readonly string[];
	readonly truncated: boolean;
	readonly source: "worktree" | "pushed_commit" | "none";
	readonly note?: string;
}

export type GitHubPrState = "OPEN" | "CLOSED" | "MERGED" | "UNKNOWN";

export interface RerunCiResult {
	readonly rerunIds: readonly string[];
	readonly failed: readonly { readonly runId: string; readonly error: string }[];
}

export interface EnsureRepoWorktreeResult {
	readonly worktreePath: string;
	readonly baseSha: string;
}

export interface CreatePrFromWorktreeResult {
	readonly branch: string;
	readonly pushedSha: string;
	readonly committed: boolean;
	readonly url: string;
	readonly number?: number;
	readonly title: string;
	readonly draft: boolean;
	readonly output: string;
}

export interface GitHubAdapter {
	resolveOwnerRepo(localRepoPath: string): Promise<string>;
	getViewerLogin?(localRepoPath: string, options?: { readonly signal?: AbortSignal }): Promise<string | undefined>;
	listOpenPrs(
		localRepoPath: string,
		options?: { readonly limit?: number; readonly signal?: AbortSignal },
	): Promise<GitHubPrSummary[]>;
	getPrState?(
		localRepoPath: string,
		prNumber: number,
		options?: { readonly signal?: AbortSignal },
	): Promise<GitHubPrState>;
	ensureWorktree(options: {
		readonly localRepoPath: string;
		readonly ownerRepo: string;
		readonly prNumber: number;
		readonly headSha: string;
		readonly baseRef: string;
		readonly worktreesDir: string;
		readonly signal?: AbortSignal;
	}): Promise<string>;
	resolveDefaultBranch?(localRepoPath: string, options?: { readonly signal?: AbortSignal }): Promise<string>;
	ensureRepoWorktree?(options: {
		readonly localRepoPath: string;
		readonly ownerRepo: string;
		readonly runId: string;
		readonly baseBranch: string;
		readonly worktreesDir: string;
		readonly signal?: AbortSignal;
	}): Promise<EnsureRepoWorktreeResult>;
	createPrFromWorktree?(options: {
		readonly worktreePath: string;
		readonly baseBranch: string;
		readonly baseSha: string;
		readonly branchName: string;
		readonly commitMessage: string;
		readonly title: string;
		readonly body: string;
		readonly draft?: boolean;
	}): Promise<CreatePrFromWorktreeResult>;
	getPrDiff(options: {
		readonly worktreePath: string;
		readonly baseRef: string;
		readonly headSha: string;
		readonly sinceSha?: string;
		readonly maxBytes?: number;
		readonly path?: string;
		readonly includeLockfiles?: boolean;
	}): Promise<PrDiffResult>;
	getPrChecksAndComments(localRepoPath: string, prNumber: number, ownerRepo?: string): Promise<string>;
	getPrCiStatus?(
		localRepoPath: string,
		prNumber: number,
		options?: { readonly includeLogs?: boolean },
	): Promise<PrCiStatus>;
	rerunFailedCiJobs?(options: {
		readonly localRepoPath: string;
		readonly runIds: readonly string[];
	}): Promise<RerunCiResult>;
	getPrComments?(localRepoPath: string, ownerRepo: string, prNumber: number): Promise<PrCommentsSnapshot>;
	replyToPrComment?(options: {
		readonly localRepoPath: string;
		readonly ownerRepo: string;
		readonly prNumber: number;
		readonly commentId?: number;
		readonly body: string;
	}): Promise<string>;
	setReviewThreadResolved?(options: {
		readonly localRepoPath: string;
		readonly threadId: string;
		readonly resolved: boolean;
	}): Promise<{ readonly threadId: string; readonly isResolved: boolean }>;
	postReview(options: {
		readonly localRepoPath: string;
		readonly ownerRepo?: string;
		readonly prNumber: number;
		readonly headSha?: string;
		readonly event: ReviewEvent;
		readonly body: string;
		readonly comments?: readonly InlineReviewComment[];
	}): Promise<string>;
	pushPrChanges(options: {
		readonly worktreePath: string;
		readonly headRef: string;
		readonly baseHeadSha: string;
		readonly commitMessage: string;
		readonly forceWithLease?: boolean;
	}): Promise<PushPrChangesResult>;
	closePr?(options: {
		readonly localRepoPath: string;
		readonly prNumber: number;
		readonly comment?: string;
		readonly deleteBranch?: boolean;
	}): Promise<string>;
	mergePr?(options: {
		readonly localRepoPath: string;
		readonly prNumber: number;
		readonly method: MergeMethod;
		readonly auto?: boolean;
		readonly deleteBranch?: boolean;
	}): Promise<string>;
	rebasePrBranch?(options: {
		readonly worktreePath: string;
		readonly baseRef: string;
		readonly headRef: string;
		readonly expectedHeadSha: string;
		readonly push?: boolean;
	}): Promise<RebasePrResult>;
	resetWorktree?(options: { readonly worktreePath: string; readonly targetSha: string }): Promise<void>;
	removeWorktree?(options: { readonly localRepoPath: string; readonly worktreePath: string }): Promise<void>;
}
