import type { CiCheckBucket, CiOverallStatus, PrCiCheck, PrCiStatus, PrCommentsSnapshot } from "../state.ts";
import { fenceUntrusted } from "../untrusted.ts";
import { extractFailureLogSnippet, normalizeCheckBucket, parseActionsRunAndJob } from "./ci.ts";
import {
	extractReviewThreadMap,
	parsePaginatedJsonArray,
	parsePrCommentsSnapshot,
	type RawInlineReviewComment,
	type RawPrViewComments,
} from "./comments.ts";
import { runCmd } from "./exec.ts";
import type { GitHubAdapter, PrDiffResult, RerunCiResult } from "./types.ts";
import { commitExists, isNoisyDiffFile } from "./worktree.ts";

export function createCiCommentMethods(): Pick<
	GitHubAdapter,
	| "getPrDiff"
	| "getPrCiStatus"
	| "rerunFailedCiJobs"
	| "getPrComments"
	| "replyToPrComment"
	| "setReviewThreadResolved"
	| "getPrChecksAndComments"
> &
	ThisType<GitHubAdapter> {
	return {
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
				checks.length === 0 ? "none" : failed > 0 ? "fail" : pending > 0 ? "pending" : passed > 0 ? "pass" : "unknown";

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

		async getPrComments(localRepoPath: string, ownerRepo: string, prNumber: number): Promise<PrCommentsSnapshot> {
			const fetchedAt = Date.now();
			const slashIdx = ownerRepo.indexOf("/");
			const owner = slashIdx > 0 ? ownerRepo.slice(0, slashIdx) : "";
			const repoName = slashIdx > 0 ? ownerRepo.slice(slashIdx + 1) : "";
			const threadsQuery =
				"query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved isOutdated comments(first:50){nodes{databaseId}}}}}}}";

			const [viewRes, inlineRes, threadsRes] = await Promise.all([
				runCmd("gh", ["pr", "view", String(prNumber), "--json", "comments,reviews"], localRepoPath),
				ownerRepo
					? runCmd("gh", ["api", "--paginate", `repos/${ownerRepo}/pulls/${prNumber}/comments`], localRepoPath, {
							allowExitCodes: [0, 1],
						}).catch(() => ({ stdout: "[]", stderr: "", exitCode: 1 }))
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
				threadsRes.exitCode === 0 && threadsRes.stdout.trim() ? extractReviewThreadMap(threadsRes.stdout) : undefined;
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
				runCmd(
					"gh",
					["pr", "view", String(prNumber), "--json", "body,comments,reviews,mergeable,reviewDecision"],
					localRepoPath,
				),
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
							const loc = ic.path
								? `${ic.path}${(ic.line ?? ic.original_line) ? `:${ic.line ?? ic.original_line}` : ""}`
								: "(file)";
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
	};
}
