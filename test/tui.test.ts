import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { Models } from "@earendil-works/pi-ai";
import type { ConversationId, ModelRef, TaskId } from "@earendil-works/pi-durable";
import type { BudgetConfig } from "../src/config.ts";
import { BudgetExceededError } from "../src/extension.ts";
import type { LoadedPiConfig } from "../src/pi-models.ts";
import type {
	AgentActivity,
	AgentRunRow,
	AgentsOverview,
	PendingApproval,
	PrShepherd,
	PrSummaryRow,
	RepoRunSummaryRow,
} from "../src/shepherd.ts";
import type { DiscoveredSkill } from "../src/skills.ts";
import type { PrFinding, PrState, TrackedPrRef, WatchedRepo } from "../src/state.ts";
import {
	applyPromptKey,
	applySelectedRowBg,
	compositeFloatingBox,
	type DetailLinesMeta,
	type DetailSnapshot,
	filterAgentRows,
	filterPrRows,
	filterSkills,
	formatAge,
	formatCompactModel,
	formatCost,
	formatElapsed,
	formatInlineMarkdown,
	formatMergeBadge,
	formatTokens,
	getEffectivePrStatus,
	highlightSearchMatches,
	type InputPromptState,
	joinColumns,
	nextThinkingLevel,
	padRight,
	renderAgentsPane,
	renderDetailPane,
	renderEventsPane,
	renderHelpModal,
	renderInlinePromptLine,
	renderKeycaps,
	renderMarkdownLines,
	renderModelPickerPane,
	renderPanel,
	renderPrFilterBar,
	renderPrSidebar,
	renderPrTable,
	renderRepoDetailPane,
	renderReposHub,
	renderSideBySideDiffLines,
	renderSkillPickerPane,
	renderTablePreviewPane,
	renderTextModal,
	renderWorkingAgentsBanner,
	runInteractiveTui,
	sortPrRows,
	stripAnsi,
	truncateAnsi,
	truncatePlain,
	visibleLength,
	wrapText,
} from "../src/tui.ts";

const DEFAULT_MODEL: ModelRef = { provider: "anthropic", modelId: "claude-sonnet-4-5" };

function makePrRef(overrides: Partial<TrackedPrRef> = {}): TrackedPrRef {
	const num = overrides.number ?? 42;
	const ownerRepo = overrides.ownerRepo ?? "acme/web";
	return {
		key: overrides.key ?? `${ownerRepo}#${num}`,
		ownerRepo,
		localRepoPath: overrides.localRepoPath ?? "/tmp/acme-web",
		number: num,
		conversationId: overrides.conversationId ?? (num as ConversationId),
		title: overrides.title ?? "Fix auth middleware edge case",
		author: overrides.author ?? "alice",
		url: overrides.url ?? `https://github.com/${ownerRepo}/pull/${num}`,
		baseRef: overrides.baseRef ?? "main",
		headRef: overrides.headRef ?? "fix/auth-edge",
		headSha: overrides.headSha ?? "abcdef1234567890",
		isDraft: overrides.isDraft ?? false,
		worktreePath: overrides.worktreePath ?? `/tmp/wt-${num}`,
		updatedAt: overrides.updatedAt ?? "2026-12-01T10:00:00Z",
		ciOverall: overrides.ciOverall ?? "pass",
		ciFailedCount: overrides.ciFailedCount ?? 0,
		...overrides,
	};
}

function makePrState(ref: TrackedPrRef, overrides: Partial<PrState> = {}): PrState {
	return {
		key: ref.key,
		ownerRepo: ref.ownerRepo,
		localRepoPath: ref.localRepoPath,
		number: ref.number,
		title: ref.title,
		author: ref.author,
		url: ref.url,
		baseRef: ref.baseRef,
		headRef: ref.headRef,
		headSha: ref.headSha,
		worktreePath: ref.worktreePath,
		status: overrides.status ?? "reviewed",
		findings: overrides.findings ?? [],
		postedReviews: overrides.postedReviews ?? [],
		...overrides,
	};
}

function makePrRow(refOverrides: Partial<TrackedPrRef> = {}, rowOverrides: Partial<PrSummaryRow> = {}): PrSummaryRow {
	const ref = makePrRef(refOverrides);
	const state = rowOverrides.state === undefined ? makePrState(ref) : rowOverrides.state;
	return {
		ref,
		state,
		busy: rowOverrides.busy ?? false,
		awaitingApproval: rowOverrides.awaitingApproval ?? false,
		...rowOverrides,
	};
}

test("ANSI width, truncation, padding, wrapping, and formatting utilities", () => {
	const colored = "\x1b[31mhello\x1b[0m \x1b[1;32mworld\x1b[0m";
	assert.equal(stripAnsi(colored), "hello world");
	assert.equal(visibleLength(colored), 11);

	assert.equal(truncatePlain("abcdef", 6), "abcdef");
	assert.equal(truncatePlain("abcdefg", 5), "abcd…");
	assert.equal(truncatePlain("abcdef", 1), "a");
	assert.equal(truncatePlain("abcdef", 0), "");

	const truncatedAnsi = truncateAnsi(colored, 8);
	assert.equal(stripAnsi(truncatedAnsi), "hello w…");
	assert.ok(truncatedAnsi.endsWith("\x1b[0m"));
	assert.equal(stripAnsi(truncateAnsi(colored, 20)), "hello world");

	assert.equal(padRight("hi", 5), "hi   ");
	assert.equal(padRight("abcdef", 4), "abcd");

	assert.deepEqual(wrapText("alpha beta gamma delta", 10), ["alpha beta", "gamma", "delta"]);
	assert.deepEqual(wrapText("superlongword next", 5), ["superlongword", "next"]);
	assert.deepEqual(wrapText("line1\n\nline3", 20), ["line1", "", "line3"]);

	assert.equal(formatElapsed(9_500), "9s");
	assert.equal(formatElapsed(125_000), "2m05s");
	assert.equal(formatElapsed(3_665_000), "61m05s");

	assert.equal(formatTokens(420), "420");
	assert.equal(formatTokens(1_500), "1.5k");
	assert.equal(formatTokens(25_400), "25.4k");
	assert.equal(formatTokens(125_000), "125k");
	assert.equal(formatTokens(1_250_000), "1.25M");

	assert.equal(formatCost(0), "$0.0000");
	assert.equal(formatCost(0.0004), "$0.0004");
	assert.equal(formatCost(0.052), "$0.0520");
	assert.equal(formatCost(2.5), "$2.50");

	assert.match(stripAnsi(formatMergeBadge("CONFLICTING", "DIRTY", undefined)), /CONFLICTS/);
	assert.match(stripAnsi(formatMergeBadge("MERGEABLE", "CLEAN", "APPROVED")), /CLEAN · GH:APPR/);

	assert.equal(nextThinkingLevel(undefined), "off");
	assert.equal(nextThinkingLevel("low"), "medium");
	assert.equal(nextThinkingLevel("max"), undefined);
});

test("filterPrRows supports all filter modes, unread comments, and multi-term search", () => {
	const openFinding: PrFinding = {
		id: "f-1",
		severity: "major",
		title: "Missing null check",
		details: "Guard against null user",
		status: "open",
	};

	const prReady = makePrRow({
		number: 10,
		title: "Ready PR",
		author: "alice",
		ciOverall: "pass",
		reviewDecision: "APPROVED",
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
	});
	const prUnread = makePrRow({
		number: 11,
		title: "Has unread review comment",
		author: "bob",
		ciOverall: "pass",
		hasUnreadComments: true,
	});
	const prCiFail = makePrRow({
		number: 12,
		title: "Failing unit tests",
		author: "carol",
		ciOverall: "fail",
		ciFailedCount: 2,
	});
	const prActive = makePrRow(
		{ number: 13, title: "Active agent review", author: "dave", ciOverall: "pending" },
		{ busy: true, activity: "reviewing" },
	);
	const botRef = makePrRef({
		number: 14,
		title: "chore(deps): bump vitest",
		author: "app/renovate",
		headRef: "renovate/vitest-3.x",
	});
	const prBot = makePrRow(botRef, { state: makePrState(botRef, { findings: [openFinding] }) });

	const allRows = [prReady, prUnread, prCiFail, prActive, prBot];

	assert.equal(filterPrRows(allRows, "all", "").length, 5);
	assert.deepEqual(
		filterPrRows(allRows, "attention", "").map((r) => r.ref.number),
		[11, 12, 14],
	);
	assert.deepEqual(
		filterPrRows(allRows, "active", "").map((r) => r.ref.number),
		[13],
	);
	assert.deepEqual(
		filterPrRows(allRows, "ci-fail", "").map((r) => r.ref.number),
		[12],
	);
	assert.deepEqual(
		filterPrRows(allRows, "ready", "").map((r) => r.ref.number),
		[10],
	);
	assert.deepEqual(
		filterPrRows(allRows, "bots", "").map((r) => r.ref.number),
		[14],
	);
	assert.deepEqual(
		filterPrRows(allRows, "all", "bob unread").map((r) => r.ref.number),
		[11],
	);
	assert.deepEqual(
		filterPrRows(allRows, "attention", "#12").map((r) => r.ref.number),
		[12],
	);
});

test("renderPrTable displays unread comment badge, selection, and updates scroll offset", () => {
	const rows = [
		makePrRow({ number: 1, title: "First PR", hasUnreadComments: true }),
		makePrRow({ number: 2, title: "Second PR", ciOverall: "fail", ciFailedCount: 1 }),
		makePrRow({ number: 3, title: "Third PR" }, { awaitingApproval: true }),
	];

	let updatedScroll = 0;
	const lines = renderPrTable(rows, 2, 0, "⠋", 120, 4, (next) => {
		updatedScroll = next;
	});

	assert.equal(lines.length, 4);
	// height=4 => 2 header lines + 2 visible rows, so selecting index 2 scrolls offset to 1
	assert.equal(updatedScroll, 1);
	const plain = lines.map(stripAnsi).join("\n");
	assert.match(plain, /#2/);
	assert.match(plain, /#3/);
	assert.match(plain, /APPROVAL/);

	const fullLines = renderPrTable(rows, 0, 0, "⠋", 120, 8, () => {});
	const fullPlain = fullLines.map(stripAnsi).join("\n");
	assert.match(fullPlain, /\[💬 new\]/);
	assert.match(fullPlain, /▎/);
});

test("renderDetailPane findings tab renders inline replies and handles scroll offset", () => {
	const ref = makePrRef({ number: 77, title: "Add rate limiter" });
	const findings: PrFinding[] = [
		{
			id: "f-1",
			severity: "critical",
			title: "Race condition in bucket refill",
			file: "src/limiter.ts",
			line: 42,
			details: "Multiple concurrent requests can over-refill tokens.",
			status: "open",
			userResponse: "Can we make this atomic?",
			agentResponse: "Yes, switched refill to a single Compare-And-Swap step.",
		},
		{
			id: "f-2",
			severity: "minor",
			title: "Rename helper",
			file: "src/limiter.ts",
			line: 88,
			details: "Use a clearer identifier.",
			status: "dismissed",
		},
	];
	const state = makePrState(ref, { findings });
	const row = makePrRow(ref, { state });
	const detail: DetailSnapshot = {
		prKey: ref.key,
		findings,
		recentMessages: [],
		model: DEFAULT_MODEL,
	};

	let capturedScroll = -1;
	const lines = renderDetailPane(
		row,
		detail,
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		1_700_000_010_000,
		"findings",
		0,
		0,
		0,
		110,
		24,
		(next) => {
			capturedScroll = next;
		},
	);

	assert.equal(lines.length, 24);
	assert.equal(capturedScroll, 0);
	const plain = lines.map(stripAnsi).join("\n");
	assert.match(plain, /CRIT/);
	assert.match(plain, /Race condition in bucket refill/);
	assert.match(plain, /Your reply: Can we make this atomic\?/);
	assert.match(plain, /Agent reply:\n\s+Yes, switched refill to a single Compare-And-Swap step\./);

	// Verify scrolling down clamps finding scroll offset when selecting the second finding in a tight viewport
	let scrolledTo = -1;
	renderDetailPane(row, detail, DEFAULT_MODEL, new Map(), "⠋", 1_700_000_010_000, "findings", 1, 0, 0, 100, 12, (n) => {
		scrolledTo = n;
	});
	assert.ok(scrolledTo >= 0);
});

test("renderDetailPane draft tab renders review comments and force-with-lease push banner", () => {
	const ref = makePrRef({ number: 88, title: "Rebase feature branch" });
	const row = makePrRow(ref, { awaitingApproval: true });

	const reviewApproval: PendingApproval = {
		kind: "review",
		taskId: 101 as TaskId,
		conversationId: ref.conversationId,
		prKey: ref.key,
		prNumber: ref.number,
		prTitle: ref.title,
		signalKey: "review:88",
		event: "REQUEST_CHANGES",
		body: "Please fix the null dereference before merging.",
		inlineComments: [
			{
				path: "src/auth.ts",
				line: 19,
				body: "Handle missing session token.",
			},
		],
	};
	const reviewDetail: DetailSnapshot = {
		prKey: ref.key,
		findings: [],
		recentMessages: [],
		pendingApproval: reviewApproval,
	};

	const reviewLines = renderDetailPane(
		row,
		reviewDetail,
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		1_700_000_010_000,
		"draft",
		0,
		0,
		0,
		110,
		22,
		() => {},
	);
	const reviewPlain = reviewLines.map(stripAnsi).join("\n");
	assert.match(reviewPlain, /Event: REQUEST_CHANGES/);
	assert.match(reviewPlain, /Please fix the null dereference before merging\./);
	assert.match(reviewPlain, /Inline comments \(1\):/);
	assert.match(reviewPlain, /src\/auth\.ts:19 — Handle missing session token\./);

	const forcePushApproval: PendingApproval = {
		kind: "push",
		taskId: 102 as TaskId,
		conversationId: ref.conversationId,
		prKey: ref.key,
		prNumber: ref.number,
		prTitle: ref.title,
		signalKey: "push:88",
		event: "PUSH",
		commitMessage: "chore: rebase onto main",
		headRef: ref.headRef,
		forceWithLease: true,
		body: "Rebased onto origin/main cleanly.\nCommit: chore: rebase onto main",
	};
	const pushDetail: DetailSnapshot = {
		prKey: ref.key,
		findings: [],
		recentMessages: [],
		pendingApproval: forcePushApproval,
	};

	const pushLines = renderDetailPane(
		row,
		pushDetail,
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		1_700_000_010_000,
		"draft",
		0,
		0,
		0,
		110,
		22,
		() => {},
	);
	const pushPlain = pushLines.map(stripAnsi).join("\n");
	assert.match(pushPlain, /FORCE PUSH APPROVAL \(--force-with-lease\)/);
	assert.match(pushPlain, /origin\/fix\/auth-edge/);
	assert.match(pushPlain, /Rebased onto origin\/main cleanly\./);
});

test("renderAgentsPane, renderModelPickerPane, renderEventsPane, and renderWorkingAgentsBanner", () => {
	const now = 1_700_000_060_000;
	const agentRow: AgentRunRow = {
		conversationId: 42 as ConversationId,
		prKey: "acme/web#42",
		prNumber: 42,
		label: "#42",
		title: "Fix auth middleware edge case",
		status: "working",
		activity: "running bash",
		detail: "npm test",
		startedAt: now - 35_000,
		model: DEFAULT_MODEL,
		usage: {
			inputTokens: 4_000,
			outputTokens: 1_200,
			cacheReadTokens: 800,
			cacheWriteTokens: 0,
			totalTokens: 6_000,
			totalCost: 0.042,
			byModel: [],
		},
	};
	const overview: AgentsOverview = {
		agents: [agentRow],
		sessionUsage: agentRow.usage,
		workingCount: 1,
		awaitingApprovalCount: 0,
		polling: false,
	};

	const agentsLines = renderAgentsPane(
		overview,
		[agentRow],
		0,
		0,
		"running",
		DEFAULT_MODEL,
		new Map(),
		"⠙",
		now,
		120,
		20,
		() => {},
	);
	assert.equal(agentsLines.length, 20);
	const agentsPlain = agentsLines.map(stripAnsi).join("\n");
	assert.match(agentsPlain, /Agents & Cost/);
	assert.match(agentsPlain, /Running \(1\)/);
	assert.match(agentsPlain, /#42/);
	assert.match(agentsPlain, /\$0\.042/);
	assert.match(agentsPlain, /npm test/);

	const activity: AgentActivity = {
		workingCount: 1,
		awaitingApprovalCount: 0,
		polling: false,
		workingConversationIds: new Set([agentRow.conversationId]),
		workingAgents: [
			{
				conversationId: agentRow.conversationId,
				label: "#42",
				activity: "running bash",
				detail: "npm test",
				startedAt: now - 35_000,
			},
		],
	};
	const banner = stripAnsi(renderWorkingAgentsBanner(activity, [], new Map(), "⠙", now, 120));
	assert.match(banner, /WORKING \(1\):/);
	assert.match(banner, /#42 running bash \(35s\)/);

	const modelLines = renderModelPickerPane(
		[
			{
				provider: "anthropic",
				modelId: "claude-sonnet-4-5",
				api: "anthropic-messages",
				tag: "configured",
				reasoning: true,
			},
			{ provider: "openai", modelId: "gpt-5", api: "openai-responses", tag: "catalog", reasoning: true },
		],
		0,
		DEFAULT_MODEL,
		"pr",
		"acme/web#42",
		"claude",
		2,
		100,
		8,
	);
	assert.equal(modelLines.length, 8);
	const modelPlain = modelLines.map(stripAnsi).join("\n");
	assert.match(modelPlain, /Scope: This PR \(acme\/web#42\)/);
	assert.match(modelPlain, /anthropic\/claude-sonnet-4-5/);

	const eventLines = renderEventsPane(
		[
			{ at: now - 5_000, message: "Poller synced 3 PRs" },
			{ at: now, message: "Approval posted for #42" },
		],
		0,
		100,
		6,
	);
	assert.equal(eventLines.length, 6);
	const eventPlain = eventLines.map(stripAnsi).join("\n");
	assert.match(eventPlain, /Approval posted for #42/);
	assert.match(eventPlain, /Poller synced 3 PRs/);
});

test("renderDetailPane comments tab displays issue comments, reviews, and inline threads", () => {
	const ref = makePrRef({ number: 91, title: "Add webhook retries", hasUnreadComments: true, commentCount: 3 });
	const row = makePrRow(ref);
	const detail: DetailSnapshot = {
		prKey: ref.key,
		findings: [],
		recentMessages: [],
		commentsSnapshot: {
			fetchedAt: 1_700_000_000_000,
			comments: [
				{
					id: "1",
					kind: "issue_comment",
					author: "alice",
					body: "Looks close to ready!",
					createdAt: "2026-12-01T11:00:00Z",
				},
				{
					id: "2",
					kind: "review_comment",
					author: "bob",
					body: "Guard against zero backoff.",
					createdAt: "2026-12-01T11:05:00Z",
					path: "src/retry.ts",
					line: 27,
				},
				{
					id: "3",
					kind: "review",
					author: "carol",
					state: "CHANGES_REQUESTED",
					body: "Please add retry jitter.",
					createdAt: "2026-12-01T11:10:00Z",
				},
			],
		},
	};

	const lines = renderDetailPane(
		row,
		detail,
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		1_700_000_010_000,
		"comments",
		0,
		0,
		0,
		110,
		22,
		() => {},
	);
	assert.equal(lines.length, 22);
	const plain = lines.map(stripAnsi).join("\n");
	assert.match(plain, /6:Comments \[new\]/);
	assert.match(plain, /\[COMMENT\] @alice/);
	assert.match(plain, /Looks close to ready!/);
	assert.match(plain, /\[INLINE\] @bob src\/retry\.ts:27/);
	assert.match(plain, /Guard against zero backoff\./);
	assert.match(plain, /\[CHANGES_REQUESTED\] @carol/);
	assert.match(plain, /Please add retry jitter\./);
});

test("renderDetailPane and renderEventsPane clamp overscrolled offsets via callbacks", () => {
	const ref = makePrRef({ number: 95, title: "Clamp scroll test" });
	const row = makePrRow(ref);
	const detail: DetailSnapshot = {
		prKey: ref.key,
		findings: [],
		recentMessages: [{ role: "assistant", text: "Short response", timestamp: 1_700_000_000_000 }],
	};

	let clampedTextOffset = 999;
	renderDetailPane(
		row,
		detail,
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		1_700_000_010_000,
		"transcript",
		0,
		0,
		500,
		100,
		20,
		() => {},
		(next) => {
			clampedTextOffset = next;
		},
	);
	assert.equal(clampedTextOffset, 0);

	// Empty draft tab also clamps textScrollOffset back to 0
	clampedTextOffset = 999;
	renderDetailPane(
		row,
		detail,
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		1_700_000_010_000,
		"draft",
		0,
		0,
		500,
		100,
		20,
		() => {},
		(next) => {
			clampedTextOffset = next;
		},
	);
	assert.equal(clampedTextOffset, 0);

	// Events pane clamps scroll offset to maxOffset (total - viewport)
	let clampedEventsOffset = 999;
	const events = Array.from({ length: 6 }, (_, i) => ({
		at: 1_700_000_000_000 + i * 1_000,
		message: `Event ${i + 1}`,
	}));
	// height=6 => viewport = 4 rows, 6 events => maxOffset = 2
	renderEventsPane(events, 500, 100, 6, (next) => {
		clampedEventsOffset = next;
	});
	assert.equal(clampedEventsOffset, 2);
});

test("runInteractiveTui: arrow navigation + immediate Enter renders PR detail without getting stuck", async () => {
	const pr1Ref = makePrRef({ number: 101, title: "First PR alpha", hasUnreadComments: false });
	const pr2Ref = makePrRef({ number: 102, title: "Second PR beta", hasUnreadComments: true });
	const pr2Findings: PrFinding[] = [
		{
			id: "f-1",
			severity: "major",
			title: "Check timeout handling",
			file: "src/client.ts",
			line: 14,
			details: "Ensure timeout cancels the request cleanly.",
			status: "open",
		},
		{
			id: "f-2",
			severity: "minor",
			title: "Update docstring",
			file: "src/client.ts",
			line: 22,
			details: "Clarify return type.",
			status: "open",
		},
	];
	const prRows: PrSummaryRow[] = [
		makePrRow(pr1Ref, { state: makePrState(pr1Ref) }),
		makePrRow(pr2Ref, { state: makePrState(pr2Ref, { findings: pr2Findings, summary: "Looks solid overall." }) }),
	];

	const watchCalls: string[] = [];
	const detailCalls: Array<{ key: string; includeWorktreeChanges: boolean | undefined }> = [];
	const changesCalls: string[] = [];
	let registryListener: ((call: { kind: "value" }) => void) | undefined;

	const fakeWatch = <T>(value: T) => ({
		value,
		start(listener: (call: { kind: "value"; value: T }) => void) {
			if (value && typeof value === "object" && "prs" in value) {
				registryListener = listener as (call: { kind: "value" }) => void;
			}
		},
		async stop() {},
	});

	const fakeShepherd = {
		harness: {
			async watchTaskGraph() {
				return fakeWatch({ tasks: {} });
			},
			async watchDoc() {
				return fakeWatch({ repos: {}, prs: {} });
			},
		},
		getThinkingLevel: () => undefined,
		getPostComments: () => true,
		async listPrs() {
			return prRows;
		},
		async listRepos() {
			return [{ ownerRepo: "acme/web", localPath: "/tmp/acme-web" }];
		},
		async listPendingApprovals() {
			return [];
		},
		async getAgentActivity(): Promise<AgentActivity> {
			return {
				workingCount: 0,
				awaitingApprovalCount: 0,
				polling: false,
				workingConversationIds: new Set(),
				workingAgents: [],
			};
		},
		async getAgentsOverview(): Promise<AgentsOverview> {
			return {
				agents: [],
				sessionUsage: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 0,
					totalCost: 0,
					byModel: [],
				},
				workingCount: 0,
				awaitingApprovalCount: 0,
				polling: false,
			};
		},
		async markCommentsSeen() {
			// Simulate registry change firing right as user enters the PR
			registryListener?.({ kind: "value" });
			return true;
		},
		async watchPr(identifier: string) {
			watchCalls.push(identifier);
			await new Promise((r) => setTimeout(r, 15));
			return {
				ref: pr2Ref,
				watch: fakeWatch({ docs: {} }),
			};
		},
		async getPrDetails(identifier: string, _ctx: unknown, opts?: { includeWorktreeChanges?: boolean }) {
			detailCalls.push({ key: identifier, includeWorktreeChanges: opts?.includeWorktreeChanges });
			await new Promise((r) => setTimeout(r, 10));
			const found = prRows.find((r) => r.ref.key === identifier)!;
			return {
				ref: found.ref,
				state: found.state,
				model: DEFAULT_MODEL,
				usage: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 0,
					totalCost: 0,
					byModel: [],
				},
				live: undefined,
				recentMessages: [],
				pendingApproval: undefined,
				agentChanges: undefined,
				ciStatus: undefined,
				commentsSnapshot: undefined,
			};
		},
		async getAgentChanges(identifier: string) {
			changesCalls.push(identifier);
			await new Promise((r) => setTimeout(r, 10));
			return {
				ref: pr2Ref,
				changes: {
					worktreePath: pr2Ref.worktreePath,
					baseHeadSha: pr2Ref.headSha,
					currentHeadSha: pr2Ref.headSha,
					hasChanges: false,
					localCommits: [],
					statusShort: "",
					diffStat: "",
					diff: "",
					untrackedFiles: [],
					truncated: false,
					source: "none" as const,
				},
			};
		},
	} as unknown as PrShepherd;

	const fakeInput = new PassThrough() as unknown as NodeJS.ReadStream;
	Object.assign(fakeInput, { isTTY: true, setRawMode: () => fakeInput });
	const chunks: string[] = [];
	const fakeOutput = new PassThrough() as unknown as NodeJS.WriteStream;
	Object.assign(fakeOutput, { isTTY: true, columns: 120, rows: 32 });
	fakeOutput.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

	const fakeModels = {
		getProviders: () => [],
		getModels: () => [],
		getModel: () => undefined,
	} as unknown as Models;
	const fakePiConfig = {
		agentDir: "/tmp/pi",
		loadedProviders: [],
		authProviders: [],
		enabledModels: [],
	} as unknown as LoadedPiConfig;

	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: fakeModels,
		piConfig: fakePiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput,
		output: fakeOutput,
	});

	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const lastFrame = () => stripAnsi(chunks[chunks.length - 1] ?? "");

	// Wait for initial table render
	await wait(40);
	assert.match(lastFrame(), /First PR alpha/);
	assert.match(lastFrame(), /Second PR beta/);

	// Arrow down to PR #102 and IMMEDIATELY press Enter (before 60ms debounce)
	fakeInput.write("\x1b[B");
	fakeInput.write("\r");

	// Immediately after Enter, detail pane must show PR #102 — never "No PR selected."
	await wait(5);
	const enterFrame = lastFrame();
	assert.doesNotMatch(enterFrame, /No PR selected\./);
	assert.match(enterFrame, /acme\/web#102: Second PR beta/);
	assert.match(enterFrame, /Check timeout handling/);

	// Arrow down inside findings selects the second finding
	fakeInput.write("\x1b[B");
	await wait(5);
	assert.match(lastFrame(), /f-2: Update docstring/);

	// Switch to 4:Changes -> triggers on-demand getAgentChanges without blocking
	fakeInput.write("4");
	await wait(40);
	assert.deepEqual(changesCalls, ["acme/web#102"]);

	// Leave detail view via Escape (must respond promptly within ~50ms, not Node's 500ms default)
	fakeInput.write("\x1b");
	await wait(80);
	assert.match(lastFrame(), /First PR alpha/);

	// Pressing q on the main table does NOT quit — hints Ctrl+C instead
	fakeInput.write("q");
	await wait(15);
	assert.match(lastFrame(), /Press Ctrl\+C to quit\./);

	// Ctrl+C quits immediately when 0 agents are working
	fakeInput.write("\x03");
	const exitAction = await tuiPromise;
	assert.equal(exitAction, "quit");

	// Verify getPrDetails never ran git worktree inspection during navigation/enter
	assert.ok(detailCalls.length > 0);
	assert.ok(detailCalls.every((c) => c.includeWorktreeChanges === false));
	// Verify watchPr was NOT duplicated for the same PR
	assert.deepEqual(watchCalls, ["acme/web#102"]);
});

test("runInteractiveTui: pressing Enter on an idle REVIEWING PR starts reviewPrNow while Right only inspects", async () => {
	const prReviewedRef = makePrRef({ number: 201, title: "Already reviewed PR" });
	const prReviewingRef = makePrRef({ number: 202, title: "Stalled reviewing PR", headSha: "deadbeef1234567890" });
	const prRows: PrSummaryRow[] = [
		makePrRow(prReviewedRef, { state: makePrState(prReviewedRef, { status: "reviewed", findings: [] }) }),
		makePrRow(prReviewingRef, {
			busy: false,
			awaitingApproval: false,
			state: makePrState(prReviewingRef, { status: "reviewing", findings: [] }),
		}),
	];

	const reviewCalls: string[] = [];
	const fakeWatch = <T>(value: T) => ({
		value,
		start() {},
		async stop() {},
	});

	const fakeShepherd = {
		harness: {
			async watchTaskGraph() {
				return fakeWatch({ tasks: {} });
			},
			async watchDoc() {
				return fakeWatch({ repos: {}, prs: {} });
			},
		},
		config: { dbPath: "/tmp/test.sqlite", pollIntervalMs: 60_000 },
		getDefaultModel: () => DEFAULT_MODEL,
		getThinkingLevel: () => undefined,
		getPostComments: () => true,
		listRepos: async () => [],
		listPrs: async () => prRows,
		listPendingApprovals: async () => [],
		getAgentActivity: async (): Promise<AgentActivity> => ({
			workingCount: 0,
			awaitingApprovalCount: 0,
			polling: false,
			workingConversationIds: new Set(),
			workingAgents: [],
		}),
		getAgentsOverview: async (): Promise<AgentsOverview> => ({
			agents: [],
			sessionUsage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				byModel: [],
			},
			workingCount: 0,
			awaitingApprovalCount: 0,
			polling: false,
		}),
		watchPr: async (identifier: string) => ({
			ref: identifier === prReviewedRef.key ? prReviewedRef : prReviewingRef,
			watch: fakeWatch({ docs: {} }),
		}),
		getPrDetails: async (identifier: string) => {
			const found = prRows.find((r) => r.ref.key === identifier)!;
			return {
				ref: found.ref,
				state: found.state,
				model: DEFAULT_MODEL,
				usage: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 0,
					totalCost: 0,
					byModel: [],
				},
				live: undefined,
				recentMessages: [],
				pendingApproval: undefined,
				agentChanges: undefined,
				ciStatus: undefined,
				commentsSnapshot: undefined,
			};
		},
		reviewPrNow: async (identifier: string) => {
			reviewCalls.push(identifier);
			return prReviewingRef;
		},
	} as unknown as PrShepherd;

	const fakeInput = new PassThrough() as unknown as NodeJS.ReadStream;
	Object.assign(fakeInput, { isTTY: true, setRawMode: () => fakeInput });
	const chunks: string[] = [];
	const fakeOutput = new PassThrough() as unknown as NodeJS.WriteStream;
	Object.assign(fakeOutput, { isTTY: true, columns: 120, rows: 32 });
	fakeOutput.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

	const fakeModels = {
		getProviders: () => [],
		getModels: () => [],
		getModel: () => undefined,
	} as unknown as Models;
	const fakePiConfig = {
		agentDir: "/tmp/pi",
		loadedProviders: [],
		authProviders: [],
		enabledModels: [],
	} as unknown as LoadedPiConfig;

	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: fakeModels,
		piConfig: fakePiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput,
		output: fakeOutput,
	});

	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const lastFrame = () => stripAnsi(chunks[chunks.length - 1] ?? "");

	await wait(40);
	// 1) Pressing Enter on a REVIEWED PR (#201) opens detail without triggering reviewPrNow
	fakeInput.write("\r");
	await wait(30);
	assert.deepEqual(reviewCalls, []);
	fakeInput.write("\x1b");
	await wait(80);

	// 2) Move to REVIEWING PR (#202); Right arrow only inspects without starting review
	fakeInput.write("\x1b[B");
	await wait(10);
	fakeInput.write("\x1b[C");
	await wait(30);
	assert.deepEqual(reviewCalls, []);
	fakeInput.write("\x1b");
	await wait(80);

	// 3) Press Enter on REVIEWING PR (#202) -> opens detail on Transcript tab AND starts reviewPrNow
	fakeInput.write("\r");
	await wait(40);
	assert.deepEqual(reviewCalls, ["acme/web#202"]);
	assert.match(lastFrame(), /Started review for acme\/web#202 @ deadbeef/);

	// Pressing q in detail view returns to table (does not quit)
	fakeInput.write("q");
	await wait(20);
	assert.match(lastFrame(), /Already reviewed PR/);

	fakeInput.write("\x03");
	const exitAction = await tuiPromise;
	assert.equal(exitAction, "quit");
});

test("runInteractiveTui: requires double Ctrl+C within 2s when agents are actively working", async () => {
	const prRef = makePrRef({ number: 301, title: "Active PR" });
	const prRows: PrSummaryRow[] = [
		makePrRow(prRef, { busy: true, state: makePrState(prRef, { status: "reviewing", findings: [] }) }),
	];
	const fakeWatch = <T>(value: T) => ({
		value,
		start() {},
		async stop() {},
	});
	const fakeShepherd = {
		harness: {
			async watchTaskGraph() {
				return fakeWatch({ tasks: {} });
			},
			async watchDoc() {
				return fakeWatch({ repos: {}, prs: {} });
			},
		},
		config: { dbPath: "/tmp/test.sqlite", pollIntervalMs: 60_000 },
		getDefaultModel: () => DEFAULT_MODEL,
		getThinkingLevel: () => undefined,
		getPostComments: () => true,
		listRepos: async () => [],
		listPrs: async () => prRows,
		listPendingApprovals: async () => [],
		getAgentActivity: async (): Promise<AgentActivity> => ({
			workingCount: 1,
			awaitingApprovalCount: 0,
			polling: false,
			workingConversationIds: new Set([prRef.conversationId]),
			workingAgents: [{ conversationId: prRef.conversationId, prKey: prRef.key, label: "#301", activity: "thinking" }],
		}),
		getAgentsOverview: async (): Promise<AgentsOverview> => ({
			agents: [],
			sessionUsage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				byModel: [],
			},
			workingCount: 1,
			awaitingApprovalCount: 0,
			polling: false,
		}),
	} as unknown as PrShepherd;

	const fakeInput = new PassThrough() as unknown as NodeJS.ReadStream;
	Object.assign(fakeInput, { isTTY: true, setRawMode: () => fakeInput });
	const chunks: string[] = [];
	const fakeOutput = new PassThrough() as unknown as NodeJS.WriteStream;
	Object.assign(fakeOutput, { isTTY: true, columns: 120, rows: 32 });
	fakeOutput.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

	const fakeModels = {
		getProviders: () => [],
		getModels: () => [],
		getModel: () => undefined,
	} as unknown as Models;
	const fakePiConfig = {
		agentDir: "/tmp/pi",
		loadedProviders: [],
		authProviders: [],
		enabledModels: [],
	} as unknown as LoadedPiConfig;

	let exited = false;
	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: fakeModels,
		piConfig: fakePiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput,
		output: fakeOutput,
	}).then((res) => {
		exited = true;
		return res;
	});

	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const lastFrame = () => stripAnsi(chunks[chunks.length - 1] ?? "");

	await wait(40);
	// First Ctrl+C warns without exiting
	fakeInput.write("\x03");
	await wait(25);
	assert.equal(exited, false);
	assert.match(lastFrame(), /1 agent\(s\) still working — press Ctrl\+C again within 2s to quit/);

	// Second Ctrl+C within 2s exits cleanly
	fakeInput.write("\x03");
	const action = await tuiPromise;
	assert.equal(action, "quit");
});

test("formatAge, sortPrRows, responsive PR table with AGE/DRAFT, and enriched Agents view", () => {
	const now = Date.parse("2026-12-02T12:00:00Z");
	assert.equal(formatAge(now - 2_000, now), "now");
	assert.equal(formatAge(now - 45_000, now), "45s");
	assert.equal(formatAge(now - 18 * 60_000, now), "18m");
	assert.equal(formatAge(now - 5 * 3_600_000, now), "5h");
	assert.equal(formatAge(now - 4 * 86_400_000, now), "4d");
	assert.equal(formatAge(now - 21 * 86_400_000, now), "3w");
	assert.equal(formatAge(now - 90 * 86_400_000, now), "3mo");
	assert.equal(formatAge(undefined, now), "-");

	const prOld = makePrRow(
		{
			number: 10,
			title: "Old PR",
			createdAt: "2026-11-10T12:00:00Z",
			updatedAt: "2026-12-01T12:00:00Z",
			isDraft: true,
		},
		{ state: makePrState(makePrRef({ number: 10 }), { status: "reviewing", findings: [] }) },
	);
	const prNew = makePrRow(
		{
			number: 11,
			title: "New critical PR",
			createdAt: "2026-12-02T09:00:00Z",
			updatedAt: "2026-12-02T11:45:00Z",
		},
		{
			state: makePrState(makePrRef({ number: 11 }), {
				status: "reviewed",
				findings: [{ id: "f-1", severity: "critical", title: "SQLi", details: "bad", status: "open" }],
			}),
		},
	);

	assert.deepEqual(
		sortPrRows([prNew, prOld], "oldest").map((r) => r.ref.number),
		[10, 11],
	);
	assert.deepEqual(
		sortPrRows([prOld, prNew], "newest").map((r) => r.ref.number),
		[11, 10],
	);
	assert.deepEqual(
		sortPrRows([prOld, prNew], "updated").map((r) => r.ref.number),
		[11, 10],
	);
	assert.deepEqual(
		sortPrRows([prOld, prNew], "findings").map((r) => r.ref.number),
		[11, 10],
	);
	assert.deepEqual(
		sortPrRows([prNew, prOld], "status").map((r) => r.ref.number),
		[10, 11],
	);

	// Wide table shows AGE, REPO, AUTHOR, FINDINGS, and [DRAFT]
	const widePlain = renderPrTable([prOld, prNew], 0, 0, "⠋", 130, 6, () => {}, now)
		.map(stripAnsi)
		.join("\n");
	assert.match(widePlain, /AGE/);
	assert.match(widePlain, /3w/);
	assert.match(widePlain, /3h/);
	assert.match(widePlain, /\[DRAFT\] Old PR/);

	// Compact split-pane table (62 cols) hides REPO/AUTHOR/FINDINGS while keeping PR, STATUS, CI, AGE, TITLE
	const narrowHeader = stripAnsi(renderPrTable([prOld, prNew], 0, 0, "⠋", 62, 6, () => {}, now)[0] ?? "");
	assert.match(narrowHeader, /PR/);
	assert.match(narrowHeader, /AGE/);
	assert.match(narrowHeader, /TITLE/);
	assert.doesNotMatch(narrowHeader, /AUTHOR/);
	assert.doesNotMatch(narrowHeader, /REPO/);

	// Preview pane includes opened/updated age & sha
	const previewPlain = renderTablePreviewPane(prOld, undefined, undefined, new Map(), "⠋", now, 120, 6)
		.map(stripAnsi)
		.join("\n");
	assert.match(previewPlain, /\[DRAFT\]/);
	assert.match(previewPlain, /opened 3w ago/);
	assert.match(previewPlain, /upd 1d/);

	// Enriched Agents pane: repoShort#number, Slots, RETRY/STALLED states, turns, liveSteps
	const workingAgent: AgentRunRow = {
		conversationId: 1 as ConversationId,
		prKey: "emartech/me-cli#12",
		repoShort: "me-cli",
		prNumber: 12,
		label: "#12",
		title: "Retry test",
		status: "working",
		retrying: { attempt: 2, error: "502 Bad Gateway" },
		activity: "retrying (attempt 2)",
		liveSteps: ["retry #2: 502 Bad Gateway", "⚙ bash: npm test"],
		startedAt: now - 40_000,
		turns: 3,
		model: DEFAULT_MODEL,
		usage: {
			inputTokens: 1000,
			outputTokens: 200,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 1200,
			totalCost: 0.01,
			byModel: [],
		},
	};
	const stalledAgent: AgentRunRow = {
		conversationId: 2 as ConversationId,
		prKey: "emartech/me-msg-generator#3646",
		repoShort: "me-msg-generator",
		prNumber: 3646,
		label: "#3646",
		title: "Upgrade bullmq",
		status: "idle",
		prStatus: "reviewing",
		isStalled: true,
		activity: "stalled in reviewing (press r to retry)",
		lastActivityAt: now - 2 * 3_600_000,
		usage: {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 0,
			totalCost: 0,
			byModel: [],
		},
	};
	const idleAgent: AgentRunRow = {
		conversationId: 3 as ConversationId,
		prKey: "emartech/me-cli#15",
		repoShort: "me-cli",
		prNumber: 15,
		label: "#15",
		title: "Done PR",
		status: "idle",
		prStatus: "reviewed",
		activity: "reviewed",
		usage: {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 0,
			totalCost: 0,
			byModel: [],
		},
	};

	const allAgents = [workingAgent, stalledAgent, idleAgent];
	assert.deepEqual(
		filterAgentRows(allAgents, "running").map((a) => a.prNumber),
		[12],
	);
	assert.deepEqual(
		filterAgentRows(allAgents, "attention").map((a) => a.prNumber),
		[12, 3646],
	);
	assert.deepEqual(
		filterAgentRows(allAgents, "all").map((a) => a.prNumber),
		[12, 3646, 15],
	);

	const overview: AgentsOverview = {
		agents: allAgents,
		sessionUsage: workingAgent.usage,
		workingCount: 1,
		awaitingApprovalCount: 0,
		stalledCount: 1,
		maxConcurrentReviews: 3,
		polling: false,
	};
	const agentsPlain = renderAgentsPane(
		overview,
		allAgents,
		0,
		0,
		"all",
		DEFAULT_MODEL,
		new Map(),
		"⠙",
		now,
		130,
		22,
		() => {},
	)
		.map(stripAnsi)
		.join("\n");
	assert.match(agentsPlain, /Slots:1\/3/);
	assert.match(agentsPlain, /1 stalled/);
	assert.match(agentsPlain, /me-cli#12/);
	assert.match(agentsPlain, /me-msg-generator#3646/);
	assert.match(agentsPlain, /RETRY/);
	assert.match(agentsPlain, /STALLED/);
	assert.match(agentsPlain, /t3/);
	assert.match(agentsPlain, /502 Bad Gateway/);
	assert.match(agentsPlain, /⚙ bash: npm test/);
});

test("status filtering, repo filtering, human/bot filter, smart search tokens, and renderPrFilterBar", () => {
	const rWorking = makePrRow(
		{ number: 1, ownerRepo: "acme/cli", title: "Working PR", author: "alice", ciOverall: "pending" },
		{ busy: true },
	);
	const rApproval = makePrRow(
		{ number: 2, ownerRepo: "acme/cli", title: "Approval PR", author: "bob", ciOverall: "pass", labels: ["security"] },
		{ awaitingApproval: true },
	);
	const rReviewing = makePrRow(
		{
			number: 3,
			ownerRepo: "acme/api",
			title: "Stalled reviewing PR",
			author: "app/renovate",
			headRef: "renovate/foo",
			isDraft: true,
		},
		{
			state: makePrState(makePrRef({ number: 3, ownerRepo: "acme/api", headSha: "1111111" }), {
				status: "reviewing",
				lastReviewedSha: "0000000",
			}),
		},
	);
	const rApprovedRef = makePrRef({
		number: 4,
		ownerRepo: "acme/api",
		title: "Approved PR",
		author: "carol",
		headSha: "aaaa111",
	});
	const rApproved = makePrRow(rApprovedRef, {
		state: makePrState(rApprovedRef, {
			status: "reviewed",
			postedReviews: [{ sha: "aaaa111", event: "APPROVE", body: "LGTM", postedAt: 1 }],
		}),
	});
	const rQueued = makePrRow(
		{ number: 5, ownerRepo: "acme/api", title: "Queued PR", author: "dave", ciOverall: "fail" },
		{ state: makePrState(makePrRef({ number: 5, ownerRepo: "acme/api" }), { status: "queued" }) },
	);

	const rows = [rWorking, rApproval, rReviewing, rApproved, rQueued];

	assert.equal(getEffectivePrStatus(rWorking), "working");
	assert.equal(getEffectivePrStatus(rApproval), "approval");
	assert.equal(getEffectivePrStatus(rReviewing), "reviewing");
	assert.equal(getEffectivePrStatus(rApproved), "approved");
	assert.equal(getEffectivePrStatus(rQueued), "queued");

	// Human vs Bots filter
	assert.deepEqual(
		filterPrRows(rows, "human", "").map((r) => r.ref.number),
		[1, 2, 4, 5],
	);
	assert.deepEqual(
		filterPrRows(rows, "bots", "").map((r) => r.ref.number),
		[3],
	);

	// Status & repo filter options
	assert.deepEqual(
		filterPrRows(rows, "all", "", { statusFilter: "reviewing" }).map((r) => r.ref.number),
		[3],
	);
	assert.deepEqual(
		filterPrRows(rows, "all", "", { statusFilter: "approved" }).map((r) => r.ref.number),
		[4],
	);
	assert.deepEqual(
		filterPrRows(rows, "all", "", { repoFilter: "acme/cli" }).map((r) => r.ref.number),
		[1, 2],
	);
	assert.deepEqual(
		filterPrRows(rows, "all", "", { statusFilter: "approval", repoFilter: "acme/cli" }).map((r) => r.ref.number),
		[2],
	);

	// Smart search tokens & negation
	assert.deepEqual(
		filterPrRows(rows, "all", "status:queued").map((r) => r.ref.number),
		[5],
	);
	assert.deepEqual(
		filterPrRows(rows, "all", "-renovate repo:api").map((r) => r.ref.number),
		[4, 5],
	);
	assert.deepEqual(
		filterPrRows(rows, "all", "label:security @bob").map((r) => r.ref.number),
		[2],
	);
	assert.deepEqual(
		filterPrRows(rows, "all", "is:draft is:stalled").map((r) => r.ref.number),
		[3],
	);
	assert.deepEqual(
		filterPrRows(rows, "all", "-is:bot ci:fail").map((r) => r.ref.number),
		[5],
	);

	// Filter bar renders counts and active status/repo/search chips
	const bar = stripAnsi(
		renderPrFilterBar({
			allRows: rows,
			filterMode: "human",
			statusFilter: "approval",
			repoFilter: "acme/cli",
			repoCount: 2,
			sortMode: "oldest",
			searchQuery: "@bob",
			cols: 140,
		}),
	);
	assert.match(bar, /1:All 1/);
	assert.match(bar, /6:Human 1/);
	assert.match(bar, /t:approval/);
	assert.match(bar, /R:cli/);
	assert.match(bar, /S:oldest/);
	assert.match(bar, /\/@bob/);
});

test("renderHelpModal and compositeFloatingBox render a centered floating window with scrolling", () => {
	// Wide terminal: 2-column rounded modal with all sections visible and exact border width
	const wideBox = renderHelpModal({ cols: 128, rows: 32, activeMode: "table" });
	assert.equal(wideBox.width, 120);
	assert.ok(wideBox.lines[0]!.includes("╭─"));
	assert.ok(wideBox.lines[wideBox.lines.length - 1]!.includes("╰─"));
	for (const line of wideBox.lines) {
		assert.equal(visibleLength(line), wideBox.width);
	}
	const widePlain = wideBox.lines.map(stripAnsi).join("\n");
	assert.match(widePlain, /PR Shepherd Help · PR Table/);
	assert.match(widePlain, /PR TABLE FILTERS & SORT/);
	assert.match(widePlain, /SEARCH SYNTAX/);
	assert.match(widePlain, /PR INSPECTOR/);
	assert.match(widePlain, /SETTINGS & REPOS/);
	assert.doesNotMatch(widePlain, /↑\/↓ scroll/);

	// Compositing preserves header row (row 0), dims backdrop, and centers the floating window
	const bg = Array.from({ length: 34 }, (_, i) =>
		i === 0 ? "HEADER ROW" : `bg-row-${i}  [💬 new]  Fix auth middleware edge case`,
	);
	const composited = compositeFloatingBox(bg, wideBox, 128, { minTop: 1, dimStartRow: 1 });
	assert.equal(composited.length, 34);
	assert.equal(composited[0], "HEADER ROW");
	assert.ok(composited[1]!.includes("\x1b[2m"));
	const compositedPlain = composited.map(stripAnsi).join("\n");
	assert.match(compositedPlain, /╭─ PR Shepherd Help · PR Table/);
	assert.match(compositedPlain, /bg-row-1/);

	// Narrow/short terminal: single-column with scroll indicator and clamped offset
	let clamped = -1;
	const narrowBox = renderHelpModal({
		cols: 78,
		rows: 18,
		activeMode: "detail",
		scrollOffset: 999,
		setScrollOffset: (next) => {
			clamped = next;
		},
	});
	assert.ok(clamped > 0);
	for (const line of narrowBox.lines) {
		assert.equal(visibleLength(line), narrowBox.width);
	}
	const narrowPlain = narrowBox.lines.map(stripAnsi).join("\n");
	assert.match(narrowPlain, /PR Shepherd Help · PR Inspector/);
	assert.match(narrowPlain, /↑\/↓ scroll/);
	assert.match(narrowPlain, /SETTINGS & REPOS/);
});

test("renderDetailPane changes tab toggles between full PR diff and local agent edits", () => {
	const ref = makePrRef({ number: 55, title: "Add diff toggle" });
	const row = makePrRow(ref);
	const detail: DetailSnapshot = {
		prKey: ref.key,
		findings: [],
		recentMessages: [],
		prDiff: {
			mode: "full",
			range: "origin/main...abcdef12",
			commits: "abcdef1 feat: add diff toggle (alice)",
			changedFiles: " src/foo.ts | 2 +\n package-lock.json | 500 ++",
			excludedFiles: ["package-lock.json"],
			diff: "diff --git a/src/foo.ts b/src/foo.ts\n+export const ok = true;",
			truncated: false,
		},
		agentChanges: {
			worktreePath: ref.worktreePath,
			baseHeadSha: ref.headSha,
			currentHeadSha: ref.headSha,
			hasChanges: true,
			localCommits: [{ sha: "99999999", subject: "fix: agent tweak" }],
			statusShort: "M src/foo.ts",
			diffStat: " src/foo.ts | 1 +",
			diff: "+// agent fix",
			untrackedFiles: [],
			truncated: false,
			source: "worktree",
		},
	};

	const prDiffPlain = renderDetailPane(
		row,
		detail,
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		1_700_000_000_000,
		"changes",
		0,
		0,
		0,
		110,
		22,
		() => {},
		undefined,
		"pr-diff",
	)
		.map(stripAnsi)
		.join("\n");
	assert.match(prDiffPlain, /PR DIFF/);
	assert.match(prDiffPlain, /Commits \(1\):/);
	assert.match(prDiffPlain, /Omitted lockfiles\/generated \(1\): package-lock\.json/);
	assert.match(prDiffPlain, /\+export const ok = true;/);

	const agentEditsPlain = renderDetailPane(
		row,
		detail,
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		1_700_000_000_000,
		"changes",
		0,
		0,
		0,
		110,
		22,
		() => {},
		undefined,
		"agent-edits",
	)
		.map(stripAnsi)
		.join("\n");
	assert.match(agentEditsPlain, /UNPUSHED AGENT CHANGES/);
	assert.match(agentEditsPlain, /fix: agent tweak/);
	assert.match(agentEditsPlain, /\+\/\/ agent fix/);
});

test("runInteractiveTui: [ / ] switches PRs inside Detail view and Shift+Tab reverses tabs", async () => {
	const pr1 = makePrRef({ number: 101, title: "First PR", conversationId: 1 as ConversationId });
	const pr2 = makePrRef({ number: 102, title: "Second PR", conversationId: 2 as ConversationId });
	const prRows: PrSummaryRow[] = [
		makePrRow(pr1, { state: makePrState(pr1, { status: "reviewed", summary: "Summary one", findings: [] }) }),
		makePrRow(pr2, { state: makePrState(pr2, { status: "reviewed", summary: "Summary two", findings: [] }) }),
	];

	const fakeWatch = <T>(value: T) => ({
		value,
		start() {},
		async stop() {},
	});
	const fakeShepherd = {
		harness: {
			watchDoc: async () => fakeWatch({ repos: {}, prs: {} }),
			watchTaskGraph: async () => fakeWatch({ tasks: {} }),
		},
		config: { dbPath: "/tmp/test.sqlite", pollIntervalMs: 60_000 },
		getDefaultModel: () => DEFAULT_MODEL,
		getThinkingLevel: () => undefined,
		getPostComments: () => false,
		listRepos: async () => [{ ownerRepo: "acme/app", localPath: "/tmp/app", addedAt: 1 }],
		listPrs: async () => prRows,
		listPendingApprovals: async () => [],
		getAgentActivity: async (): Promise<AgentActivity> => ({
			workingCount: 0,
			awaitingApprovalCount: 0,
			polling: false,
			workingConversationIds: new Set<ConversationId>(),
			workingAgents: [],
			maxConcurrentReviews: 3,
		}),
		getAgentsOverview: async (): Promise<AgentsOverview> => ({
			agents: [],
			sessionUsage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				byModel: [],
			},
			workingCount: 0,
			awaitingApprovalCount: 0,
			stalledCount: 0,
			maxConcurrentReviews: 3,
			polling: false,
		}),
		getPrDetails: async (identifier: string) => {
			const row = prRows.find((r) => r.ref.key === identifier) ?? prRows[0]!;
			return {
				ref: row.ref,
				state: row.state,
				model: DEFAULT_MODEL,
				usage: row.usage,
				live: undefined,
				recentMessages: [],
				pendingApproval: undefined,
				agentChanges: undefined,
				ciStatus: undefined,
				commentsSnapshot: undefined,
			};
		},
		watchPr: async () => ({
			ref: pr1,
			watch: fakeWatch({ entries: [], live: undefined }),
		}),
		getPrComments: async () => ({ ref: pr1, comments: { fetchedAt: Date.now(), comments: [] } }),
	} as unknown as PrShepherd;

	const fakeInput = new PassThrough() as unknown as NodeJS.ReadStream;
	Object.assign(fakeInput, { isTTY: true, setRawMode: () => fakeInput });
	const chunks: string[] = [];
	const fakeOutput = new PassThrough() as unknown as NodeJS.WriteStream;
	Object.assign(fakeOutput, {
		isTTY: true,
		columns: 120,
		rows: 32,
		write: (chunk: string | Uint8Array) => {
			chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		},
	});

	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: { getProviders: () => [], getModels: () => [], getModel: () => undefined } as unknown as Models,
		piConfig: {
			agentDir: "/tmp/pi",
			loadedProviders: [],
			authProviders: [],
			enabledModels: [],
		} as unknown as LoadedPiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput,
		output: fakeOutput,
	});

	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const lastFrame = () => stripAnsi(chunks[chunks.length - 1] ?? "");

	await wait(40);
	// Enter Detail view on first PR (#101)
	fakeInput.write("\r");
	await wait(40);
	assert.match(lastFrame(), /acme\/web#101/);

	// Press `]` to move directly to second PR (#102) without leaving Detail view
	fakeInput.write("]");
	await wait(40);
	assert.match(lastFrame(), /acme\/web#102/);
	assert.match(lastFrame(), /PR 2\/2/);

	// Press `[` to move back to first PR (#101)
	fakeInput.write("[");
	await wait(40);
	assert.match(lastFrame(), /acme\/web#101/);

	// Press Shift+Tab (\x1b[Z) from 1:Findings -> wraps backward to 6:Comments!
	fakeInput.write("\x1b[Z");
	await wait(30);
	assert.match(lastFrame(), /w\s+address/);
	assert.match(lastFrame(), /R\s+reply/);
	assert.match(lastFrame(), /d\s+resolve/);
	assert.match(lastFrame(), /6\s+refresh/);

	fakeInput.write("\x03");
	const action = await tuiPromise;
	assert.equal(action, "quit");
});

test("runInteractiveTui: K (abort) and X (reset worktree) require y/N confirmation before executing", async () => {
	const pr1 = makePrRef({ number: 201, title: "Confirm test PR", conversationId: 1 as ConversationId });
	const prRows: PrSummaryRow[] = [makePrRow(pr1, { state: makePrState(pr1, { status: "reviewed" }) })];
	let abortCalls = 0;
	let resetCalls = 0;

	const fakeWatch = <T>(value: T) => ({
		value,
		start() {},
		async stop() {},
	});
	const fakeShepherd = {
		harness: {
			watchDoc: async () => fakeWatch({ repos: {}, prs: {} }),
			watchTaskGraph: async () => fakeWatch({ tasks: {} }),
		},
		config: { dbPath: "/tmp/test.sqlite", pollIntervalMs: 60_000 },
		getDefaultModel: () => DEFAULT_MODEL,
		getThinkingLevel: () => undefined,
		getPostComments: () => false,
		listRepos: async () => [],
		listPrs: async () => prRows,
		listPendingApprovals: async () => [],
		getAgentActivity: async (): Promise<AgentActivity> => ({
			workingCount: 0,
			awaitingApprovalCount: 0,
			polling: false,
			workingConversationIds: new Set<ConversationId>(),
			workingAgents: [],
			maxConcurrentReviews: 3,
		}),
		getAgentsOverview: async (): Promise<AgentsOverview> => ({
			agents: [],
			sessionUsage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				byModel: [],
			},
			workingCount: 0,
			awaitingApprovalCount: 0,
			stalledCount: 0,
			maxConcurrentReviews: 3,
			polling: false,
		}),
		abortPr: async () => {
			abortCalls += 1;
			return pr1;
		},
		resetPrWorktree: async () => {
			resetCalls += 1;
			return pr1;
		},
	} as unknown as PrShepherd;

	const fakeInput = new PassThrough() as unknown as NodeJS.ReadStream;
	Object.assign(fakeInput, { isTTY: true, setRawMode: () => fakeInput });
	const chunks: string[] = [];
	const fakeOutput = new PassThrough() as unknown as NodeJS.WriteStream;
	Object.assign(fakeOutput, {
		isTTY: true,
		columns: 120,
		rows: 32,
		write: (chunk: string | Uint8Array) => {
			chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		},
	});

	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: { getProviders: () => [], getModels: () => [], getModel: () => undefined } as unknown as Models,
		piConfig: {
			agentDir: "/tmp/pi",
			loadedProviders: [],
			authProviders: [],
			enabledModels: [],
		} as unknown as LoadedPiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput,
		output: fakeOutput,
	});

	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const lastFrame = () => stripAnsi(chunks[chunks.length - 1] ?? "");

	await wait(40);
	// Press X -> prompts without resetting; press n -> cancels
	fakeInput.write("X");
	await wait(25);
	assert.equal(resetCalls, 0);
	assert.match(lastFrame(), /Discard ALL uncommitted worktree edits on acme\/web#201\? \[y\/N\]/);
	fakeInput.write("n");
	await wait(25);
	assert.equal(resetCalls, 0);

	// Press X then y -> resets once
	fakeInput.write("X");
	await wait(20);
	fakeInput.write("y");
	await wait(40);
	assert.equal(resetCalls, 1);

	// Press K -> prompts without aborting; Enter defaults to No; K then y aborts once
	fakeInput.write("K");
	await wait(25);
	assert.equal(abortCalls, 0);
	assert.match(lastFrame(), /Abort active agent run\/approval on acme\/web#201\? \[y\/N\]/);
	fakeInput.write("\r");
	await wait(25);
	assert.equal(abortCalls, 0);

	fakeInput.write("K");
	await wait(20);
	fakeInput.write("y");
	await wait(40);
	assert.equal(abortCalls, 1);

	fakeInput.write("\x03");
	const action = await tuiPromise;
	assert.equal(action, "quit");
});

test("Unicode display width, surrogate-safe truncation, search highlight, prompt editor, and Markdown renderer", () => {
	// Surrogate-pair emoji width & safe truncation (never produces broken lone surrogates)
	assert.equal(visibleLength("💬"), 2);
	assert.equal(visibleLength("[💬 new]"), 8);
	const clippedEmoji = truncateAnsi("\x1b[36m[💬 new] long title\x1b[0m", 4);
	assert.ok(visibleLength(clippedEmoji) <= 4);
	assert.ok(!/[\uD800-\uDFFF]/.test(stripAnsi(clippedEmoji).replace(/\uD83D\uDCAC/g, "")));

	// Search highlighting preserves original plain text and injects inverse highlight
	const hl = highlightSearchMatches("\x1b[32m+ const token = getToken();\x1b[0m", "token");
	assert.equal(stripAnsi(hl), "+ const token = getToken();");
	assert.ok(hl.includes("\x1b[7m"));

	// Inline prompt cursor editing & horizontal scrolling
	const prompt: InputPromptState = { kind: "steer", label: "Steer acme/web#42", value: "hello world" };
	assert.equal(applyPromptKey(prompt, undefined, { name: "left" }), "updated");
	assert.equal(applyPromptKey(prompt, undefined, { name: "w", ctrl: true }), "updated");
	assert.equal(prompt.value, "hello d");
	assert.equal(applyPromptKey(prompt, undefined, { name: "a", ctrl: true }), "updated");
	assert.equal(applyPromptKey(prompt, "say ", {}), "updated");
	assert.equal(prompt.value, "say hello d");
	assert.equal(applyPromptKey(prompt, undefined, { name: "k", ctrl: true }), "updated");
	assert.equal(prompt.value, "say ");

	const longPromptLine = renderInlinePromptLine("Steer acme/web#42", "a".repeat(200), 195, 60);
	assert.ok(visibleLength(longPromptLine) <= 60);
	assert.match(stripAnsi(longPromptLine), /‹/);

	// Markdown rendering (headings, code blocks, lists, inline bold/code/links)
	const inlineStyled = formatInlineMarkdown("Check **bold**, `foo()`, and [docs](https://example.com)");
	assert.ok(inlineStyled.includes("\x1b[1mbold\x1b[0m"));
	assert.ok(inlineStyled.includes("\x1b[36mfoo()\x1b[0m"));
	assert.match(stripAnsi(inlineStyled), /docs \(https:\/\/example\.com\)/);

	const mdLines = renderMarkdownLines(
		"# Heading\n\n- First **item** with `code`\n- Second item\n\n```ts\nconst x = 1;\n```\n\n> Quoted note",
		60,
	);
	const mdPlain = mdLines.map(stripAnsi).join("\n");
	assert.match(mdPlain, /Heading/);
	assert.match(mdPlain, /• First item with code/);
	assert.match(mdPlain, /┌─ ts ─/);
	assert.match(mdPlain, /│ const x = 1;/);
	assert.match(mdPlain, /│ Quoted note/);

	// Floating text modal (used for Fork answers)
	const modal = renderTextModal({
		title: "Fork Answer · acme/web#42",
		subtitle: "Q: Is this safe?",
		markdown: "## Yes\n\n- Safe because `check()` runs first.",
		cols: 90,
		rows: 20,
	});
	const modalPlain = modal.lines.map(stripAnsi).join("\n");
	assert.match(modalPlain, /Fork Answer · acme\/web#42/);
	assert.match(modalPlain, /y: copy/);
	assert.match(modalPlain, /Safe because check\(\) runs first/);
});

test("renderDetailPane supports in-tab search highlighting, section markers, and interactive fork modal + {/} file jump", async () => {
	const pr1 = makePrRef({ number: 301, title: "Refactor auth", worktreePath: "/tmp/wt-301" });
	const pr1State = makePrState(pr1, {
		findings: [
			{
				id: "F1",
				severity: "major",
				title: "Missing guard",
				file: "src/b.ts",
				line: 12,
				details: "Add a **null check** before calling `verify()`.",
				status: "open",
			},
		],
	});
	const row1 = makePrRow(pr1, { state: pr1State });
	const multiFileDiff = [
		"diff --git a/src/a.ts b/src/a.ts",
		"@@ -1,2 +1,3 @@",
		"+export const alpha = 1;",
		"diff --git a/src/b.ts b/src/b.ts",
		"@@ -10,2 +10,3 @@",
		"+export function verifyToken() { return true; }",
	].join("\n");

	let capturedMeta: DetailLinesMeta = { matchLines: [], sectionLines: [] };
	const lines = renderDetailPane(
		row1,
		{
			prKey: pr1.key,
			findings: pr1State.findings,
			recentMessages: [],
			prDiff: {
				mode: "full",
				range: "main...abc",
				commits: "abc1234 Refactor auth",
				changedFiles: "src/a.ts | 1 +\nsrc/b.ts | 1 +",
				diff: multiFileDiff,
				truncated: false,
			},
		},
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		Date.now(),
		"changes",
		0,
		0,
		0,
		100,
		22,
		() => {},
		undefined,
		"pr-diff",
		{
			searchQuery: "verifyToken",
			onLinesMeta: (meta) => {
				capturedMeta = meta;
			},
		},
	);
	assert.equal(capturedMeta.sectionLines.length, 2);
	assert.equal(capturedMeta.sectionLines[0]?.label, "src/a.ts");
	assert.equal(capturedMeta.sectionLines[1]?.label, "src/b.ts");
	assert.equal(capturedMeta.matchLines.length, 1);
	assert.ok(lines.some((l) => l.includes("\x1b[7m") && stripAnsi(l).includes("verifyToken")));

	// Verify interactive Detail view: D jumps to finding's file, / searches, } jumps files, f opens Fork modal
	const fakeShepherd = {
		harness: {
			watchTaskGraph: async () => ({ value: { tasks: {} }, start: () => {}, stop: async () => {} }),
			watchDoc: async () => ({ value: { repos: [], prs: {} }, start: () => {}, stop: async () => {} }),
		},
		getThinkingLevel: () => undefined,
		getPostComments: () => true,
		listRepos: async () => [{ ownerRepo: "acme/web", localPath: "/tmp/acme-web" }],
		listPrs: async () => [row1],
		listPendingApprovals: async () => [],
		getAgentActivity: async (): Promise<AgentActivity> => ({
			workingCount: 0,
			awaitingApprovalCount: 0,
			polling: false,
			workingConversationIds: new Set<ConversationId>(),
			workingAgents: [],
			maxConcurrentReviews: 3,
		}),
		getAgentsOverview: async (): Promise<AgentsOverview> => ({
			agents: [],
			sessionUsage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				byModel: [],
			},
			workingCount: 0,
			awaitingApprovalCount: 0,
			stalledCount: 0,
			maxConcurrentReviews: 3,
			polling: false,
		}),
		watchPr: async () => ({ ref: pr1, watch: { value: { docs: {} }, start: () => {}, stop: async () => {} } }),
		getPrDetails: async () => ({
			ref: pr1,
			state: pr1State,
			recentMessages: [],
			pendingApproval: undefined,
		}),
		getPrDiff: async () => ({
			ref: pr1,
			diff: {
				mode: "full",
				range: "main...abc",
				commits: "abc1234 Refactor auth",
				changedFiles: "src/a.ts | 1 +\nsrc/b.ts | 1 +",
				diff: multiFileDiff,
				truncated: false,
			},
		}),
		getAgentChanges: async () => ({
			ref: pr1,
			changes: {
				hasChanges: false,
				source: "none",
				worktreePath: "/tmp/wt-301",
				localCommits: [],
				diffStat: "",
				diff: "",
			},
		}),
		forkPr: async (_id: string, q: string) => ({
			ref: pr1,
			answer: `### Fork Investigation\n\nAnswer to "${q}": **verified safe** with \`verifyToken()\`.`,
		}),
	} as unknown as PrShepherd;

	const fakeInput = new PassThrough() as unknown as NodeJS.ReadStream;
	Object.assign(fakeInput, { isTTY: true, setRawMode: () => fakeInput });
	const chunks: string[] = [];
	const fakeOutput = new PassThrough() as unknown as NodeJS.WriteStream;
	Object.assign(fakeOutput, {
		isTTY: true,
		columns: 110,
		rows: 30,
		write: (chunk: string | Uint8Array) => {
			chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		},
	});

	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: { getProviders: () => [], getModels: () => [], getModel: () => undefined } as unknown as Models,
		piConfig: {
			agentDir: "/tmp/pi",
			loadedProviders: [],
			authProviders: [],
			enabledModels: [],
		} as unknown as LoadedPiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput,
		output: fakeOutput,
	});

	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const lastFrame = () => stripAnsi(chunks[chunks.length - 1] ?? "");

	await wait(40);
	// Enter Detail view (1:Findings), press D -> jumps to 4:Changes scrolled to src/b.ts
	fakeInput.write("\r");
	await wait(40);
	fakeInput.write("D");
	await wait(60);
	assert.match(lastFrame(), /Jumped to diff: src\/b\.ts/);

	// Press / to search inside 4:Changes for verifyToken
	fakeInput.write("/");
	await wait(20);
	fakeInput.write("verifyToken\r");
	await wait(40);
	assert.match(lastFrame(), /Match 1\/1 for "verifyToken"/);

	// Press Esc once to clear in-tab search (stays in Detail view!)
	fakeInput.write("\x1b");
	await wait(60);
	assert.match(lastFrame(), /Cleared in-tab search/);
	assert.match(lastFrame(), /4:Changes/);

	// Press f to run Fork investigation -> opens scrollable Fork modal
	fakeInput.write("f");
	await wait(20);
	fakeInput.write("Is verifyToken safe?\r");
	await wait(60);
	assert.match(lastFrame(), /Fork Answer · acme\/web#301/);
	assert.match(lastFrame(), /verified safe/);

	// Close modal with Esc, then quit with Ctrl+C
	fakeInput.write("\x1b");
	await wait(60);
	fakeInput.write("\x03");
	const action = await tuiPromise;
	assert.equal(action, "quit");
});

test("theme layout primitives: renderPanel, joinColumns, renderKeycaps, renderPrSidebar, applySelectedRowBg, and formatCompactModel", () => {
	// 1. renderPanel produces exact width & height with rounded corners
	const panel = renderPanel({
		title: "Pull Requests (2)",
		rightTitle: "z:zoom",
		lines: ["row 1", "row 2"],
		width: 44,
		height: 5,
		focused: true,
	});
	assert.equal(panel.length, 5);
	for (const line of panel) {
		assert.equal(visibleLength(line), 44);
	}
	assert.match(stripAnsi(panel[0]!), /^╭─ Pull Requests \(2\) ─+ z:zoom ─╮$/);
	assert.match(stripAnsi(panel[4]!), /^╰─+╯$/);

	// 2. joinColumns composes side-by-side panels cleanly
	const rightPanel = renderPanel({
		title: "Preview",
		lines: ["details"],
		width: 30,
		height: 5,
		focused: false,
	});
	const joined = joinColumns(panel, rightPanel, 44, 30, 1);
	assert.equal(joined.length, 5);
	for (const line of joined) {
		assert.equal(visibleLength(line), 75);
	}

	// 3. renderKeycaps drops trailing items cleanly rather than mid-word clipping
	const keycaps = stripAnsi(
		renderKeycaps(
			[
				{ key: "Enter", label: "inspect" },
				{ key: "z", label: "zoom" },
				{ key: "?", label: "help" },
				{ key: "Ctrl+C", label: "quit-very-long-label" },
			],
			34,
		),
	);
	assert.match(keycaps, /Enter\s+inspect/);
	assert.match(keycaps, /z\s+zoom/);
	assert.doesNotMatch(keycaps, /quit-very-long/);

	// 4. applySelectedRowBg preserves inner ANSI colors while painting the selection bar
	const selRow = applySelectedRowBg("\x1b[32mPASS\x1b[0m text", 24);
	assert.equal(visibleLength(selRow), 24);
	assert.ok(selRow.includes("▎"));
	assert.ok(selRow.includes("\x1b[32mPASS"));

	// 5. formatCompactModel strips provider prefix and clamps neatly
	assert.equal(formatCompactModel({ provider: "anthropic", modelId: "claude-sonnet-4-6" }, 24), "claude-sonnet-4-6");
	assert.equal(formatCompactModel({ provider: "openai", modelId: "o3-mini-high-reasoning-preview" }, 14).length, 14);

	// 6. renderPrSidebar renders compact PR queue entries and updates scroll offset
	const r1 = makePrRow(makePrRef({ number: 11, title: "First feature PR" }));
	const r2 = makePrRow(makePrRef({ number: 12, title: "Second bugfix PR" }), { awaitingApproval: true });
	let sideOffset = 0;
	const sidebar = renderPrSidebar([r1, r2], 1, 0, "⠋", 28, 3, (next) => {
		sideOffset = next;
	});
	assert.equal(sidebar.length, 3);
	assert.equal(sideOffset, 0);
	const sidePlain = sidebar.map(stripAnsi).join("\n");
	assert.match(sidePlain, /#11/);
	assert.match(sidePlain, /▎/);
	assert.match(sidePlain, /#12/);
});

test("runInteractiveTui: wide terminal renders split-pane layout and 'z' toggles full-width zoom", async () => {
	const pr1 = makePrRef({ number: 401, title: "Split pane PR one", conversationId: 1 as ConversationId });
	const pr2 = makePrRef({ number: 402, title: "Split pane PR two", conversationId: 2 as ConversationId });
	const prRows: PrSummaryRow[] = [
		makePrRow(pr1, { state: makePrState(pr1, { status: "reviewed", summary: "First PR summary." }) }),
		makePrRow(pr2, { state: makePrState(pr2, { status: "reviewed", summary: "Second PR summary." }) }),
	];

	const fakeInput = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (m: boolean) => void };
	fakeInput.isTTY = true;
	fakeInput.setRawMode = () => {};
	const frames: string[] = [];
	const fakeOutput = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number; rows?: number };
	fakeOutput.isTTY = true;
	fakeOutput.columns = 136;
	fakeOutput.rows = 30;
	fakeOutput.on("data", (chunk) => {
		frames.push(chunk.toString("utf8"));
	});

	const inertWatch = () => ({ value: { docs: {}, tasks: {} }, start() {}, async stop() {} });
	const mockShepherd = {
		harness: { watchDoc: async () => inertWatch(), watchTaskGraph: async () => inertWatch() },
		getPostComments: () => false,
		getThinkingLevel: () => undefined,
		setThinkingLevel: async () => {},
		listRepos: async () => [{ ownerRepo: "acme/web", localPath: "/tmp/web", addedAt: Date.now() }],
		listPrs: async () => prRows,
		listPendingApprovals: async () => [],
		getAgentActivity: async () => ({
			workingCount: 0,
			awaitingApprovalCount: 0,
			maxConcurrentReviews: 3,
			polling: false,
			workingConversationIds: new Set(),
			workingAgents: [],
		}),
		getAgentsOverview: async () => ({
			workingCount: 0,
			awaitingApprovalCount: 0,
			stalledCount: 0,
			maxConcurrentReviews: 3,
			polling: false,
			sessionUsage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				byModel: [],
			},
			agents: [],
		}),
		watchPr: async () => inertWatch(),
		getPrDetails: async (id: string) => {
			const row = prRows.find((r) => r.ref.key === id || String(r.ref.number) === id) ?? prRows[0]!;
			return { ref: row.ref, state: row.state, model: row.model, recentMessages: [], pendingApproval: undefined };
		},
	} as unknown as PrShepherd;

	const tuiPromise = runInteractiveTui({
		shepherd: mockShepherd,
		models: { getModels: () => [], getModel: () => undefined, getAvailable: async () => [] } as unknown as Models,
		piConfig: { agentDir: "/tmp", loadedProviders: [], authProviders: [], enabledModels: [] } as LoadedPiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput as unknown as NodeJS.ReadStream,
		output: fakeOutput as unknown as NodeJS.WriteStream,
	});

	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const lastFrame = () => stripAnsi(frames[frames.length - 1] ?? "");

	await wait(80);
	// Wide table renders side-by-side Pull Requests + Preview panels on the same header row
	assert.match(lastFrame(), /╭─ Pull Requests \(2\).*╭─ Preview · #401/);

	// Enter -> Detail mode on 136 cols renders side-by-side PR Queue sidebar + Inspector panel
	fakeInput.write("\r");
	await wait(60);
	assert.match(lastFrame(), /╭─ PR Queue \(2\).*╭─ Inspector · acme\/web#401/);

	// Press 'z' -> hides sidebar for full-width zoomed Inspector
	fakeInput.write("z");
	await wait(40);
	assert.match(lastFrame(), /Full-width zoom enabled/);
	assert.doesNotMatch(lastFrame(), /╭─ PR Queue \(2\)/);

	// Press 'z' again -> restores split-pane PR Queue sidebar
	fakeInput.write("z");
	await wait(40);
	assert.match(lastFrame(), /╭─ PR Queue \(2\).*╭─ Inspector · acme\/web#401/);

	fakeInput.write("\x03");
	const action = await tuiPromise;
	assert.equal(action, "quit");
});

test("peer GitHub approval sign renders in PR table, preview pane, merge badge, and status filters", () => {
	const peerQueuedRef = makePrRef({
		number: 511,
		title: "Peer approved feature",
		author: "alice",
		reviewDecision: "APPROVED",
		approvedBy: ["bob", "carol"],
		ciOverall: "pass",
	});
	const peerQueuedRow = makePrRow(peerQueuedRef, {
		state: makePrState(peerQueuedRef, { status: "queued", approvedBy: ["bob", "carol"] }),
	});
	const peerReviewedRef = makePrRef({
		number: 512,
		title: "Reviewed and also peer approved",
		author: "alice",
		approvedBy: ["dave"],
		ciOverall: "pass",
	});
	const peerReviewedRow = makePrRow(peerReviewedRef, {
		state: makePrState(peerReviewedRef, { status: "reviewed", approvedBy: ["dave"] }),
	});

	assert.equal(getEffectivePrStatus(peerQueuedRow), "approved");
	assert.equal(getEffectivePrStatus(peerReviewedRow), "reviewed");
	assert.deepEqual(
		filterPrRows([peerQueuedRow, peerReviewedRow], "all", "is:approved").map((r) => r.ref.number),
		[511, 512],
	);
	assert.deepEqual(
		filterPrRows([peerQueuedRow, peerReviewedRow], "ready", "").map((r) => r.ref.number),
		[511, 512],
	);

	const tablePlain = renderPrTable([peerQueuedRow, peerReviewedRow], 0, 0, "⠋", 120, 6, () => {})
		.map(stripAnsi)
		.join("\n");
	assert.match(tablePlain, /✓ GH APPR/);
	assert.match(tablePlain, /\[✓ @bob \+1\]/);
	assert.match(tablePlain, /✓ REVIEWED/);
	assert.match(tablePlain, /\[✓ @dave\]/);

	const previewPlain = renderTablePreviewPane(peerQueuedRow, undefined, undefined, new Map(), "⠋", Date.now(), 100, 10)
		.map(stripAnsi)
		.join("\n");
	assert.match(previewPlain, /✓ APPROVED ON GITHUB by @bob, @carol/);
	assert.match(previewPlain, /auto-review skipped · r: review/);

	assert.match(stripAnsi(formatMergeBadge("MERGEABLE", "CLEAN", "APPROVED", ["bob", "carol"])), /GH:APPR \(@bob \+1\)/);
});

test("renderHelpModal supports category tabs (1-4) and live keybinding search filtering", () => {
	// Category 4: Search & Badges displays the GitHub approval signs legend
	const badgesBox = renderHelpModal({ cols: 120, rows: 30, activeMode: "table", category: "badges" });
	const badgesPlain = badgesBox.lines.map(stripAnsi).join("\n");
	assert.match(badgesPlain, /STATUS & APPROVAL SIGNS/);
	assert.match(badgesPlain, /\[👀 req\]/);
	assert.match(badgesPlain, /✓ GH APPR/);
	assert.match(badgesPlain, /\[✓ @me\/@user\]/);

	// Live search filters across all sections & badges
	const filteredBox = renderHelpModal({
		cols: 120,
		rows: 30,
		activeMode: "table",
		searchQuery: "rebase",
		searchFocused: true,
	});
	const filteredPlain = filteredBox.lines.map(stripAnsi).join("\n");
	assert.match(filteredPlain, /\/rebase▌/);
	assert.match(filteredPlain, /Showing 1 matching keybinding for "rebase"/);
	assert.match(filteredPlain, /Rebase onto base/);
	assert.doesNotMatch(filteredPlain, /Model picker/);

	// No-match query displays helpful empty state
	const emptyBox = renderHelpModal({ cols: 120, rows: 24, activeMode: "table", searchQuery: "zzzz-no-match" });
	assert.match(emptyBox.lines.map(stripAnsi).join("\n"), /No keybindings match "zzzz-no-match"/);
});

test("GitHub identity awareness: Mine/Req filters, @me & is:requested tokens, and table/preview badges", () => {
	const ownRef = makePrRef({
		number: 801,
		title: "My own branch",
		author: "me-dev",
		approvedBy: ["bob"],
		reviewDecision: "APPROVED",
	});
	const ownRow = makePrRow(ownRef, { state: makePrState(ownRef, { status: "queued", approvedBy: ["bob"] }) });

	const reqRef = makePrRef({
		number: 802,
		title: "Needs my review",
		author: "teammate",
		requestedReviewers: ["me-dev"],
	});
	const reqRow = makePrRow(reqRef, {
		state: makePrState(reqRef, { status: "reviewed", requestedReviewers: ["me-dev"] }),
	});

	const selfApprRef = makePrRef({
		number: 803,
		title: "I approved this",
		author: "carol",
		approvedBy: ["me-dev"],
		reviewDecision: "APPROVED",
	});
	const selfApprRow = makePrRow(selfApprRef, {
		state: makePrState(selfApprRef, { status: "reviewed", approvedBy: ["me-dev"] }),
	});

	const all = [ownRow, reqRow, selfApprRow];
	assert.deepEqual(
		filterPrRows(all, "mine", "", { viewerLogin: "me-dev" }).map((r) => r.ref.number),
		[801],
	);
	assert.deepEqual(
		filterPrRows(all, "requested", "", { viewerLogin: "me-dev" }).map((r) => r.ref.number),
		[802],
	);
	assert.deepEqual(
		filterPrRows(all, "all", "@me", { viewerLogin: "me-dev" }).map((r) => r.ref.number),
		[801],
	);
	assert.deepEqual(
		filterPrRows(all, "all", "is:mine", { viewerLogin: "me-dev" }).map((r) => r.ref.number),
		[801],
	);
	assert.deepEqual(
		filterPrRows(all, "all", "is:requested", { viewerLogin: "me-dev" }).map((r) => r.ref.number),
		[802],
	);
	assert.deepEqual(
		filterPrRows(all, "all", "-is:mine", { viewerLogin: "me-dev" }).map((r) => r.ref.number),
		[802, 803],
	);

	// Filter bar renders 8:Mine & 9:Req only when viewerLogin is set
	const barWithoutViewer = stripAnsi(
		renderPrFilterBar({
			allRows: all,
			filterMode: "all",
			statusFilter: "all",
			repoCount: 1,
			sortMode: "default",
			searchQuery: "",
			cols: 140,
		}),
	);
	assert.doesNotMatch(barWithoutViewer, /8:Mine/);

	const barWithViewer = stripAnsi(
		renderPrFilterBar({
			allRows: all,
			filterMode: "mine",
			statusFilter: "all",
			repoCount: 1,
			sortMode: "default",
			searchQuery: "",
			cols: 140,
			viewerLogin: "me-dev",
		}),
	);
	assert.match(barWithViewer, /8:Mine 1/);
	assert.match(barWithViewer, /9:Req 1/);

	// Table shows [👀 req], [✓ @me] vs [✓ @bob], and @me-dev★ for own PR
	const tablePlain = renderPrTable(all, 0, 0, "⠋", 130, 8, () => {}, Date.now(), undefined, "me-dev")
		.map(stripAnsi)
		.join("\n");
	assert.match(tablePlain, /@me-dev★/);
	assert.match(tablePlain, /\[👀 req\]/);
	assert.match(tablePlain, /\[✓ @me\]/);
	assert.match(tablePlain, /\[✓ @bob\]/);

	// Preview pane shows REVIEW REQUESTED banner and "by you (@me-dev)" distinction
	const reqPreview = renderTablePreviewPane(reqRow, undefined, undefined, new Map(), "⠋", Date.now(), 100, 10, {
		viewerLogin: "me-dev",
	})
		.map(stripAnsi)
		.join("\n");
	assert.match(reqPreview, /👀 REVIEW REQUESTED from @me-dev/);

	const selfApprPreview = renderTablePreviewPane(
		selfApprRow,
		undefined,
		undefined,
		new Map(),
		"⠋",
		Date.now(),
		100,
		10,
		{
			viewerLogin: "me-dev",
		},
	)
		.map(stripAnsi)
		.join("\n");
	assert.match(selfApprPreview, /✓ APPROVED ON GITHUB by you \(@me-dev\)/);
});

test("6:Comments tab renders selectable threads with resolved/outdated badges and interactive resolve/diff actions", async () => {
	const ref = makePrRef({ number: 850, title: "Thread actions PR", author: "alice" });
	const snapshot: import("../src/state.ts").PrCommentsSnapshot = {
		fetchedAt: Date.now(),
		comments: [
			{
				id: "c1",
				kind: "review_comment",
				author: "bob",
				body: "Guard against undefined",
				createdAt: "2026-12-02T10:00:00Z",
				path: "src/app.ts",
				line: 14,
				databaseId: 1001,
				threadId: "PRRT_1",
				isResolved: false,
				isOutdated: true,
			},
			{
				id: "c2",
				kind: "review_comment",
				author: "carol",
				body: "Already fixed",
				createdAt: "2026-12-02T10:05:00Z",
				path: "src/util.ts",
				line: 8,
				databaseId: 1002,
				threadId: "PRRT_2",
				isResolved: true,
			},
		],
	};
	const state = makePrState(ref, { status: "reviewed", commentsSnapshot: snapshot });
	const row = makePrRow(ref, { state });
	const detail: DetailSnapshot = {
		prKey: ref.key,
		model: DEFAULT_MODEL,
		findings: [],
		recentMessages: [],
		commentsSnapshot: snapshot,
	};

	const rendered = renderDetailPane(
		row,
		detail,
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		Date.now(),
		"comments",
		0,
		0,
		0,
		110,
		22,
		() => {},
		() => {},
		"pr-diff",
		{ selectedCommentIndex: 0 },
	)
		.map(stripAnsi)
		.join("\n");

	assert.match(rendered, /1 open \/ 1 resolved thread\(s\)/);
	assert.match(rendered, /w:address w\/ agent/);
	assert.match(rendered, /R:reply on GH/);
	assert.match(rendered, /d:resolve\/unresolve/);
	assert.match(rendered, /\[OPEN\] \[OUTDATED\]/);
	assert.match(rendered, /\[✓ RESOLVED\]/);

	// Interactive test: open PR -> tab 6 -> press d to resolve c1 -> press D to jump to src/app.ts diff
	const resolvedCalls: string[] = [];
	const fakeInput = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (m: boolean) => void };
	fakeInput.isTTY = true;
	fakeInput.setRawMode = () => {};
	const frames: string[] = [];
	const fakeOutput = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number; rows?: number };
	fakeOutput.isTTY = true;
	fakeOutput.columns = 120;
	fakeOutput.rows = 32;
	fakeOutput.on("data", (chunk) => {
		frames.push(chunk.toString("utf8"));
	});
	const inertWatch = () => ({ value: { docs: {}, tasks: {} }, start() {}, async stop() {} });
	const fakeShepherd = {
		harness: { watchDoc: async () => inertWatch(), watchTaskGraph: async () => inertWatch() },
		getDefaultModel: () => DEFAULT_MODEL,
		getThinkingLevel: () => undefined,
		setThinkingLevel: async () => {},
		getPostComments: () => false,
		listPrs: async () => [row],
		listRepos: async () => [{ ownerRepo: "acme/web", localPath: "/tmp/web", addedAt: Date.now() }],
		listPendingApprovals: async () => [],
		getAgentActivity: async () => ({
			workingCount: 0,
			awaitingApprovalCount: 0,
			maxConcurrentReviews: 3,
			polling: false,
			workingConversationIds: new Set<ConversationId>(),
			workingAgents: [],
		}),
		getAgentsOverview: async () => ({
			agents: [],
			sessionUsage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				byModel: [],
			},
			workingCount: 0,
			awaitingApprovalCount: 0,
			stalledCount: 0,
			maxConcurrentReviews: 3,
			polling: false,
		}),
		watchPr: async () => inertWatch(),
		getPrDetails: async () => ({
			ref,
			state,
			model: DEFAULT_MODEL,
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				byModel: [],
			},
			live: undefined,
			recentMessages: [],
			pendingApproval: undefined,
			commentsSnapshot: snapshot,
		}),
		getPrComments: async () => ({ ref, comments: snapshot }),
		getPrDiff: async () => ({
			ref,
			diff: {
				mode: "full" as const,
				range: "main...HEAD",
				changedFiles: "src/app.ts",
				diff: "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n+fixed\n",
				truncated: false,
			},
		}),
		getWorktreeChanges: async () => ({
			ref,
			changes: {
				hasChanges: false,
				stagedFiles: [],
				unstagedFiles: [],
				untrackedFiles: [],
				stat: "",
				diff: "",
				truncated: false,
			},
		}),
		toggleReviewThreadResolved: async (_prKey: string, commentId: string) => {
			resolvedCalls.push(commentId);
			const nextSnap = {
				...snapshot,
				comments: snapshot.comments.map((c) => (c.id === commentId ? { ...c, isResolved: true } : c)),
			};
			return { ref, threadId: "PRRT_1", isResolved: true, comments: nextSnap };
		},
		markCommentsSeen: async () => ref,
	} as unknown as PrShepherd;

	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: { getModels: () => [], getModel: () => undefined, getAvailable: async () => [] } as unknown as Models,
		piConfig: { agentDir: "/tmp", loadedProviders: [], authProviders: [], enabledModels: [] } as LoadedPiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput as unknown as NodeJS.ReadStream,
		output: fakeOutput as unknown as NodeJS.WriteStream,
	});

	await new Promise((r) => setTimeout(r, 60));
	fakeInput.write("\r"); // Open Detail
	await new Promise((r) => setTimeout(r, 60));
	fakeInput.write("6"); // Switch to 6:Comments
	await new Promise((r) => setTimeout(r, 60));
	fakeInput.write("d"); // Resolve selected thread c1
	await new Promise((r) => setTimeout(r, 60));
	assert.deepEqual(resolvedCalls, ["c1"]);

	fakeInput.write("D"); // Jump to diff for src/app.ts
	await new Promise((r) => setTimeout(r, 60));
	const lastFrames = frames.slice(-4).map(stripAnsi).join("\n");
	assert.match(lastFrames, /4:Changes/);

	fakeInput.write("\x03"); // Quit
	await tuiPromise;
});

test("Phase 3: inline push diff preview in 2:Approval, side-by-side diff in 4:Changes, and ! worktree shell", async () => {
	const sampleDiff = [
		"diff --git a/src/math.ts b/src/math.ts",
		"index 1111111..2222222 100644",
		"--- a/src/math.ts",
		"+++ b/src/math.ts",
		"@@ -1,3 +1,3 @@",
		" export function add(a: number, b: number) {",
		"-  return a - b;",
		"+  return a + b;",
		" }",
	].join("\n");

	// 1. renderSideBySideDiffLines pairs deletions and additions side-by-side with line numbers & section markers
	const split = renderSideBySideDiffLines(sampleDiff, 100);
	assert.deepEqual(split.sectionLines, [{ line: 0, label: "src/math.ts" }]);
	const splitPlain = split.lines.map(stripAnsi).join("\n");
	assert.match(splitPlain, /2 -\s+return a - b;.*│.*2 \+\s+return a \+ b;/);

	// Narrow terminal falls back cleanly to unified diff
	const narrow = renderSideBySideDiffLines(sampleDiff, 60);
	assert.match(narrow.lines.map(stripAnsi).join("\n"), /Side-by-side diff requires ≥ 80 cols/);

	// 2. Inline push diff preview in 2:Approval
	const ref = makePrRef({ number: 860, title: "Fix addition bug", worktreePath: process.cwd() });
	const state = makePrState(ref, { status: "reviewed" });
	const row = makePrRow(ref, { state, awaitingApproval: true, approvalKind: "push" });
	const pendingPush: PendingApproval = {
		taskId: 42 as TaskId,
		conversationId: ref.conversationId,
		prKey: ref.key,
		prNumber: ref.number,
		prTitle: ref.title,
		signalKey: "push-1",
		kind: "push",
		event: "PUSH",
		body: "Ready to push fix commit.",
		headRef: ref.headRef,
		commitMessage: "fix: add instead of subtract",
	};
	const detail: DetailSnapshot = {
		prKey: ref.key,
		model: DEFAULT_MODEL,
		findings: [],
		recentMessages: [],
		pendingApproval: pendingPush,
		prDiff: { mode: "full", range: "main...HEAD", changedFiles: "src/math.ts", diff: sampleDiff, truncated: false },
		agentChanges: {
			worktreePath: process.cwd(),
			baseHeadSha: "0000000000000000",
			currentHeadSha: "abcdef1234567890",
			source: "worktree",
			hasChanges: true,
			statusShort: " M src/math.ts",
			untrackedFiles: [],
			localCommits: [{ sha: "abcdef1234567890", subject: "fix: add instead of subtract" }],
			diffStat: " src/math.ts | 2 +-",
			diff: sampleDiff,
			truncated: false,
		},
	};

	const draftLines = renderDetailPane(
		row,
		detail,
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		Date.now(),
		"draft",
		0,
		0,
		0,
		110,
		26,
		() => {},
		() => {},
		"pr-diff",
	)
		.map(stripAnsi)
		.join("\n");
	assert.match(draftLines, /Local unpushed commits \(1\)/);
	assert.match(draftLines, /Inline push diff preview/);
	assert.match(draftLines, /\+\s+return a \+ b;/);

	// 3. Interactive TUI: 'w' toggles side-by-side in 4:Changes and '!' spawns worktree shell
	const spawnedShells: Array<{ worktreePath: string; prKey: string }> = [];
	const fakeInput = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (m: boolean) => void };
	fakeInput.isTTY = true;
	fakeInput.setRawMode = () => {};
	const frames: string[] = [];
	const fakeOutput = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number; rows?: number };
	fakeOutput.isTTY = true;
	fakeOutput.columns = 120;
	fakeOutput.rows = 30;
	fakeOutput.on("data", (chunk) => frames.push(chunk.toString("utf8")));
	const inertWatch = () => ({ value: { docs: {}, tasks: {} }, start() {}, async stop() {} });

	const fakeShepherd = {
		harness: { watchDoc: async () => inertWatch(), watchTaskGraph: async () => inertWatch() },
		getDefaultModel: () => DEFAULT_MODEL,
		getThinkingLevel: () => undefined,
		setThinkingLevel: async () => {},
		getPostComments: () => false,
		listPrs: async () => [row],
		listRepos: async () => [{ ownerRepo: "acme/web", localPath: process.cwd(), addedAt: Date.now() }],
		listPendingApprovals: async () => [pendingPush],
		getAgentActivity: async () => ({
			workingCount: 0,
			awaitingApprovalCount: 1,
			maxConcurrentReviews: 3,
			polling: false,
			workingConversationIds: new Set<ConversationId>(),
			workingAgents: [],
		}),
		getAgentsOverview: async () => ({
			agents: [],
			sessionUsage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				byModel: [],
			},
			workingCount: 0,
			awaitingApprovalCount: 1,
			stalledCount: 0,
			maxConcurrentReviews: 3,
			polling: false,
		}),
		watchPr: async () => inertWatch(),
		getPrDetails: async () => ({
			ref,
			state,
			model: DEFAULT_MODEL,
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				byModel: [],
			},
			live: undefined,
			recentMessages: [],
			pendingApproval: pendingPush,
		}),
		getPrDiff: async () => ({ ref, diff: detail.prDiff! }),
		getAgentChanges: async () => ({ ref, changes: detail.agentChanges! }),
		markCommentsSeen: async () => ref,
	} as unknown as PrShepherd;

	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: { getModels: () => [], getModel: () => undefined, getAvailable: async () => [] } as unknown as Models,
		piConfig: { agentDir: "/tmp", loadedProviders: [], authProviders: [], enabledModels: [] } as LoadedPiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput as unknown as NodeJS.ReadStream,
		output: fakeOutput as unknown as NodeJS.WriteStream,
		spawnShell: (worktreePath, prKey) => {
			spawnedShells.push({ worktreePath, prKey });
			return { status: 0 };
		},
	});

	await new Promise((r) => setTimeout(r, 60));
	fakeInput.write("\r"); // Open Detail
	await new Promise((r) => setTimeout(r, 60));
	fakeInput.write("4"); // 4:Changes
	await new Promise((r) => setTimeout(r, 60));
	fakeInput.write("w"); // Toggle Side-by-Side
	await new Promise((r) => setTimeout(r, 60));
	const splitFrames = frames.slice(-3).map(stripAnsi).join("\n");
	assert.match(splitFrames, /Side-by-Side/);
	assert.match(splitFrames, /return a - b;.*│.*return a \+ b;/);

	fakeInput.write("!"); // Open interactive worktree shell
	await new Promise((r) => setTimeout(r, 60));
	assert.deepEqual(spawnedShells, [{ worktreePath: process.cwd(), prKey: ref.key }]);
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Returned from shell in acme\/web#860/);

	fakeInput.write("\x03");
	await tuiPromise;
});

test("Phase 5: multi-select Space/A batch workflows in PR table and [budget] display", async () => {
	const makeRow = (num: number, title: string, cost: number): PrSummaryRow => ({
		ref: {
			key: `acme/web#${num}`,
			ownerRepo: "acme/web",
			localRepoPath: "/tmp/web",
			number: num,
			title,
			author: "alice",
			headRef: `feat/${num}`,
			baseRef: "main",
			headSha: `sha${num}000000`,
			url: `https://github.com/acme/web/pull/${num}`,
			isDraft: false,
			updatedAt: new Date().toISOString(),
			conversationId: num as ConversationId,
			lastSubmittedSha: "",
			worktreePath: "",
		},
		state: {
			key: `acme/web#${num}`,
			ownerRepo: "acme/web",
			localRepoPath: "/tmp/web",
			number: num,
			title,
			author: "alice",
			headRef: `feat/${num}`,
			baseRef: "main",
			headSha: `sha${num}000000`,
			url: `https://github.com/acme/web/pull/${num}`,
			worktreePath: "",
			status: "queued",
			findings: [],
			postedReviews: [],
		},
		model: DEFAULT_MODEL,
		usage: {
			inputTokens: 100,
			outputTokens: 50,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 150,
			totalCost: cost,
			byModel: [],
		},
		busy: false,
		awaitingApproval: false,
	});

	const r1 = makeRow(901, "Batch PR One", 0.35);
	const r2 = makeRow(902, "Batch PR Two", 0.65);

	// 1. renderPrTable displays [✓] / [ ] selection markers when selectedKeys is non-empty
	const tableText = stripAnsi(
		renderPrTable([r1, r2], 0, 0, "⠋", 100, 8, () => {}, Date.now(), undefined, undefined, new Set([r1.ref.key])).join(
			"\n",
		),
	);
	assert.match(tableText, /SEL\s+PR/);
	assert.match(tableText, /\[✓\]\s+#901/);
	assert.match(tableText, /\[ \]\s+#902/);

	// 2. renderAgentsPane displays budget caps (/ $1.00 and cap $0.50/PR)
	const agentsOverview = {
		agents: [
			{
				conversationId: 901 as ConversationId,
				prKey: r1.ref.key,
				prNumber: 901,
				label: "#901",
				title: r1.ref.title,
				status: "idle" as const,
				prStatus: "queued" as const,
				model: DEFAULT_MODEL,
				activity: "queued",
				usage: r1.usage!,
			},
			{
				conversationId: 902 as ConversationId,
				prKey: r2.ref.key,
				prNumber: 902,
				label: "#902",
				title: r2.ref.title,
				status: "idle" as const,
				prStatus: "queued" as const,
				model: DEFAULT_MODEL,
				activity: "queued",
				usage: r2.usage!,
			},
		],
		sessionUsage: {
			inputTokens: 200,
			outputTokens: 100,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 300,
			totalCost: 1.0,
			byModel: [],
		},
		usageByRepo: [
			{ ownerRepo: "acme/api", repoShort: "api", prCount: 3, totalTokens: 220, totalCost: 0.7 },
			{ ownerRepo: "acme/web", repoShort: "web", prCount: 2, totalTokens: 80, totalCost: 0.3 },
		],
		workingCount: 0,
		awaitingApprovalCount: 0,
		stalledCount: 0,
		maxConcurrentReviews: 3,
		budget: { maxCostPerPr: 0.5, maxSessionCost: 1.0 },
		polling: false,
	};
	const agentsPaneText = stripAnsi(
		renderAgentsPane(
			agentsOverview,
			agentsOverview.agents,
			0,
			0,
			"all",
			DEFAULT_MODEL,
			new Map(),
			"⠋",
			Date.now(),
			140,
			16,
			() => {},
		).join("\n"),
	);
	assert.match(agentsPaneText, /Total: \$1\.00\/\$1\.00/);
	assert.match(agentsPaneText, /cap \$0\.5000\/PR/);
	assert.match(agentsPaneText, /Spend by repo:.*api \$0\.7000 \(70% · 3 PRs\).*web \$0\.3000 \(30% · 2 PRs\)/);

	// 3. Interactive TUI: Space toggles + advances, A toggles all, batch r reviews both, batch K + y aborts both, header shows ⚠ $1.00/$1.00
	const reviewedKeys: string[] = [];
	const abortedKeys: string[] = [];
	const steeredCalls: Array<{ key: string; msg: string }> = [];

	const fakeInput = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (m: boolean) => void };
	fakeInput.isTTY = true;
	fakeInput.setRawMode = () => {};
	const frames: string[] = [];
	const fakeOutput = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number; rows?: number };
	fakeOutput.isTTY = true;
	fakeOutput.columns = 120;
	fakeOutput.rows = 30;
	fakeOutput.on("data", (chunk) => frames.push(chunk.toString("utf8")));
	const inertWatch = () => ({ value: { docs: {}, tasks: {} }, start() {}, async stop() {} });

	const fakeShepherd = {
		harness: { watchDoc: async () => inertWatch(), watchTaskGraph: async () => inertWatch() },
		getDefaultModel: () => DEFAULT_MODEL,
		getThinkingLevel: () => undefined,
		setThinkingLevel: async () => {},
		getPostComments: () => false,
		getTuiSnapshot: async () => ({
			rows: [r1, r2],
			repos: [{ ownerRepo: "acme/web", localPath: "/tmp/web", addedAt: Date.now() }],
			approvals: [],
			activity: {
				workingCount: 0,
				awaitingApprovalCount: 0,
				maxConcurrentReviews: 3,
				polling: false,
				workingConversationIds: new Set<ConversationId>(),
				workingAgents: [],
			},
			overview: agentsOverview,
		}),
		reviewPrNow: async (prKey: string) => {
			reviewedKeys.push(prKey);
			return prKey === r1.ref.key ? r1.ref : r2.ref;
		},
		abortPr: async (prKey: string) => {
			abortedKeys.push(prKey);
			return prKey === r1.ref.key ? r1.ref : r2.ref;
		},
		steerPr: async (prKey: string, msg: string) => {
			steeredCalls.push({ key: prKey, msg });
			return { ref: prKey === r1.ref.key ? r1.ref : r2.ref, mode: "followUp" as const };
		},
	} as unknown as PrShepherd;

	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: { getModels: () => [], getModel: () => undefined, getAvailable: async () => [] } as unknown as Models,
		piConfig: { agentDir: "/tmp", loadedProviders: [], authProviders: [], enabledModels: [] } as LoadedPiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput as unknown as NodeJS.ReadStream,
		output: fakeOutput as unknown as NodeJS.WriteStream,
	});

	await new Promise((r) => setTimeout(r, 60));
	// Header shows over-budget warning badge
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /⚠ \$1\.00\/\$1\.00/);

	// Space selects #901 and moves to #902; Space again selects #902
	fakeInput.write(" ");
	await new Promise((r) => setTimeout(r, 40));
	fakeInput.write(" ");
	await new Promise((r) => setTimeout(r, 40));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /2 selected/);

	// Esc clears selection (Node readline waits ~500ms to disambiguate bare Escape from ANSI escape sequences)
	fakeInput.write("\x1b");
	await new Promise((r) => setTimeout(r, 560));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Cleared PR selection/);

	// 'A' selects all visible PRs, then 'r' triggers batch review for both
	fakeInput.write("A");
	await new Promise((r) => setTimeout(r, 40));
	fakeInput.write("r");
	await new Promise((r) => setTimeout(r, 80));
	assert.deepEqual(reviewedKeys, [r1.ref.key, r2.ref.key]);

	// 'A' + 'K' + 'y' triggers batch abort with confirmation
	fakeInput.write("A");
	await new Promise((r) => setTimeout(r, 40));
	fakeInput.write("K");
	await new Promise((r) => setTimeout(r, 40));
	assert.match(
		stripAnsi(frames[frames.length - 1] ?? ""),
		/Abort active agent runs\/approvals on 2 selected PR\(s\)\?/,
	);
	fakeInput.write("y");
	await new Promise((r) => setTimeout(r, 80));
	assert.deepEqual(abortedKeys, [r1.ref.key, r2.ref.key]);

	// 'A' + 's' + text + Enter steers both selected PRs
	fakeInput.write("A");
	await new Promise((r) => setTimeout(r, 40));
	fakeInput.write("s");
	await new Promise((r) => setTimeout(r, 40));
	fakeInput.write("focus on security\r");
	await new Promise((r) => setTimeout(r, 80));
	assert.deepEqual(steeredCalls, [
		{ key: r1.ref.key, msg: "focus on security" },
		{ key: r2.ref.key, msg: "focus on security" },
	]);

	fakeInput.write("\x03");
	await tuiPromise;
});

test("TUI live budget override (r -> y), B live budget editor, Today daily cap, and 5:CI R re-run failed Actions", async () => {
	const r1Ref = makePrRef({
		ownerRepo: "acme/web",
		key: "acme/web#920",
		number: 920,
		title: "CI & budget test PR",
		ciOverall: "fail",
		ciFailedCount: 1,
		ciFailedNames: ["unit-tests"],
	});
	const r1 = makePrRow(r1Ref, { state: makePrState(r1Ref, { status: "reviewed" }) });
	let activeBudget: BudgetConfig | undefined = { maxSessionCost: 1.0, maxDailyCost: 0.5, maxCostPerPr: 0.25 };
	const reviewCalls: Array<{ key: string; ignoreBudget: boolean }> = [];
	const rerunKeys: string[] = [];

	const agentsOverview: AgentsOverview = {
		agents: [],
		sessionUsage: {
			inputTokens: 1000,
			outputTokens: 500,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 1500,
			totalCost: 0.6,
			byModel: [],
		},
		dailyCostUsd: 0.55,
		workingCount: 0,
		awaitingApprovalCount: 0,
		maxConcurrentReviews: 3,
		budget: activeBudget,
		polling: false,
	};

	// Verify renderAgentsPane renders Today:$0.55/$0.50 daily cap
	const agentLines = renderAgentsPane(
		agentsOverview,
		[],
		0,
		0,
		"all",
		DEFAULT_MODEL,
		new Map(),
		"⠋",
		Date.now(),
		130,
		16,
		() => {},
	);
	assert.match(stripAnsi(agentLines[0] ?? ""), /Today:\$0\.5500\/\$0\.5000/);

	const fakeInput = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (m: boolean) => void };
	fakeInput.isTTY = true;
	fakeInput.setRawMode = () => {};
	const frames: string[] = [];
	const fakeOutput = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number; rows?: number };
	fakeOutput.isTTY = true;
	fakeOutput.columns = 120;
	fakeOutput.rows = 30;
	fakeOutput.on("data", (chunk) => frames.push(chunk.toString("utf8")));
	const inertWatch = () => ({ value: { docs: {}, tasks: {} }, start() {}, async stop() {} });

	const fakeShepherd = {
		harness: { watchDoc: async () => inertWatch(), watchTaskGraph: async () => inertWatch() },
		getDefaultModel: () => DEFAULT_MODEL,
		getThinkingLevel: () => undefined,
		setThinkingLevel: async () => {},
		getPostComments: () => false,
		getBudget: () => activeBudget,
		setBudget: async (next: BudgetConfig | undefined) => {
			activeBudget = next;
			return activeBudget;
		},
		getTuiSnapshot: async () => ({
			rows: [r1],
			repos: [{ ownerRepo: "acme/web", localPath: "/tmp/web", addedAt: Date.now() }],
			approvals: [],
			activity: {
				workingCount: 0,
				awaitingApprovalCount: 0,
				maxConcurrentReviews: 3,
				polling: false,
				workingConversationIds: new Set<ConversationId>(),
				workingAgents: [],
			},
			overview: { ...agentsOverview, budget: activeBudget },
		}),
		getPrDetails: async () => ({
			ref: r1.ref,
			state: r1.state,
			findings: [],
			recentMessages: [],
			ciStatus: {
				overall: "fail",
				total: 1,
				passed: 0,
				failed: 1,
				pending: 0,
				checks: [{ name: "unit-tests", bucket: "fail", state: "FAILURE", runId: "55555" }],
				fetchedAt: Date.now(),
			},
		}),
		getPrCiStatus: async () => ({
			ref: r1.ref,
			ciStatus: {
				overall: "fail",
				total: 1,
				passed: 0,
				failed: 1,
				pending: 0,
				checks: [{ name: "unit-tests", bucket: "fail", state: "FAILURE", runId: "55555" }],
				fetchedAt: Date.now(),
			},
		}),
		rerunFailedCi: async (prKey: string) => {
			rerunKeys.push(prKey);
			return { ref: r1.ref, result: { rerunIds: ["55555"], failed: [] }, checkNames: ["unit-tests"] };
		},
		reviewPrNow: async (prKey: string, _ctx: unknown, opts?: { readonly ignoreBudget?: boolean }) => {
			reviewCalls.push({ key: prKey, ignoreBudget: Boolean(opts?.ignoreBudget) });
			if (!opts?.ignoreBudget) {
				throw new BudgetExceededError({
					exceeded: true,
					scope: "daily",
					currentUsd: 0.55,
					limitUsd: 0.5,
					reason: "Daily budget reached ($0.55 / $0.50 max_daily_cost)",
				});
			}
			return r1.ref;
		},
	} as unknown as PrShepherd;

	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: { getModels: () => [], getModel: () => undefined, getAvailable: async () => [] } as unknown as Models,
		piConfig: { agentDir: "/tmp", loadedProviders: [], authProviders: [], enabledModels: [] } as LoadedPiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput as unknown as NodeJS.ReadStream,
		output: fakeOutput as unknown as NodeJS.WriteStream,
	});

	await new Promise((r) => setTimeout(r, 60));
	// Header shows daily over-budget warning
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /⚠ day \$0\.5500\/\$0\.5000/);

	// 1. Pressing 'r' hits BudgetExceededError -> shows [y/N] override confirm -> pressing 'y' forces review
	fakeInput.write("r");
	await new Promise((r) => setTimeout(r, 60));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /force review acme\/web#920 anyway\?/);
	fakeInput.write("y");
	await new Promise((r) => setTimeout(r, 80));
	assert.deepEqual(reviewCalls, [
		{ key: r1.ref.key, ignoreBudget: false },
		{ key: r1.ref.key, ignoreBudget: true },
	]);

	// 2. Pressing 'B' opens live budget editor; Ctrl+U clears and we set new limits
	fakeInput.write("B");
	await new Promise((r) => setTimeout(r, 40));
	fakeInput.write("\x15session=8 daily=3\r");
	await new Promise((r) => setTimeout(r, 80));
	assert.deepEqual(activeBudget, { maxSessionCost: 8, maxDailyCost: 3 });

	// 3. Enter detail view -> '5' for 5:CI -> 'R' triggers rerunFailedCi
	fakeInput.write("\r");
	await new Promise((r) => setTimeout(r, 60));
	fakeInput.write("5");
	await new Promise((r) => setTimeout(r, 60));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /'R': re-run failed/);
	fakeInput.write("R");
	await new Promise((r) => setTimeout(r, 80));
	assert.deepEqual(rerunKeys, [r1.ref.key]);
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Re-ran 1 failed GitHub Actions workflow run/);

	fakeInput.write("\x03");
	await tuiPromise;
});

test("Repos Hub, Skill Picker, 6-Tab Repo Inspector, and Agents [REPO] rows render accurately", () => {
	const now = Date.now();
	const repo: WatchedRepo = { ownerRepo: "acme/web", localPath: "/repos/web", addedAt: now - 60_000 };
	const prRow = makePrRow({ number: 51, ownerRepo: "acme/web", title: "Add rate limiting", ciOverall: "pass" });
	const runRow: RepoRunSummaryRow = {
		ref: {
			id: "run-a1b2c3",
			ownerRepo: "acme/web",
			localRepoPath: "/repos/web",
			conversationId: 77 as ConversationId,
			baseBranch: "main",
			baseSha: "abcdef1234567890",
			worktreePath: "/tmp/wt/acme-web-run-a1b2c3",
			skills: ["security-audit"],
			prompt: "Audit authentication middleware",
			createdAt: now - 120_000,
			updatedAt: now - 30_000,
			status: "completed",
		},
		state: {
			id: "run-a1b2c3",
			ownerRepo: "acme/web",
			localRepoPath: "/repos/web",
			baseBranch: "main",
			baseSha: "abcdef1234567890",
			worktreePath: "/tmp/wt/acme-web-run-a1b2c3",
			skills: ["security-audit"],
			taskPrompt: "Audit authentication middleware",
			createdAt: now - 120_000,
			updatedAt: now - 30_000,
			status: "completed",
			summary: "Found 1 critical auth bypass.",
			reportMarkdown: "## Audit Summary\n\nCheck `src/auth.ts`.",
			findings: [
				{
					id: "sec-1",
					severity: "critical",
					file: "src/auth.ts",
					line: 18,
					title: "Debug bypass in middleware",
					details: "Allows unauthenticated access when X-Debug header is set.",
					status: "open",
				},
			],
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
			description: "Inspect authentication and authorization boundaries",
			filePath: "/repos/web/.agents/skills/security-audit/SKILL.md",
			baseDir: "/repos/web/.agents/skills/security-audit",
			source: "repo",
			isDefault: true,
		},
		{
			name: "dep-upgrade",
			description: "Upgrade outdated npm dependencies cleanly",
			filePath: "/home/.claude/skills/dep-upgrade/SKILL.md",
			baseDir: "/home/.claude/skills/dep-upgrade",
			source: "claude",
		},
	];

	// 1. Repos Hub (wide split layout)
	const hubLines = renderReposHub({
		repos: [repo],
		prRows: [prRow],
		repoRuns: [runRow],
		usageByRepo: [{ ownerRepo: "acme/web", repoShort: "web", prCount: 1, totalTokens: 2500, totalCost: 0.042 }],
		selectedIndex: 0,
		scrollOffset: 0,
		focusedSkills: skills,
		spin: "⠋",
		now,
		cols: 130,
		height: 22,
		setScrollOffset: () => {},
	});
	const hubPlain = stripAnsi(hubLines.join("\n"));
	assert.match(hubPlain, /Repos Hub/);
	assert.match(hubPlain, /acme\/web/);
	assert.match(hubPlain, /Repo Preview/);
	assert.match(hubPlain, /run-a1b2c3/);
	assert.match(hubPlain, /security-audit/);

	// 2. Fuzzy Skill Picker + filtering
	const filtered = filterSkills(skills, "auth repo");
	assert.deepEqual(
		filtered.map((s) => s.name),
		["security-audit"],
	);
	const pickerPlain = stripAnsi(
		renderSkillPickerPane({
			ownerRepo: "acme/web",
			skills,
			totalCount: skills.length,
			selectedIndex: 0,
			selectedNames: new Set(["security-audit"]),
			query: "",
			cols: 100,
			height: 16,
		}).join("\n"),
	);
	assert.match(pickerPlain, /\[x\] security-audit/);
	assert.match(pickerPlain, /\[repo\]/);
	assert.match(pickerPlain, /\[ \] dep-upgrade/);
	assert.match(pickerPlain, /\[claude\]/);

	// 3. 6-Tab Repo Inspector
	const pendingApproval: PendingApproval = {
		kind: "create_pr",
		taskId: 901 as TaskId,
		conversationId: 77 as ConversationId,
		prKey: "acme/web#run-a1b2c3",
		runId: "run-a1b2c3",
		ownerRepo: "acme/web",
		prNumber: 0,
		prTitle: "fix(auth): remove debug header bypass",
		signalKey: "sig-create-pr",
		event: "CREATE_PR",
		body: "Removes X-Debug header bypass.",
		commitMessage: "fix(auth): remove debug header bypass",
		branchName: "shepherd/fix-auth-bypass",
		baseBranch: "main",
		prDraft: true,
	};
	const runDetail = {
		runId: "run-a1b2c3",
		ownerRepo: "acme/web",
		model: DEFAULT_MODEL,
		usage: runRow.usage,
		state: runRow.state,
		pendingApproval,
		recentMessages: [{ role: "assistant" as const, text: "Investigated src/auth.ts and drafted fix." }],
		agentChanges: {
			worktreePath: runRow.ref.worktreePath,
			baseHeadSha: runRow.ref.baseSha,
			currentHeadSha: runRow.ref.baseSha,
			hasChanges: true,
			localCommits: [],
			statusShort: " M src/auth.ts",
			diffStat: "1 file changed",
			diff: "diff --git a/src/auth.ts b/src/auth.ts\n@@ -1,2 +1,1 @@\n-if (debug) return true;\n+return false;",
			untrackedFiles: [],
			truncated: false,
			source: "worktree" as const,
		},
	};
	for (const [tab, expected] of [
		["prs", /#51\s+.*Add rate limiting/],
		["runs", /Debug bypass in middleware/],
		["approval", /shepherd\/fix-auth-bypass/],
		["live", /Investigated src\/auth\.ts/],
		["changes", /src\/auth\.ts/],
		["skills", /dep-upgrade/],
	] as const) {
		const rendered = stripAnsi(
			renderRepoDetailPane({
				repo,
				tab,
				prRows: [prRow],
				runs: [runRow],
				skills,
				selectedPrIndex: 0,
				selectedRunIndex: 0,
				selectedFindingIndex: 0,
				selectedSkillIndex: 0,
				runDetail,
				defaultModel: DEFAULT_MODEL,
				diffLayout: "unified",
				scrollOffset: 0,
				spin: "⠋",
				now,
				cols: 110,
				height: 24,
				setScrollOffset: () => {},
			}).join("\n"),
		);
		assert.match(rendered, expected, `Repo Inspector tab '${tab}' should render expected content`);
	}

	// 4. Agents view shows [REPO] badge, CREATE PR state, and maxCostPerRun cap
	const repoAgent: AgentRunRow = {
		kind: "repo",
		conversationId: 77 as ConversationId,
		runId: "run-a1b2c3",
		ownerRepo: "acme/web",
		repoShort: "web",
		skills: ["security-audit"],
		label: "[REPO] web",
		title: "Audit authentication middleware",
		status: "approval",
		approvalKind: "create_pr",
		repoRunStatus: "completed",
		model: DEFAULT_MODEL,
		activity: "awaiting create PR approval (shepherd/fix-auth-bypass)",
		usage: runRow.usage!,
	};
	const agentsOverview: AgentsOverview = {
		agents: [repoAgent],
		sessionUsage: runRow.usage!,
		workingCount: 0,
		awaitingApprovalCount: 1,
		polling: false,
		budget: { maxCostPerRun: 1.25 },
	};
	const agentsPlain = stripAnsi(
		renderAgentsPane(
			agentsOverview,
			[repoAgent],
			0,
			0,
			"all",
			DEFAULT_MODEL,
			new Map(),
			"⠋",
			now,
			120,
			18,
			() => {},
		).join("\n"),
	);
	assert.match(agentsPlain, /\[REPO\] web \[security-audi/);
	assert.match(agentsPlain, /CREATE PR/);
	assert.match(agentsPlain, /\$1\.25/);
});

test("runInteractiveTui: w opens Repos Hub, n opens Skill Picker -> budget override -> Repo Inspector -> Agents jump", async () => {
	const fakeInput = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (raw: boolean) => void };
	fakeInput.isTTY = true;
	fakeInput.setRawMode = () => {};

	const frames: string[] = [];
	const fakeOutput = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number; rows?: number };
	fakeOutput.isTTY = true;
	fakeOutput.columns = 132;
	fakeOutput.rows = 34;
	fakeOutput.on("data", (chunk) => frames.push(chunk.toString("utf8")));
	const inertWatch = () => ({ value: { docs: {}, tasks: {} }, start() {}, async stop() {} });

	const now = Date.now();
	const repo: WatchedRepo = { ownerRepo: "acme/web", localPath: "/repos/web", addedAt: now - 5000 };
	const prRow = makePrRow({ number: 88, ownerRepo: "acme/web", title: "Refactor cache" });
	const skills: DiscoveredSkill[] = [
		{
			name: "security-audit",
			description: "Check auth flows",
			filePath: "/repos/web/.agents/skills/security-audit/SKILL.md",
			baseDir: "/repos/web/.agents/skills/security-audit",
			source: "repo",
		},
		{
			name: "perf-check",
			description: "Find hot loops",
			filePath: "/repos/web/.agents/skills/perf-check/SKILL.md",
			baseDir: "/repos/web/.agents/skills/perf-check",
			source: "config",
		},
	];

	const startCalls: Array<{ repo: string; prompt: string; skills: readonly string[]; ignoreBudget: boolean }> = [];
	const watchedRuns: string[] = [];
	const statusUpdates: Array<{ runId: string; findingId: string; status: string }> = [];
	const runs: RepoRunSummaryRow[] = [];

	const fakeShepherd = {
		harness: { watchDoc: async () => inertWatch(), watchTaskGraph: async () => inertWatch() },
		getDefaultModel: () => DEFAULT_MODEL,
		getPostComments: () => false,
		getThinkingLevel: () => undefined,
		setThinkingLevel: async () => {},
		getBudget: () => undefined,
		getTuiSnapshot: async () => ({
			rows: [prRow],
			repos: [repo],
			repoRuns: [...runs],
			approvals: [],
			activity: {
				workingCount: 0,
				awaitingApprovalCount: 0,
				polling: false,
				workingConversationIds: new Set<ConversationId>(),
				workingAgents: [],
			},
			overview: {
				agents: runs.map((r) => ({
					kind: "repo" as const,
					conversationId: r.ref.conversationId,
					runId: r.ref.id,
					ownerRepo: r.ref.ownerRepo,
					repoShort: "web",
					skills: r.ref.skills,
					label: "[REPO] web",
					title: r.ref.prompt,
					status: "idle" as const,
					repoRunStatus: r.ref.status,
					activity: r.ref.status,
					usage: r.usage!,
				})),
				sessionUsage: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 0,
					totalCost: 0,
					byModel: [],
				},
				workingCount: 0,
				awaitingApprovalCount: 0,
				polling: false,
			},
		}),
		listRepoSkills: async () => ({ repo, skills }),
		startRepoRun: async (
			repoId: string,
			opts: { readonly prompt?: string; readonly skills?: readonly string[]; readonly ignoreBudget?: boolean },
		) => {
			startCalls.push({
				repo: repoId,
				prompt: opts.prompt ?? "",
				skills: opts.skills ?? [],
				ignoreBudget: Boolean(opts.ignoreBudget),
			});
			if (!opts.ignoreBudget) {
				throw new BudgetExceededError({
					exceeded: true,
					scope: "daily",
					currentUsd: 5.0,
					limitUsd: 5.0,
					reason: "Daily budget reached ($5.00 / $5.00 max_daily_cost)",
				});
			}
			const created: RepoRunSummaryRow = {
				ref: {
					id: "run-999111",
					ownerRepo: repoId,
					localRepoPath: repo.localPath,
					conversationId: 88 as ConversationId,
					baseBranch: "main",
					baseSha: "1111222233334444",
					worktreePath: "/tmp/wt/acme-web-run-999111",
					skills: [...(opts.skills ?? [])],
					prompt: opts.prompt ?? "",
					createdAt: Date.now(),
					updatedAt: Date.now(),
					status: "running",
				},
				state: {
					id: "run-999111",
					ownerRepo: repoId,
					localRepoPath: repo.localPath,
					baseBranch: "main",
					baseSha: "1111222233334444",
					worktreePath: "/tmp/wt/acme-web-run-999111",
					skills: [...(opts.skills ?? [])],
					taskPrompt: opts.prompt ?? "",
					createdAt: Date.now(),
					updatedAt: Date.now(),
					status: "running",
					summary: "Running security audit",
					findings: [
						{
							id: "f-1",
							severity: "critical",
							file: "src/auth.ts",
							line: 12,
							title: "Hardcoded secret",
							details: "Rotate token",
							status: "open",
						},
					],
				},
				usage: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 0,
					totalCost: 0,
					byModel: [],
				},
				busy: false,
				awaitingApproval: false,
			};
			runs.unshift(created);
			return { ref: created.ref, state: created.state! };
		},
		watchRepoRun: async (runId: string) => {
			watchedRuns.push(runId);
			return { ref: runs[0]!.ref, watch: inertWatch() };
		},
		updateRepoFindingStatus: async (runId: string, findingId: string, status: string) => {
			statusUpdates.push({ runId, findingId, status });
			const r = runs.find((x) => x.ref.id === runId)!;
			const f = r.state!.findings.find((x) => x.id === findingId)!;
			f.status = status as "open" | "resolved" | "dismissed";
			return r.state!;
		},
		getRepoRunDetails: async (runId: string) => {
			const r = runs.find((x) => x.ref.id === runId)!;
			return {
				ref: r.ref,
				state: r.state,
				usage: r.usage!,
				recentMessages: [{ role: "assistant" as const, text: "Auditing repository..." }],
				agentChanges: {
					worktreePath: r.ref.worktreePath,
					baseHeadSha: r.ref.baseSha,
					currentHeadSha: r.ref.baseSha,
					hasChanges: true,
					localCommits: [],
					statusShort: " M src/auth.ts",
					diffStat: " src/auth.ts | 2 +-",
					diff: "diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -12 +12 @@\n-const s = 'dev';\n+const s = process.env.SECRET;",
					untrackedFiles: [],
					truncated: false,
					source: "worktree" as const,
				},
			};
		},
		getPrDetails: async () => ({
			ref: prRow.ref,
			state: prRow.state,
			findings: [],
			recentMessages: [],
		}),
	} as unknown as PrShepherd;

	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: { getModels: () => [], getModel: () => undefined, getAvailable: async () => [] } as unknown as Models,
		piConfig: { agentDir: "/tmp", loadedProviders: [], authProviders: [], enabledModels: [] } as LoadedPiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput as unknown as NodeJS.ReadStream,
		output: fakeOutput as unknown as NodeJS.WriteStream,
	});

	await new Promise((r) => setTimeout(r, 60));

	// 1. Press 'w' to open Repos Hub
	fakeInput.write("w");
	await new Promise((r) => setTimeout(r, 60));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Repos Hub \(1\)/);

	// 2. Press 'n' to open fuzzy Skill Picker, filter to 'security', toggle with Space, press Enter
	fakeInput.write("n");
	await new Promise((r) => setTimeout(r, 60));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Skill Picker · acme\/web/);
	fakeInput.write("security");
	await new Promise((r) => setTimeout(r, 30));
	fakeInput.write(" ");
	await new Promise((r) => setTimeout(r, 30));
	fakeInput.write("\r");
	await new Promise((r) => setTimeout(r, 40));

	// 3. Enter task prompt -> hits BudgetExceededError -> confirm with 'y' -> opens Repo Inspector Live tab
	fakeInput.write("Check auth tokens\r");
	await new Promise((r) => setTimeout(r, 60));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Start repo run on acme\/web anyway\?/);
	fakeInput.write("y");
	await new Promise((r) => setTimeout(r, 80));

	assert.deepEqual(startCalls, [
		{ repo: "acme/web", prompt: "Check auth tokens", skills: ["security-audit"], ignoreBudget: false },
		{ repo: "acme/web", prompt: "Check auth tokens", skills: ["security-audit"], ignoreBudget: true },
	]);
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Repo Inspector · acme\/web/);
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /run-999111/);

	// 4. Switch to 1:PRs, press Enter to inspect PR #88, press 'b' (back) to return to Repo Inspector
	fakeInput.write("1");
	await new Promise((r) => setTimeout(r, 40));
	fakeInput.write("\r");
	await new Promise((r) => setTimeout(r, 60));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Refactor cache/);
	fakeInput.write("b");
	await new Promise((r) => setTimeout(r, 40));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Repo Inspector · acme\/web/);

	// 5. Open Agents view ('g'), press Enter on [REPO] row -> jumps directly into Repo Inspector
	fakeInput.write("g");
	await new Promise((r) => setTimeout(r, 60));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /\[REPO\] web/);
	fakeInput.write("\r");
	await new Promise((r) => setTimeout(r, 60));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Repo Inspector · acme\/web/);
	assert.ok(watchedRuns.includes("run-999111"), "should attach live repo run watcher");

	// 6. Switch to 2:Runs & Report -> press 'd' to cycle finding status -> press 'D' to jump to src/auth.ts in 5:Changes
	fakeInput.write("2");
	await new Promise((r) => setTimeout(r, 50));
	fakeInput.write("d");
	await new Promise((r) => setTimeout(r, 60));
	assert.deepEqual(statusUpdates, [{ runId: "run-999111", findingId: "f-1", status: "dismissed" }]);
	fakeInput.write("D");
	await new Promise((r) => setTimeout(r, 60));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Isolated Worktree Changes/);
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /src\/auth\.ts/);

	// 7. In-tab search '/' and section jump '}' in 5:Changes, then 'g' -> 'w' jumps directly from Agents to Repos Hub
	fakeInput.write("/SECRET\r");
	await new Promise((r) => setTimeout(r, 50));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Match 1\/\d+ for "SECRET"/);
	// Node readline waits ~500ms to disambiguate bare Escape from ANSI escape sequences
	fakeInput.write("\x1b");
	await new Promise((r) => setTimeout(r, 550));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Cleared in-tab search/);
	fakeInput.write("}");
	await new Promise((r) => setTimeout(r, 50));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Jumped to src\/auth\.ts/);
	fakeInput.write("g");
	await new Promise((r) => setTimeout(r, 50));
	fakeInput.write("w");
	await new Promise((r) => setTimeout(r, 50));
	assert.match(stripAnsi(frames[frames.length - 1] ?? ""), /Repos Hub \(1\)/);

	fakeInput.write("\x03");
	await tuiPromise;
});

test("runInteractiveTui: displays sandbox status badge and surfaces sandbox startup notice in status bar and Events", async () => {
	const fakeInput = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (raw: boolean) => void };
	fakeInput.isTTY = true;
	fakeInput.setRawMode = () => {};

	const frames: string[] = [];
	const fakeOutput = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number; rows?: number };
	fakeOutput.isTTY = true;
	fakeOutput.columns = 132;
	fakeOutput.rows = 30;
	fakeOutput.on("data", (chunk) => frames.push(chunk.toString("utf8")));
	const inertWatch = () => ({ value: { docs: {}, tasks: {} }, start() {}, async stop() {} });

	const notice = "sbx CLI not found; install Docker Sandboxes or pass --sandbox off.";
	const fakeShepherd = {
		harness: { watchDoc: async () => inertWatch(), watchTaskGraph: async () => inertWatch() },
		getDefaultModel: () => DEFAULT_MODEL,
		getPostComments: () => false,
		getThinkingLevel: () => undefined,
		getBudget: () => undefined,
		sandboxNotice: () => notice,
		getSandboxStatus: () => ({
			configuredMode: "sbx" as const,
			executionKind: "unavailable" as const,
			network: "deny" as const,
			notice,
		}),
		getTuiSnapshot: async () => ({
			rows: [],
			repos: [],
			repoRuns: [],
			approvals: [],
			activity: {
				workingCount: 0,
				awaitingApprovalCount: 0,
				polling: false,
				workingConversationIds: new Set<ConversationId>(),
				workingAgents: [],
			},
			overview: {
				agents: [],
				sessionUsage: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 0,
					totalCost: 0,
					byModel: [],
				},
				workingCount: 0,
				awaitingApprovalCount: 0,
				polling: false,
			},
		}),
	} as unknown as PrShepherd;

	const tuiPromise = runInteractiveTui({
		shepherd: fakeShepherd,
		models: { getModels: () => [], getModel: () => undefined, getAvailable: async () => [] } as unknown as Models,
		piConfig: { agentDir: "/tmp", loadedProviders: [], authProviders: [], enabledModels: [] } as LoadedPiConfig,
		currentModel: () => DEFAULT_MODEL,
		onModelChanged: () => {},
		input: fakeInput as unknown as NodeJS.ReadStream,
		output: fakeOutput as unknown as NodeJS.WriteStream,
	});

	await new Promise((r) => setTimeout(r, 80));
	const initialFrame = stripAnsi(frames[frames.length - 1] ?? "");
	assert.match(initialFrame, /sbx:unavail/);
	assert.match(initialFrame, /sbx CLI not found/);

	// Open Events view ('e') -> notice was recorded in event log
	fakeInput.write("e");
	await new Promise((r) => setTimeout(r, 60));
	const eventsFrame = stripAnsi(frames[frames.length - 1] ?? "");
	assert.match(eventsFrame, /sbx CLI not found/);

	fakeInput.write("\x03");
	await tuiPromise;
});
