// Characterization ("golden") test for the Detail and Repo Inspector renderers.
// It hashes the full ANSI output for a matrix of tabs, layouts, searches, and scroll offsets.
// If you change rendering ON PURPOSE, regenerate the hashes with:
//   UPDATE_GOLDEN=1 node --test test/tui-render-golden.test.ts
// and copy the printed object into GOLDEN below.
process.env.TZ = "UTC";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { ConversationId, ModelRef } from "@earendil-works/pi-durable";
import type { PrSummaryRow, RepoRunSummaryRow } from "../src/shepherd.ts";
import type { DiscoveredSkill } from "../src/skills.ts";
import type { PrFinding, PrState, TrackedPrRef, WatchedRepo } from "../src/state.ts";
import type { RepoDetailTab } from "../src/tui/types.ts";
import type { DetailLinesMeta, DetailSnapshot, DetailTab } from "../src/tui.ts";
import { renderDetailPane, renderRepoDetailPane } from "../src/tui.ts";

const MODEL: ModelRef = { provider: "anthropic", modelId: "claude-sonnet-4-5" };
const NOW = 1_700_000_100_000;

const hash = (lines: readonly string[]) => createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);

const multiFileDiff = [
	"diff --git a/src/a.ts b/src/a.ts",
	"index 111..222 100644",
	"--- a/src/a.ts",
	"+++ b/src/a.ts",
	"@@ -1,3 +1,4 @@",
	" const keep = 1;",
	"-const old = 2;",
	"+const fresh = 2;",
	"+export const alpha = 1;",
	"diff --git a/src/b.ts b/src/b.ts",
	"new file mode 100644",
	"@@ -0,0 +1,2 @@",
	"+export function verifyToken() { return true; }",
	"+// a rather long line that should be clipped when the terminal is narrow enough to need clipping here",
].join("\n");

const findings: PrFinding[] = [
	{
		id: "F1",
		severity: "critical",
		title: "Debug bypass in middleware",
		file: "src/a.ts",
		line: 4,
		details: "Allows access when **X-Debug** is set.\n\n- check `verifyToken()`\n- add tests",
		status: "open",
		userResponse: "Can you point at the exact branch?",
		agentResponse: "It is the `if (debug)` branch in `src/a.ts`.",
	},
	{ id: "F2", severity: "minor", title: "Naming", details: "Rename `fresh`.", status: "resolved" },
	{
		id: "F3",
		severity: "question",
		title: "Why?",
		file: "src/b.ts",
		details: "Is this intended?",
		status: "dismissed",
	},
	{
		id: "F4",
		severity: "major",
		title: "Missing guard",
		file: "src/b.ts",
		line: 2,
		details: "Needs a null check.",
		status: "open",
	},
];

const ref: TrackedPrRef = {
	key: "acme/web#7",
	ownerRepo: "acme/web",
	localRepoPath: "/tmp/acme-web",
	number: 7,
	conversationId: 7 as ConversationId,
	title: "Refactor auth",
	author: "alice",
	url: "https://github.com/acme/web/pull/7",
	baseRef: "main",
	headRef: "feat/auth",
	headSha: "abcdef1234567890",
	isDraft: false,
	worktreePath: "/tmp/wt-7",
	updatedAt: "2026-12-01T10:00:00Z",
	ciOverall: "fail",
	ciFailedCount: 1,
	commentCount: 3,
	hasUnreadComments: true,
};
const prState: PrState = {
	key: ref.key,
	ownerRepo: ref.ownerRepo,
	localRepoPath: ref.localRepoPath,
	number: 7,
	title: ref.title,
	author: ref.author,
	url: ref.url,
	baseRef: "main",
	headRef: "feat/auth",
	headSha: ref.headSha,
	worktreePath: ref.worktreePath,
	status: "reviewed",
	findings,
	postedReviews: [],
};
const row: PrSummaryRow = { ref, state: prState, busy: false, awaitingApproval: false };

const detail: DetailSnapshot = {
	prKey: ref.key,
	summary: "Two serious problems found in the auth refactor; see findings below for the full list.",
	findings,
	recentMessages: [
		{ role: "user", text: "Please review this PR." },
		{ role: "assistant", text: "Reviewing `src/a.ts` now.\n\n- one\n- two" },
		{ role: "tool", text: "grep_files ok", toolName: "grep_files", durationMs: 120 },
	],
	prDiff: {
		mode: "full",
		range: "main...abcdef1",
		commits: "abc1234 Refactor auth\ndef5678 Add tests",
		changedFiles: "src/a.ts | 3 ++-\nsrc/b.ts | 2 ++",
		diff: multiFileDiff,
		truncated: false,
	},
	agentChanges: {
		worktreePath: "/tmp/wt-7",
		baseHeadSha: "abcdef1234567890",
		currentHeadSha: "abcdef1234567890",
		hasChanges: true,
		localCommits: [],
		statusShort: " M src/a.ts\n?? src/new.ts",
		diffStat: "1 file changed",
		diff: multiFileDiff,
		untrackedFiles: ["src/new.ts"],
		truncated: false,
		source: "worktree",
	},
	ciStatus: {
		overall: "fail",
		total: 3,
		passed: 1,
		failed: 1,
		pending: 1,
		fetchedAt: 1_700_000_000_000,
		checks: [
			{ name: "lint", bucket: "pass", state: "SUCCESS", workflow: "CI" },
			{
				name: "unit",
				bucket: "fail",
				state: "FAILURE",
				workflow: "CI",
				failureLog: "FAIL test/auth.test.ts\n  expected true to be false\nat line 12",
			},
			{ name: "e2e", bucket: "pending", state: "IN_PROGRESS", workflow: "CI" },
		],
	},
	commentsSnapshot: {
		fetchedAt: 1_700_000_000_000,
		comments: [
			{ id: "1", kind: "issue_comment", author: "alice", body: "Looks close!", createdAt: "2026-12-01T11:00:00Z" },
			{
				id: "2",
				kind: "review_comment",
				author: "bob",
				body: "Guard zero backoff.",
				createdAt: "2026-12-01T11:05:00Z",
				path: "src/a.ts",
				line: 4,
			},
			{
				id: "3",
				kind: "review",
				author: "carol",
				state: "CHANGES_REQUESTED",
				body: "Add jitter.",
				createdAt: "2026-12-01T11:10:00Z",
			},
		],
	},
};

const repo: WatchedRepo = { ownerRepo: "acme/web", localPath: "/repos/web", addedAt: NOW - 60_000 };
const runRow: RepoRunSummaryRow = {
	ref: {
		id: "run-a1b2c3",
		ownerRepo: "acme/web",
		localRepoPath: "/repos/web",
		conversationId: 77 as ConversationId,
		baseBranch: "main",
		baseSha: "abcdef1234567890",
		worktreePath: "/tmp/wt/run-a1b2c3",
		skills: ["security-audit"],
		prompt: "Audit authentication middleware",
		createdAt: NOW - 120_000,
		updatedAt: NOW - 30_000,
		status: "completed",
	},
	state: {
		id: "run-a1b2c3",
		ownerRepo: "acme/web",
		localRepoPath: "/repos/web",
		baseBranch: "main",
		baseSha: "abcdef1234567890",
		worktreePath: "/tmp/wt/run-a1b2c3",
		skills: ["security-audit"],
		taskPrompt: "Audit authentication middleware",
		createdAt: NOW - 120_000,
		updatedAt: NOW - 30_000,
		status: "completed",
		summary: "Found 2 issues in the auth middleware; details below.",
		reportMarkdown: "## Audit Summary\n\nCheck `src/auth.ts`.\n\n- item one\n- item two",
		findings,
	},
	usage: {
		inputTokens: 2000,
		outputTokens: 500,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 2500,
		totalCost: 0.042,
		byModel: [],
	},
	busy: false,
	awaitingApproval: true,
	approvalKind: "create_pr",
};
const skills: DiscoveredSkill[] = [
	{
		name: "security-audit",
		description: "Inspect auth boundaries",
		filePath: "/r/.agents/skills/sa/SKILL.md",
		baseDir: "/r/.agents/skills/sa",
		source: "repo",
		isDefault: true,
	},
];
const runDetail = {
	runId: "run-a1b2c3",
	ownerRepo: "acme/web",
	model: MODEL,
	usage: runRow.usage,
	state: runRow.state,
	pendingApproval: {
		kind: "create_pr" as const,
		taskId: 901 as never,
		conversationId: 77 as ConversationId,
		prKey: "acme/web#run-a1b2c3",
		runId: "run-a1b2c3",
		ownerRepo: "acme/web",
		prNumber: 0,
		prTitle: "fix(auth): remove debug bypass",
		signalKey: "sig",
		event: "CREATE_PR" as const,
		body: "Removes bypass.\n\n- detail",
		commitMessage: "fix(auth): remove debug bypass",
		branchName: "shepherd/fix-auth",
		baseBranch: "main",
		prDraft: true,
	},
	recentMessages: [
		{ role: "user" as const, text: "Audit it." },
		{ role: "assistant" as const, text: "Investigated src/auth.ts and drafted a fix." },
	],
	agentChanges: { ...detail.agentChanges!, worktreePath: "/tmp/wt/run-a1b2c3" },
};

function computeAll(): Record<string, string> {
	const out: Record<string, string> = {};
	const tabs: DetailTab[] = ["findings", "draft", "transcript", "changes", "ci", "comments"];
	for (const cols of [100, 70]) {
		for (const tab of tabs) {
			for (const sub of tab === "changes" ? (["pr-diff", "agent-edits"] as const) : (["pr-diff"] as const)) {
				for (const layout of tab === "changes" ? (["unified", "side-by-side"] as const) : (["unified"] as const)) {
					for (const q of [undefined, "verifyToken", "zzz-no-match"]) {
						for (const [fi, scroll] of [
							[0, 0],
							[1, 3],
						] as const) {
							let meta: DetailLinesMeta = { matchLines: [], sectionLines: [] };
							let reported = -1;
							const lines = renderDetailPane(
								row,
								detail,
								MODEL,
								new Map(),
								"⠋",
								NOW,
								tab,
								fi,
								0,
								scroll,
								cols,
								24,
								() => {},
								(n) => {
									reported = n;
								},
								sub,
								{
									searchQuery: q,
									activeMatchLine: q === "verifyToken" ? 3 : undefined,
									diffLayout: layout,
									selectedCommentIndex: 1,
									onLinesMeta: (m) => {
										meta = m;
									},
								},
							);
							out[`detail|${cols}|${tab}|${sub}|${layout}|${q ?? "-"}|${fi}.${scroll}`] = hash([
								...lines,
								JSON.stringify(meta),
								String(reported),
							]);
						}
					}
				}
			}
		}
	}
	const baseApproval = {
		conversationId: 7 as ConversationId,
		prKey: ref.key,
		prNumber: 7,
		prTitle: ref.title,
		signalKey: "sig",
		taskId: 5 as never,
	};
	const approvals = {
		review: {
			...baseApproval,
			kind: "review" as const,
			event: "COMMENT" as const,
			body: "Overall **good**, two nits.\n\n- first\n- second",
			inlineComments: [{ path: "src/a.ts", line: 4, body: "Use the   new helper here" }],
		},
		push: {
			...baseApproval,
			kind: "push" as const,
			event: "PUSH" as const,
			body: "Push fixes",
			commitMessage: "fix: apply review",
			headRef: "feat/auth",
			forceWithLease: true,
		},
	};
	for (const [name, approval] of Object.entries(approvals)) {
		for (const cols of [100, 70]) {
			for (const q of [undefined, "verifyToken"]) {
				for (const scroll of [0, 5]) {
					let meta: DetailLinesMeta = { matchLines: [], sectionLines: [] };
					let reported = -1;
					const pushDetail: DetailSnapshot = {
						...detail,
						pendingApproval: approval,
						agentChanges: {
							...detail.agentChanges!,
							localCommits: [{ sha: "1234567890abcdef", subject: "fix: apply review" }],
						},
					};
					const lines = renderDetailPane(
						row,
						pushDetail,
						MODEL,
						new Map(),
						"⠋",
						NOW,
						"draft",
						0,
						0,
						scroll,
						cols,
						30,
						() => {},
						(n) => {
							reported = n;
						},
						"pr-diff",
						{
							searchQuery: q,
							activeMatchLine: q ? 2 : undefined,
							onLinesMeta: (m) => {
								meta = m;
							},
						},
					);
					out[`detail|${cols}|draft+${name}|${q ?? "-"}|${scroll}`] = hash([
						...lines,
						JSON.stringify(meta),
						String(reported),
					]);
				}
			}
		}
	}
	const repoTabs: RepoDetailTab[] = ["prs", "runs", "approval", "live", "changes", "skills"];
	for (const cols of [110, 70]) {
		for (const tab of repoTabs) {
			for (const layout of tab === "changes" ? (["unified", "side-by-side"] as const) : (["unified"] as const)) {
				for (const q of [undefined, "verifyToken", "zzz-no-match"]) {
					for (const scroll of [0, 4]) {
						for (const withDetail of [true, false]) {
							let meta: DetailLinesMeta = { matchLines: [], sectionLines: [] };
							let reported = -1;
							const lines = renderRepoDetailPane({
								repo,
								tab,
								prRows: [row],
								runs: [runRow],
								skills,
								selectedPrIndex: 0,
								selectedRunIndex: 0,
								selectedFindingIndex: 1,
								selectedSkillIndex: 0,
								runDetail: withDetail ? runDetail : undefined,
								defaultModel: MODEL,
								diffLayout: layout,
								scrollOffset: scroll,
								spin: "⠋",
								now: NOW,
								cols,
								height: 24,
								setScrollOffset: (n) => {
									reported = n;
								},
								searchQuery: q,
								activeMatchLine: q === "verifyToken" ? 3 : undefined,
								onLinesMeta: (m) => {
									meta = m;
								},
							});
							out[`repo|${cols}|${tab}|${layout}|${q ?? "-"}|${scroll}|${withDetail}`] = hash([
								...lines,
								JSON.stringify(meta),
								String(reported),
							]);
						}
					}
				}
			}
		}
	}
	return out;
}

const GOLDEN: Record<string, string> = {
	"detail|100|findings|pr-diff|unified|-|0.0": "c08cc64b3232f6c5",
	"detail|100|findings|pr-diff|unified|-|1.3": "aa8d778c14b15f42",
	"detail|100|findings|pr-diff|unified|verifyToken|0.0": "0ef52a735ff1e055",
	"detail|100|findings|pr-diff|unified|verifyToken|1.3": "fd0421231873c7a0",
	"detail|100|findings|pr-diff|unified|zzz-no-match|0.0": "3bec1ededc8c1300",
	"detail|100|findings|pr-diff|unified|zzz-no-match|1.3": "481ab0140446279a",
	"detail|100|draft|pr-diff|unified|-|0.0": "e3a499b563829ec2",
	"detail|100|draft|pr-diff|unified|-|1.3": "e3a499b563829ec2",
	"detail|100|draft|pr-diff|unified|verifyToken|0.0": "db3e032becd1091c",
	"detail|100|draft|pr-diff|unified|verifyToken|1.3": "db3e032becd1091c",
	"detail|100|draft|pr-diff|unified|zzz-no-match|0.0": "83cbd36b7d6f7e87",
	"detail|100|draft|pr-diff|unified|zzz-no-match|1.3": "83cbd36b7d6f7e87",
	"detail|100|transcript|pr-diff|unified|-|0.0": "6e9a41d90305edeb",
	"detail|100|transcript|pr-diff|unified|-|1.3": "6e9a41d90305edeb",
	"detail|100|transcript|pr-diff|unified|verifyToken|0.0": "f4aed32dccd77bc7",
	"detail|100|transcript|pr-diff|unified|verifyToken|1.3": "f4aed32dccd77bc7",
	"detail|100|transcript|pr-diff|unified|zzz-no-match|0.0": "47c332165f0f0ae0",
	"detail|100|transcript|pr-diff|unified|zzz-no-match|1.3": "47c332165f0f0ae0",
	"detail|100|changes|pr-diff|unified|-|0.0": "0fa93dd234d8b996",
	"detail|100|changes|pr-diff|unified|-|1.3": "2dee9c00aef33104",
	"detail|100|changes|pr-diff|unified|verifyToken|0.0": "b49e2423cf063cdf",
	"detail|100|changes|pr-diff|unified|verifyToken|1.3": "a6693a52e69b6e47",
	"detail|100|changes|pr-diff|unified|zzz-no-match|0.0": "67ba77a284379a0e",
	"detail|100|changes|pr-diff|unified|zzz-no-match|1.3": "e49d382f807a7a72",
	"detail|100|changes|pr-diff|side-by-side|-|0.0": "970916fa852efc38",
	"detail|100|changes|pr-diff|side-by-side|-|1.3": "8e11e1019158a50c",
	"detail|100|changes|pr-diff|side-by-side|verifyToken|0.0": "89c293906ccc4679",
	"detail|100|changes|pr-diff|side-by-side|verifyToken|1.3": "117b54a5e885a250",
	"detail|100|changes|pr-diff|side-by-side|zzz-no-match|0.0": "9673b50195cda202",
	"detail|100|changes|pr-diff|side-by-side|zzz-no-match|1.3": "5e61d21c040c644a",
	"detail|100|changes|agent-edits|unified|-|0.0": "f3759b4ce9e073b7",
	"detail|100|changes|agent-edits|unified|-|1.3": "f3759b4ce9e073b7",
	"detail|100|changes|agent-edits|unified|verifyToken|0.0": "8aa8c3e3f2c34e2f",
	"detail|100|changes|agent-edits|unified|verifyToken|1.3": "8aa8c3e3f2c34e2f",
	"detail|100|changes|agent-edits|unified|zzz-no-match|0.0": "8f994f6959867e3f",
	"detail|100|changes|agent-edits|unified|zzz-no-match|1.3": "8f994f6959867e3f",
	"detail|100|changes|agent-edits|side-by-side|-|0.0": "20dcc7f6e105f810",
	"detail|100|changes|agent-edits|side-by-side|-|1.3": "20dcc7f6e105f810",
	"detail|100|changes|agent-edits|side-by-side|verifyToken|0.0": "6b7aa8f655978d85",
	"detail|100|changes|agent-edits|side-by-side|verifyToken|1.3": "6b7aa8f655978d85",
	"detail|100|changes|agent-edits|side-by-side|zzz-no-match|0.0": "941bddae8e5b0a8d",
	"detail|100|changes|agent-edits|side-by-side|zzz-no-match|1.3": "941bddae8e5b0a8d",
	"detail|100|ci|pr-diff|unified|-|0.0": "772ac6c828722b40",
	"detail|100|ci|pr-diff|unified|-|1.3": "772ac6c828722b40",
	"detail|100|ci|pr-diff|unified|verifyToken|0.0": "f5b6d03033c797f4",
	"detail|100|ci|pr-diff|unified|verifyToken|1.3": "f5b6d03033c797f4",
	"detail|100|ci|pr-diff|unified|zzz-no-match|0.0": "0af32d2eb52958b4",
	"detail|100|ci|pr-diff|unified|zzz-no-match|1.3": "0af32d2eb52958b4",
	"detail|100|comments|pr-diff|unified|-|0.0": "1f624850ed218646",
	"detail|100|comments|pr-diff|unified|-|1.3": "1f624850ed218646",
	"detail|100|comments|pr-diff|unified|verifyToken|0.0": "8a7ef0cc5745dd69",
	"detail|100|comments|pr-diff|unified|verifyToken|1.3": "8a7ef0cc5745dd69",
	"detail|100|comments|pr-diff|unified|zzz-no-match|0.0": "3c768f60284844e6",
	"detail|100|comments|pr-diff|unified|zzz-no-match|1.3": "3c768f60284844e6",
	"detail|70|findings|pr-diff|unified|-|0.0": "4eb2ad9938e4366a",
	"detail|70|findings|pr-diff|unified|-|1.3": "b6757b53a0e3ac30",
	"detail|70|findings|pr-diff|unified|verifyToken|0.0": "cff8b2ea002e1cca",
	"detail|70|findings|pr-diff|unified|verifyToken|1.3": "b6757b53a0e3ac30",
	"detail|70|findings|pr-diff|unified|zzz-no-match|0.0": "4eb2ad9938e4366a",
	"detail|70|findings|pr-diff|unified|zzz-no-match|1.3": "b6757b53a0e3ac30",
	"detail|70|draft|pr-diff|unified|-|0.0": "c22076d242db87b2",
	"detail|70|draft|pr-diff|unified|-|1.3": "c22076d242db87b2",
	"detail|70|draft|pr-diff|unified|verifyToken|0.0": "c22076d242db87b2",
	"detail|70|draft|pr-diff|unified|verifyToken|1.3": "c22076d242db87b2",
	"detail|70|draft|pr-diff|unified|zzz-no-match|0.0": "c22076d242db87b2",
	"detail|70|draft|pr-diff|unified|zzz-no-match|1.3": "c22076d242db87b2",
	"detail|70|transcript|pr-diff|unified|-|0.0": "f99b2c9b0537d2a9",
	"detail|70|transcript|pr-diff|unified|-|1.3": "f99b2c9b0537d2a9",
	"detail|70|transcript|pr-diff|unified|verifyToken|0.0": "9d36860e0b62680c",
	"detail|70|transcript|pr-diff|unified|verifyToken|1.3": "9d36860e0b62680c",
	"detail|70|transcript|pr-diff|unified|zzz-no-match|0.0": "f99b2c9b0537d2a9",
	"detail|70|transcript|pr-diff|unified|zzz-no-match|1.3": "f99b2c9b0537d2a9",
	"detail|70|changes|pr-diff|unified|-|0.0": "4c76aa1c29eb1db0",
	"detail|70|changes|pr-diff|unified|-|1.3": "f17ae33dc5877e81",
	"detail|70|changes|pr-diff|unified|verifyToken|0.0": "132c34cb7b915e58",
	"detail|70|changes|pr-diff|unified|verifyToken|1.3": "61c1ad9d2f6ea7f6",
	"detail|70|changes|pr-diff|unified|zzz-no-match|0.0": "4c76aa1c29eb1db0",
	"detail|70|changes|pr-diff|unified|zzz-no-match|1.3": "f17ae33dc5877e81",
	"detail|70|changes|pr-diff|side-by-side|-|0.0": "f2657438d3797fc5",
	"detail|70|changes|pr-diff|side-by-side|-|1.3": "fca4b948cf3211b5",
	"detail|70|changes|pr-diff|side-by-side|verifyToken|0.0": "ecdbf26bed4f3a23",
	"detail|70|changes|pr-diff|side-by-side|verifyToken|1.3": "f8b48222aa45ce50",
	"detail|70|changes|pr-diff|side-by-side|zzz-no-match|0.0": "f2657438d3797fc5",
	"detail|70|changes|pr-diff|side-by-side|zzz-no-match|1.3": "fca4b948cf3211b5",
	"detail|70|changes|agent-edits|unified|-|0.0": "1fed82524994b3c5",
	"detail|70|changes|agent-edits|unified|-|1.3": "1fed82524994b3c5",
	"detail|70|changes|agent-edits|unified|verifyToken|0.0": "d0bcc168064fc643",
	"detail|70|changes|agent-edits|unified|verifyToken|1.3": "d0bcc168064fc643",
	"detail|70|changes|agent-edits|unified|zzz-no-match|0.0": "1fed82524994b3c5",
	"detail|70|changes|agent-edits|unified|zzz-no-match|1.3": "1fed82524994b3c5",
	"detail|70|changes|agent-edits|side-by-side|-|0.0": "d2de4924467910db",
	"detail|70|changes|agent-edits|side-by-side|-|1.3": "d2de4924467910db",
	"detail|70|changes|agent-edits|side-by-side|verifyToken|0.0": "70f3cec0ea855839",
	"detail|70|changes|agent-edits|side-by-side|verifyToken|1.3": "70f3cec0ea855839",
	"detail|70|changes|agent-edits|side-by-side|zzz-no-match|0.0": "d2de4924467910db",
	"detail|70|changes|agent-edits|side-by-side|zzz-no-match|1.3": "d2de4924467910db",
	"detail|70|ci|pr-diff|unified|-|0.0": "879d3129afd967d7",
	"detail|70|ci|pr-diff|unified|-|1.3": "879d3129afd967d7",
	"detail|70|ci|pr-diff|unified|verifyToken|0.0": "e8ea0f77a8928807",
	"detail|70|ci|pr-diff|unified|verifyToken|1.3": "e8ea0f77a8928807",
	"detail|70|ci|pr-diff|unified|zzz-no-match|0.0": "879d3129afd967d7",
	"detail|70|ci|pr-diff|unified|zzz-no-match|1.3": "879d3129afd967d7",
	"detail|70|comments|pr-diff|unified|-|0.0": "a975cc81a985f5fd",
	"detail|70|comments|pr-diff|unified|-|1.3": "a975cc81a985f5fd",
	"detail|70|comments|pr-diff|unified|verifyToken|0.0": "0826447e6311f833",
	"detail|70|comments|pr-diff|unified|verifyToken|1.3": "0826447e6311f833",
	"detail|70|comments|pr-diff|unified|zzz-no-match|0.0": "a975cc81a985f5fd",
	"detail|70|comments|pr-diff|unified|zzz-no-match|1.3": "a975cc81a985f5fd",
	"detail|100|draft+review|-|0": "f4801096fa73a7cd",
	"detail|100|draft+review|-|5": "f4801096fa73a7cd",
	"detail|100|draft+review|verifyToken|0": "7cecc3a2000a8181",
	"detail|100|draft+review|verifyToken|5": "7cecc3a2000a8181",
	"detail|70|draft+review|-|0": "fa7042989066ffaa",
	"detail|70|draft+review|-|5": "fa7042989066ffaa",
	"detail|70|draft+review|verifyToken|0": "ffd4315eb6e045fe",
	"detail|70|draft+review|verifyToken|5": "ffd4315eb6e045fe",
	"detail|100|draft+push|-|0": "1b07fb357147d7cb",
	"detail|100|draft+push|-|5": "1b07fb357147d7cb",
	"detail|100|draft+push|verifyToken|0": "c0e28c6bb968a386",
	"detail|100|draft+push|verifyToken|5": "c0e28c6bb968a386",
	"detail|70|draft+push|-|0": "9d9aa291632273df",
	"detail|70|draft+push|-|5": "9d9aa291632273df",
	"detail|70|draft+push|verifyToken|0": "b7b2aed0f187583e",
	"detail|70|draft+push|verifyToken|5": "b7b2aed0f187583e",
	"repo|110|prs|unified|-|0|true": "40cf4ffa0273ed98",
	"repo|110|prs|unified|-|0|false": "40cf4ffa0273ed98",
	"repo|110|prs|unified|-|4|true": "40cf4ffa0273ed98",
	"repo|110|prs|unified|-|4|false": "40cf4ffa0273ed98",
	"repo|110|prs|unified|verifyToken|0|true": "40cf4ffa0273ed98",
	"repo|110|prs|unified|verifyToken|0|false": "40cf4ffa0273ed98",
	"repo|110|prs|unified|verifyToken|4|true": "40cf4ffa0273ed98",
	"repo|110|prs|unified|verifyToken|4|false": "40cf4ffa0273ed98",
	"repo|110|prs|unified|zzz-no-match|0|true": "40cf4ffa0273ed98",
	"repo|110|prs|unified|zzz-no-match|0|false": "40cf4ffa0273ed98",
	"repo|110|prs|unified|zzz-no-match|4|true": "40cf4ffa0273ed98",
	"repo|110|prs|unified|zzz-no-match|4|false": "40cf4ffa0273ed98",
	"repo|110|runs|unified|-|0|true": "1de2272ca61c2d59",
	"repo|110|runs|unified|-|0|false": "9e5c41785ac83f95",
	"repo|110|runs|unified|-|4|true": "f63f79e1911fc50d",
	"repo|110|runs|unified|-|4|false": "f63f79e1911fc50d",
	"repo|110|runs|unified|verifyToken|0|true": "409fe6dc64199d1c",
	"repo|110|runs|unified|verifyToken|0|false": "070865aaa9a44e48",
	"repo|110|runs|unified|verifyToken|4|true": "c5480567bdd81a86",
	"repo|110|runs|unified|verifyToken|4|false": "c5480567bdd81a86",
	"repo|110|runs|unified|zzz-no-match|0|true": "5b20adbd5a8a4ebb",
	"repo|110|runs|unified|zzz-no-match|0|false": "8ccbd7cbbf913ac8",
	"repo|110|runs|unified|zzz-no-match|4|true": "ef101ed8922f05c6",
	"repo|110|runs|unified|zzz-no-match|4|false": "ef101ed8922f05c6",
	"repo|110|approval|unified|-|0|true": "9056c737d0426a3f",
	"repo|110|approval|unified|-|0|false": "d28143a316c369b2",
	"repo|110|approval|unified|-|4|true": "5a5f15cbcd791d48",
	"repo|110|approval|unified|-|4|false": "d28143a316c369b2",
	"repo|110|approval|unified|verifyToken|0|true": "533d88b211bd46b4",
	"repo|110|approval|unified|verifyToken|0|false": "4261711046d7e3fb",
	"repo|110|approval|unified|verifyToken|4|true": "92a685385d0bed7a",
	"repo|110|approval|unified|verifyToken|4|false": "4261711046d7e3fb",
	"repo|110|approval|unified|zzz-no-match|0|true": "dfada3a16341093a",
	"repo|110|approval|unified|zzz-no-match|0|false": "4261711046d7e3fb",
	"repo|110|approval|unified|zzz-no-match|4|true": "9f8de61f81cc284c",
	"repo|110|approval|unified|zzz-no-match|4|false": "4261711046d7e3fb",
	"repo|110|live|unified|-|0|true": "a477b78c1baa5f5a",
	"repo|110|live|unified|-|0|false": "62ad1bdc35df8dc0",
	"repo|110|live|unified|-|4|true": "a477b78c1baa5f5a",
	"repo|110|live|unified|-|4|false": "62ad1bdc35df8dc0",
	"repo|110|live|unified|verifyToken|0|true": "90776cac4e1b21a6",
	"repo|110|live|unified|verifyToken|0|false": "4689de59a1b76d52",
	"repo|110|live|unified|verifyToken|4|true": "90776cac4e1b21a6",
	"repo|110|live|unified|verifyToken|4|false": "4689de59a1b76d52",
	"repo|110|live|unified|zzz-no-match|0|true": "202de3e409065372",
	"repo|110|live|unified|zzz-no-match|0|false": "4689de59a1b76d52",
	"repo|110|live|unified|zzz-no-match|4|true": "202de3e409065372",
	"repo|110|live|unified|zzz-no-match|4|false": "4689de59a1b76d52",
	"repo|110|changes|unified|-|0|true": "1008c2f723fcd051",
	"repo|110|changes|unified|-|0|false": "1b4760ab47163b60",
	"repo|110|changes|unified|-|4|true": "1008c2f723fcd051",
	"repo|110|changes|unified|-|4|false": "1b4760ab47163b60",
	"repo|110|changes|unified|verifyToken|0|true": "b5c18b9356ad7b87",
	"repo|110|changes|unified|verifyToken|0|false": "04fa6b171fbe0116",
	"repo|110|changes|unified|verifyToken|4|true": "b5c18b9356ad7b87",
	"repo|110|changes|unified|verifyToken|4|false": "04fa6b171fbe0116",
	"repo|110|changes|unified|zzz-no-match|0|true": "2f988c320f4bd6cb",
	"repo|110|changes|unified|zzz-no-match|0|false": "1e46d8c9e61e479c",
	"repo|110|changes|unified|zzz-no-match|4|true": "2f988c320f4bd6cb",
	"repo|110|changes|unified|zzz-no-match|4|false": "1e46d8c9e61e479c",
	"repo|110|changes|side-by-side|-|0|true": "dbb3ccf344e863e6",
	"repo|110|changes|side-by-side|-|0|false": "36267efbf19da340",
	"repo|110|changes|side-by-side|-|4|true": "dbb3ccf344e863e6",
	"repo|110|changes|side-by-side|-|4|false": "36267efbf19da340",
	"repo|110|changes|side-by-side|verifyToken|0|true": "4cfaeedc7a671f35",
	"repo|110|changes|side-by-side|verifyToken|0|false": "11c35d4ded031cb1",
	"repo|110|changes|side-by-side|verifyToken|4|true": "4cfaeedc7a671f35",
	"repo|110|changes|side-by-side|verifyToken|4|false": "11c35d4ded031cb1",
	"repo|110|changes|side-by-side|zzz-no-match|0|true": "b39b2ab1aa69632f",
	"repo|110|changes|side-by-side|zzz-no-match|0|false": "b9965ebf08799352",
	"repo|110|changes|side-by-side|zzz-no-match|4|true": "b39b2ab1aa69632f",
	"repo|110|changes|side-by-side|zzz-no-match|4|false": "b9965ebf08799352",
	"repo|110|skills|unified|-|0|true": "b072eb46224310de",
	"repo|110|skills|unified|-|0|false": "b072eb46224310de",
	"repo|110|skills|unified|-|4|true": "b072eb46224310de",
	"repo|110|skills|unified|-|4|false": "b072eb46224310de",
	"repo|110|skills|unified|verifyToken|0|true": "b072eb46224310de",
	"repo|110|skills|unified|verifyToken|0|false": "b072eb46224310de",
	"repo|110|skills|unified|verifyToken|4|true": "b072eb46224310de",
	"repo|110|skills|unified|verifyToken|4|false": "b072eb46224310de",
	"repo|110|skills|unified|zzz-no-match|0|true": "b072eb46224310de",
	"repo|110|skills|unified|zzz-no-match|0|false": "b072eb46224310de",
	"repo|110|skills|unified|zzz-no-match|4|true": "b072eb46224310de",
	"repo|110|skills|unified|zzz-no-match|4|false": "b072eb46224310de",
	"repo|70|prs|unified|-|0|true": "b3567899a07fa74b",
	"repo|70|prs|unified|-|0|false": "b3567899a07fa74b",
	"repo|70|prs|unified|-|4|true": "b3567899a07fa74b",
	"repo|70|prs|unified|-|4|false": "b3567899a07fa74b",
	"repo|70|prs|unified|verifyToken|0|true": "b3567899a07fa74b",
	"repo|70|prs|unified|verifyToken|0|false": "b3567899a07fa74b",
	"repo|70|prs|unified|verifyToken|4|true": "b3567899a07fa74b",
	"repo|70|prs|unified|verifyToken|4|false": "b3567899a07fa74b",
	"repo|70|prs|unified|zzz-no-match|0|true": "b3567899a07fa74b",
	"repo|70|prs|unified|zzz-no-match|0|false": "b3567899a07fa74b",
	"repo|70|prs|unified|zzz-no-match|4|true": "b3567899a07fa74b",
	"repo|70|prs|unified|zzz-no-match|4|false": "b3567899a07fa74b",
	"repo|70|runs|unified|-|0|true": "d032bac760832100",
	"repo|70|runs|unified|-|0|false": "cb6bfdf77c230872",
	"repo|70|runs|unified|-|4|true": "4770dbe14634d1be",
	"repo|70|runs|unified|-|4|false": "4770dbe14634d1be",
	"repo|70|runs|unified|verifyToken|0|true": "58e65f4e80c02e3d",
	"repo|70|runs|unified|verifyToken|0|false": "918198cac0e510d2",
	"repo|70|runs|unified|verifyToken|4|true": "a5fc56db5f9b638f",
	"repo|70|runs|unified|verifyToken|4|false": "a5fc56db5f9b638f",
	"repo|70|runs|unified|zzz-no-match|0|true": "f9c8bf745ef912bf",
	"repo|70|runs|unified|zzz-no-match|0|false": "9b9005509b5eec15",
	"repo|70|runs|unified|zzz-no-match|4|true": "ddf5b4a991846a8c",
	"repo|70|runs|unified|zzz-no-match|4|false": "ddf5b4a991846a8c",
	"repo|70|approval|unified|-|0|true": "03a486225ae7d52d",
	"repo|70|approval|unified|-|0|false": "14848c56ad8a196e",
	"repo|70|approval|unified|-|4|true": "865022679bcfc6a5",
	"repo|70|approval|unified|-|4|false": "14848c56ad8a196e",
	"repo|70|approval|unified|verifyToken|0|true": "4dd3a6355c6f6eb6",
	"repo|70|approval|unified|verifyToken|0|false": "be1fda4f8d6cbc60",
	"repo|70|approval|unified|verifyToken|4|true": "dd1f4256c95e08f6",
	"repo|70|approval|unified|verifyToken|4|false": "be1fda4f8d6cbc60",
	"repo|70|approval|unified|zzz-no-match|0|true": "65aff8801a56d013",
	"repo|70|approval|unified|zzz-no-match|0|false": "be1fda4f8d6cbc60",
	"repo|70|approval|unified|zzz-no-match|4|true": "8fb8d64b724d9213",
	"repo|70|approval|unified|zzz-no-match|4|false": "be1fda4f8d6cbc60",
	"repo|70|live|unified|-|0|true": "309cb1e5f08872db",
	"repo|70|live|unified|-|0|false": "98d55b98facf57ae",
	"repo|70|live|unified|-|4|true": "309cb1e5f08872db",
	"repo|70|live|unified|-|4|false": "98d55b98facf57ae",
	"repo|70|live|unified|verifyToken|0|true": "580bf0086f45df83",
	"repo|70|live|unified|verifyToken|0|false": "adc1690ae28186a8",
	"repo|70|live|unified|verifyToken|4|true": "580bf0086f45df83",
	"repo|70|live|unified|verifyToken|4|false": "adc1690ae28186a8",
	"repo|70|live|unified|zzz-no-match|0|true": "cc79b3739b313691",
	"repo|70|live|unified|zzz-no-match|0|false": "adc1690ae28186a8",
	"repo|70|live|unified|zzz-no-match|4|true": "cc79b3739b313691",
	"repo|70|live|unified|zzz-no-match|4|false": "adc1690ae28186a8",
	"repo|70|changes|unified|-|0|true": "3534c4f32d4bbac9",
	"repo|70|changes|unified|-|0|false": "6e713a501cefb657",
	"repo|70|changes|unified|-|4|true": "3534c4f32d4bbac9",
	"repo|70|changes|unified|-|4|false": "6e713a501cefb657",
	"repo|70|changes|unified|verifyToken|0|true": "b21511611d3b8061",
	"repo|70|changes|unified|verifyToken|0|false": "f780dd4e7e9a3d34",
	"repo|70|changes|unified|verifyToken|4|true": "b21511611d3b8061",
	"repo|70|changes|unified|verifyToken|4|false": "f780dd4e7e9a3d34",
	"repo|70|changes|unified|zzz-no-match|0|true": "64084ac37551a2c3",
	"repo|70|changes|unified|zzz-no-match|0|false": "de173e68e332c7e7",
	"repo|70|changes|unified|zzz-no-match|4|true": "64084ac37551a2c3",
	"repo|70|changes|unified|zzz-no-match|4|false": "de173e68e332c7e7",
	"repo|70|changes|side-by-side|-|0|true": "de67faa647e8d2c4",
	"repo|70|changes|side-by-side|-|0|false": "80aa45c9e75eb86e",
	"repo|70|changes|side-by-side|-|4|true": "de67faa647e8d2c4",
	"repo|70|changes|side-by-side|-|4|false": "80aa45c9e75eb86e",
	"repo|70|changes|side-by-side|verifyToken|0|true": "84212af9645763d2",
	"repo|70|changes|side-by-side|verifyToken|0|false": "4a0fe76d6fc32cb8",
	"repo|70|changes|side-by-side|verifyToken|4|true": "84212af9645763d2",
	"repo|70|changes|side-by-side|verifyToken|4|false": "4a0fe76d6fc32cb8",
	"repo|70|changes|side-by-side|zzz-no-match|0|true": "fbabc190ea06eaeb",
	"repo|70|changes|side-by-side|zzz-no-match|0|false": "5acf387e2b07cb3c",
	"repo|70|changes|side-by-side|zzz-no-match|4|true": "fbabc190ea06eaeb",
	"repo|70|changes|side-by-side|zzz-no-match|4|false": "5acf387e2b07cb3c",
	"repo|70|skills|unified|-|0|true": "94c408e4b98d36ba",
	"repo|70|skills|unified|-|0|false": "94c408e4b98d36ba",
	"repo|70|skills|unified|-|4|true": "94c408e4b98d36ba",
	"repo|70|skills|unified|-|4|false": "94c408e4b98d36ba",
	"repo|70|skills|unified|verifyToken|0|true": "94c408e4b98d36ba",
	"repo|70|skills|unified|verifyToken|0|false": "94c408e4b98d36ba",
	"repo|70|skills|unified|verifyToken|4|true": "94c408e4b98d36ba",
	"repo|70|skills|unified|verifyToken|4|false": "94c408e4b98d36ba",
	"repo|70|skills|unified|zzz-no-match|0|true": "94c408e4b98d36ba",
	"repo|70|skills|unified|zzz-no-match|0|false": "94c408e4b98d36ba",
	"repo|70|skills|unified|zzz-no-match|4|true": "94c408e4b98d36ba",
	"repo|70|skills|unified|zzz-no-match|4|false": "94c408e4b98d36ba",
};

test("Detail and Repo Inspector renderers keep their exact output (golden hashes)", () => {
	const actual = computeAll();
	if (process.env.UPDATE_GOLDEN) {
		console.log(`GOLDEN_JSON=${JSON.stringify(actual)}`);
		return;
	}
	assert.ok(Object.keys(GOLDEN).length > 100, "golden table must be populated");
	const diffs = Object.keys(actual).filter((k) => GOLDEN[k] !== actual[k]);
	assert.deepEqual(diffs, [], `renderer output changed for: ${diffs.slice(0, 5).join(", ")}`);
	assert.equal(Object.keys(actual).length, Object.keys(GOLDEN).length);
});
