import { summarizeStatusCheckRollup } from "./ci.ts";
import {
	extractApproversFromReviews,
	extractRequestedReviewers,
	type RawGitHubReviewEntry,
	type RawGitHubReviewRequestEntry,
} from "./comments.ts";
import { DEFAULT_MAX_OPEN_PRS, runCmd, runCmdWithStdin, runTrustedGit } from "./exec.ts";
import type { GitHubAdapter, GitHubPrState, GitHubPrSummary, PushPrChangesResult, RebasePrResult } from "./types.ts";

export function createPrMethods(
	viewerLoginCache: Map<string, string | null>,
): Pick<
	GitHubAdapter,
	| "resolveOwnerRepo"
	| "getViewerLogin"
	| "listOpenPrs"
	| "getPrState"
	| "postReview"
	| "pushPrChanges"
	| "closePr"
	| "mergePr"
	| "rebasePrBranch"
> &
	ThisType<GitHubAdapter> {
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
					? (Array.isArray(pr.comments) ? pr.comments.length : 0) + (Array.isArray(pr.reviews) ? pr.reviews.length : 0)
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

		async pushPrChanges({
			worktreePath,
			headRef,
			baseHeadSha,
			commitMessage,
			forceWithLease,
		}): Promise<PushPrChangesResult> {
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
					? ["push", `--force-with-lease=refs/heads/${headRef}:${baseHeadSha}`, "origin", `HEAD:refs/heads/${headRef}`]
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
						rebaseRes.stderr.trim() || rebaseRes.stdout.trim() || `Rebase onto origin/${baseRef} hit merge conflicts.`,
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
	};
}
