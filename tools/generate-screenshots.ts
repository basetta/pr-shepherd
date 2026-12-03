#!/usr/bin/env node
/**
 * Generate Retina PNG screenshots of the real PR Shepherd TUI using clean demo data.
 *
 * Usage:
 *   npm run screenshots
 *   CHROME_BIN=/path/to/chrome node tools/generate-screenshots.ts
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import type {
	AgentActivity,
	AgentsOverview,
	PendingApproval,
	PrShepherd,
	PrSummaryRow,
} from "../src/shepherd.ts";
import { runInteractiveTui } from "../src/tui.ts";

const COLS = 136;
const ROWS = 34;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const OUT_DIR = path.join(REPO_ROOT, "docs", "screenshots");

function resolveChromeBinary(): string {
	const candidates = [
		process.env.CHROME_BIN?.trim(),
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/opt/homebrew/bin/chromium",
		"/usr/bin/google-chrome",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
	].filter((c): c is string => Boolean(c));

	for (const bin of candidates) {
		if (fs.existsSync(bin)) return bin;
	}
	throw new Error(
		"Could not find Chrome or Chromium. Install Google Chrome/Chromium or set CHROME_BIN=/path/to/chrome.",
	);
}

const CHROME_BIN = resolveChromeBinary();
fs.mkdirSync(OUT_DIR, { recursive: true });

// Mock TTY + capture rendered ANSI frames from runInteractiveTui()
Object.defineProperty(stdin, "isTTY", { value: true, configurable: true });
(stdin as unknown as { setRawMode?: (mode: boolean) => typeof stdin }).setRawMode = () => stdin;
Object.defineProperty(stdout, "isTTY", { value: true, configurable: true });
Object.defineProperty(stdout, "columns", { value: COLS, configurable: true });
Object.defineProperty(stdout, "rows", { value: ROWS, configurable: true });

let latestFrame = "";
const origWrite = stdout.write.bind(stdout);
(stdout as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
	const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
	if (text.includes("\x1b[H")) {
		const idx = text.lastIndexOf("\x1b[H");
		latestFrame = text.slice(idx + 3);
	}
	return true;
};

const now = Date.now();

const demoApproval: PendingApproval = {
	kind: "review",
	taskId: 842 as never,
	conversationId: 101 as never,
	prKey: "acme/payments-api#412",
	prNumber: 412,
	prTitle: "feat(webhooks): add idempotency key deduplication for Stripe retries",
	signalKey: "sig-412",
	event: "REQUEST_CHANGES",
	body: "Thanks for adding webhook deduplication! Overall the structure is clean and the test coverage is solid.\n\nOne important reliability fix is needed before merging: `setnx` + `expire` should be combined into a single atomic `SET ... EX ... NX` command so a crash between calls cannot permanently drop retries.",
	inlineComments: [
		{
			path: "src/webhooks/idempotency.ts",
			line: 47,
			body: "Combine `setnx` + `expire` into `await redis.set(key, '1', 'EX', TTL_SECONDS, 'NX')` so the lock always has a TTL atomically.",
		},
		{
			path: "src/webhooks/stripe-handler.ts",
			line: 112,
			body: "Include `{ eventId: event.id, eventType: event.type }` in the duplicate-event debug log.",
		},
	],
	until: now + 23 * 3600_000,
};

const rows: PrSummaryRow[] = [
	{
		ref: {
			key: "acme/payments-api#412",
			ownerRepo: "acme/payments-api",
			localRepoPath: "/Users/dev/repos/payments-api",
			number: 412,
			conversationId: 101 as never,
			title: "feat(webhooks): add idempotency key deduplication for Stripe retries",
			author: "mchen",
			url: "https://github.com/acme/payments-api/pull/412",
			baseRef: "main",
			headRef: "feat/webhook-idempotency",
			headSha: "8c4f92a1e5b07c99",
			isDraft: false,
			worktreePath: "/Users/dev/.local/share/pr-shepherd/worktrees/acme_payments-api-pr-412",
			createdAt: new Date(now - 5 * 3600_000).toISOString(),
			updatedAt: new Date(now - 3 * 60_000).toISOString(),
			lastSubmittedSha: "8c4f92a1e5b07c99",
			hasUnreadComments: true,
			commentCount: 3,
			ciOverall: "pass",
			ciFailedCount: 0,
			mergeable: "MERGEABLE",
			mergeStateStatus: "CLEAN",
			reviewDecision: "REVIEW_REQUIRED",
		},
		state: {
			key: "acme/payments-api#412",
			ownerRepo: "acme/payments-api",
			localRepoPath: "/Users/dev/repos/payments-api",
			number: 412,
			title: "feat(webhooks): add idempotency key deduplication for Stripe retries",
			author: "mchen",
			url: "https://github.com/acme/payments-api/pull/412",
			baseRef: "main",
			headRef: "feat/webhook-idempotency",
			headSha: "8c4f92a1e5b07c99",
			lastReviewedSha: "8c4f92a1e5b07c99",
			worktreePath: "/Users/dev/.local/share/pr-shepherd/worktrees/acme_payments-api-pr-412",
			status: "reviewed",
			summary:
				"Adds Redis-backed idempotency deduplication for Stripe webhook retries. One major race condition found in SETNX/EXPIRE handling; unit tests pass.",
			findings: [
				{
					id: "f-1",
					severity: "major",
					file: "src/webhooks/idempotency.ts",
					line: 47,
					title: "Non-atomic SETNX + EXPIRE can leak permanent lock on crash",
					details:
						"Lines 47-48 run `redis.setnx(key, '1')` followed by a separate `redis.expire(key, 86400)`. If the worker crashes between those two calls, the webhook event ID stays locked forever and legitimate retries are permanently dropped. Use atomic `redis.set(key, '1', 'EX', 86400, 'NX')` instead.",
					status: "open",
					userResponse: "Does ioredis v5 support the NX+EX flags in a single set() call?",
					agentResponse:
						"Yes — in `ioredis` v5, `redis.set(key, '1', 'EX', 86400, 'NX')` executes a single atomic Redis `SET ... EX ... NX` command and returns `'OK'` if acquired or `null` if the key already exists.\n\nBecause both TTL and existence check happen atomically on the Redis server, a worker crash can never leave an unexpiring lock behind. Want me to apply this fix and run the webhook test suite?",
				},
				{
					id: "f-2",
					severity: "minor",
					file: "src/webhooks/stripe-handler.ts",
					line: 112,
					title: "Missing structured log field for duplicate event_id",
					details:
						"When returning HTTP 200 for a deduplicated event, include `eventId` and `eventType` in the logger metadata so on-call engineers can trace suppressed retries.",
					status: "open",
				},
				{
					id: "f-3",
					severity: "question",
					file: "src/webhooks/idempotency.ts",
					line: 19,
					title: "Is a 24h TTL long enough for Stripe's 72h retry window?",
					details:
						"Stripe retries failed webhooks for up to 3 days (72h). Confirm whether 24h TTL is intentional to bound Redis memory or should be bumped to 72h.",
					status: "resolved",
					userResponse: "Good catch, let's keep 72h to match Stripe's retry window.",
					agentResponse: "Noted — 72h (`259200` seconds) matches Stripe's full retry window. Marked resolved.",
				},
			],
			postedReviews: [],
		},
		model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
		busy: false,
		awaitingApproval: true,
		activity: "idle",
		usage: {
			inputTokens: 18420,
			outputTokens: 2180,
			cacheReadTokens: 42100,
			cacheWriteTokens: 12400,
			totalTokens: 75100,
			totalCost: 0.1426,
			byModel: [
				{
					model: "anthropic/claude-sonnet-4-6",
					inputTokens: 18420,
					outputTokens: 2180,
					cacheReadTokens: 42100,
					cacheWriteTokens: 12400,
					totalTokens: 75100,
					cost: 0.1426,
				},
			],
		},
	},
	{
		ref: {
			key: "acme/web-checkout#289",
			ownerRepo: "acme/web-checkout",
			localRepoPath: "/Users/dev/repos/web-checkout",
			number: 289,
			conversationId: 102 as never,
			title: "fix(cart): prevent double-submit when applying promo code",
			author: "sPatel",
			url: "https://github.com/acme/web-checkout/pull/289",
			baseRef: "main",
			headRef: "fix/promo-double-submit",
			headSha: "3a91e04c7d22a110",
			isDraft: false,
			worktreePath: "/Users/dev/.local/share/pr-shepherd/worktrees/acme_web-checkout-pr-289",
			createdAt: new Date(now - 2 * 86_400_000).toISOString(),
			updatedAt: new Date(now - 9 * 60_000).toISOString(),
			lastSubmittedSha: "3a91e04c7d22a110",
			ciOverall: "fail",
			ciFailedCount: 1,
			ciFailedNames: ["e2e / checkout-promo"],
			mergeable: "MERGEABLE",
			mergeStateStatus: "UNSTABLE",
			reviewDecision: "REVIEW_REQUIRED",
		},
		state: {
			key: "acme/web-checkout#289",
			ownerRepo: "acme/web-checkout",
			localRepoPath: "/Users/dev/repos/web-checkout",
			number: 289,
			title: "fix(cart): prevent double-submit when applying promo code",
			author: "sPatel",
			url: "https://github.com/acme/web-checkout/pull/289",
			baseRef: "main",
			headRef: "fix/promo-double-submit",
			headSha: "3a91e04c7d22a110",
			worktreePath: "/Users/dev/.local/share/pr-shepherd/worktrees/acme_web-checkout-pr-289",
			status: "reviewing",
			findings: [],
			postedReviews: [],
		},
		model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
		busy: true,
		awaitingApproval: false,
		activity: "reading src/cart/PromoForm.tsx",
		usage: {
			inputTokens: 9240,
			outputTokens: 890,
			cacheReadTokens: 15200,
			cacheWriteTokens: 8400,
			totalTokens: 33730,
			totalCost: 0.0684,
			byModel: [
				{
					model: "anthropic/claude-sonnet-4-6",
					inputTokens: 9240,
					outputTokens: 890,
					cacheReadTokens: 15200,
					cacheWriteTokens: 8400,
					totalTokens: 33730,
					cost: 0.0684,
				},
			],
		},
	},
	{
		ref: {
			key: "acme/payments-api#409",
			ownerRepo: "acme/payments-api",
			localRepoPath: "/Users/dev/repos/payments-api",
			number: 409,
			conversationId: 103 as never,
			title: "chore(deps): upgrade bullmq from 5.81.5 to 6.5.3",
			author: "renovate[bot]",
			url: "https://github.com/acme/payments-api/pull/409",
			baseRef: "main",
			headRef: "renovate/bullmq-6.x",
			headSha: "f07d128bc3a19e44",
			isDraft: false,
			worktreePath: "/Users/dev/.local/share/pr-shepherd/worktrees/acme_payments-api-pr-409",
			createdAt: new Date(now - 8 * 86_400_000).toISOString(),
			updatedAt: new Date(now - 38 * 60_000).toISOString(),
			lastSubmittedSha: "f07d128bc3a19e44",
			ciOverall: "pass",
			ciFailedCount: 0,
			mergeable: "MERGEABLE",
			mergeStateStatus: "BEHIND",
			reviewDecision: "APPROVED",
		},
		state: {
			key: "acme/payments-api#409",
			ownerRepo: "acme/payments-api",
			localRepoPath: "/Users/dev/repos/payments-api",
			number: 409,
			title: "chore(deps): upgrade bullmq from 5.81.5 to 6.5.3",
			author: "renovate[bot]",
			url: "https://github.com/acme/payments-api/pull/409",
			baseRef: "main",
			headRef: "renovate/bullmq-6.x",
			headSha: "f07d128bc3a19e44",
			lastReviewedSha: "f07d128bc3a19e44",
			worktreePath: "/Users/dev/.local/share/pr-shepherd/worktrees/acme_payments-api-pr-409",
			status: "reviewed",
			summary:
				"Clean BullMQ v6 upgrade; verified queue worker options and Redis Lua scripts. All tests pass; branch is behind main.",
			findings: [
				{
					id: "f-1",
					severity: "minor",
					file: "src/queues/worker.ts",
					line: 28,
					title: "Verify deprecated maxStalledCount option removal in v6",
					details: "Checked worker.ts — only supported v6 options are used.",
					status: "resolved",
				},
			],
			postedReviews: [],
		},
		model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
		busy: false,
		awaitingApproval: false,
		activity: "idle",
		usage: {
			inputTokens: 11200,
			outputTokens: 1150,
			cacheReadTokens: 21000,
			cacheWriteTokens: 6800,
			totalTokens: 40150,
			totalCost: 0.0812,
			byModel: [
				{
					model: "anthropic/claude-sonnet-4-6",
					inputTokens: 11200,
					outputTokens: 1150,
					cacheReadTokens: 21000,
					cacheWriteTokens: 6800,
					totalTokens: 40150,
					cost: 0.0812,
				},
			],
		},
	},
	{
		ref: {
			key: "acme/web-checkout#284",
			ownerRepo: "acme/web-checkout",
			localRepoPath: "/Users/dev/repos/web-checkout",
			number: 284,
			conversationId: 104 as never,
			title: "refactor(i18n): migrate currency formatter to Intl.NumberFormat",
			author: "kVarga",
			url: "https://github.com/acme/web-checkout/pull/284",
			baseRef: "main",
			headRef: "refactor/intl-currency",
			headSha: "5d20bc810e9a4f33",
			isDraft: false,
			worktreePath: "/Users/dev/.local/share/pr-shepherd/worktrees/acme_web-checkout-pr-284",
			createdAt: new Date(now - 16 * 86_400_000).toISOString(),
			updatedAt: new Date(now - 95 * 60_000).toISOString(),
			lastSubmittedSha: "5d20bc810e9a4f33",
			ciOverall: "pass",
			ciFailedCount: 0,
			mergeable: "CONFLICTING",
			mergeStateStatus: "DIRTY",
			reviewDecision: "APPROVED",
		},
		state: {
			key: "acme/web-checkout#284",
			ownerRepo: "acme/web-checkout",
			localRepoPath: "/Users/dev/repos/web-checkout",
			number: 284,
			title: "refactor(i18n): migrate currency formatter to Intl.NumberFormat",
			author: "kVarga",
			url: "https://github.com/acme/web-checkout/pull/284",
			baseRef: "main",
			headRef: "refactor/intl-currency",
			headSha: "5d20bc810e9a4f33",
			lastReviewedSha: "5d20bc810e9a4f33",
			worktreePath: "/Users/dev/.local/share/pr-shepherd/worktrees/acme_web-checkout-pr-284",
			status: "reviewed",
			summary:
				"Clean migration to native Intl.NumberFormat with zero regressions. Needs rebase onto main to resolve package.json conflict.",
			findings: [],
			postedReviews: [],
		},
		model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
		busy: false,
		awaitingApproval: false,
		activity: "idle",
		usage: {
			inputTokens: 7850,
			outputTokens: 640,
			cacheReadTokens: 12000,
			cacheWriteTokens: 4900,
			totalTokens: 25390,
			totalCost: 0.0491,
			byModel: [
				{
					model: "anthropic/claude-sonnet-4-6",
					inputTokens: 7850,
					outputTokens: 640,
					cacheReadTokens: 12000,
					cacheWriteTokens: 4900,
					totalTokens: 25390,
					cost: 0.0491,
				},
			],
		},
	},
];

const pendingApprovals: PendingApproval[] = [demoApproval];

const agentActivity: AgentActivity = {
	workingCount: 1,
	awaitingApprovalCount: 1,
	maxConcurrentReviews: 3,
	lastPollAt: now - 14_000,
	polling: false,
	workingConversationIds: new Set([102 as never]),
	workingAgents: [
		{
			conversationId: 102 as never,
			prKey: "acme/web-checkout#289",
			label: "web-checkout#289",
			model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
			activity: "reading src/cart/PromoForm.tsx",
			detail: "Investigating e2e / checkout-promo failure log",
			startedAt: now - 42_000,
			turns: 3,
			cost: 0.0684,
		},
	],
};

const agentsOverview: AgentsOverview = {
	workingCount: 1,
	awaitingApprovalCount: 1,
	stalledCount: 0,
	maxConcurrentReviews: 3,
	polling: false,
	sessionUsage: {
		inputTokens: 46710,
		outputTokens: 4860,
		cacheReadTokens: 90300,
		cacheWriteTokens: 32500,
		totalTokens: 174370,
		totalCost: 0.3413,
		byModel: [
			{
				model: "anthropic/claude-sonnet-4-6",
				inputTokens: 46710,
				outputTokens: 4860,
				cacheReadTokens: 90300,
				cacheWriteTokens: 32500,
				totalTokens: 174370,
				cost: 0.3413,
			},
		],
	},
	agents: [
		{
			conversationId: 102 as never,
			prKey: "acme/web-checkout#289",
			repoShort: "web-checkout",
			prNumber: 289,
			title: "fix(cart): prevent double-submit when applying promo code",
			label: "#289",
			status: "working",
			prStatus: "reviewing",
			model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
			activity: "reading src/cart/PromoForm.tsx",
			detail: "Investigating e2e / checkout-promo failure log",
			liveSteps: [
				"⚙ read_file: src/cart/PromoForm.tsx",
				"⚙ bash: npm test -- promo-form.spec.ts",
				"💭 Checking debounce guard on submit button handler",
			],
			startedAt: now - 42_000,
			turns: 3,
			usage: rows[1]!.usage!,
		},
		{
			conversationId: 101 as never,
			prKey: "acme/payments-api#412",
			repoShort: "payments-api",
			prNumber: 412,
			title: "feat(webhooks): add idempotency key deduplication for Stripe retries",
			label: "#412",
			status: "approval",
			prStatus: "reviewed",
			model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
			activity: "awaiting REQUEST_CHANGES review approval",
			approvalKind: "review",
			lastActivityAt: now - 3 * 60_000,
			turns: 6,
			usage: rows[0]!.usage!,
		},
		{
			conversationId: 103 as never,
			prKey: "acme/payments-api#409",
			repoShort: "payments-api",
			prNumber: 409,
			title: "chore(deps): upgrade bullmq from 5.81.5 to 6.5.3",
			label: "#409",
			status: "idle",
			prStatus: "reviewed",
			model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
			activity: "reviewed · 0 open findings",
			lastActivityAt: now - 38 * 60_000,
			turns: 4,
			usage: rows[2]!.usage!,
		},
		{
			conversationId: 104 as never,
			prKey: "acme/web-checkout#284",
			repoShort: "web-checkout",
			prNumber: 284,
			title: "refactor(i18n): migrate currency formatter to Intl.NumberFormat",
			label: "#284",
			status: "idle",
			prStatus: "reviewed",
			model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
			activity: "reviewed · merge conflicts",
			lastActivityAt: now - 95 * 60_000,
			turns: 2,
			usage: rows[3]!.usage!,
		},
	],
};

const inertWatch = (value: unknown = { docs: {} }) => ({
	value,
	start() {},
	async stop() {},
});

const mockShepherd = {
	harness: {
		watchDoc: async () => inertWatch(undefined),
		watchTaskGraph: async () => inertWatch({ tasks: {} }),
	},
	getPostComments: () => true,
	getThinkingLevel: () => "medium" as const,
	setThinkingLevel: async () => {},
	markCommentsSeen: async () => {},
	listRepos: async () => [
		{ ownerRepo: "acme/payments-api", localPath: "/Users/dev/repos/payments-api", addedAt: now - 86_400_000 },
		{ ownerRepo: "acme/web-checkout", localPath: "/Users/dev/repos/web-checkout", addedAt: now - 86_400_000 },
	],
	listPrs: async () => rows,
	listPendingApprovals: async () => pendingApprovals,
	getAgentActivity: async () => agentActivity,
	getAgentsOverview: async () => agentsOverview,
	watchPr: async () => inertWatch(),
	getPrDetails: async (id: string) => {
		const row = rows.find((r) => r.ref.key === id || String(r.ref.number) === id) ?? rows[0]!;
		return {
			ref: row.ref,
			state: row.state,
			model: row.model,
			usage: row.usage,
			live: undefined,
			recentMessages: [],
			pendingApproval: pendingApprovals.find((a) => a.prKey === row.ref.key),
			agentChanges: {
				worktreePath: row.ref.worktreePath,
				baseHeadSha: row.ref.headSha,
				currentHeadSha: row.ref.headSha,
				hasChanges: false,
				localCommits: [],
				statusShort: "",
				diffStat: "",
				diff: "",
				untrackedFiles: [],
				truncated: false,
				source: "none" as const,
			},
			ciStatus: undefined,
			commentsSnapshot: undefined,
		};
	},
} as unknown as PrShepherd;

const mockModels = {
	getModels: () => [],
	getModel: () => undefined,
	getAvailable: async () => [],
};

const mockPiConfig = {
	agentDir: "/Users/dev/.pi/agent",
	loadedProviders: [],
	authProviders: [],
	enabledModels: [],
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sendKey = (str: string, key: Record<string, unknown> = {}) => {
	stdin.emit("keypress", str, { sequence: str, name: key.name ?? str, ctrl: false, meta: false, shift: false, ...key });
};

const FG_MAP: Record<number, string> = {
	30: "#414868",
	31: "#f7768e",
	32: "#9ece6a",
	33: "#e0af68",
	34: "#7aa2f7",
	35: "#bb9af7",
	36: "#7dcfff",
	37: "#c0caf5",
	90: "#565f89",
	91: "#ff7a93",
	92: "#b9f27c",
	93: "#ff9e64",
	94: "#7da6ff",
	95: "#c099ff",
	96: "#89ddff",
	97: "#e6edf3",
};

const BG_MAP: Record<number, string> = {
	40: "#1a1b26",
	41: "#db4b4b",
	42: "#449dab",
	43: "#e0af68",
	44: "#29467a",
	45: "#9d7cd8",
	46: "#0db9d7",
	47: "#c0caf5",
};

function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function ansiToHtml(ansi: string): string {
	const cleaned = ansi.replace(/\x1b\[[0-9;?]*[A-LN-Za-ln-z]/g, "").replace(/\r/g, "");
	const rawLines = cleaned.split("\n").slice(0, ROWS);

	let bold = false;
	let dim = false;
	let italic = false;
	let underline = false;
	let inverse = false;
	let fg: string | undefined;
	let bg: string | undefined;

	const renderLine = (line: string): string => {
		let out = "";
		let i = 0;
		while (i < line.length) {
			if (line[i] === "\x1b" && line[i + 1] === "[") {
				const mIdx = line.indexOf("m", i + 2);
				if (mIdx !== -1) {
					const codes = line
						.slice(i + 2, mIdx)
						.split(";")
						.map((c) => Number.parseInt(c || "0", 10));
					for (let ci = 0; ci < codes.length; ci++) {
						const code = codes[ci]!;
						if (code === 0) {
							bold = false;
							dim = false;
							italic = false;
							underline = false;
							inverse = false;
							fg = undefined;
							bg = undefined;
						} else if (code === 1) bold = true;
						else if (code === 2) dim = true;
						else if (code === 3) italic = true;
						else if (code === 4) underline = true;
						else if (code === 7) inverse = true;
						else if (code === 22) {
							bold = false;
							dim = false;
						} else if (code === 23) italic = false;
						else if (code === 24) underline = false;
						else if (code === 27) inverse = false;
						else if (code === 39) fg = undefined;
						else if (code === 49) bg = undefined;
						else if (code === 38 && codes[ci + 1] === 2 && ci + 4 < codes.length) {
							fg = `rgb(${codes[ci + 2]},${codes[ci + 3]},${codes[ci + 4]})`;
							ci += 4;
						} else if (code === 48 && codes[ci + 1] === 2 && ci + 4 < codes.length) {
							bg = `rgb(${codes[ci + 2]},${codes[ci + 3]},${codes[ci + 4]})`;
							ci += 4;
						} else if (FG_MAP[code]) fg = FG_MAP[code];
						else if (BG_MAP[code]) bg = BG_MAP[code];
					}
					i = mIdx + 1;
					continue;
				}
			}
			let nextEsc = line.indexOf("\x1b", i);
			if (nextEsc === -1) nextEsc = line.length;
			const chunk = line.slice(i, nextEsc);
			const styles: string[] = [];
			const effFg = inverse ? bg ?? "#161822" : fg;
			const effBg = inverse ? fg ?? "#c0caf5" : bg;
			if (effFg) styles.push(`color:${effFg}`);
			if (effBg) styles.push(`background:${effBg}`);
			if (bold) styles.push("font-weight:700");
			if (italic) styles.push("font-style:italic");
			if (underline) styles.push("text-decoration:underline");
			if (dim && !inverse) styles.push("opacity:0.62");
			if (styles.length > 0) {
				out += `<span style="${styles.join(";")}">${escapeHtml(chunk)}</span>`;
			} else {
				out += escapeHtml(chunk);
			}
			i = nextEsc;
		}
		return out;
	};

	return rawLines.map(renderLine).join("\n");
}

function renderPng(tmpDir: string, name: string, title: string, ansiFrame: string): void {
	const htmlPath = path.join(tmpDir, `${name}.html`);
	const pngPath = path.join(OUT_DIR, `${name}.png`);
	const bodyHtml = ansiToHtml(ansiFrame);

	const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100vw;
    height: 100vh;
    background: linear-gradient(135deg, #1b2236 0%, #101420 50%, #171c2d 100%);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .window {
    background: #161822;
    border-radius: 12px;
    border: 1px solid rgba(192, 202, 245, 0.16);
    box-shadow: 0 22px 54px rgba(0, 0, 0, 0.55);
    overflow: hidden;
    display: inline-block;
  }
  .titlebar {
    height: 34px;
    background: #1f2335;
    border-bottom: 1px solid rgba(192, 202, 245, 0.08);
    display: flex;
    align-items: center;
    padding: 0 14px;
    position: relative;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
  }
  .dots { display: flex; gap: 8px; }
  .dot { width: 12px; height: 12px; border-radius: 50%; }
  .dot.r { background: #ff5f56; }
  .dot.y { background: #ffbd2e; }
  .dot.g { background: #27c93f; }
  .title {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    color: rgba(192, 202, 245, 0.72);
    font-size: 12.5px;
    font-weight: 500;
    letter-spacing: 0.2px;
  }
  pre {
    padding: 12px 14px 14px 14px;
    font-family: "JetBrains Mono", "SF Mono", "Menlo", "Monaco", monospace;
    font-size: 13px;
    line-height: 1.38;
    color: #c0caf5;
    white-space: pre;
    font-variant-ligatures: none;
  }
</style>
</head>
<body>
  <div class="window">
    <div class="titlebar">
      <div class="dots"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span></div>
      <div class="title">${escapeHtml(title)}</div>
    </div>
    <pre>${bodyHtml}</pre>
  </div>
</body>
</html>`;

	fs.writeFileSync(htmlPath, html, "utf8");
	execFileSync(
		CHROME_BIN,
		[
			"--headless=new",
			"--disable-gpu",
			"--hide-scrollbars",
			"--force-device-scale-factor=2",
			"--window-size=1188,754",
			`--screenshot=${pngPath}`,
			`file://${htmlPath}`,
		],
		{ stdio: "ignore" },
	);
	origWrite(`Saved ${path.relative(REPO_ROOT, pngPath)}\n`);
}

const tuiPromise = runInteractiveTui({
	shepherd: mockShepherd,
	models: mockModels as never,
	piConfig: mockPiConfig as never,
	currentModel: () => ({ provider: "anthropic", modelId: "claude-sonnet-4-6" }),
	onModelChanged: () => {},
	initialNotify: true,
});

// 1. Initial PR Table view
await sleep(350);
const frameTable = latestFrame;

// 2. Press '?' -> Floating Help modal over PR Table
sendKey("?", { name: "?" });
await sleep(200);
const frameHelp = latestFrame;
sendKey("\x1b", { name: "escape" });
await sleep(150);

// 3. Press Enter -> Detail Inspector (1:Findings with Your reply + Agent reply)
sendKey("\r", { name: "return" });
await sleep(250);
const frameFindings = latestFrame;

// 4. Press '2' -> Detail Inspector (2:Approval with inline comments)
sendKey("2", { name: "2" });
await sleep(200);
const frameApproval = latestFrame;

// 5. Press Esc then 'g' -> Agents & Cost dashboard (toggle 'v' twice: running -> attention -> all)
sendKey("\x1b", { name: "escape" });
await sleep(150);
sendKey("g", { name: "g" });
await sleep(200);
sendKey("v", { name: "v" });
await sleep(100);
sendKey("v", { name: "v" });
await sleep(200);
const frameAgents = latestFrame;

// Quit TUI cleanly (double Ctrl+C since 1 demo agent is working)
sendKey("\x03", { name: "c", ctrl: true });
await sleep(100);
sendKey("\x03", { name: "c", ctrl: true });
await tuiPromise;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-shepherd-screenshots-"));
try {
	renderPng(tmpDir, "pr-table", "pr-shepherd — PR Table, Filter Bar & Live Activity", frameTable);
	renderPng(tmpDir, "help-modal", "pr-shepherd — Floating Help Window (?)", frameHelp);
	renderPng(tmpDir, "pr-findings", "pr-shepherd — Findings Inspector & Inline Q&A", frameFindings);
	renderPng(tmpDir, "pr-approval", "pr-shepherd — Human-Gated GitHub Review Approval", frameApproval);
	renderPng(tmpDir, "agents-dashboard", "pr-shepherd — Agents & Cost Dashboard", frameAgents);
} finally {
	fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.exit(0);
