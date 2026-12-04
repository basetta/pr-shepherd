import crypto from "node:crypto";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	defineDoc,
	defineSignal,
	type ConversationId,
	type JsonObject,
	type ModelRef,
	type TaskId,
} from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";

export type FindingSeverity = "critical" | "major" | "minor" | "question";
export type FindingStatus = "open" | "resolved" | "dismissed";
export type ReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
export type MergeMethod = "squash" | "merge" | "rebase";
export type ApprovalKind = "review" | "push" | "create_pr";
export type PrLifecycleStatus = "queued" | "reviewing" | "reviewed" | "closed";
export type RepoRunStatus = "queued" | "running" | "completed" | "failed" | "aborted";
export type CiOverallStatus = "pass" | "fail" | "pending" | "none" | "unknown";
export type CiCheckBucket = "pass" | "fail" | "pending" | "skipping" | "cancel" | "unknown";

export type InlineReviewComment = {
	path: string;
	line: number;
	body: string;
};

export type PrCiCheck = {
	name: string;
	bucket: CiCheckBucket;
	state: string;
	workflow?: string;
	link?: string;
	description?: string;
	runId?: string;
	jobId?: string;
	failureLog?: string;
};

export type PrCiStatus = {
	overall: CiOverallStatus;
	total: number;
	passed: number;
	failed: number;
	pending: number;
	checks: PrCiCheck[];
	fetchedAt: number;
	error?: string;
};

export type PrCommentKind = "issue_comment" | "review" | "review_comment";

export type PrCommentEntry = {
	id: string;
	kind: PrCommentKind;
	author: string;
	body: string;
	createdAt: string;
	state?: string;
	path?: string;
	line?: number;
	inReplyToId?: string;
	databaseId?: number;
	threadId?: string;
	isResolved?: boolean;
	isOutdated?: boolean;
	url?: string;
};

export type PrCommentsSnapshot = {
	fetchedAt: number;
	comments: PrCommentEntry[];
	error?: string;
};

export type WatchedRepo = {
	ownerRepo: string;
	localPath: string;
	addedAt: number;
};

export type TrackedPrRef = {
	key: string;
	ownerRepo: string;
	localRepoPath: string;
	number: number;
	conversationId: ConversationId;
	title: string;
	author: string;
	url: string;
	baseRef: string;
	headRef: string;
	headSha: string;
	isDraft: boolean;
	worktreePath: string;
	createdAt?: string;
	updatedAt: string;
	lastSubmittedSha?: string;
	ciOverall?: CiOverallStatus;
	ciFailedCount?: number;
	ciFailedNames?: string[];
	mergeable?: string;
	mergeStateStatus?: string;
	reviewDecision?: string;
	approvedBy?: string[];
	requestedReviewers?: string[];
	labels?: string[];
	commentCount?: number;
	lastSeenCommentCount?: number;
	hasUnreadComments?: boolean;
	/** Signature of the last (headSha + sorted failed check names) auto-investigated for CI failure. */
	lastAutoInvestigatedCiKey?: string;
};

export type TrackedRepoRunRef = {
	id: string;
	ownerRepo: string;
	localRepoPath: string;
	conversationId: ConversationId;
	baseBranch: string;
	baseSha: string;
	worktreePath: string;
	skills: string[];
	prompt: string;
	createdAt: number;
	updatedAt: number;
	status: RepoRunStatus;
	createdPrUrl?: string;
};

export type ShepherdRegistryState = {
	repos: Record<string, WatchedRepo>;
	prs: Record<string, TrackedPrRef>;
	repoRuns?: Record<string, TrackedRepoRunRef>;
	viewerLogin?: string;
	defaultModel?: ModelRef;
	thinkingLevel?: ModelThinkingLevel;
	postComments?: boolean;
	budget?: {
		maxCostPerPr?: number;
		maxCostPerRun?: number;
		maxDailyCost?: number;
		maxSessionCost?: number;
	};
	dailySpend?: {
		date: string;
		baselineSessionCostUsd: number;
	};
	pollerTaskId?: TaskId;
	pollCycle: number;
	lastPollAt?: number;
	lastPollError?: string;
};

export type PrFinding = {
	id: string;
	severity: FindingSeverity;
	file?: string;
	line?: number;
	title: string;
	details: string;
	status: FindingStatus;
	userResponse?: string;
	agentResponse?: string;
};

export type PostedReview = {
	sha: string;
	event: ReviewEvent;
	body: string;
	postedAt: number;
};

export type PushedCommit = {
	sha: string;
	commitMessage: string;
	summary: string;
	pushedAt: number;
};

export type PrState = {
	key: string;
	ownerRepo: string;
	localRepoPath: string;
	number: number;
	title: string;
	author: string;
	url: string;
	baseRef: string;
	headRef: string;
	headSha: string;
	isDraft?: boolean;
	labels?: string[];
	worktreePath: string;
	createdAt?: string;
	lastReviewedSha?: string;
	status: PrLifecycleStatus;
	summary?: string;
	findings: PrFinding[];
	postedReviews: PostedReview[];
	pushedCommits?: PushedCommit[];
	ciStatus?: PrCiStatus;
	mergeable?: string;
	mergeStateStatus?: string;
	reviewDecision?: string;
	approvedBy?: string[];
	requestedReviewers?: string[];
	commentCount?: number;
	hasUnreadComments?: boolean;
	commentsSnapshot?: PrCommentsSnapshot;
	forkedFromPrKey?: string;
	/** Temporary one-time opt-in allowing `post_github_review` (still approval-gated) even when `post_comments = false`. */
	allowOneTimePostReview?: boolean;
};

export type CreatedPrInfo = {
	number?: number;
	url: string;
	branch: string;
	title: string;
	draft?: boolean;
	createdAt: number;
};

export type StoredLoadedSkill = {
	name: string;
	description: string;
	baseDir: string;
	filePath: string;
	body: string;
};

export type RepoRunState = {
	id: string;
	ownerRepo: string;
	localRepoPath: string;
	baseBranch: string;
	baseSha: string;
	worktreePath: string;
	skills: string[];
	loadedSkills?: StoredLoadedSkill[];
	taskPrompt: string;
	createdAt: number;
	updatedAt: number;
	status: RepoRunStatus;
	summary?: string;
	reportMarkdown?: string;
	findings: PrFinding[];
	createdPr?: CreatedPrInfo;
};

/** Session-scoped index of watched local repositories, tracked PR conversations, and the poller task. */
export const ShepherdRegistryDoc = defineDoc<ShepherdRegistryState>({
	kind: "pr-shepherd.registry",
	version: 1,
	scope: "session",
	initial: () => ({
		repos: {},
		prs: {},
		pollCycle: 0,
	}),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

/** Conversation-scoped durable review state, rewindable and copied as-of when a PR thread is forked. */
export const PrStateDoc = defineDoc<PrState>({
	kind: "pr-shepherd.pr-state",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({
		key: "",
		ownerRepo: "",
		localRepoPath: "",
		number: 0,
		title: "",
		author: "",
		url: "",
		baseRef: "",
		headRef: "",
		headSha: "",
		worktreePath: "",
		status: "queued",
		findings: [],
		postedReviews: [],
		pushedCommits: [],
	}),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 10,
});

/** Conversation-scoped durable state for repository-level agent runs. */
export const RepoRunDoc = defineDoc<RepoRunState>({
	kind: "pr-shepherd.repo-run",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({
		id: "",
		ownerRepo: "",
		localRepoPath: "",
		baseBranch: "",
		baseSha: "",
		worktreePath: "",
		skills: [],
		taskPrompt: "",
		createdAt: 0,
		updatedAt: 0,
		status: "queued",
		findings: [],
	}),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 10,
});

/** Human approval signal that gates `post_github_review` inside ToolTask.beforeTool. */
export const PostReviewApproval = defineSignal({
	name: "pr-shepherd.post-review-approval",
	version: 1,
	schema: obj({
		allow: bool(),
		note: opt(str()),
		overrideEvent: opt(str()),
		overrideBody: opt(str()),
	}),
});

/** Human approval signal that gates `push_pr_changes` inside ToolTask.beforeTool. */
export const PushChangesApproval = defineSignal({
	name: "pr-shepherd.push-changes-approval",
	version: 1,
	schema: obj({
		allow: bool(),
		note: opt(str()),
		overrideCommitMessage: opt(str()),
	}),
});

/** Human approval signal that gates `create_github_pr` inside ToolTask.beforeTool for repo runs. */
export const CreatePrApproval = defineSignal({
	name: "pr-shepherd.create-pr-approval",
	version: 1,
	schema: obj({
		allow: bool(),
		note: opt(str()),
		overrideBranch: opt(str()),
		overrideCommitMessage: opt(str()),
		overrideTitle: opt(str()),
		overrideBody: opt(str()),
		overrideDraft: opt(bool()),
	}),
});

/** Wakes the sleeping background PR poller task immediately when the user asks to poll now. */
export const PollNowSignal = defineSignal({
	name: "pr-shepherd.poll-now",
	version: 1,
	schema: obj({
		reason: str(),
	}),
});

export function makePrKey(ownerRepo: string, number: number): string {
	return `${ownerRepo}#${number}`;
}

export function pollSignalKey(cycle: number): string {
	return `poll-cycle-${cycle}`;
}

/** Stable signal key derived from canonical tool arguments so identical drafts share one approval decision. */
export function approvalSignalKey(args: JsonObject): string {
	const canonical = canonicalJson(args);
	return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	const keys = Object.keys(value as Record<string, unknown>).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}
