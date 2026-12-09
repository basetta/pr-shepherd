// Barrel: the git/GitHub helpers live in src/git/*. Import from here to keep paths stable.

export { extractFailureLogSnippet, parseActionsRunAndJob, summarizeStatusCheckRollup } from "./git/ci.ts";
export type {
	RawGitHubReviewEntry,
	RawGitHubReviewRequestEntry,
	RawInlineReviewComment,
	RawPrViewComments,
	ReviewThreadMeta,
} from "./git/comments.ts";
export {
	extractApproversFromReviews,
	extractRequestedReviewers,
	extractReviewThreadMap,
	parsePrCommentsSnapshot,
} from "./git/comments.ts";
export {
	DEFAULT_GH_TIMEOUT_MS,
	DEFAULT_GIT_LOCAL_TIMEOUT_MS,
	DEFAULT_GIT_NETWORK_TIMEOUT_MS,
	DEFAULT_MAX_OPEN_PRS,
	isGitRemoteAuthError,
	openExternalUrl,
	runCmd,
} from "./git/exec.ts";
export { createCliGitHubAdapter } from "./git/github-adapter.ts";
export type { LoadRepoGuidelinesOptions } from "./git/guidelines.ts";
export { loadRepoGuidelines } from "./git/guidelines.ts";
export type {
	CreatePrFromWorktreeResult,
	EnsureRepoWorktreeResult,
	GitHubAdapter,
	GitHubPrState,
	GitHubPrSummary,
	PrDiffResult,
	PushPrChangesResult,
	RebasePrResult,
	RerunCiResult,
	WorktreeChangesResult,
} from "./git/types.ts";
export type { WorktreeGcResult } from "./git/worktree.ts";
export { inspectWorktreeChanges, isNoisyDiffFile, pruneOrphanWorktreesOnDisk } from "./git/worktree.ts";
