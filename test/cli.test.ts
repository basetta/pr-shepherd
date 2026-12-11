import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { executeRepoReplCommand, parseRunCommandArgs } from "../src/cli.ts";
import { formatApprovalMarkdown, formatFindingMarkdown, formatPrReviewMarkdown } from "../src/export.ts";
import type { GitHubAdapter } from "../src/git.ts";
import {
	formatPreflightReport,
	type PreflightCmdRunner,
	parseGitRemoteUrl,
	runStartupPreflight,
} from "../src/preflight.ts";
import { PrShepherd } from "../src/shepherd.ts";
import type { PrState, TrackedPrRef } from "../src/state.ts";
import { checkForUpdate, compareSemver, detectInstallMethod } from "../src/update-check.ts";
import { bumpSemver, classifyCommit, computeNextVersion, parseGitLogOutput } from "../tools/compute-next-version.ts";
import { renderHomebrewFormula } from "../tools/render-homebrew-formula.ts";
import {
	generateFullChangelog,
	parseConventionalCommit,
	parseGitChangelogCommits,
	renderVersionSection,
	upsertChangelog,
} from "../tools/update-changelog.ts";
import { createTempGitRepo, execFileAsync, waitUntil } from "./helpers.ts";

test("formatPrReviewMarkdown renders summary, sorted findings with Q&A, and pending approval draft", () => {
	const ref: TrackedPrRef = {
		key: "acme/api#42",
		ownerRepo: "acme/api",
		localRepoPath: "/tmp/api",
		number: 42,
		conversationId: 1 as ConversationId,
		title: "Harden auth middleware",
		author: "alice",
		url: "https://github.com/acme/api/pull/42",
		baseRef: "main",
		headRef: "fix/auth",
		headSha: "abcdef1234567890",
		isDraft: false,
		worktreePath: "/tmp/wt-42",
		updatedAt: "2026-12-01T12:00:00Z",
		ciOverall: "fail",
		ciFailedCount: 1,
	};
	const state: PrState = {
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
		lastReviewedSha: ref.headSha,
		status: "reviewed",
		summary: "Found one critical bypass and one minor style issue.",
		findings: [
			{
				id: "f-2",
				severity: "minor",
				file: "src/auth.ts",
				line: 4,
				title: "Unused variable",
				details: "Remove unused temp flag.",
				status: "resolved",
			},
			{
				id: "f-1",
				severity: "critical",
				file: "src/auth.ts",
				line: 12,
				title: "Debug admin bypass",
				details: "Allows role === 'debug' in production.",
				status: "open",
				userResponse: "Should this be gated on NODE_ENV?",
				agentResponse: "Yes, remove it entirely or guard behind explicit dev flag.",
			},
		],
		postedReviews: [],
	};

	const md = formatPrReviewMarkdown({
		ref,
		state,
		pendingApproval: {
			kind: "review",
			taskId: 99 as TaskId,
			conversationId: ref.conversationId,
			prKey: ref.key,
			prNumber: ref.number,
			prTitle: ref.title,
			signalKey: "sig-1",
			event: "REQUEST_CHANGES",
			body: "Please remove the debug bypass.",
			inlineComments: [{ path: "src/auth.ts", line: 12, body: "Drop `role === 'debug'`." }],
		},
	});

	assert.match(md, /^# acme\/api#42: Harden auth middleware/);
	assert.match(md, /## Summary\n\nFound one critical bypass/);
	assert.match(md, /## Findings \(1 open \/ 2 total\)/);
	// Open critical finding should appear before resolved minor finding
	assert.ok(md.indexOf("[CRITICAL] f-1") < md.indexOf("[MINOR] f-2"));
	assert.match(md, /> \*\*Your reply:\*\* Should this be gated on NODE_ENV\?/);
	assert.match(md, /> \*\*Agent reply:\*\* Yes, remove it entirely/);
	assert.match(md, /## Pending Approval/);
	assert.match(md, /- `src\/auth\.ts:12`: Drop `role === 'debug'`\./);

	const findingMd = formatFindingMarkdown(state.findings[1]!, { prKey: ref.key, prUrl: ref.url });
	assert.match(findingMd, /\*\*\[CRITICAL\] Debug admin bypass\*\* \(`src\/auth\.ts:12`\)/);
	assert.match(findingMd, /Allows role === 'debug'/);
	assert.match(findingMd, /Yes, remove it entirely/);

	const approvalMd = formatApprovalMarkdown({
		kind: "review",
		taskId: 99 as TaskId,
		conversationId: ref.conversationId,
		prKey: ref.key,
		prNumber: ref.number,
		prTitle: ref.title,
		signalKey: "sig-1",
		event: "REQUEST_CHANGES",
		body: "Please remove the debug bypass.",
		inlineComments: [{ path: "src/auth.ts", line: 12, body: "Drop `role === 'debug'`." }],
	});
	assert.match(approvalMd, /Please remove the debug bypass\./);
	assert.match(approvalMd, /- `src\/auth\.ts:12`: Drop `role === 'debug'`\./);
});

test("CLI one-shot subcommands: status --json, approvals --json, gc --json, and export", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-cli-oneshot-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");
		await fs.mkdir(worktreesDir, { recursive: true });
		// Seed an orphaned worktree folder matching PR naming so `gc --json` prunes it
		const orphanDir = path.join(worktreesDir, "acme-demo-pr-999");
		await fs.mkdir(orphanDir, { recursive: true });

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [
					{
						number: 42,
						title: "Add debug admin bypass",
						author: "alice",
						url: "https://github.com/acme/demo/pull/42",
						baseRefName: "main",
						headRefName: "feat/debug-role",
						headRefOid: prSha,
						isDraft: false,
						updatedAt: "2026-12-01T12:00:00Z",
					},
				];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async getPrDiff() {
				return { mode: "full", range: "a..b", changedFiles: "auth.ts", diff: "+debug", truncated: false };
			},
			async getPrChecksAndComments() {
				return "green";
			},
			async postReview() {
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"record_findings",
						{
							summary: "Found debug admin bypass.",
							findings: [
								{
									id: "f-1",
									severity: "critical",
									file: "auth.ts",
									line: 2,
									title: "Debug admin bypass",
									details: "Remove debug role check.",
									status: "open",
								},
							],
						},
						{ id: "call-rec" },
					),
					fauxToolCall(
						"post_github_review",
						{ event: "REQUEST_CHANGES", body: "Please remove debug role." },
						{ id: "call-post" },
					),
				],
				{ stopReason: "toolUse" },
			),
		]);

		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					postComments: true,
					model: { provider: "faux", modelId: "m1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			await waitUntil(async () => (await shepherd.listPendingApprovals(BACKGROUND_CONTEXT)).length === 1);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}

		const cliPath = path.resolve(import.meta.dirname, "../src/cli.ts");
		const env = { ...process.env, XDG_CONFIG_HOME: path.join(tmpDir, "empty-xdg") };

		// 1) status --json
		const statusRes = await execFileAsync(cliPath, ["status", "--json", "--db", dbPath, "--worktrees", worktreesDir], {
			env,
		});
		const statusJson = JSON.parse(statusRes.stdout) as {
			repoCount: number;
			prCount: number;
			approvalCount: number;
			prs: Array<{ key: string; openFindings: number; awaitingApproval: boolean }>;
		};
		assert.equal(statusJson.repoCount, 1);
		assert.equal(statusJson.prCount, 1);
		assert.equal(statusJson.approvalCount, 1);
		assert.equal(statusJson.prs[0]?.key, "acme/demo#42");
		assert.equal(statusJson.prs[0]?.openFindings, 1);
		assert.equal(statusJson.prs[0]?.awaitingApproval, true);

		// 2) approvals --json
		const approvalsRes = await execFileAsync(
			cliPath,
			["--db", dbPath, "--worktrees", worktreesDir, "approvals", "--json"],
			{ env },
		);
		const approvalsJson = JSON.parse(approvalsRes.stdout) as Array<{ prKey: string; event: string }>;
		assert.equal(approvalsJson.length, 1);
		assert.equal(approvalsJson[0]?.prKey, "acme/demo#42");
		assert.equal(approvalsJson[0]?.event, "REQUEST_CHANGES");

		// 3) export <pr> to stdout and to file
		const exportStdout = await execFileAsync(cliPath, ["export", "42", "--db", dbPath, "--worktrees", worktreesDir], {
			env,
		});
		assert.match(exportStdout.stdout, /# acme\/demo#42: Add debug admin bypass/);
		assert.match(exportStdout.stdout, /\[CRITICAL\] f-1: Debug admin bypass/);
		assert.match(exportStdout.stdout, /Please remove debug role\./);

		const outMd = path.join(tmpDir, "exports", "pr-42.md");
		await execFileAsync(cliPath, ["export", "42", outMd, "--db", dbPath, "--worktrees", worktreesDir], { env });
		const writtenMd = await fs.readFile(outMd, "utf8");
		assert.equal(writtenMd, exportStdout.stdout);

		// 4) gc --json prunes the orphaned worktree
		const gcRes = await execFileAsync(cliPath, ["gc", "--json", "--db", dbPath, "--worktrees", worktreesDir], { env });
		const gcJson = JSON.parse(gcRes.stdout) as { removedPaths: string[] };
		assert.deepEqual(gcJson.removedPaths, [orphanDir]);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("startup preflight checks parse remotes, verify gh/ssh auth, and report actionable hints", async () => {
	assert.deepEqual(parseGitRemoteUrl("git@github.com:emartech/me-cli.git"), {
		protocol: "ssh",
		host: "github.com",
		sshTarget: "git@github.com",
	});
	assert.deepEqual(parseGitRemoteUrl("ssh://git@github.com/emartech/me-msg-generator.git"), {
		protocol: "ssh",
		host: "github.com",
		sshTarget: "git@github.com",
	});
	assert.deepEqual(parseGitRemoteUrl("https://github.com/emartech/me-cli.git"), {
		protocol: "https",
		host: "github.com",
	});

	const repos = [
		{ ownerRepo: "emartech/me-cli", localPath: "/repos/me-cli" },
		{ ownerRepo: "emartech/me-msg-generator", localPath: "/repos/me-msg-generator" },
	];

	// 1) All healthy (GitHub SSH returns exit 1 with "successfully authenticated")
	let sshCalls = 0;
	const healthyRunner: PreflightCmdRunner = async (file, args) => {
		if (file === "git" && args[0] === "remote") {
			return { stdout: "git@github.com:emartech/me-cli.git\n", stderr: "", exitCode: 0 };
		}
		if (file === "gh" && args[0] === "auth") {
			return { stdout: "gho_token\n", stderr: "", exitCode: 0 };
		}
		if (file === "ssh") {
			sshCalls += 1;
			return {
				stdout: "",
				stderr: "Hi basetta! You've successfully authenticated, but GitHub does not provide shell access.\n",
				exitCode: 1,
			};
		}
		return { stdout: "", stderr: "", exitCode: 0 };
	};
	const okReport = await runStartupPreflight({
		repos,
		modelConfigured: true,
		modelLabel: "hai-proxy/anthropic--claude-4.6-sonnet",
		modelBaseUrl: "http://localhost:6655/anthropic",
		runner: healthyRunner,
		pathExists: async () => true,
		probeEndpoint: async () => ({ ok: true }),
	});
	assert.equal(okReport.ok, true);
	// Deduplicates SSH checks across repos sharing git@github.com
	assert.equal(sshCalls, 1);
	assert.match(
		formatPreflightReport(okReport, false),
		/✓ AI model endpoint \(hai-proxy\): reachable \(http:\/\/localhost:6655\)/,
	);

	// 2) SSH agent empty + missing repo + unauthenticated gh + unreachable local proxy (ECONNREFUSED)
	const failingRunner: PreflightCmdRunner = async (file, args) => {
		if (file === "git" && args[0] === "remote") {
			return { stdout: "ssh://git@github.com/emartech/me-msg-generator.git\n", stderr: "", exitCode: 0 };
		}
		if (file === "gh" && args[0] === "auth") {
			return { stdout: "", stderr: "no oauth token found for github.com", exitCode: 1 };
		}
		if (file === "ssh") {
			return { stdout: "", stderr: "git@github.com: Permission denied (publickey).\n", exitCode: 255 };
		}
		if (file === "ssh-add") {
			return { stdout: "", stderr: "The agent has no identities.\n", exitCode: 1 };
		}
		return { stdout: "", stderr: "", exitCode: 0 };
	};
	const failReport = await runStartupPreflight({
		repos,
		modelConfigured: false,
		modelLabel: "hai-proxy/anthropic--claude-4.6-sonnet",
		modelBaseUrl: "http://localhost:6655/anthropic",
		runner: failingRunner,
		pathExists: async (p) => p !== "/repos/me-cli",
		probeEndpoint: async () => ({ ok: false, code: "ECONNREFUSED", error: "connect ECONNREFUSED 127.0.0.1:6655" }),
	});
	assert.equal(failReport.ok, false);
	assert.equal(failReport.hasWarnings, true);
	const formatted = formatPreflightReport(failReport, false);
	assert.match(formatted, /✗ Watched repos: Missing local path/);
	assert.match(formatted, /✗ GitHub CLI \(github\.com\)/);
	assert.match(formatted, /✗ SSH git auth \(git@github\.com\)/);
	assert.match(formatted, /ssh-add/);
	assert.match(formatted, /! AI model config:/);
	assert.match(formatted, /✗ AI model \(hai-proxy\): cannot connect to http:\/\/localhost:6655 \(ECONNREFUSED\)/);
	assert.match(formatted, /Local proxy at http:\/\/localhost:6655 is not running/);

	// 3) Full live model verification via Models registry (success, 401 auth error, TCP short-circuit)
	let completeCalls = 0;
	const fakeModelDef = {
		id: "anthropic--claude-4.6-sonnet",
		provider: "hai-proxy",
		baseUrl: "http://localhost:6655/anthropic",
	};
	const makeFakeModels = (reply: { stopReason: string; errorMessage?: string }, hasAuth = true) =>
		({
			getModel: (p: string, id: string) => (p === "hai-proxy" && id === fakeModelDef.id ? fakeModelDef : undefined),
			getAuth: async () => (hasAuth ? { auth: { apiKey: "dummy" }, source: "models.json" } : undefined),
			completeSimple: async () => {
				completeCalls += 1;
				return reply;
			},
		}) as unknown as Parameters<typeof runStartupPreflight>[0]["models"];

	// 3a) Live completion succeeds
	const verifiedReport = await runStartupPreflight({
		repos,
		modelConfigured: true,
		modelLabel: "hai-proxy/anthropic--claude-4.6-sonnet",
		models: makeFakeModels({ stopReason: "stop" }),
		modelRef: { provider: "hai-proxy", modelId: "anthropic--claude-4.6-sonnet" },
		runner: healthyRunner,
		pathExists: async () => true,
		probeEndpoint: async () => ({ ok: true }),
	});
	assert.equal(verifiedReport.ok, true);
	assert.equal(completeCalls, 1);
	assert.match(
		formatPreflightReport(verifiedReport, false),
		/✓ AI model \(hai-proxy\): verified \(anthropic--claude-4\.6-sonnet, \d+ms, http:\/\/localhost:6655\)/,
	);

	// 3b) Live completion returns 401 auth error
	const authErrReport = await runStartupPreflight({
		repos,
		modelConfigured: true,
		modelLabel: "hai-proxy/anthropic--claude-4.6-sonnet",
		models: makeFakeModels({ stopReason: "error", errorMessage: "401 Unauthorized: expired token" }),
		modelRef: { provider: "hai-proxy", modelId: "anthropic--claude-4.6-sonnet" },
		runner: healthyRunner,
		pathExists: async () => true,
		probeEndpoint: async () => ({ ok: true }),
	});
	assert.equal(authErrReport.ok, false);
	assert.match(
		formatPreflightReport(authErrReport, false),
		/✗ AI model \(hai-proxy\): verification failed: 401 Unauthorized/,
	);
	assert.match(formatPreflightReport(authErrReport, false), /Authentication rejected by hai-proxy/);

	// 3c) TCP ECONNREFUSED short-circuits before calling completeSimple
	const callsBefore = completeCalls;
	const refusedReport = await runStartupPreflight({
		repos,
		modelConfigured: true,
		modelLabel: "hai-proxy/anthropic--claude-4.6-sonnet",
		models: makeFakeModels({ stopReason: "stop" }),
		modelRef: { provider: "hai-proxy", modelId: "anthropic--claude-4.6-sonnet" },
		runner: healthyRunner,
		pathExists: async () => true,
		probeEndpoint: async () => ({ ok: false, code: "ECONNREFUSED", error: "ECONNREFUSED" }),
	});
	assert.equal(refusedReport.ok, false);
	assert.equal(completeCalls, callsBefore);
});

test("renderHomebrewFormula produces a valid Homebrew formula for GitHub Release tarballs", () => {
	const rb = renderHomebrewFormula({
		version: "0.2.0",
		url: "https://github.com/basetta/pr-shepherd/releases/download/v0.2.0/pr-shepherd-0.2.0.tgz",
		sha256: "a".repeat(64),
	});
	assert.match(rb, /class PrShepherd < Formula/);
	assert.match(
		rb,
		/url "https:\/\/github\.com\/basetta\/pr-shepherd\/releases\/download\/v0\.2\.0\/pr-shepherd-0\.2\.0\.tgz"/,
	);
	assert.match(rb, /sha256 "a{64}"/);
	assert.match(rb, /depends_on "gh"/);
	assert.match(rb, /depends_on "node"/);
	assert.match(rb, /system "npm", "install", \*std_npm_args/);
	assert.match(rb, /write_env_script libexec\/"bin\/pr-shepherd"/);
	assert.match(rb, /pr-shepherd --version/);
});

test("computeNextVersion maps Conventional Commits to semver bumps and skips non-releasable commits", () => {
	assert.equal(classifyCommit({ subject: "docs(readme): clarify flags" }), "none");
	assert.equal(classifyCommit({ subject: "chore(release): v0.2.0 [skip ci]" }), "none");
	assert.equal(classifyCommit({ subject: "feat(tui): skip me [skip release]" }), "none");
	assert.equal(classifyCommit({ subject: "fix(git): handle undefined" }), "patch");
	assert.equal(classifyCommit({ subject: "perf(tui): parallelize polling" }), "patch");
	assert.equal(classifyCommit({ subject: "feat(tui): add diff toggle" }), "minor");
	assert.equal(classifyCommit({ subject: "feat(cli)!: drop legacy flag" }), "major");
	assert.equal(
		classifyCommit({ subject: "refactor(config): change schema", body: "Details\n\nBREAKING CHANGE: config renamed" }),
		"major",
	);

	assert.equal(bumpSemver("0.1.0", "patch"), "0.1.1");
	assert.equal(bumpSemver("0.1.5", "minor"), "0.2.0");
	assert.equal(bumpSemver("0.2.3", "major"), "1.0.0");

	const skipped = computeNextVersion("0.1.0", [
		{ subject: "docs(readme): update table" },
		{ subject: "chore(ci): tidy workflow" },
	]);
	assert.equal(skipped.bump, "none");
	assert.equal(skipped.nextVersion, undefined);

	const minor = computeNextVersion("0.1.0", [
		{ subject: "docs(readme): update table" },
		{ subject: "fix(git): strip undefined" },
		{ subject: "feat(cli): check updates on startup" },
	]);
	assert.equal(minor.bump, "minor");
	assert.equal(minor.nextVersion, "0.2.0");

	const forced = computeNextVersion("0.1.0", [{ subject: "docs: tiny tweak" }], "patch");
	assert.equal(forced.bump, "patch");
	assert.equal(forced.nextVersion, "0.1.1");

	const parsed = parseGitLogOutput("feat(a): one\x1fbody one\x1efix(b): two\x1f\x1e");
	assert.deepEqual(parsed, [
		{ subject: "feat(a): one", body: "body one" },
		{ subject: "fix(b): two", body: "" },
	]);
});

test("checkForUpdate compares semver, detects Homebrew installs, caches results for 24h, and honors opt-out", async () => {
	assert.ok(compareSemver("0.2.0", "0.1.0") > 0);
	assert.ok(compareSemver("v0.1.10", "0.1.9") > 0);
	assert.equal(compareSemver("0.1.0", "v0.1.0"), 0);
	assert.ok(compareSemver("0.1.0", "0.1.0-beta.1") > 0);
	assert.equal(
		detectInstallMethod("/opt/homebrew/Cellar/pr-shepherd/0.1.0/libexec/lib/node_modules/pr-shepherd/dist/cli.js"),
		"homebrew",
	);
	assert.equal(detectInstallMethod("/Users/dev/pr-shepherd/src/cli.ts"), "source");

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-update-check-"));
	try {
		const cachePath = path.join(tmpDir, "update-check.json");
		let fetchCalls = 0;
		const fakeFetch = (async () => {
			fetchCalls += 1;
			return {
				ok: true,
				json: async () => ({
					tag_name: "v0.2.0",
					html_url: "https://github.com/basetta/pr-shepherd/releases/tag/v0.2.0",
				}),
			};
		}) as unknown as typeof fetch;

		const nowMs = 1_700_000_000_000;
		const first = await checkForUpdate({
			currentVersion: "0.1.0",
			cachePath,
			scriptPath: "/opt/homebrew/Cellar/pr-shepherd/0.1.0/libexec/dist/update-check.js",
			env: {},
			now: () => nowMs,
			fetchFn: fakeFetch,
		});
		assert.ok(first);
		assert.equal(first.latestVersion, "0.2.0");
		assert.equal(first.installMethod, "homebrew");
		assert.equal(first.upgradeHint, "brew upgrade pr-shepherd");
		assert.equal(first.fromCache, false);
		assert.equal(fetchCalls, 1);

		// Second call within TTL uses cache (0 extra HTTP calls)
		const second = await checkForUpdate({
			currentVersion: "0.1.0",
			cachePath,
			scriptPath: "/opt/homebrew/Cellar/pr-shepherd/0.1.0/libexec/dist/update-check.js",
			env: {},
			now: () => nowMs + 60_000,
			fetchFn: fakeFetch,
		});
		assert.ok(second);
		assert.equal(second.fromCache, true);
		assert.equal(fetchCalls, 1);

		// Already up to date -> returns undefined
		const upToDate = await checkForUpdate({
			currentVersion: "0.2.0",
			cachePath,
			env: {},
			now: () => nowMs + 60_000,
			fetchFn: fakeFetch,
		});
		assert.equal(upToDate, undefined);

		// Opt-out via env var skips completely
		const optedOut = await checkForUpdate({
			currentVersion: "0.1.0",
			cachePath: path.join(tmpDir, "unused.json"),
			env: { PR_SHEPHERD_NO_UPDATE_CHECK: "1" },
			fetchFn: fakeFetch,
		});
		assert.equal(optedOut, undefined);
		assert.equal(fetchCalls, 1);

		// Network error returns undefined cleanly without throwing
		const offline = await checkForUpdate({
			currentVersion: "0.1.0",
			cachePath: path.join(tmpDir, "offline.json"),
			env: {},
			fetchFn: (async () => {
				throw new Error("ENOTFOUND");
			}) as unknown as typeof fetch,
		});
		assert.equal(offline, undefined);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("update-changelog parses Conventional Commits, renders sections, and idempotently upserts CHANGELOG.md", () => {
	const raw = [
		"1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1ffeat(tui): add viewer badges\x1f\x1e",
		"2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1ffix(git): guard commit amend\x1f\x1e",
		"3333333ccccccccccccccccccccccccccccccccc\x1fchore(release): v0.6.0 [skip ci]\x1f\x1e",
		"4444444ddddddddddddddddddddddddddddddddd\x1ffeat(cli)!: drop old flag\x1fBREAKING CHANGE: use --new-flag\x1e",
	].join("");
	const commits = parseGitChangelogCommits(raw);
	assert.equal(commits.length, 4);
	assert.equal(parseConventionalCommit(commits[2]!), undefined);
	assert.equal(parseConventionalCommit(commits[3]!)?.breaking, true);

	const section = renderVersionSection({
		version: "0.6.0",
		date: "2026-12-03",
		commits,
		repoUrl: "https://github.com/basetta/pr-shepherd",
	});
	assert.match(section, /## \[0\.6\.0\] - 2026-12-03/);
	assert.match(section, /### Breaking Changes/);
	assert.match(section, /\*\*cli:\*\* Drop old flag — use --new-flag/);
	assert.match(section, /### Added/);
	assert.match(section, /\*\*tui:\*\* Add viewer badges \(\[`1111111`\]/);
	assert.match(section, /### Fixed/);
	assert.match(section, /\*\*git:\*\* Guard commit amend/);
	assert.doesNotMatch(section, /chore\(release\)/);

	// Generate initial changelog with v0.5.0 and unreleased commits, then release v0.6.0
	const initial = generateFullChangelog({
		releasesNewestFirst: [
			{
				version: "0.5.0",
				tag: "v0.5.0",
				date: "2026-12-03",
				commits: [{ sha: "aaaaaaa000000000000000000000000000000000", subject: "feat(tui): upgrade help modal" }],
			},
		],
		unreleasedCommits: [commits[0]!],
	});
	assert.match(initial, /\[Unreleased\]: https:\/\/github\.com\/basetta\/pr-shepherd\/compare\/v0\.5\.0\.\.\.HEAD/);
	assert.match(initial, /\[0\.5\.0\]: https:\/\/github\.com\/basetta\/pr-shepherd\/releases\/tag\/v0\.5\.0/);

	const released = upsertChangelog(initial, {
		version: "0.6.0",
		date: "2026-12-04",
		commits,
		clearUnreleased: true,
	});
	assert.match(released.content, /## \[Unreleased\]\n\n## \[0\.6\.0\] - 2026-12-04/);
	assert.match(
		released.content,
		/\[Unreleased\]: https:\/\/github\.com\/basetta\/pr-shepherd\/compare\/v0\.6\.0\.\.\.HEAD/,
	);
	assert.match(
		released.content,
		/\[0\.6\.0\]: https:\/\/github\.com\/basetta\/pr-shepherd\/compare\/v0\.5\.0\.\.\.v0\.6\.0/,
	);
	assert.match(released.sectionBody, /### Added/);

	// Re-running upsert for the exact same version replaces in place without duplicating
	const idempotent = upsertChangelog(released.content, {
		version: "0.6.0",
		date: "2026-12-04",
		commits,
		clearUnreleased: true,
	});
	assert.equal(idempotent.content, released.content);
});

test("CLI one-shot and REPL repo commands: skills, run, runs, show-run, export-run, delete-run", async () => {
	// 1) Unit-test parseRunCommandArgs
	assert.deepEqual(parseRunCommandArgs([]), { ignoreBudget: false, prompt: "" });
	assert.deepEqual(
		parseRunCommandArgs(["acme/demo", "--skill", "sec-audit", "-s", "perf", "--base=main", "Check", "auth"]),
		{
			repo: "acme/demo",
			skills: ["sec-audit", "perf"],
			baseBranch: "main",
			ignoreBudget: false,
			prompt: "Check auth",
		},
	);
	assert.deepEqual(parseRunCommandArgs(["acme/demo", "--no-skills", "--force-budget", "Plain", "task"]), {
		repo: "acme/demo",
		skills: [],
		ignoreBudget: true,
		prompt: "Plain task",
	});
	assert.throws(() => parseRunCommandArgs(["acme/demo", "--skill"]), /Missing skill name/);

	// 2) Integration test with real git repo, repo-local SKILL.md, REPL commands & CLI binary
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-cli-repo-runs-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(tmpDir);
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");
		await fs.mkdir(worktreesDir, { recursive: true });

		// Create a repo-local SKILL.md
		const skillDir = path.join(repoPath, ".agents", "skills", "sec-audit");
		await fs.mkdir(skillDir, { recursive: true });
		await fs.writeFile(
			path.join(skillDir, "SKILL.md"),
			[
				"---",
				"name: sec-audit",
				"description: Audit authentication and authorization boundaries",
				"---",
				"",
				"# Security Audit Skill",
				"Inspect every auth route and report findings.",
			].join("\n"),
			"utf8",
		);

		const adapter: GitHubAdapter = {
			async resolveOwnerRepo() {
				return "acme/demo";
			},
			async listOpenPrs() {
				return [];
			},
			async ensureWorktree() {
				return repoPath;
			},
			async resolveDefaultBranch() {
				return "main";
			},
			async ensureRepoWorktree({ ownerRepo, runId: rid, worktreesDir: wtDir }) {
				const wtPath = path.join(wtDir, `${ownerRepo.replace("/", "-")}-${rid}`);
				await fs.mkdir(wtDir, { recursive: true });
				await execFileAsync("git", ["worktree", "add", "--detach", wtPath, prSha], { cwd: repoPath });
				return { worktreePath: wtPath, baseSha: prSha };
			},
			async removeWorktree({ localRepoPath, worktreePath: wtPath }) {
				await execFileAsync("git", ["worktree", "remove", "--force", wtPath], { cwd: localRepoPath }).catch(() =>
					fs.rm(wtPath, { recursive: true, force: true }),
				);
			},
			async getPrDiff() {
				return { mode: "full", range: "a..b", changedFiles: "", diff: "", truncated: false };
			},
			async getPrChecksAndComments() {
				return "green";
			},
			async postReview() {
				return "posted";
			},
			async pushPrChanges({ baseHeadSha }) {
				return { pushedSha: baseHeadSha, committed: false, output: "noop" };
			},
		};

		const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"record_repo_report",
						{
							summary: "Found one hardcoded admin check in auth.ts.",
							reportMarkdown: "# Security Audit Report\n\nRemove the debug backdoor.",
							findings: [
								{
									id: "f-1",
									severity: "critical",
									file: "auth.ts",
									line: 1,
									title: "Hardcoded admin check",
									details: "Verify proper RBAC instead of hardcoded string.",
									status: "open",
								},
							],
						},
						{ id: "call-report" },
					),
					fauxToolCall(
						"create_github_pr",
						{
							branchName: "fix/sec-audit",
							commitMessage: "fix: harden auth check",
							title: "fix: harden auth check",
							body: "Removes hardcoded debug role.",
							draft: true,
						},
						{ id: "call-create-pr" },
					),
				],
				{ stopReason: "toolUse" },
			),
		]);

		let runId = "";
		let worktreePath = "";
		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					postComments: false,
					skillSources: ["repo"],
					model: { provider: "faux", modelId: "m1" },
					initialRepos: [repoPath],
				},
				models,
				adapter,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			// REPL: skills
			const skillsLines: string[] = [];
			await executeRepoReplCommand("skills", ["acme/demo"], shepherd, (l) => skillsLines.push(l));
			assert.match(skillsLines.join("\n"), /sec-audit/);
			assert.match(skillsLines.join("\n"), /\[repo\]/);
			assert.match(skillsLines.join("\n"), /Audit authentication/);

			// REPL: run
			const runLines: string[] = [];
			await executeRepoReplCommand("run", ["acme/demo", "--skill", "sec-audit", "Audit", "auth.ts"], shepherd, (l) =>
				runLines.push(l),
			);
			assert.match(runLines.join("\n"), /Started repo run/);
			const runsNow = await shepherd.listRepoRuns("acme/demo", BACKGROUND_CONTEXT);
			assert.equal(runsNow.length, 1);
			runId = runsNow[0]!.ref.id;
			worktreePath = runsNow[0]!.ref.worktreePath;

			await waitUntil(async () => (await shepherd.listPendingApprovals(BACKGROUND_CONTEXT)).length === 1);

			// REPL: runs
			const runsLines: string[] = [];
			await executeRepoReplCommand("runs", ["acme/demo"], shepherd, (l) => runsLines.push(l));
			const runsOut = runsLines.join("\n");
			assert.match(runsOut, new RegExp(runId));
			assert.match(runsOut, /sec-audit/);
			assert.match(runsOut, /AWAITING CREATE PR APPROVAL/);
			assert.match(runsOut, /findings:1\/1/);

			// REPL: show-run
			const showLines: string[] = [];
			await executeRepoReplCommand("show-run", [runId], shepherd, (l) => showLines.push(l));
			const showOut = showLines.join("\n");
			assert.match(showOut, /Found one hardcoded admin check/);
			assert.match(showOut, /Hardcoded admin check/);
			assert.match(showOut, /Pending PR Creation Approval/);
			assert.match(showOut, /fix\/sec-audit/);

			// REPL: export-run (to stdout and file)
			const exportLines: string[] = [];
			await executeRepoReplCommand("export-run", [runId], shepherd, (l) => exportLines.push(l));
			assert.match(exportLines.join("\n"), new RegExp(`# Repo Run ${runId} — acme/demo`));
			assert.match(exportLines.join("\n"), /Hardcoded admin check/);

			const replExportFile = path.join(tmpDir, "repl-run.md");
			await executeRepoReplCommand("export-run", [runId, replExportFile], shepherd, () => {});
			const replExported = await fs.readFile(replExportFile, "utf8");
			assert.match(replExported, /Security Audit Report/);
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}

		// 3) One-shot CLI subcommands against the persisted SQLite DB
		const cliPath = path.resolve(import.meta.dirname, "../src/cli.ts");
		const cfgPath = path.join(tmpDir, "config.toml");
		await fs.writeFile(cfgPath, '[skills]\nskill_sources = ["repo"]\n', "utf8");
		const env = { ...process.env, XDG_CONFIG_HOME: path.join(tmpDir, "empty-xdg") };

		const helpRes = await execFileAsync(cliPath, ["--help"], { env });
		assert.match(helpRes.stdout, /skills \[repo\] \[--json\]/);
		assert.match(helpRes.stdout, /runs \[repo\] \[--json\]/);
		assert.match(helpRes.stdout, /export-run <runId>/);
		assert.match(helpRes.stdout, /--max-cost-per-run <usd>/);
		assert.match(helpRes.stdout, /--skill-dir <dir>/);

		const cliSkillsRes = await execFileAsync(
			cliPath,
			["skills", "acme/demo", "--json", "--config", cfgPath, "--db", dbPath, "--worktrees", worktreesDir],
			{ env },
		);
		const cliSkillsJson = JSON.parse(cliSkillsRes.stdout) as {
			repo: string | null;
			skills: Array<{ name: string; source: string }>;
		};
		assert.equal(cliSkillsJson.repo, "acme/demo");
		assert.equal(cliSkillsJson.skills.length, 1);
		assert.equal(cliSkillsJson.skills[0]?.name, "sec-audit");
		assert.equal(cliSkillsJson.skills[0]?.source, "repo");

		const cliRunsRes = await execFileAsync(
			cliPath,
			["runs", "--json", "--config", cfgPath, "--db", dbPath, "--worktrees", worktreesDir],
			{ env },
		);
		const cliRunsJson = JSON.parse(cliRunsRes.stdout) as Array<{
			id: string;
			ownerRepo: string;
			skills: string[];
			openFindings: number;
			awaitingApproval: boolean;
		}>;
		assert.equal(cliRunsJson.length, 1);
		assert.equal(cliRunsJson[0]?.id, runId);
		assert.equal(cliRunsJson[0]?.ownerRepo, "acme/demo");
		assert.deepEqual(cliRunsJson[0]?.skills, ["sec-audit"]);
		assert.equal(cliRunsJson[0]?.openFindings, 1);
		assert.equal(cliRunsJson[0]?.awaitingApproval, true);

		const cliExportRes = await execFileAsync(
			cliPath,
			["export-run", runId, "--config", cfgPath, "--db", dbPath, "--worktrees", worktreesDir],
			{ env },
		);
		assert.match(cliExportRes.stdout, /Hardcoded admin check/);

		const cliApprovalsRes = await execFileAsync(
			cliPath,
			["approvals", "--config", cfgPath, "--db", dbPath, "--worktrees", worktreesDir],
			{ env },
		);
		assert.match(cliApprovalsRes.stdout, /\[CREATE_PR\] acme\/demo/);

		// 4) Re-open shepherd and test REPL delete-run removes run & worktree
		const shepherd2 = await PrShepherd.open(
			{
				config: {
					dbPath,
					worktreesDir,
					pollIntervalMs: 60 * 60 * 1000,
					approvalTtlMs: 24 * 60 * 60 * 1000,
					includeDrafts: false,
					postComments: false,
					model: { provider: "faux", modelId: "m1" },
					initialRepos: [],
				},
				models,
				adapter,
				startPoller: false,
				resumeTasks: false,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			const ansLines: string[] = [];
			await executeRepoReplCommand("answer-run", [runId, "f-1", "Please", "rotate", "secret"], shepherd2, (l) =>
				ansLines.push(l),
			);
			assert.match(ansLines.join("\n"), /Answered f-1 on repo run/);

			const steerLines: string[] = [];
			await executeRepoReplCommand("steer-run", [runId, "Double-check", "tests"], shepherd2, (l) => steerLines.push(l));
			assert.match(steerLines.join("\n"), new RegExp(`Sent .* to repo run ${runId}`));

			const abortLines: string[] = [];
			await executeRepoReplCommand("abort-run", [runId], shepherd2, (l) => abortLines.push(l));
			assert.match(abortLines.join("\n"), new RegExp(`Aborted active run/approval on repo run ${runId}`));

			const delLines: string[] = [];
			await executeRepoReplCommand("delete-run", [runId], shepherd2, (l) => delLines.push(l));
			assert.match(delLines.join("\n"), new RegExp(`Deleted repo run ${runId}`));
			const remaining = await shepherd2.listRepoRuns(undefined, BACKGROUND_CONTEXT);
			assert.equal(remaining.length, 0);
			await assert.rejects(() => fs.stat(worktreePath));
		} finally {
			await shepherd2.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("preflight sandbox checks, one-shot config/status sandbox reporting, --init-config hint, and deferred shepherd.start()", async () => {
	// 1) Preflight sandbox checks across off / missing sbx / global secrets / clean sbx
	const baseRunner = async (file: string, args: readonly string[]) => {
		if (file === "gh" && args[0] === "--version") return { stdout: "gh version 2.70.0\n", stderr: "", exitCode: 0 };
		if (file === "gh" && args[0] === "auth") return { stdout: "Logged in", stderr: "", exitCode: 0 };
		return { stdout: "", stderr: "", exitCode: 1 };
	};

	const offReport = await runStartupPreflight({
		repos: [],
		sandbox: { mode: "off", network: "deny" },
		runner: baseRunner,
	});
	const offCheck = offReport.checks.find((c) => c.id === "sandbox");
	assert.equal(offCheck?.status, "warn");
	assert.match(offCheck?.detail ?? "", /--sandbox off/);

	const missingReport = await runStartupPreflight({
		repos: [],
		sandbox: { mode: "sbx", network: "deny" },
		runner: async (file, args) => {
			if (file === "sbx") throw Object.assign(new Error("spawn sbx ENOENT"), { code: "ENOENT" });
			return baseRunner(file, args);
		},
	});
	const missingCheck = missingReport.checks.find((c) => c.id === "sandbox");
	assert.equal(missingCheck?.status, "warn");
	assert.match(missingCheck?.detail ?? "", /not found/);
	assert.match(missingCheck?.hint ?? "", /--sandbox off/);

	const makeSbxRunner = (overrides?: {
		readonly forwarding?: string;
		readonly socket?: string;
		readonly secrets?: string;
	}): Parameters<typeof runStartupPreflight>[0]["runner"] => {
		return async (file, args) => {
			if (file === "sbx" && args.includes("version")) return { stdout: "sbx 0.12.0\n", stderr: "", exitCode: 0 };
			if (file === "sbx" && args.includes("ssh.agentForwardingEnabled")) {
				return { stdout: `${overrides?.forwarding ?? "false"}\n`, stderr: "", exitCode: 0 };
			}
			if (file === "sbx" && args.includes("ssh.agentSocketPath")) {
				return { stdout: overrides?.socket !== undefined ? `${overrides.socket}\n` : "\n", stderr: "", exitCode: 0 };
			}
			if (file === "sbx" && args.includes("secret")) {
				return { stdout: `${overrides?.secrets ?? "[]"}\n`, stderr: "", exitCode: 0 };
			}
			return baseRunner(file, args);
		};
	};

	const forwardingReport = await runStartupPreflight({
		repos: [],
		sandbox: { mode: "sbx", network: "deny" },
		runner: makeSbxRunner({ forwarding: "true" }),
	});
	const forwardingCheck = forwardingReport.checks.find((c) => c.id === "sandbox");
	assert.equal(forwardingCheck?.status, "warn");
	assert.match(forwardingCheck?.detail ?? "", /ssh\.agentForwardingEnabled is true/);
	assert.match(forwardingCheck?.detail ?? "", /sandboxes will be refused/);
	assert.match(forwardingCheck?.hint ?? "", /sbx settings set ssh\.agentForwardingEnabled false && sbx daemon restart/);

	const socketReport = await runStartupPreflight({
		repos: [],
		sandbox: { mode: "sbx", network: "deny" },
		runner: makeSbxRunner({ socket: "/tmp/ssh-agent.sock" }),
	});
	const socketCheck = socketReport.checks.find((c) => c.id === "sandbox");
	assert.equal(socketCheck?.status, "warn");
	assert.match(socketCheck?.detail ?? "", /ssh\.agentSocketPath is set/);
	assert.match(socketCheck?.hint ?? "", /sbx settings unset ssh\.agentSocketPath && sbx daemon restart/);

	const secretReport = await runStartupPreflight({
		repos: [],
		sandbox: { mode: "sbx", network: "deny" },
		runner: makeSbxRunner({ secrets: JSON.stringify([{ name: "GH_TOKEN" }]) }),
	});
	const secretCheck = secretReport.checks.find((c) => c.id === "sandbox");
	assert.equal(secretCheck?.status, "warn");
	assert.match(secretCheck?.detail ?? "", /global sbx secrets/);

	const multiIssueReport = await runStartupPreflight({
		repos: [],
		sandbox: { mode: "sbx", network: "deny" },
		runner: makeSbxRunner({ forwarding: "true", secrets: JSON.stringify([{ name: "GH_TOKEN" }]) }),
	});
	const multiIssueCheck = multiIssueReport.checks.find((c) => c.id === "sandbox");
	assert.equal(multiIssueCheck?.status, "warn");
	assert.match(
		multiIssueCheck?.detail ?? "",
		/ssh\.agentForwardingEnabled is true; global sbx secrets detected; sandboxes will be refused/,
	);

	const okReport = await runStartupPreflight({
		repos: [],
		sandbox: { mode: "sbx", network: "registries" },
		runner: makeSbxRunner(),
	});
	const okCheck = okReport.checks.find((c) => c.id === "sandbox");
	assert.equal(okCheck?.status, "ok");
	assert.match(okCheck?.detail ?? "", /sbx 0\.12\.0 \(network: registries\)/);

	// 2) CLI one-shot config --json, status --json, and --init-config hint
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-ux-cli-"));
	try {
		const cliPath = path.resolve(process.cwd(), "src/cli.ts");
		const cfgPath = path.join(tmpDir, "config.toml");
		const dbPath = path.join(tmpDir, "shepherd.sqlite");
		const worktreesDir = path.join(tmpDir, "worktrees");
		const env = {
			...process.env,
			XDG_CONFIG_HOME: path.join(tmpDir, "xdg"),
			ANTHROPIC_API_KEY: "test-key",
		};

		const initRes = await execFileAsync(process.execPath, [cliPath, `--init-config=${cfgPath}`, "--sandbox=off"], {
			env,
		});
		assert.match(initRes.stdout, /then run 'pr-shepherd'/);
		assert.doesNotMatch(initRes.stdout, /npm start/);

		const cfgRes = await execFileAsync(
			process.execPath,
			[
				cliPath,
				"config",
				"--json",
				`--config=${cfgPath}`,
				`--db=${dbPath}`,
				`--worktrees=${worktreesDir}`,
				"--sandbox=off",
			],
			{ env },
		);
		const cfgJson = JSON.parse(cfgRes.stdout) as { sandbox: { configuredMode: string; executionKind: string } };
		assert.equal(cfgJson.sandbox.configuredMode, "off");
		assert.equal(cfgJson.sandbox.executionKind, "off");

		const statusRes = await execFileAsync(
			process.execPath,
			[
				cliPath,
				"status",
				"--json",
				`--config=${cfgPath}`,
				`--db=${dbPath}`,
				`--worktrees=${worktreesDir}`,
				"--sandbox=off",
			],
			{ env },
		);
		const statusJson = JSON.parse(statusRes.stdout) as { sandbox: { configuredMode: string; executionKind: string } };
		assert.equal(statusJson.sandbox.configuredMode, "off");
		assert.equal(statusJson.sandbox.executionKind, "off");

		// 3) Single-open deferred start() initializes repos & poller cleanly without re-opening SQLite
		const { repoPath } = await createTempGitRepo(tmpDir);
		const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const adapter: GitHubAdapter = {
			resolveOwnerRepo: async () => "acme/demo",
			listOpenPrs: async () => [],
			ensureWorktree: async () => repoPath,
			getPrDiff: async () => ({ mode: "full", range: "HEAD~1..HEAD", changedFiles: "", diff: "", truncated: false }),
			getPrChecksAndComments: async () => "",
			postReview: async () => "ok",
			pushPrChanges: async ({ baseHeadSha }) => ({ pushedSha: baseHeadSha, committed: false, output: "" }),
		};
		const shepherd = await PrShepherd.open(
			{
				config: {
					dbPath: path.join(tmpDir, "single-open.sqlite"),
					worktreesDir,
					pollIntervalMs: 60_000,
					approvalTtlMs: 60_000,
					includeDrafts: false,
					initialRepos: [repoPath],
					model: { provider: "faux", modelId: "m1" },
					sandbox: "off",
					sandboxNetwork: "deny",
				},
				models,
				adapter,
				startPoller: false,
				resumeTasks: false,
				registerInitialRepos: false,
				prepareSandbox: false,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			assert.equal((await shepherd.listRepos(BACKGROUND_CONTEXT)).length, 0);
			await shepherd.start(BACKGROUND_CONTEXT);
			assert.equal((await shepherd.listRepos(BACKGROUND_CONTEXT)).length, 1);
			assert.equal(shepherd.getSandboxStatus().executionKind, "off");
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
