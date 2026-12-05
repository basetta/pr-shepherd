import { type ChildProcess, execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { trustedGitArgs } from "./sandbox/git-flags.ts";
import { fenceUntrusted } from "./untrusted.ts";
import type {
	CiCheckBucket,
	CiOverallStatus,
	InlineReviewComment,
	MergeMethod,
	PrCiCheck,
	PrCiStatus,
	PrCommentEntry,
	PrCommentsSnapshot,
	ReviewEvent,
} from "./state.ts";

const execFileAsync = promisify(execFile);

export async function openExternalUrl(url: string): Promise<void> {
	if (!/^https?:\/\//i.test(url)) {
		throw new Error(`Refusing to open non-HTTP(S) URL: ${url}`);
	}
	if (process.platform === "darwin") {
		await execFileAsync("open", [url]);
	} else if (process.platform === "win32") {
		await execFileAsync("cmd", ["/c", "start", "", url]);
	} else {
		await execFileAsync("xdg-open", [url]);
	}
}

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

const NOISY_DIFF_BASENAMES = new Set([
	"package-lock.json",
	"npm-shrinkwrap.json",
	"yarn.lock",
	"pnpm-lock.yaml",
	"bun.lock",
	"bun.lockb",
	"cargo.lock",
	"go.sum",
	"gemfile.lock",
	"poetry.lock",
	"uv.lock",
	"composer.lock",
	"podfile.lock",
	"flake.lock",
]);

export function isNoisyDiffFile(filePath: string): boolean {
	const normalized = filePath.replace(/\\/g, "/").trim();
	if (!normalized) return false;
	const base = path.posix.basename(normalized).toLowerCase();
	if (NOISY_DIFF_BASENAMES.has(base)) return true;
	return (
		base.endsWith(".min.js") ||
		base.endsWith(".min.css") ||
		base.endsWith(".js.map") ||
		base.endsWith(".css.map") ||
		base.endsWith(".snap")
	);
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

export const DEFAULT_MAX_OPEN_PRS = 200;
export const DEFAULT_GH_TIMEOUT_MS = 30_000;
export const DEFAULT_GIT_LOCAL_TIMEOUT_MS = 30_000;
export const DEFAULT_GIT_NETWORK_TIMEOUT_MS = 120_000;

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
	getViewerLogin?(
		localRepoPath: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<string | undefined>;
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
	resolveDefaultBranch?(
		localRepoPath: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<string>;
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
	getPrComments?(
		localRepoPath: string,
		ownerRepo: string,
		prNumber: number,
	): Promise<PrCommentsSnapshot>;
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
	resetWorktree?(options: {
		readonly worktreePath: string;
		readonly targetSha: string;
	}): Promise<void>;
	removeWorktree?(options: {
		readonly localRepoPath: string;
		readonly worktreePath: string;
	}): Promise<void>;
}

function defaultTimeoutForCommand(file: string, args: readonly string[]): number {
	if (file === "gh") return DEFAULT_GH_TIMEOUT_MS;
	if (file === "git") {
		const sub = args.find((a) => !a.startsWith("-"));
		if (sub && ["fetch", "push", "pull", "clone", "rebase", "worktree"].includes(sub)) {
			return DEFAULT_GIT_NETWORK_TIMEOUT_MS;
		}
		return DEFAULT_GIT_LOCAL_TIMEOUT_MS;
	}
	return DEFAULT_GIT_LOCAL_TIMEOUT_MS;
}

const NON_INTERACTIVE_ENV_OVERRIDES: Record<string, string> = {
	GIT_TERMINAL_PROMPT: "0",
	GCM_INTERACTIVE: "never",
	GH_PROMPT_DISABLED: "1",
	SSH_ASKPASS_REQUIRE: "never",
};

/**
 * Environment for shepherd-owned git and gh subprocesses (fetch, approved push, review post, PR create).
 * These keep the operator's credentials so approval-gated tools keep working.
 * The per-PR agent's bash tool does not use this helper; it receives a stripped environment.
 */
function nonInteractiveChildEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		...NON_INTERACTIVE_ENV_OVERRIDES,
	};
}

function killProcessTree(child: ChildProcess, detached: boolean): void {
	if (detached && child.pid !== undefined && process.platform !== "win32") {
		try {
			process.kill(-child.pid, "SIGTERM");
			return;
		} catch {
			// Fall back to direct child kill if process group already exited
		}
	}
	try {
		child.kill("SIGTERM");
	} catch {
		// ignore
	}
}

function runTrustedGit(
	args: readonly string[],
	cwd: string,
	options?: {
		readonly maxBuffer?: number;
		readonly allowExitCodes?: readonly number[];
		readonly timeoutMs?: number;
		readonly signal?: AbortSignal;
	},
) {
	return runCmd("git", trustedGitArgs(args), cwd, options);
}

export function isGitRemoteAuthError(message: string): boolean {
	return /(Permission denied \(publickey\)|Could not read from remote repository|Authentication failed|Host key verification failed|terminal prompts disabled)/i.test(
		message,
	);
}

export async function runCmd(
	file: string,
	args: readonly string[],
	cwd: string,
	options?: {
		readonly maxBuffer?: number;
		readonly allowExitCodes?: readonly number[];
		readonly timeoutMs?: number;
		readonly signal?: AbortSignal;
	},
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
	const timeoutMs = options?.timeoutMs ?? defaultTimeoutForCommand(file, args);
	const maxBuffer = options?.maxBuffer ?? 16 * 1024 * 1024;
	if (options?.signal?.aborted) {
		throw new Error(`${file} ${args.join(" ")} aborted`);
	}
	const detached = process.platform !== "win32";
	return await new Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>(
		(resolve, reject) => {
			// Detach from the controlling terminal (/dev/tty) via setsid() on POSIX and disable
			// interactive prompts so background git/ssh/gh calls can NEVER steal keystrokes from the TUI.
			const child = spawn(file, [...args], {
				cwd,
				env: nonInteractiveChildEnv(),
				detached,
				stdio: ["ignore", "pipe", "pipe"],
			});

			let stdout = "";
			let stderr = "";
			let stdoutBytes = 0;
			let stderrBytes = 0;
			let settled = false;
			let timedOut = false;
			let aborted = false;
			let overflowed = false;
			// Decode incrementally so a code point split across two `data` chunks
			// is not replaced with U+FFFD. Byte accounting stays on the raw buffers.
			const stdoutDecoder = new StringDecoder("utf8");
			const stderrDecoder = new StringDecoder("utf8");

			const cleanup = () => {
				clearTimeout(timer);
				if (options?.signal) {
					options.signal.removeEventListener("abort", onAbort);
				}
			};
			const finish = (
				err?: Error,
				result?: { readonly stdout: string; readonly stderr: string; readonly exitCode: number },
			) => {
				if (settled) return;
				settled = true;
				cleanup();
				if (err) reject(err);
				else resolve(result!);
			};
			const onAbort = () => {
				aborted = true;
				killProcessTree(child, detached);
				finish(new Error(`${file} ${args.join(" ")} aborted`));
			};
			if (options?.signal) {
				options.signal.addEventListener("abort", onAbort, { once: true });
			}
			const timer = setTimeout(() => {
				timedOut = true;
				killProcessTree(child, detached);
				const secs = Math.max(1, Math.round(timeoutMs / 1000));
				finish(new Error(`${file} ${args.join(" ")} timed out after ${secs}s`));
			}, timeoutMs);

			child.stdout.on("data", (chunk: Buffer) => {
				stdoutBytes += chunk.length;
				if (stdoutBytes > maxBuffer) {
					overflowed = true;
					killProcessTree(child, detached);
					finish(new Error(`${file} ${args.join(" ")} exceeded maxBuffer (${maxBuffer} bytes)`));
					return;
				}
				stdout += stdoutDecoder.write(chunk);
			});
			child.stderr.on("data", (chunk: Buffer) => {
				stderrBytes += chunk.length;
				if (stderrBytes > maxBuffer) {
					overflowed = true;
					killProcessTree(child, detached);
					finish(new Error(`${file} ${args.join(" ")} exceeded maxBuffer (${maxBuffer} bytes)`));
					return;
				}
				stderr += stderrDecoder.write(chunk);
			});
			child.on("error", (err) => {
				finish(new Error(`${file} ${args.join(" ")} failed: ${err.message}`));
			});
			child.on("close", (code) => {
				if (timedOut || aborted || overflowed) return;
				stdout += stdoutDecoder.end();
				stderr += stderrDecoder.end();
				const exitCode = typeof code === "number" ? code : 1;
				if (exitCode === 0 || options?.allowExitCodes?.includes(exitCode)) {
					finish(undefined, { stdout, stderr, exitCode });
					return;
				}
				const details = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
				finish(new Error(`${file} ${args.join(" ")} failed (exit ${exitCode}): ${details}`));
			});
		},
	);
}

export function createCliGitHubAdapter(): GitHubAdapter {
	const viewerLoginCache = new Map<string, string | null>();
	return {
		async resolveOwnerRepo(localRepoPath: string): Promise<string> {
			const { stdout } = await runCmd("gh", ["repo", "view", "--json", "nameWithOwner"], localRepoPath);
			const parsed = JSON.parse(stdout) as { nameWithOwner?: string };
			if (!parsed.nameWithOwner) {
				throw new Error(`Could not resolve GitHub owner/repo for ${localRepoPath}`);
			}
			return parsed.nameWithOwner;
		},

		async getViewerLogin(
			localRepoPath: string,
			options?: { readonly signal?: AbortSignal },
		): Promise<string | undefined> {
			const cached = viewerLoginCache.get(localRepoPath);
			if (cached !== undefined) return cached ?? undefined;
			try {
				const { stdout } = await runCmd("gh", ["api", "user", "--jq", ".login"], localRepoPath, {
					signal: options?.signal,
					timeoutMs: 10_000,
				});
				const login = stdout.trim();
				viewerLoginCache.set(localRepoPath, login || null);
				return login || undefined;
			} catch {
				viewerLoginCache.set(localRepoPath, null);
				return undefined;
			}
		},

		async listOpenPrs(
			localRepoPath: string,
			options?: { readonly limit?: number; readonly signal?: AbortSignal },
		): Promise<GitHubPrSummary[]> {
			const limit = Math.max(1, Math.floor(options?.limit ?? DEFAULT_MAX_OPEN_PRS));
			const { stdout } = await runCmd(
				"gh",
				[
					"pr",
					"list",
					"--state",
					"open",
					"--limit",
					String(limit),
					"--json",
					"number,title,author,url,baseRefName,headRefName,headRefOid,isDraft,createdAt,updatedAt,statusCheckRollup,mergeable,mergeStateStatus,reviewDecision,labels,comments,reviews,reviewRequests",
				],
				localRepoPath,
				{ signal: options?.signal },
			);
			const raw = JSON.parse(stdout) as Array<{
				number: number;
				title: string;
				author?: { login?: string };
				url: string;
				baseRefName: string;
				headRefName: string;
				headRefOid: string;
				isDraft: boolean;
				createdAt?: string;
				updatedAt: string;
				statusCheckRollup?: unknown[];
				mergeable?: string;
				mergeStateStatus?: string;
				reviewDecision?: string;
				labels?: Array<{ name?: string } | string>;
				comments?: unknown[];
				reviews?: RawGitHubReviewEntry[];
				reviewRequests?: RawGitHubReviewRequestEntry[];
			}>;
			return raw.map((pr) => {
				const rollup = summarizeStatusCheckRollup(pr.statusCheckRollup);
				const labels = Array.isArray(pr.labels)
					? pr.labels
							.map((l) => (typeof l === "string" ? l.trim() : typeof l?.name === "string" ? l.name.trim() : ""))
							.filter(Boolean)
					: undefined;
				const hasCommentFields = Array.isArray(pr.comments) || Array.isArray(pr.reviews);
				const commentCount = hasCommentFields
					? (Array.isArray(pr.comments) ? pr.comments.length : 0) +
						(Array.isArray(pr.reviews) ? pr.reviews.length : 0)
					: undefined;
				const approvedBy = extractApproversFromReviews(pr.reviews, pr.author?.login);
				const requestedReviewers = extractRequestedReviewers(pr.reviewRequests);
				return {
					number: pr.number,
					title: pr.title,
					author: pr.author?.login ?? "unknown",
					url: pr.url,
					baseRefName: pr.baseRefName,
					headRefName: pr.headRefName,
					headRefOid: pr.headRefOid,
					isDraft: Boolean(pr.isDraft),
					...(pr.createdAt ? { createdAt: pr.createdAt } : {}),
					updatedAt: pr.updatedAt,
					ciOverall: rollup.ciOverall,
					ciFailedCount: rollup.ciFailedCount,
					ciFailedNames: rollup.ciFailedNames,
					...(pr.mergeable ? { mergeable: pr.mergeable } : {}),
					...(pr.mergeStateStatus ? { mergeStateStatus: pr.mergeStateStatus } : {}),
					...(pr.reviewDecision ? { reviewDecision: pr.reviewDecision } : {}),
					...(approvedBy.length > 0 ? { approvedBy } : {}),
					...(requestedReviewers.length > 0 ? { requestedReviewers } : {}),
					...(labels && labels.length > 0 ? { labels } : {}),
					...(commentCount !== undefined ? { commentCount } : {}),
				};
			});
		},

		async getPrState(
			localRepoPath: string,
			prNumber: number,
			options?: { readonly signal?: AbortSignal },
		): Promise<GitHubPrState> {
			const { stdout } = await runCmd("gh", ["pr", "view", String(prNumber), "--json", "state"], localRepoPath, {
				signal: options?.signal,
			});
			const parsed = JSON.parse(stdout) as { state?: string };
			const state = parsed.state?.toUpperCase();
			if (state === "OPEN" || state === "CLOSED" || state === "MERGED") {
				return state;
			}
			return "UNKNOWN";
		},

		async ensureWorktree({
			localRepoPath,
			ownerRepo,
			prNumber,
			headSha,
			baseRef,
			worktreesDir,
			signal,
		}): Promise<string> {
			await fs.mkdir(worktreesDir, { recursive: true });
			const safeRepo = ownerRepo.replace(/[^a-zA-Z0-9._-]/g, "_");
			const worktreePath = path.join(worktreesDir, `${safeRepo}-pr-${prNumber}`);

			// Fetch the PR head and base branch without touching the user's checked-out branch.
			// Use `+` / `--force` so force-pushed or rebased PR branches update cleanly.
			const prRef = `refs/remotes/pr-shepherd/pr-${prNumber}`;
			await runCmd("git", ["fetch", "--no-tags", "--force", "origin", `+pull/${prNumber}/head:${prRef}`], localRepoPath, {
				signal,
			});
			await runCmd("git", ["fetch", "--no-tags", "origin", baseRef], localRepoPath, {
				allowExitCodes: [0, 128],
				signal,
			});

			const targetCommit = await resolvePreferredCommit(localRepoPath, headSha, prRef);

			const exists = await pathExists(path.join(worktreePath, ".git"));
			if (!exists) {
				await fs.rm(worktreePath, { recursive: true, force: true });
				await runCmd("git", ["worktree", "add", "--detach", worktreePath, targetCommit], localRepoPath);
			} else {
				// Preserve any unpushed local worktree edits in a safety stash before switching commits.
				const dirty = await runCmd("git", ["status", "--porcelain"], worktreePath, { allowExitCodes: [0, 128] });
				if (dirty.stdout.trim().length > 0) {
					await runCmd(
						"git",
						["stash", "push", "-u", "-m", `pr-shepherd-backup-pr-${prNumber}-${Date.now()}`],
						worktreePath,
						{ allowExitCodes: [0, 1] },
					);
				}
				await runCmd("git", ["checkout", "--detach", "--force", targetCommit], worktreePath);
				await runCmd("git", ["clean", "-fd"], worktreePath);
			}

			return worktreePath;
		},

		async resolveDefaultBranch(
			localRepoPath: string,
			options?: { readonly signal?: AbortSignal },
		): Promise<string> {
			const sym = await runCmd("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], localRepoPath, {
				allowExitCodes: [0, 1, 128],
				signal: options?.signal,
			});
			if (sym.exitCode === 0 && sym.stdout.trim()) {
				return sym.stdout.trim().replace(/^origin\//, "");
			}
			for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
				const check = await runCmd("git", ["rev-parse", "--verify", "--quiet", candidate], localRepoPath, {
					allowExitCodes: [0, 1, 128],
					signal: options?.signal,
				});
				if (check.exitCode === 0) return candidate.replace(/^origin\//, "");
			}
			const head = await runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], localRepoPath, {
				allowExitCodes: [0, 1, 128],
				signal: options?.signal,
			});
			const branch = head.stdout.trim();
			return branch && branch !== "HEAD" ? branch : "main";
		},

		async ensureRepoWorktree({
			localRepoPath,
			ownerRepo,
			runId,
			baseBranch,
			worktreesDir,
			signal,
		}): Promise<EnsureRepoWorktreeResult> {
			await fs.mkdir(worktreesDir, { recursive: true });
			const safeRepo = ownerRepo.replace(/[^a-zA-Z0-9._-]/g, "_");
			const safeRun = runId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32);
			const worktreePath = path.join(worktreesDir, `${safeRepo}-run-${safeRun}`);

			// Best-effort fetch of baseBranch so the run starts on fresh origin/<baseBranch> without touching local checkout.
			await runCmd("git", ["fetch", "--no-tags", "origin", baseBranch], localRepoPath, {
				allowExitCodes: [0, 128],
				signal,
			});

			let targetRef = "HEAD";
			for (const candidate of [`origin/${baseBranch}`, baseBranch, "HEAD"]) {
				if (await commitExists(localRepoPath, candidate)) {
					targetRef = candidate;
					break;
				}
			}
			const baseSha = (await runCmd("git", ["rev-parse", `${targetRef}^{commit}`], localRepoPath, { signal })).stdout.trim();

			const exists = await pathExists(path.join(worktreePath, ".git"));
			if (!exists) {
				await fs.rm(worktreePath, { recursive: true, force: true });
				await runCmd("git", ["worktree", "add", "--detach", worktreePath, baseSha], localRepoPath, { signal });
			} else {
				await runCmd("git", ["checkout", "--detach", "--force", baseSha], worktreePath, { signal });
				await runCmd("git", ["clean", "-fd"], worktreePath, { signal });
			}

			return { worktreePath, baseSha };
		},

		async createPrFromWorktree({
			worktreePath,
			baseBranch,
			baseSha,
			branchName,
			commitMessage,
			title,
			body,
			draft = false,
		}): Promise<CreatePrFromWorktreeResult> {
			const cleanBranch = branchName.trim().replace(/^refs\/heads\//, "");
			if (!cleanBranch || /[\s~^:?*[\]\\]/.test(cleanBranch) || cleanBranch.includes("..")) {
				throw new Error(`Invalid target branch name: "${branchName}"`);
			}
			const lowerBranch = cleanBranch.toLowerCase();
			if (lowerBranch === "main" || lowerBranch === "master" || lowerBranch === baseBranch.trim().toLowerCase()) {
				throw new Error(
					`Refusing to push repo agent changes directly to protected/base branch "${cleanBranch}". Choose a new feature branch name.`,
				);
			}

			const statusRes = await runCmd("git", ["status", "--porcelain"], worktreePath);
			let committed = false;
			if (statusRes.stdout.trim().length > 0) {
				await runTrustedGit(["add", "-A"], worktreePath);
				await runTrustedGit(["commit", "--no-verify", "-m", commitMessage.trim() || title.trim()], worktreePath);
				committed = true;
			}

			const pushedSha = (await runCmd("git", ["rev-parse", "HEAD"], worktreePath)).stdout.trim();
			if (!committed && pushedSha === baseSha) {
				throw new Error("No local file changes or new commits found in the repo worktree to create a PR.");
			}

			await runTrustedGit(["push", "-u", "origin", `HEAD:refs/heads/${cleanBranch}`], worktreePath);

			const prArgs = [
				"pr",
				"create",
				"--base",
				baseBranch,
				"--head",
				cleanBranch,
				"--title",
				title.trim(),
				"--body",
				body,
			];
			if (draft) prArgs.push("--draft");
			const prRes = await runCmd("gh", prArgs, worktreePath);
			const combinedOut = [prRes.stdout.trim(), prRes.stderr.trim()].filter(Boolean).join("\n");
			const urlMatch = combinedOut.match(/https?:\/\/\S+\/pull\/(\d+)/i) ?? combinedOut.match(/https?:\/\/\S+/i);
			const url = urlMatch?.[0] ?? "";
			const number = urlMatch?.[1] ? Number.parseInt(urlMatch[1], 10) : undefined;
			return {
				branch: cleanBranch,
				pushedSha,
				committed,
				url,
				...(number !== undefined && Number.isFinite(number) ? { number } : {}),
				title: title.trim(),
				draft: Boolean(draft),
				output: combinedOut || `Created PR on branch ${cleanBranch}`,
			};
		},

		async getPrDiff({
			worktreePath,
			baseRef,
			headSha,
			sinceSha,
			maxBytes = 80_000,
			path: rawFilterPath,
			includeLockfiles = false,
		}): Promise<PrDiffResult> {
			const hasSince = Boolean(sinceSha && sinceSha !== headSha && (await commitExists(worktreePath, sinceSha)));
			const mode = hasSince ? "incremental" : "full";
			const range = hasSince ? `${sinceSha}..${headSha}` : `origin/${baseRef}...${headSha}`;
			const filterPath = rawFilterPath?.trim().replace(/^\.\//, "") || undefined;

			const statArgs = filterPath ? ["diff", "--stat", range, "--", filterPath] : ["diff", "--stat", range];
			const statRes = await runCmd("git", statArgs, worktreePath, { allowExitCodes: [0, 128] });
			const effectiveRange = statRes.exitCode === 0 ? range : `${baseRef}...HEAD`;
			const changedFiles =
				statRes.exitCode === 0
					? statRes.stdout.trim()
					: (
							await runCmd(
								"git",
								filterPath ? ["diff", "--stat", effectiveRange, "--", filterPath] : ["diff", "--stat", effectiveRange],
								worktreePath,
							)
						).stdout.trim();

			let excludedFiles: string[] = [];
			if (!filterPath && !includeLockfiles) {
				const namesRes = await runCmd("git", ["diff", "--name-only", effectiveRange], worktreePath, {
					allowExitCodes: [0, 128],
				});
				if (namesRes.exitCode === 0) {
					excludedFiles = namesRes.stdout
						.split(/\r?\n/)
						.map((l) => l.trim())
						.filter((f) => f.length > 0 && isNoisyDiffFile(f));
				}
			}

			const diffArgs = filterPath
				? ["diff", "--unified=3", effectiveRange, "--", filterPath]
				: excludedFiles.length > 0
					? ["diff", "--unified=3", effectiveRange, "--", ".", ...excludedFiles.map((f) => `:(exclude,literal)${f}`)]
					: ["diff", "--unified=3", effectiveRange];

			const [logRes, diffRes] = await Promise.all([
				runCmd(
					"git",
					[
						"log",
						"--no-merges",
						"--max-count=30",
						"--pretty=format:%h %s (%an)",
						effectiveRange,
						...(filterPath ? ["--", filterPath] : []),
					],
					worktreePath,
					{ allowExitCodes: [0, 128] },
				),
				runCmd("git", diffArgs, worktreePath),
			]);
			const commits = logRes.exitCode === 0 ? logRes.stdout.trim() : "";
			const truncated = Buffer.byteLength(diffRes.stdout, "utf8") > maxBytes;
			const diff = truncated
				? `${diffRes.stdout.slice(0, maxBytes)}\n\n... [diff truncated at ${maxBytes} bytes; call get_pr_diff with path="<file>" or use read / grep_files to inspect specific files]`
				: diffRes.stdout;

			return {
				mode,
				range: effectiveRange,
				...(commits ? { commits } : {}),
				changedFiles,
				diff,
				truncated,
				...(excludedFiles.length > 0 ? { excludedFiles } : {}),
				...(filterPath ? { filterPath } : {}),
			};
		},

		async getPrCiStatus(
			localRepoPath: string,
			prNumber: number,
			options?: { readonly includeLogs?: boolean },
		): Promise<PrCiStatus> {
			const includeLogs = options?.includeLogs ?? true;
			const fetchedAt = Date.now();
			const res = await runCmd(
				"gh",
				["pr", "checks", String(prNumber), "--json", "name,state,bucket,workflow,link,description"],
				localRepoPath,
				{ allowExitCodes: [0, 1, 8] },
			);

			let rawChecks: Array<{
				name?: string;
				state?: string;
				bucket?: string;
				workflow?: string;
				link?: string;
				description?: string;
			}> = [];
			const trimmedOut = res.stdout.trim();
			if (trimmedOut) {
				try {
					const parsed = JSON.parse(trimmedOut);
					if (Array.isArray(parsed)) rawChecks = parsed;
				} catch {
					return {
						overall: "unknown",
						total: 0,
						passed: 0,
						failed: 0,
						pending: 0,
						checks: [],
						fetchedAt,
						error: res.stderr.trim() || trimmedOut.slice(0, 300),
					};
				}
			}

			const checks: PrCiCheck[] = rawChecks.map((c) => {
				const bucket = normalizeCheckBucket(c.bucket, c.state);
				const ids = parseActionsRunAndJob(c.link);
				return {
					name: c.name?.trim() || "(unnamed check)",
					bucket,
					state: c.state ?? bucket,
					...(c.workflow ? { workflow: c.workflow } : {}),
					...(c.link ? { link: c.link } : {}),
					...(c.description ? { description: c.description } : {}),
					...(ids.runId ? { runId: ids.runId } : {}),
					...(ids.jobId ? { jobId: ids.jobId } : {}),
				};
			});

			// Fetch failure logs for up to 5 failing GitHub Actions checks in parallel
			if (includeLogs) {
				const failingChecks = checks.filter((c) => c.bucket === "fail").slice(0, 5);
				await Promise.all(
					failingChecks.map(async (check) => {
						if (!check.jobId && !check.runId) {
							if (check.description) {
								check.failureLog = check.description;
							}
							return;
						}
						const args = check.jobId
							? ["run", "view", "--job", check.jobId, "--log-failed"]
							: ["run", "view", check.runId!, "--log-failed"];
						const logRes = await runCmd("gh", args, localRepoPath, {
							allowExitCodes: [0, 1],
							maxBuffer: 16 * 1024 * 1024,
						});
						const rawLog = (logRes.stdout || logRes.stderr || "").trim();
						if (rawLog) {
							check.failureLog = extractFailureLogSnippet(rawLog);
						} else if (check.description) {
							check.failureLog = check.description;
						}
					}),
				);
			}

			// Sort failing checks first, then pending, then passing/other
			const order: Record<CiCheckBucket, number> = {
				fail: 0,
				cancel: 1,
				pending: 2,
				unknown: 3,
				pass: 4,
				skipping: 5,
			};
			checks.sort((a, b) => order[a.bucket] - order[b.bucket] || a.name.localeCompare(b.name));

			const passed = checks.filter((c) => c.bucket === "pass").length;
			const failed = checks.filter((c) => c.bucket === "fail").length;
			const pending = checks.filter((c) => c.bucket === "pending").length;
			const overall: CiOverallStatus =
				checks.length === 0
					? "none"
					: failed > 0
						? "fail"
						: pending > 0
							? "pending"
							: passed > 0
								? "pass"
								: "unknown";

			return {
				overall,
				total: checks.length,
				passed,
				failed,
				pending,
				checks,
				fetchedAt,
			};
		},

		async rerunFailedCiJobs({ localRepoPath, runIds }): Promise<RerunCiResult> {
			const uniqueIds = [...new Set(runIds.map((id) => id.trim()).filter((id) => /^\d+$/.test(id)))];
			const rerunIds: string[] = [];
			const failed: Array<{ runId: string; error: string }> = [];
			for (const runId of uniqueIds) {
				try {
					await runCmd("gh", ["run", "rerun", runId, "--failed"], localRepoPath);
					rerunIds.push(runId);
				} catch (err) {
					failed.push({
						runId,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
			return { rerunIds, failed };
		},

		async getPrComments(
			localRepoPath: string,
			ownerRepo: string,
			prNumber: number,
		): Promise<PrCommentsSnapshot> {
			const fetchedAt = Date.now();
			const slashIdx = ownerRepo.indexOf("/");
			const owner = slashIdx > 0 ? ownerRepo.slice(0, slashIdx) : "";
			const repoName = slashIdx > 0 ? ownerRepo.slice(slashIdx + 1) : "";
			const threadsQuery =
				"query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved isOutdated comments(first:50){nodes{databaseId}}}}}}}";

			const [viewRes, inlineRes, threadsRes] = await Promise.all([
				runCmd("gh", ["pr", "view", String(prNumber), "--json", "comments,reviews"], localRepoPath),
				ownerRepo
					? runCmd(
							"gh",
							["api", "--paginate", `repos/${ownerRepo}/pulls/${prNumber}/comments`],
							localRepoPath,
							{ allowExitCodes: [0, 1] },
						).catch(() => ({ stdout: "[]", stderr: "", exitCode: 1 }))
					: Promise.resolve({ stdout: "[]", stderr: "", exitCode: 0 }),
				owner && repoName
					? runCmd(
							"gh",
							[
								"api",
								"graphql",
								"-f",
								`query=${threadsQuery}`,
								"-F",
								`owner=${owner}`,
								"-F",
								`name=${repoName}`,
								"-F",
								`number=${prNumber}`,
							],
							localRepoPath,
							{ allowExitCodes: [0, 1] },
						).catch(() => ({ stdout: "", stderr: "", exitCode: 1 }))
					: Promise.resolve({ stdout: "", stderr: "", exitCode: 0 }),
			]);

			const view = JSON.parse(viewRes.stdout || "{}") as RawPrViewComments;
			let inlineRaw: RawInlineReviewComment[] = [];
			if (inlineRes.exitCode === 0 && inlineRes.stdout.trim()) {
				try {
					inlineRaw = parsePaginatedJsonArray<RawInlineReviewComment>(inlineRes.stdout);
				} catch {
					inlineRaw = [];
				}
			}
			const threadMap =
				threadsRes.exitCode === 0 && threadsRes.stdout.trim()
					? extractReviewThreadMap(threadsRes.stdout)
					: undefined;
			return parsePrCommentsSnapshot(view, inlineRaw, fetchedAt, threadMap);
		},

		async replyToPrComment({ localRepoPath, ownerRepo, prNumber, commentId, body }): Promise<string> {
			const cleanBody = body.trim();
			if (!cleanBody) {
				throw new Error("Reply body cannot be empty.");
			}
			if (typeof commentId === "number" && Number.isFinite(commentId) && ownerRepo) {
				const res = await runCmd(
					"gh",
					[
						"api",
						"-X",
						"POST",
						`repos/${ownerRepo}/pulls/${prNumber}/comments/${commentId}/replies`,
						"-f",
						`body=${cleanBody}`,
					],
					localRepoPath,
				);
				return res.stdout.trim() || `Replied to inline comment #${commentId} on PR #${prNumber}`;
			}
			const res = await runCmd("gh", ["pr", "comment", String(prNumber), "--body", cleanBody], localRepoPath);
			return res.stdout.trim() || `Posted comment on PR #${prNumber}`;
		},

		async setReviewThreadResolved({
			localRepoPath,
			threadId,
			resolved,
		}): Promise<{ readonly threadId: string; readonly isResolved: boolean }> {
			const cleanId = threadId.trim();
			if (!cleanId) {
				throw new Error("Missing GitHub review thread ID.");
			}
			const mutationName = resolved ? "resolveReviewThread" : "unresolveReviewThread";
			const query = `mutation($threadId:ID!){${mutationName}(input:{threadId:$threadId}){thread{id isResolved}}}`;
			const res = await runCmd(
				"gh",
				["api", "graphql", "-f", `query=${query}`, "-F", `threadId=${cleanId}`],
				localRepoPath,
			);
			try {
				const parsed = JSON.parse(res.stdout || "{}") as {
					data?: Record<string, { thread?: { id?: string; isResolved?: boolean } }>;
				};
				const thread = parsed.data?.[mutationName]?.thread;
				return {
					threadId: thread?.id ?? cleanId,
					isResolved: typeof thread?.isResolved === "boolean" ? thread.isResolved : resolved,
				};
			} catch {
				return { threadId: cleanId, isResolved: resolved };
			}
		},

		async getPrChecksAndComments(localRepoPath: string, prNumber: number, ownerRepo?: string): Promise<string> {
			const effectiveOwnerRepo = ownerRepo || (await this.resolveOwnerRepo(localRepoPath).catch(() => ""));
			const [checksRes, viewRes, ciStatus, inlineRes] = await Promise.all([
				runCmd("gh", ["pr", "checks", String(prNumber)], localRepoPath, { allowExitCodes: [0, 1, 8] }),
				runCmd("gh", ["pr", "view", String(prNumber), "--json", "body,comments,reviews,mergeable,reviewDecision"], localRepoPath),
				this.getPrCiStatus!(localRepoPath, prNumber, { includeLogs: true }).catch(() => undefined),
				effectiveOwnerRepo
					? runCmd(
							"gh",
							["api", "--paginate", `repos/${effectiveOwnerRepo}/pulls/${prNumber}/comments`],
							localRepoPath,
							{ allowExitCodes: [0, 1] },
						).catch(() => ({ stdout: "[]", stderr: "", exitCode: 1 }))
					: Promise.resolve({ stdout: "[]", stderr: "", exitCode: 0 }),
			]);

			const view = JSON.parse(viewRes.stdout) as {
				body?: string;
				mergeable?: string;
				reviewDecision?: string;
				comments?: Array<{ author?: { login?: string }; body?: string; createdAt?: string }>;
				reviews?: Array<{ author?: { login?: string }; state?: string; body?: string; submittedAt?: string }>;
			};

			const lines: string[] = [];
			lines.push(`Mergeable: ${view.mergeable ?? "unknown"} | Review decision: ${view.reviewDecision || "none"}`);
			if (view.body?.trim()) {
				lines.push(`\nPR Description:\n${fenceUntrusted("pr-body", view.body.trim().slice(0, 4000))}`);
			}
			lines.push(`\nCI Checks:\n${checksRes.stdout.trim() || checksRes.stderr.trim() || "(no checks reported)"}`);

			const failedChecks = (ciStatus?.checks ?? []).filter((c) => c.bucket === "fail");
			if (failedChecks.length > 0) {
				lines.push("\nFailing CI Check Logs:");
				for (const fc of failedChecks.slice(0, 4)) {
					const wf = fc.workflow ? ` (${fc.workflow})` : "";
					lines.push(`\n### FAIL: ${fc.name}${wf}`);
					if (fc.link) lines.push(`URL: ${fc.link}`);
					if (fc.failureLog) {
						lines.push(fenceUntrusted("ci-log", fc.failureLog.slice(0, 4000)));
					} else if (fc.description) {
						lines.push(fenceUntrusted("ci-log", fc.description));
					} else {
						lines.push("(No failure log output returned by GitHub.)");
					}
				}
			}

			const recentComments = (view.comments ?? []).slice(-10);
			if (recentComments.length > 0) {
				const commentLines = recentComments.map(
					(c) => `- @${c.author?.login ?? "unknown"} (${c.createdAt ?? ""}): ${(c.body ?? "").trim().slice(0, 600)}`,
				);
				lines.push(`\nRecent Conversation Comments:\n${fenceUntrusted("pr-comments", commentLines.join("\n"))}`);
			}

			const recentReviews = (view.reviews ?? []).slice(-10);
			if (recentReviews.length > 0) {
				const reviewLines: string[] = [];
				for (const r of recentReviews) {
					const body = (r.body ?? "").trim().slice(0, 600);
					if (body || r.state) {
						reviewLines.push(`- @${r.author?.login ?? "unknown"} [${r.state ?? ""}]: ${body || "(no summary body)"}`);
					}
				}
				if (reviewLines.length > 0) {
					lines.push(`\nRecent Reviews:\n${fenceUntrusted("pr-reviews", reviewLines.join("\n"))}`);
				}
			}

			if (inlineRes.exitCode === 0 && inlineRes.stdout.trim()) {
				try {
					const inlineRaw = parsePaginatedJsonArray<RawInlineReviewComment>(inlineRes.stdout);
					const recentInline = inlineRaw.slice(-20);
					if (recentInline.length > 0) {
						const inlineLines = recentInline.map((ic) => {
							const loc = ic.path ? `${ic.path}${ic.line ?? ic.original_line ? `:${ic.line ?? ic.original_line}` : ""}` : "(file)";
							const body = (ic.body ?? "").trim().replace(/\s+/g, " ").slice(0, 500);
							return `- @${ic.user?.login ?? "unknown"} on ${loc}: ${body}`;
						});
						lines.push(`\nInline Review Comments:\n${fenceUntrusted("pr-inline-comments", inlineLines.join("\n"))}`);
					}
				} catch {
					// ignore malformed inline JSON
				}
			}

			return lines.join("\n");
		},

		async postReview({ localRepoPath, ownerRepo, prNumber, headSha, event, body, comments }): Promise<string> {
			if (comments && comments.length > 0 && ownerRepo) {
				const payload = {
					...(headSha ? { commit_id: headSha } : {}),
					event,
					body,
					comments: comments.map((c) => ({
						path: c.path,
						line: c.line,
						side: "RIGHT",
						body: c.body,
					})),
				};
				await runCmdWithStdin(
					"gh",
					["api", "--method", "POST", `repos/${ownerRepo}/pulls/${prNumber}/reviews`, "--input", "-"],
					localRepoPath,
					JSON.stringify(payload),
				);
				return `Posted ${event} review with ${comments.length} inline comment(s) to PR #${prNumber}`;
			}
			const flag = event === "APPROVE" ? "--approve" : event === "REQUEST_CHANGES" ? "--request-changes" : "--comment";
			const args = ["pr", "review", String(prNumber), flag];
			if (body.trim().length > 0 || event !== "APPROVE") {
				args.push("--body", body);
			}
			const { stdout, stderr } = await runCmd("gh", args, localRepoPath);
			return (stdout || stderr || `Posted ${event} review to PR #${prNumber}`).trim();
		},

		async pushPrChanges({ worktreePath, headRef, baseHeadSha, commitMessage, forceWithLease }): Promise<PushPrChangesResult> {
			const statusRes = await runCmd("git", ["status", "--porcelain"], worktreePath);
			let committed = false;
			if (statusRes.stdout.trim().length > 0) {
				await runTrustedGit(["add", "-A"], worktreePath);
				await runTrustedGit(["commit", "--no-verify", "-m", commitMessage], worktreePath);
				committed = true;
			}

			const headRes = await runCmd("git", ["rev-parse", "HEAD"], worktreePath);
			const pushedSha = headRes.stdout.trim();
			if (!committed && pushedSha === baseHeadSha) {
				throw new Error("No local file changes or new commits found in the worktree to push.");
			}

			const needsForceWithLease = Boolean(forceWithLease);
			if (!needsForceWithLease && baseHeadSha && pushedSha !== baseHeadSha) {
				const ancestorRes = await runCmd("git", ["merge-base", "--is-ancestor", baseHeadSha, "HEAD"], worktreePath, {
					allowExitCodes: [0, 1, 128],
				});
				if (ancestorRes.exitCode === 1) {
					throw new Error(
						`Refusing to force-push rewritten/amended history to origin/${headRef}: HEAD (${pushedSha.slice(0, 8)}) is not a fast-forward descendant of ${baseHeadSha.slice(0, 8)}. Create a new commit on top of ${baseHeadSha.slice(0, 8)} instead, or pass forceWithLease: true after rebasing.`,
					);
				}
			}

			const pushArgs = needsForceWithLease
				? baseHeadSha
					? [
							"push",
							`--force-with-lease=refs/heads/${headRef}:${baseHeadSha}`,
							"origin",
							`HEAD:refs/heads/${headRef}`,
						]
					: ["push", "--force-with-lease", "origin", `HEAD:refs/heads/${headRef}`]
				: ["push", "origin", `HEAD:refs/heads/${headRef}`];

			const pushRes = await runTrustedGit(pushArgs, worktreePath);
			const output = (
				pushRes.stdout ||
				pushRes.stderr ||
				`Pushed ${pushedSha.slice(0, 8)} to origin/${headRef}${needsForceWithLease ? " (force-with-lease)" : ""}`
			).trim();
			return {
				pushedSha,
				committed,
				forcePushed: needsForceWithLease,
				output,
			};
		},

		async closePr({ localRepoPath, prNumber, comment, deleteBranch }): Promise<string> {
			const args = ["pr", "close", String(prNumber)];
			if (comment && comment.trim().length > 0) {
				args.push("--comment", comment.trim());
			}
			if (deleteBranch) {
				args.push("--delete-branch");
			}
			const { stdout, stderr } = await runCmd("gh", args, localRepoPath);
			return (stdout || stderr || `Closed PR #${prNumber}`).trim();
		},

		async mergePr({ localRepoPath, prNumber, method, auto, deleteBranch }): Promise<string> {
			const methodFlag = method === "rebase" ? "--rebase" : method === "merge" ? "--merge" : "--squash";
			const args = ["pr", "merge", String(prNumber), methodFlag];
			if (auto) args.push("--auto");
			if (deleteBranch) args.push("--delete-branch");
			const { stdout, stderr } = await runCmd("gh", args, localRepoPath);
			return (stdout || stderr || `Merged PR #${prNumber} (${method}${auto ? ", auto" : ""})`).trim();
		},

		async rebasePrBranch({ worktreePath, baseRef, headRef, expectedHeadSha, push = true }): Promise<RebasePrResult> {
			await runCmd("git", ["fetch", "--no-tags", "origin", baseRef, headRef], worktreePath);
			const remoteHeadRes = await runCmd("git", ["rev-parse", `origin/${headRef}`], worktreePath);
			const remoteHeadSha = remoteHeadRes.stdout.trim();
			const baseRes = await runCmd("git", ["rev-parse", `origin/${baseRef}`], worktreePath);
			const baseSha = baseRes.stdout.trim();

			const dirty = await runCmd("git", ["status", "--porcelain"], worktreePath, { allowExitCodes: [0, 128] });
			if (dirty.stdout.trim().length > 0) {
				throw new Error("Worktree has uncommitted changes. Commit/push or reset ('X') before rebasing.");
			}

			let startSha = remoteHeadSha;
			if (!push) {
				// Preserve local unpushed commits created by the agent when doing a local rebase.
				const currentHeadRes = await runCmd("git", ["rev-parse", "HEAD"], worktreePath, { allowExitCodes: [0, 128] });
				const currentHeadSha = currentHeadRes.stdout.trim();
				if (currentHeadSha && currentHeadSha !== remoteHeadSha) {
					const hasRemoteAsAncestor = await runCmd(
						"git",
						["merge-base", "--is-ancestor", remoteHeadSha, currentHeadSha],
						worktreePath,
						{ allowExitCodes: [0, 1, 128] },
					);
					if (hasRemoteAsAncestor.exitCode === 0) {
						startSha = currentHeadSha;
					} else {
						await runCmd("git", ["checkout", "--detach", "--force", remoteHeadSha], worktreePath);
					}
				} else {
					await runCmd("git", ["checkout", "--detach", "--force", remoteHeadSha], worktreePath);
				}
			} else {
				await runCmd("git", ["checkout", "--detach", "--force", remoteHeadSha], worktreePath);
			}

			// Check if already rebased on top of baseSha
			const isAncestor = await runCmd("git", ["merge-base", "--is-ancestor", baseSha, startSha], worktreePath, {
				allowExitCodes: [0, 1],
			});
			if (isAncestor.exitCode === 0) {
				return {
					status: "up_to_date",
					headSha: startSha,
					pushed: false,
					output: `Branch ${headRef} is already up to date with origin/${baseRef} (${baseSha.slice(0, 8)}).`,
				};
			}

			const rebaseRes = await runCmd("git", ["rebase", `origin/${baseRef}`], worktreePath, {
				allowExitCodes: [0, 1, 128],
			});
			if (rebaseRes.exitCode !== 0) {
				const conflictRes = await runCmd("git", ["diff", "--name-only", "--diff-filter=U"], worktreePath, {
					allowExitCodes: [0, 1],
				});
				const conflictFiles = conflictRes.stdout
					.split(/\r?\n/)
					.map((l) => l.trim())
					.filter(Boolean);
				await runCmd("git", ["rebase", "--abort"], worktreePath, { allowExitCodes: [0, 1, 128] });
				return {
					status: "conflict",
					headSha: startSha,
					pushed: false,
					conflictFiles,
					output:
						rebaseRes.stderr.trim() ||
						rebaseRes.stdout.trim() ||
						`Rebase onto origin/${baseRef} hit merge conflicts.`,
				};
			}

			const newHeadSha = (await runCmd("git", ["rev-parse", "HEAD"], worktreePath)).stdout.trim();
			if (!push) {
				return {
					status: "rebased",
					headSha: newHeadSha,
					pushed: false,
					output: `Rebased ${headRef} locally onto origin/${baseRef} (${startSha.slice(0, 8)} -> ${newHeadSha.slice(0, 8)}).`,
				};
			}

			const leaseSha = remoteHeadSha || expectedHeadSha;
			const pushRes = await runTrustedGit(
				["push", `--force-with-lease=refs/heads/${headRef}:${leaseSha}`, "origin", `HEAD:refs/heads/${headRef}`],
				worktreePath,
			);
			const out =
				(pushRes.stdout || pushRes.stderr).trim() ||
				`Rebased ${headRef} onto origin/${baseRef} (${leaseSha.slice(0, 8)} -> ${newHeadSha.slice(0, 8)}).`;
			return {
				status: "rebased",
				headSha: newHeadSha,
				pushed: true,
				output: out,
			};
		},

		async resetWorktree({ worktreePath, targetSha }): Promise<void> {
			if (!(await pathExists(worktreePath))) {
				throw new Error(`Worktree not found at ${worktreePath}`);
			}
			await runCmd("git", ["rebase", "--abort"], worktreePath, { allowExitCodes: [0, 1, 128] });
			await runCmd("git", ["checkout", "--detach", "--force", targetSha], worktreePath);
			await runCmd("git", ["clean", "-fd"], worktreePath);
		},

		async removeWorktree({ localRepoPath, worktreePath }): Promise<void> {
			if (!worktreePath) return;
			// Only remove paths that look like dedicated worktrees (never delete the main local repo!)
			if (path.resolve(localRepoPath) === path.resolve(worktreePath)) return;
			await runCmd("git", ["worktree", "remove", "--force", worktreePath], localRepoPath, {
				allowExitCodes: [0, 1, 128],
			}).catch(() => {});
			await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
			await runCmd("git", ["worktree", "prune"], localRepoPath, { allowExitCodes: [0, 1, 128] }).catch(() => {});
		},
	};
}

async function runCmdWithStdin(
	file: string,
	args: readonly string[],
	cwd: string,
	stdinText: string,
	options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<string> {
	const timeoutMs = options?.timeoutMs ?? defaultTimeoutForCommand(file, args);
	if (options?.signal?.aborted) {
		throw new Error(`${file} ${args.join(" ")} aborted`);
	}
	const detached = process.platform !== "win32";
	return await new Promise<string>((resolve, reject) => {
		const child = spawn(file, [...args], {
			cwd,
			env: nonInteractiveChildEnv(),
			detached,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timedOut = false;
		let aborted = false;

		const cleanup = () => {
			clearTimeout(timer);
			if (options?.signal) {
				options.signal.removeEventListener("abort", onAbort);
			}
		};
		const finish = (err?: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (err) reject(err);
			else resolve(stdout);
		};
		const onAbort = () => {
			aborted = true;
			killProcessTree(child, detached);
			finish(new Error(`${file} ${args.join(" ")} aborted`));
		};
		if (options?.signal) {
			options.signal.addEventListener("abort", onAbort, { once: true });
		}
		const timer = setTimeout(() => {
			timedOut = true;
			killProcessTree(child, detached);
			const secs = Math.max(1, Math.round(timeoutMs / 1000));
			finish(new Error(`${file} ${args.join(" ")} timed out after ${secs}s`));
		}, timeoutMs);

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		child.on("error", (err) => finish(err));
		child.on("close", (code) => {
			if (timedOut || aborted) return;
			if (code === 0) {
				finish();
			} else {
				const details = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
				finish(new Error(`${file} ${args.join(" ")} failed (exit ${code ?? 1}): ${details}`));
			}
		});
		child.stdin.end(stdinText);
	});
}

const REPO_GUIDELINE_FILES = [".pr-shepherd.md", "AGENTS.md", "CLAUDE.md", ".github/AGENTS.md"] as const;

export type LoadRepoGuidelinesOptions = {
	/** Base branch name (for example `main`). Files are read from `origin/<base>` when that ref exists. */
	readonly baseRef?: string;
	readonly maxChars?: number;
};

function clipGuidelineSections(
	parts: ReadonlyArray<{ readonly rel: string; readonly text: string }>,
	maxChars: number,
): string | undefined {
	const sections: string[] = [];
	let total = 0;
	for (const part of parts) {
		const text = part.text.trim();
		if (!text) continue;
		const remaining = maxChars - total;
		if (remaining <= 200) break;
		const clipped = text.length > remaining ? `${text.slice(0, remaining - 30)}\n... [truncated]` : text;
		sections.push(`### ${part.rel}\n${clipped}`);
		total += clipped.length;
	}
	return sections.length > 0 ? sections.join("\n\n") : undefined;
}

function baseRevCandidates(baseRef: string): string[] {
	const trimmed = baseRef.trim().replace(/^refs\/(?:remotes\/origin|heads)\//, "").replace(/^origin\//, "");
	if (!trimmed || trimmed.startsWith("-") || trimmed.startsWith("/") || trimmed.includes("..")) return [];
	if (/[\0\s~^:?*[\]\\]/.test(trimmed)) return [];
	return [`origin/${trimmed}`, trimmed];
}

async function resolveGuidelineRev(repoPath: string, baseRef: string): Promise<string | undefined> {
	for (const rev of baseRevCandidates(baseRef)) {
		try {
			const res = await runCmd("git", ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], repoPath, {
				allowExitCodes: [0, 1, 128],
			});
			if (res.exitCode === 0 && res.stdout.trim()) return rev;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

async function readGitBlob(repoPath: string, rev: string, relPath: string): Promise<string | undefined> {
	try {
		const res = await runCmd("git", ["show", `${rev}:${relPath}`], repoPath, { allowExitCodes: [0, 128] });
		if (res.exitCode !== 0) return undefined;
		return res.stdout;
	} catch {
		return undefined;
	}
}

/**
 * Load repository guideline files, capped to keep context compact.
 * When `baseRef` is set, files are read from `origin/<baseRef>` (or the local base ref), never from the
 * worktree checkout. PR heads are attacker-controlled; the base branch is not.
 * Without `baseRef`, files are read from the working tree (legacy direct call).
 */
export async function loadRepoGuidelines(
	worktreePath: string,
	maxCharsOrOptions: number | LoadRepoGuidelinesOptions = 10_000,
): Promise<string | undefined> {
	if (!worktreePath) return undefined;
	const options: LoadRepoGuidelinesOptions =
		typeof maxCharsOrOptions === "number" ? { maxChars: maxCharsOrOptions } : maxCharsOrOptions;
	const maxChars = options.maxChars ?? 10_000;
	if (!(await pathExists(worktreePath))) return undefined;

	if (options.baseRef) {
		const rev = await resolveGuidelineRev(worktreePath, options.baseRef);
		if (!rev) return undefined;
		const parts: Array<{ rel: string; text: string }> = [];
		for (const rel of REPO_GUIDELINE_FILES) {
			const text = await readGitBlob(worktreePath, rev, rel);
			if (text) parts.push({ rel, text });
		}
		return clipGuidelineSections(parts, maxChars);
	}

	const parts: Array<{ rel: string; text: string }> = [];
	for (const rel of REPO_GUIDELINE_FILES) {
		try {
			const text = await fs.readFile(path.join(worktreePath, rel), "utf8");
			parts.push({ rel, text });
		} catch {
			// File doesn't exist in this repo — skip
		}
	}
	return clipGuidelineSections(parts, maxChars);
}

export async function inspectWorktreeChanges(options: {
	readonly worktreePath: string;
	readonly baseHeadSha: string;
	readonly lastPushedSha?: string;
	readonly maxBytes?: number;
}): Promise<WorktreeChangesResult> {
	const { worktreePath, baseHeadSha, lastPushedSha, maxBytes = 120_000 } = options;

	if (!(await pathExists(worktreePath))) {
		return {
			worktreePath,
			baseHeadSha,
			currentHeadSha: "",
			hasChanges: false,
			localCommits: [],
			statusShort: "",
			diffStat: "",
			diff: "",
			untrackedFiles: [],
			truncated: false,
			source: "none",
			note: `Worktree directory not found at ${worktreePath}.`,
		};
	}

	const [headRes, statusRes, untrackedRes, hasBaseCommit] = await Promise.all([
		runCmd("git", ["rev-parse", "HEAD"], worktreePath, { allowExitCodes: [0, 128] }),
		runCmd("git", ["status", "--short"], worktreePath, { allowExitCodes: [0, 128] }),
		runCmd("git", ["ls-files", "--others", "--exclude-standard"], worktreePath, { allowExitCodes: [0, 128] }),
		commitExists(worktreePath, baseHeadSha),
	]);

	const currentHeadSha = headRes.stdout.trim();
	const statusShort = statusRes.stdout.trimEnd();
	const untrackedFiles = untrackedRes.stdout
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);

	const localCommits: Array<{ sha: string; subject: string }> = [];
	if (hasBaseCommit && currentHeadSha && currentHeadSha !== baseHeadSha) {
		const logRes = await runCmd("git", ["log", "--format=%H%x09%s", `${baseHeadSha}..HEAD`], worktreePath, {
			allowExitCodes: [0, 128],
		});
		if (logRes.exitCode === 0) {
			for (const line of logRes.stdout.split(/\r?\n/)) {
				if (!line.trim()) continue;
				const tab = line.indexOf("\t");
				if (tab >= 0) {
					localCommits.push({ sha: line.slice(0, tab), subject: line.slice(tab + 1) });
				}
			}
		}
	}

	const compareBase = hasBaseCommit ? baseHeadSha : "HEAD";
	const [statRes, diffRes] = await Promise.all([
		runCmd("git", ["diff", "--stat", compareBase], worktreePath, { allowExitCodes: [0, 128] }),
		runCmd("git", ["diff", "--unified=3", compareBase], worktreePath, { allowExitCodes: [0, 128] }),
	]);

	let diffStat = statRes.exitCode === 0 ? statRes.stdout.trimEnd() : "";
	let combinedDiff = diffRes.exitCode === 0 ? diffRes.stdout : "";

	if (untrackedFiles.length > 0) {
		const untrackedDiffParts: string[] = [];
		const untrackedStatLines: string[] = [];
		for (const relPath of untrackedFiles.slice(0, 20)) {
			const fullPath = path.join(worktreePath, relPath);
			try {
				const buf = await fs.readFile(fullPath);
				if (buf.includes(0)) {
					untrackedStatLines.push(` ${relPath} | Bin (new untracked file)`);
					untrackedDiffParts.push(
						`diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary file ${relPath} added\n`,
					);
				} else {
					const text = buf.toString("utf8");
					const fileLines = text.length === 0 ? [] : text.replace(/\n$/, "").split("\n");
					untrackedStatLines.push(` ${relPath} | ${fileLines.length} ${"+".repeat(Math.min(20, fileLines.length))} (new file)`);
					const body = fileLines.map((l) => `+${l}`).join("\n");
					untrackedDiffParts.push(
						`diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${fileLines.length} @@\n${body}\n`,
					);
				}
			} catch {
				untrackedStatLines.push(` ${relPath} | (unreadable new file)`);
			}
		}
		if (untrackedFiles.length > 20) {
			untrackedStatLines.push(` ... and ${untrackedFiles.length - 20} more untracked file(s)`);
		}
		if (untrackedStatLines.length > 0) {
			diffStat = [diffStat, ...untrackedStatLines].filter(Boolean).join("\n");
		}
		if (untrackedDiffParts.length > 0) {
			combinedDiff = [combinedDiff.trimEnd(), ...untrackedDiffParts].filter(Boolean).join("\n");
		}
	}

	const hasLocalChanges =
		localCommits.length > 0 || combinedDiff.trim().length > 0 || statusShort.length > 0 || untrackedFiles.length > 0;

	if (hasLocalChanges) {
		const truncated = Buffer.byteLength(combinedDiff, "utf8") > maxBytes;
		const diff = truncated
			? `${combinedDiff.slice(0, maxBytes)}\n\n... [diff truncated at ${maxBytes} bytes]`
			: combinedDiff;
		return {
			worktreePath,
			baseHeadSha,
			currentHeadSha,
			hasChanges: true,
			localCommits,
			statusShort,
			diffStat,
			diff,
			untrackedFiles,
			truncated,
			source: "worktree",
		};
	}

	if (lastPushedSha && (await commitExists(worktreePath, lastPushedSha))) {
		const [showStat, showPatch] = await Promise.all([
			runCmd("git", ["show", "--stat", "--format=commit %h %s", "--no-patch", lastPushedSha], worktreePath, {
				allowExitCodes: [0, 128],
			}),
			runCmd("git", ["show", "--unified=3", "--format=", lastPushedSha], worktreePath, {
				allowExitCodes: [0, 128],
			}),
		]);
		const patch = showPatch.exitCode === 0 ? showPatch.stdout : "";
		const truncated = Buffer.byteLength(patch, "utf8") > maxBytes;
		const diff = truncated ? `${patch.slice(0, maxBytes)}\n\n... [diff truncated at ${maxBytes} bytes]` : patch;
		return {
			worktreePath,
			baseHeadSha,
			currentHeadSha,
			hasChanges: patch.trim().length > 0,
			localCommits: [],
			statusShort: "",
			diffStat: showStat.exitCode === 0 ? showStat.stdout.trimEnd() : "",
			diff,
			untrackedFiles: [],
			truncated,
			source: patch.trim().length > 0 ? "pushed_commit" : "none",
			note: `Working tree is clean. Showing latest commit pushed by agent (${lastPushedSha.slice(0, 8)}).`,
		};
	}

	return {
		worktreePath,
		baseHeadSha,
		currentHeadSha,
		hasChanges: false,
		localCommits: [],
		statusShort: "",
		diffStat: "",
		diff: "",
		untrackedFiles: [],
		truncated: false,
		source: "none",
		note: "No local edits or agent commits in this PR worktree.",
	};
}

export function summarizeStatusCheckRollup(rollup: unknown): {
	readonly ciOverall: CiOverallStatus;
	readonly ciFailedCount: number;
	readonly ciFailedNames: string[];
} {
	if (!Array.isArray(rollup) || rollup.length === 0) {
		return { ciOverall: "none", ciFailedCount: 0, ciFailedNames: [] };
	}

	let passed = 0;
	let pending = 0;
	const failedNames: string[] = [];

	for (const item of rollup) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const name =
			(typeof rec.name === "string" && rec.name) ||
			(typeof rec.context === "string" && rec.context) ||
			"check";
		const status = typeof rec.status === "string" ? rec.status.toUpperCase() : "";
		const conclusion = typeof rec.conclusion === "string" ? rec.conclusion.toUpperCase() : "";
		const state = typeof rec.state === "string" ? rec.state.toUpperCase() : "";

		if (
			conclusion === "FAILURE" ||
			conclusion === "TIMED_OUT" ||
			conclusion === "ACTION_REQUIRED" ||
			conclusion === "STARTUP_FAILURE" ||
			state === "FAILURE" ||
			state === "ERROR"
		) {
			failedNames.push(name);
		} else if (
			(status && status !== "COMPLETED") ||
			state === "PENDING" ||
			state === "EXPECTED"
		) {
			pending += 1;
		} else if (
			conclusion === "SUCCESS" ||
			conclusion === "NEUTRAL" ||
			conclusion === "SKIPPED" ||
			state === "SUCCESS"
		) {
			passed += 1;
		}
	}

	const ciOverall: CiOverallStatus =
		failedNames.length > 0
			? "fail"
			: pending > 0
				? "pending"
				: passed > 0
					? "pass"
					: "unknown";
	return {
		ciOverall,
		ciFailedCount: failedNames.length,
		ciFailedNames: failedNames,
	};
}

export function parseActionsRunAndJob(link: string | undefined): {
	readonly runId?: string;
	readonly jobId?: string;
} {
	if (!link) return {};
	const withJob = link.match(/\/actions\/runs\/(\d+)\/job\/(\d+)/);
	if (withJob) {
		return { runId: withJob[1], jobId: withJob[2] };
	}
	const runOnly = link.match(/\/actions\/runs\/(\d+)/);
	if (runOnly) {
		return { runId: runOnly[1] };
	}
	return {};
}

export function extractFailureLogSnippet(rawLog: string, maxLines = 70, maxChars = 6000): string {
	// Strip ANSI escapes and normalize gh run view `<job>\t<step>\t<timestamp> ` prefixes
	const cleanedLines = rawLog
		.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
		.split(/\r?\n/)
		.map((line) => {
			// gh run view --log-failed prefixes lines with `job\tstep\t2026-11-30T...Z `
			const tabParts = line.split("\t");
			const body = tabParts.length >= 3 ? tabParts.slice(2).join("\t") : line;
			return body.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, "").trimEnd();
		})
		.filter((l) => l.trim().length > 0);

	if (cleanedLines.length === 0) return "";

	// Prefer the window around error markers if the log is long, else keep the tail
	let selected: string[];
	if (cleanedLines.length <= maxLines) {
		selected = cleanedLines;
	} else {
		const errorRe = /(##\[error\]|\b(FAIL|FAILED|ERROR|Error:|AssertionError|panic:|fatal:|exit code [1-9]|Process completed with exit code [1-9]|Cannot find|SyntaxError|TypeError)\b)/;
		const hitIndices: number[] = [];
		for (let i = 0; i < cleanedLines.length; i++) {
			if (errorRe.test(cleanedLines[i]!)) hitIndices.push(i);
		}
		if (hitIndices.length > 0) {
			// Focus on the last cluster of error lines plus surrounding context
			const lastHit = hitIndices[hitIndices.length - 1]!;
			const firstRelevant = hitIndices.find((idx) => lastHit - idx <= maxLines - 10) ?? lastHit;
			const start = Math.max(0, firstRelevant - 6);
			const end = Math.min(cleanedLines.length, start + maxLines);
			selected = cleanedLines.slice(start, end);
		} else {
			selected = cleanedLines.slice(-maxLines);
		}
	}

	const joined = selected.join("\n");
	return joined.length > maxChars ? `${joined.slice(0, maxChars - 20)}\n... [truncated]` : joined;
}

function normalizeCheckBucket(bucket: string | undefined, state: string | undefined): CiCheckBucket {
	const b = (bucket ?? "").toLowerCase();
	if (b === "pass" || b === "fail" || b === "pending" || b === "skipping" || b === "cancel") {
		return b;
	}
	const s = (state ?? "").toUpperCase();
	if (s === "FAILURE" || s === "ERROR" || s === "TIMED_OUT" || s === "ACTION_REQUIRED") return "fail";
	if (s === "SUCCESS" || s === "NEUTRAL") return "pass";
	if (s === "PENDING" || s === "IN_PROGRESS" || s === "QUEUED" || s === "EXPECTED") return "pending";
	if (s === "SKIPPED") return "skipping";
	if (s === "CANCELLED") return "cancel";
	return "unknown";
}

async function resolvePreferredCommit(localRepoPath: string, headSha: string, fallbackRef: string): Promise<string> {
	if (await commitExists(localRepoPath, headSha)) return headSha;
	return fallbackRef;
}

async function commitExists(cwd: string, ref: string): Promise<boolean> {
	const res = await runCmd("git", ["cat-file", "-e", `${ref}^{commit}`], cwd, { allowExitCodes: [0, 1, 128] });
	return res.exitCode === 0;
}

export interface WorktreeGcResult {
	readonly removedPaths: readonly string[];
	readonly prunedRepos: readonly string[];
	readonly errors: readonly string[];
}

export async function pruneOrphanWorktreesOnDisk(options: {
	readonly worktreesDir: string;
	readonly activeWorktreePaths: ReadonlySet<string>;
	readonly watchedRepoPaths: readonly string[];
}): Promise<WorktreeGcResult> {
	const removedPaths: string[] = [];
	const prunedRepos: string[] = [];
	const errors: string[] = [];

	const activeResolved = new Set<string>();
	for (const p of options.activeWorktreePaths) {
		if (!p) continue;
		activeResolved.add(path.resolve(p));
		try {
			activeResolved.add(await fs.realpath(p));
		} catch {
			// path may not exist on disk
		}
	}

	const repoPathsToPrune = new Set<string>();
	for (const r of options.watchedRepoPaths) {
		if (r) repoPathsToPrune.add(path.resolve(r));
	}

	const rootDir = path.resolve(options.worktreesDir);
	if (await pathExists(rootDir)) {
		let entries: import("node:fs").Dirent[];
		try {
			entries = await fs.readdir(rootDir, { withFileTypes: true });
		} catch (err) {
			errors.push(`readdir(${rootDir}): ${err instanceof Error ? err.message : String(err)}`);
			entries = [];
		}

		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const fullPath = path.resolve(rootDir, entry.name);
			let realFullPath = fullPath;
			try {
				realFullPath = await fs.realpath(fullPath);
			} catch {
				// ignore
			}
			if (activeResolved.has(fullPath) || activeResolved.has(realFullPath)) continue;

			// Safety guard: only remove directories that look like a PR shepherd worktree
			// (either match `*-pr-<number>` or contain a `.git` file pointing into `.git/worktrees/`).
			let linkedRepoRoot: string | undefined;
			const dotGitPath = path.join(fullPath, ".git");
			try {
				const st = await fs.stat(dotGitPath);
				if (st.isFile()) {
					const content = await fs.readFile(dotGitPath, "utf8");
					const m = content.match(/^gitdir:\s*(.+)$/m);
					if (m?.[1]) {
						const gitDirResolved = path.resolve(fullPath, m[1].trim());
						const worktreesMarker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
						const idx = gitDirResolved.indexOf(worktreesMarker);
						if (idx > 0) {
							linkedRepoRoot = gitDirResolved.slice(0, idx);
						}
					}
				}
			} catch {
				// No .git file — check naming convention below
			}

			const matchesPrNaming = /-(pr-\d+|run-[a-zA-Z0-9._-]+)$/.test(entry.name);
			if (!linkedRepoRoot && !matchesPrNaming) {
				continue;
			}

			try {
				if (linkedRepoRoot && (await pathExists(linkedRepoRoot))) {
					repoPathsToPrune.add(linkedRepoRoot);
					await runCmd("git", ["worktree", "remove", "--force", fullPath], linkedRepoRoot, {
						allowExitCodes: [0, 1, 128],
					}).catch(() => {});
				}
				await fs.rm(fullPath, { recursive: true, force: true });
				removedPaths.push(fullPath);
			} catch (err) {
				errors.push(`remove(${fullPath}): ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	}

	for (const repoPath of repoPathsToPrune) {
		if (!(await pathExists(repoPath))) continue;
		try {
			await runCmd("git", ["worktree", "prune"], repoPath, { allowExitCodes: [0, 1, 128] });
			prunedRepos.push(repoPath);
		} catch (err) {
			errors.push(`prune(${repoPath}): ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	return { removedPaths, prunedRepos, errors };
}

async function pathExists(target: string): Promise<boolean> {
	try {
		await fs.access(target);
		return true;
	} catch {
		return false;
	}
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

function parsePaginatedJsonArray<T>(stdout: string): T[] {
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
		const line = typeof ic.line === "number" ? ic.line : typeof ic.original_line === "number" ? ic.original_line : undefined;
		const numericId =
			typeof ic.id === "number"
				? ic.id
				: typeof ic.id === "string" && /^\d+$/.test(ic.id)
					? Number(ic.id)
					: undefined;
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
