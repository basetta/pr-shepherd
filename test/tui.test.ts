import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationId, ModelRef, TaskId } from "@earendil-works/pi-durable";
import type { AgentActivity, AgentRunRow, AgentsOverview, PendingApproval, PrSummaryRow } from "../src/shepherd.ts";
import type { PrFinding, PrState, TrackedPrRef } from "../src/state.ts";
import {
	filterPrRows,
	formatCost,
	formatElapsed,
	formatMergeBadge,
	formatTokens,
	nextThinkingLevel,
	padRight,
	renderAgentsPane,
	renderDetailPane,
	renderEventsPane,
	renderModelPickerPane,
	renderPrTable,
	renderWorkingAgentsBanner,
	stripAnsi,
	truncateAnsi,
	truncatePlain,
	visibleLength,
	wrapText,
	type DetailSnapshot,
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
	assert.match(fullPlain, /▸/);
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
	assert.match(pushPlain, /Branch: origin\/fix\/auth-edge/);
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
	assert.match(agentsPlain, /Running only \(1\)/);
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
			{ provider: "anthropic", modelId: "claude-sonnet-4-5", api: "anthropic-messages", tag: "configured", reasoning: true },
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
	assert.match(modelPlain, /Scope: This PR only \(acme\/web#42\)/);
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
