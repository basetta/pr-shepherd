import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	configure,
	defineExtension,
	defineTask,
	defineTool,
	hook,
	section,
	ToolTask,
	type ConversationId,
	type Extension,
	type JsonObject,
	type ModelRef,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { PrFilterConfig } from "./config.ts";
import { DEFAULT_MAX_OPEN_PRS, loadRepoGuidelines, type GitHubAdapter, type GitHubPrSummary } from "./git.ts";
import {
	approvalSignalKey,
	makePrKey,
	PollNowSignal,
	pollSignalKey,
	PostReviewApproval,
	PrStateDoc,
	PushChangesApproval,
	ShepherdRegistryDoc,
	type InlineReviewComment,
	type PrFinding,
	type ReviewEvent,
} from "./state.ts";

export interface PrShepherdExtensionOptions {
	readonly adapter: GitHubAdapter;
	readonly worktreesDir: string;
	readonly pollIntervalMs: number;
	readonly approvalTtlMs: number;
	readonly includeDrafts: boolean;
	readonly postComments?: () => boolean;
	readonly maxConcurrentReviews?: number;
	readonly maxOpenPrs?: number;
	readonly filters?: PrFilterConfig;
	readonly defaultModel: () => ModelRef;
	readonly defaultThinkingLevel?: () => ModelThinkingLevel | undefined;
	readonly appendSystem?: string;
	readonly onEvent?: (message: string) => void;
	readonly getWorkingCount?: (context: Context) => Promise<number>;
	readonly dismissStaleApproval?: (conversationId: ConversationId, reason: string, context: Context) => Promise<boolean>;
}

export type PollerInput = Record<string, never>;
export type PollerCheckpoint = { phase: "poll" };

export function buildReviewPrompt(pr: {
	readonly ownerRepo: string;
	readonly number: number;
	readonly title: string;
	readonly author: string;
	readonly baseRef: string;
	readonly headRef: string;
	readonly headSha: string;
	readonly previousSha?: string;
	readonly postComments?: boolean;
}): string {
	const shortSha = pr.headSha.slice(0, 8);
	const allowComments = pr.postComments !== false;
	if (pr.previousSha && pr.previousSha !== pr.headSha) {
		return [
			`New commits arrived on PR #${pr.number} (${pr.ownerRepo}): "${pr.title}".`,
			`HEAD moved from ${pr.previousSha.slice(0, 8)} to ${shortSha} (${pr.headRef} -> ${pr.baseRef}).`,
			"1. Call `get_pr_diff` to inspect the incremental changes since your last review.",
			"2. Use `read`, `grep_files`, or `list_files` to verify surrounding context if anything looks risky.",
			"3. Call `record_findings` to update open/resolved findings and mark this SHA reviewed.",
			allowComments
				? "4. If you have a meaningful review update to publish on GitHub, call `post_github_review` (it will pause for human approval before posting). Otherwise summarize your update concisely."
				: "4. GitHub PR commenting is disabled (`postComments: false`) — do NOT call `post_github_review`. Summarize your update concisely locally.",
		].join("\n");
	}
	return [
		`Please review PR #${pr.number} (${pr.ownerRepo}): "${pr.title}" by @${pr.author} (${pr.headRef} -> ${pr.baseRef}, HEAD ${shortSha}).`,
		"1. Call `get_pr_diff` and `get_pr_checks` to understand the changes, PR description, and CI status.",
		"2. Inspect relevant surrounding files in the checkout using `read`, `grep_files`, and `list_files`.",
		"3. Call `record_findings` with your structured findings and summary for this SHA.",
		allowComments
			? "4. Draft and submit the review via `post_github_review` (this will pause for human approval before posting to GitHub)."
			: "4. GitHub PR commenting is disabled (`postComments: false`) — do NOT call `post_github_review`. Keep all review feedback local in `record_findings` and your summary.",
	].join("\n");
}

export function createPrShepherdExtension(options: PrShepherdExtensionOptions): {
	readonly extension: Extension<ToolRegistration<any, any, any>>;
	readonly pollerTask: ReturnType<typeof createPollerTask>;
} {
	const pollerTask = createPollerTask(options);
	const readTool = createReadTool();
	const editTool = createEditTool();
	const writeTool = createWriteTool();
	const bashTool = createBashTool();

	const grepFilesTool = defineTool({
		name: "grep_files",
		description: "Search the PR worktree using git grep (read-only). Great for finding callers, usages, and tests.",
		parameters: obj({
			pattern: str({ description: "Search pattern (fixed string or extended regex)" }),
			path: opt(str({ description: "Optional subdirectory or file path within the repo" })),
			fixedStrings: opt(
				oneOf(["true", "false"], {
					description: 'Set to "true" to treat pattern as a literal string instead of regex',
				}),
			),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			if (!api.env) {
				return { output: [{ type: "text", text: "No execution environment available." }], isError: true };
			}
			const argv = ["git", "grep", "-n", "-I", "--max-count=20"];
			if (args.fixedStrings === "true") argv.push("-F");
			else argv.push("-E");
			argv.push("--", args.pattern);
			if (args.path) argv.push(args.path);

			let stdout = "";
			let stderr = "";
			const result = await api.env.exec(
				argv,
				{
					onOutput: (chunk, _ctx, info) => {
						if (info.stream === "stderr") stderr += chunk;
						else stdout += chunk;
					},
				},
				context,
			);
			if (!result.ok) {
				return { output: [{ type: "text", text: result.error.message || "git grep execution error" }], isError: true };
			}
			const { exitCode } = result.value;
			if (exitCode === 1 && !stderr.trim()) {
				return { output: [{ type: "text", text: "(no matches)" }] };
			}
			if (exitCode !== 0 && exitCode !== 1) {
				return { output: [{ type: "text", text: stderr.trim() || `git grep failed (${exitCode})` }], isError: true };
			}
			const lines = stdout.trim().split("\n");
			const clipped = lines.length > 150 ? `${lines.slice(0, 150).join("\n")}\n... (${lines.length - 150} more lines)` : stdout.trim();
			return { output: [{ type: "text", text: clipped || "(no matches)" }] };
		},
	});

	const listFilesTool = defineTool({
		name: "list_files",
		description: "List tracked files in the PR worktree (read-only), optionally filtered by a path prefix.",
		parameters: obj({
			prefix: opt(str({ description: "Optional directory/path prefix to narrow results" })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			if (!api.env) {
				return { output: [{ type: "text", text: "No execution environment available." }], isError: true };
			}
			const argv = ["git", "ls-files"];
			if (args.prefix) argv.push("--", args.prefix);
			let stdout = "";
			let stderr = "";
			const result = await api.env.exec(
				argv,
				{
					onOutput: (chunk, _ctx, info) => {
						if (info.stream === "stderr") stderr += chunk;
						else stdout += chunk;
					},
				},
				context,
			);
			if (!result.ok) {
				return { output: [{ type: "text", text: result.error.message || "git ls-files execution error" }], isError: true };
			}
			if (result.value.exitCode !== 0) {
				return { output: [{ type: "text", text: stderr.trim() || `git ls-files failed (${result.value.exitCode})` }], isError: true };
			}
			const files = stdout.trim().split("\n").filter(Boolean);
			const clipped =
				files.length > 250 ? `${files.slice(0, 250).join("\n")}\n... (${files.length - 250} more files)` : files.join("\n");
			return { output: [{ type: "text", text: clipped || "(no files)" }] };
		},
	});

	const getPrDiffTool = defineTool({
		name: "get_pr_diff",
		description:
			"Get the git diff for the current PR. Defaults to incremental diff since lastReviewedSha when available; pass full=true to force the full base..head diff.",
		parameters: obj({
			full: opt(oneOf(["true", "false"], { description: 'Pass "true" to fetch the full PR diff instead of incremental' })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const state = await api.snapshot(PrStateDoc, api.conversationId, context);
			if (!state || !state.worktreePath) {
				return { output: [{ type: "text", text: "This conversation is not bound to a PR worktree." }], isError: true };
			}
			const sinceSha = args.full === "true" ? undefined : state.lastReviewedSha;
			const diff = await options.adapter.getPrDiff({
				worktreePath: state.worktreePath,
				baseRef: state.baseRef,
				headSha: state.headSha,
				sinceSha,
			});
			const text = [
				`Diff mode: ${diff.mode} (${diff.range})`,
				"",
				"Changed files:",
				diff.changedFiles || "(none)",
				"",
				diff.diff || "(empty diff)",
			].join("\n");
			return { output: [{ type: "text", text }] };
		},
	});

	const getPrChecksTool = defineTool({
		name: "get_pr_checks",
		description: "Fetch PR description, CI check status, and recent GitHub review/conversation comments.",
		parameters: obj({}),
		replay: "safe",
		execute: async (_args, api, context) => {
			const state = await api.snapshot(PrStateDoc, api.conversationId, context);
			if (!state || !state.localRepoPath || !state.number) {
				return { output: [{ type: "text", text: "This conversation is not bound to a PR." }], isError: true };
			}
			const text = await options.adapter.getPrChecksAndComments(state.localRepoPath, state.number);
			return { output: [{ type: "text", text }] };
		},
	});

	const recordFindingsTool = defineTool({
		name: "record_findings",
		description:
			"Durably record your review summary and structured findings for the current PR commit SHA. Update the status of every addressed finding/question (even if answered inside a reply to a different finding ID).",
		parameters: obj({
			summary: str({ description: "Concise 2-4 sentence executive summary of the PR and review verdict" }),
			findings: arr(
				obj({
					id: str({ description: "Stable short ID such as f-1, f-2" }),
					severity: oneOf(["critical", "major", "minor", "question"]),
					file: opt(str()),
					line: opt(int()),
					title: str(),
					details: str(),
					status: oneOf(["open", "resolved", "dismissed"]),
					userResponse: opt(
						str({
							description:
								"Optional human response to record on this finding (pass empty string to clear a misattributed response moved to another finding)",
						}),
					),
					agentResponse: opt(
						str({
							description:
								"Your direct answer or explanation to the human's latest question/comment on this finding (shown right below 'Your answer' in the Findings pane; pass empty string to clear)",
						}),
					),
				}),
			),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const updated = await api.commit(async (tx) => {
				const doc = await tx.doc(PrStateDoc, api.conversationId);
				const prevResponses = new Map<string, string>();
				const prevAgentResponses = new Map<string, string>();
				const prevSettled: PrFinding[] = [];
				for (const existing of doc.findings) {
					if (existing.userResponse) prevResponses.set(existing.id, existing.userResponse);
					if (existing.agentResponse) prevAgentResponses.set(existing.id, existing.agentResponse);
					if (existing.status === "resolved" || existing.status === "dismissed") {
						prevSettled.push({ ...existing });
					}
				}
				const nextIds = new Set(args.findings.map((item) => item.id));
				const mapped: PrFinding[] = args.findings.map((item): PrFinding => {
					const explicitResponse = item.userResponse;
					const effectiveResponse =
						explicitResponse !== undefined
							? explicitResponse.trim() || undefined
							: prevResponses.get(item.id);
					const explicitAgentResponse = item.agentResponse;
					const effectiveAgentResponse =
						explicitAgentResponse !== undefined
							? explicitAgentResponse.trim() || undefined
							: prevAgentResponses.get(item.id);
					return {
						id: item.id,
						severity: item.severity,
						...(item.file !== undefined ? { file: item.file } : {}),
						...(item.line !== undefined ? { line: item.line } : {}),
						title: item.title,
						details: item.details,
						status: item.status,
						...(effectiveResponse !== undefined ? { userResponse: effectiveResponse } : {}),
						...(effectiveAgentResponse !== undefined ? { agentResponse: effectiveAgentResponse } : {}),
					};
				});
				// Preserve previously resolved/dismissed findings if the model omitted them while updating other findings.
				for (const settled of prevSettled) {
					if (!nextIds.has(settled.id)) {
						mapped.push(settled);
					}
				}
				doc.summary = args.summary;
				doc.findings = mapped;
				doc.lastReviewedSha = doc.headSha;
				doc.status = "reviewed";
				return { sha: doc.headSha, openCount: doc.findings.filter((f) => f.status === "open").length };
			}, context);

			return {
				output: [
					{
						type: "text",
						text: `Recorded review for SHA ${updated.sha.slice(0, 8)} (${updated.openCount} open finding(s)).`,
					},
				],
			};
		},
	});

	const postGithubReviewTool = defineTool({
		name: "post_github_review",
		description:
			"Publish a PR review to GitHub (optionally with file:line inline comments). This tool is gated by human approval: it will park until the user approves or rejects the drafted review.",
		parameters: obj({
			event: oneOf(["COMMENT", "APPROVE", "REQUEST_CHANGES"]),
			body: str({ description: "Markdown review body to publish on GitHub" }),
			comments: opt(
				arr(
					obj({
						path: str({ description: "Repository-relative file path changed in the PR" }),
						line: int({ description: "Line number on the new (RIGHT) side of the diff" }),
						body: str({ description: "Markdown inline comment body" }),
					}),
				),
			),
		}),
		// Intentionally NOT replay: "safe" because posting to GitHub has an external side effect.
		execute: async (args, api, context) => {
			const state = await api.snapshot(PrStateDoc, api.conversationId, context);
			if (!state || !state.localRepoPath || !state.number) {
				return { output: [{ type: "text", text: "This conversation is not bound to a PR." }], isError: true };
			}

			// Honor human edits delivered through the approval signal (e.g. edited in $EDITOR).
			const sigKey = approvalSignalKey(args as JsonObject);
			const sigState = await api.readSignal(PostReviewApproval, sigKey, context);
			const sigVal = sigState?.kind === "value" ? sigState.value : undefined;
			const rawOverrideEvent = sigVal?.overrideEvent;
			const finalEvent: ReviewEvent =
				rawOverrideEvent === "APPROVE" || rawOverrideEvent === "REQUEST_CHANGES" || rawOverrideEvent === "COMMENT"
					? rawOverrideEvent
					: (args.event as ReviewEvent);
			const finalBody = sigVal?.overrideBody !== undefined ? sigVal.overrideBody : args.body;
			const inlineComments: readonly InlineReviewComment[] | undefined =
				args.comments && args.comments.length > 0
					? args.comments.map((c) => ({ path: c.path, line: c.line, body: c.body }))
					: undefined;

			let resultText: string;
			try {
				resultText = await options.adapter.postReview({
					localRepoPath: state.localRepoPath,
					ownerRepo: state.ownerRepo,
					prNumber: state.number,
					headSha: state.headSha,
					event: finalEvent,
					body: finalBody,
					...(inlineComments ? { comments: inlineComments } : {}),
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				options.onEvent?.(`Failed to post ${finalEvent} review on ${state.key}: ${msg}`);
				throw err;
			}

			await api.commit(async (tx) => {
				const doc = await tx.doc(PrStateDoc, api.conversationId);
				doc.postedReviews.push({
					sha: doc.headSha,
					event: finalEvent,
					body: finalBody,
					postedAt: api.now(),
				});
			}, context);

			options.onEvent?.(`Posted ${finalEvent} review on ${state.key}`);
			return { output: [{ type: "text", text: resultText }] };
		},
	});

	const pushPrChangesTool = defineTool({
		name: "push_pr_changes",
		description:
			"Commit any uncommitted edits in the PR worktree (if needed) and push HEAD to the PR's remote branch. Set forceWithLease: true after rebasing onto main/master or rewriting branch history. Gated by human approval: it parks until the user approves or rejects pushing the changes.",
		parameters: obj({
			commitMessage: str({ description: "Commit message for uncommitted changes in the PR worktree" }),
			summary: str({
				description:
					"Clear markdown summary of what files were changed, why, and what build/test/lint checks were run to verify the fix",
			}),
			forceWithLease: opt(
				bool({
					description:
						"Set to true when pushing a rebased/amended branch so git push uses --force-with-lease safely.",
				}),
			),
		}),
		// Intentionally NOT replay: "safe" because git push has an external side effect.
		execute: async (args, api, context) => {
			const state = await api.snapshot(PrStateDoc, api.conversationId, context);
			if (!state || !state.worktreePath || !state.headRef) {
				return { output: [{ type: "text", text: "This conversation is not bound to a PR worktree." }], isError: true };
			}

			const sigKey = approvalSignalKey(args as JsonObject);
			const sigState = await api.readSignal(PushChangesApproval, sigKey, context);
			const sigVal = sigState?.kind === "value" ? sigState.value : undefined;
			const finalCommitMessage = sigVal?.overrideCommitMessage?.trim() || args.commitMessage;

			let result: Awaited<ReturnType<GitHubAdapter["pushPrChanges"]>>;
			try {
				result = await options.adapter.pushPrChanges({
					worktreePath: state.worktreePath,
					headRef: state.headRef,
					baseHeadSha: state.headSha,
					commitMessage: finalCommitMessage,
					...(args.forceWithLease !== undefined ? { forceWithLease: args.forceWithLease } : {}),
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				options.onEvent?.(`Failed to push changes to ${state.key}: ${msg}`);
				throw err;
			}

			const usedForceLease = Boolean(result.forcePushed ?? args.forceWithLease);
			await api.commit(async (tx) => {
				const doc = await tx.doc(PrStateDoc, api.conversationId);
				doc.headSha = result.pushedSha;
				doc.lastReviewedSha = result.pushedSha;
				doc.status = "reviewed";
				const pushedEntry = {
					sha: result.pushedSha,
					commitMessage: finalCommitMessage,
					summary: args.summary,
					pushedAt: api.now(),
				};
				if (!doc.pushedCommits) {
					doc.pushedCommits = [pushedEntry];
				} else {
					doc.pushedCommits.push(pushedEntry);
				}

				const reg = await tx.doc(ShepherdRegistryDoc);
				const tracked = reg.prs[state.key];
				if (tracked) {
					tracked.headSha = result.pushedSha;
					tracked.lastSubmittedSha = result.pushedSha;
				}
			}, context);

			options.onEvent?.(
				`Pushed ${result.pushedSha.slice(0, 8)} to ${state.key} (${state.headRef})${usedForceLease ? " [force-with-lease]" : ""}`,
			);
			return {
				output: [
					{
						type: "text",
						text: `Pushed commit ${result.pushedSha.slice(0, 8)} to origin/${state.headRef}${usedForceLease ? " (force-with-lease)" : ""}.\n${result.output}`,
					},
				],
			};
		},
	});

	const rebasePrTool = defineTool({
		name: "rebase_pr",
		description:
			"Fetch origin and rebase the PR worktree locally onto its base branch (usually main or master) or a specified target branch WITHOUT pushing. If the rebase succeeds cleanly, run tests/checks as appropriate and call `push_pr_changes` with `forceWithLease: true` so the human can review and approve pushing.",
		parameters: obj({
			targetBranch: opt(
				str({
					description:
						"Target branch on origin to rebase onto (e.g. 'main' or 'master'). Defaults to the PR's base branch.",
				}),
			),
		}),
		execute: async (args, api, context) => {
			const state = await api.snapshot(PrStateDoc, api.conversationId, context);
			if (!state || !state.worktreePath || !state.headRef) {
				return { output: [{ type: "text", text: "This conversation is not bound to a PR worktree." }], isError: true };
			}
			if (state.forkedFromPrKey) {
				return {
					output: [{ type: "text", text: "Cannot rebase a PR worktree from a forked side-investigation conversation." }],
					isError: true,
				};
			}
			if (!options.adapter.rebasePrBranch) {
				return {
					output: [{ type: "text", text: "Configured GitHub adapter does not support rebasing PR branches." }],
					isError: true,
				};
			}

			const targetBranch = args.targetBranch?.trim() || state.baseRef || "main";
			const result = await options.adapter.rebasePrBranch({
				worktreePath: state.worktreePath,
				baseRef: targetBranch,
				headRef: state.headRef,
				expectedHeadSha: state.headSha,
				push: false,
			});

			if (result.status === "rebased") {
				options.onEvent?.(
					`Rebased ${state.key} locally onto origin/${targetBranch} (${state.headSha.slice(0, 8)} -> ${result.headSha.slice(0, 8)})`,
				);
				return {
					output: [
						{
							type: "text",
							text: [
								`Rebased ${state.headRef} locally onto origin/${targetBranch} (${state.headSha.slice(0, 8)} -> ${result.headSha.slice(0, 8)}).`,
								result.output,
								"Next: run relevant tests/checks in the worktree, then call `push_pr_changes` with `forceWithLease: true` so the human can approve pushing the rebased branch.",
							].join("\n"),
						},
					],
				};
			}

			if (result.status === "up_to_date") {
				return {
					output: [{ type: "text", text: result.output }],
				};
			}

			const files = result.conflictFiles?.length ? result.conflictFiles.join(", ") : "(see git rebase output)";
			return {
				output: [
					{
						type: "text",
						text: [
							`Automatic rebase of ${state.headRef} onto origin/${targetBranch} hit merge conflicts in: ${files}.`,
							"The conflicted rebase was aborted so the worktree is clean.",
							`To resolve manually: run \`git rebase origin/${targetBranch}\` via \`bash\`, resolve conflict markers in the listed files, run \`git add\` and \`git rebase --continue\`, verify tests/checks pass, and then call \`push_pr_changes\` with \`forceWithLease: true\`.`,
							"",
							result.output,
						].join("\n"),
					},
				],
			};
		},
	});

	const extension = defineExtension({
		name: "pr-shepherd",
		sections: [
			section("review_rubric", () => {
				const allowComments = options.postComments ? options.postComments() : true;
				return [
					"You are PR Shepherd, a stateful senior code reviewer and fixer running locally on the developer's machine.",
					"Focus on correctness, bugs, race conditions, security flaws, API/contract regressions, edge cases, and missing tests.",
					"Skip purely stylistic nits unless they cause real confusion or bugs.",
					"During initial or incremental PR reviews, inspect the PR's full git worktree via `read`, `grep_files`, and `list_files` — verify assumptions in surrounding code before flagging issues, and do NOT modify repository files unless the human asks you to fix or implement something.",
					"Because this conversation persists across commits on the PR, never re-raise findings already resolved or dismissed unless a regression reintroduces them.",
					"Always call `record_findings` once you finish analyzing a commit or completing a fix so the structured findings board stays accurate.",
					"Cross-finding resolution: whenever the human answers ANY finding/question or steers the PR, evaluate their message against ALL currently open findings/questions — not just the selected finding ID. If the human's reply actually addresses a different open finding (or resolves/dismisses multiple findings at once), mark EVERY addressed finding as `resolved` (or `dismissed`) in `record_findings` with its resolution details, attribute `userResponse` to the right finding (and pass `userResponse: \"\"` to clear it from an unaddressed finding if it was typed under the wrong ID), and leave any unaddressed finding `open`. Whenever the human asks a clarifying question or replies on a finding, put your clear, self-contained answer directly in `agentResponse` on that finding in `record_findings` (not just 'explanation provided') so the human sees it right under their question in the Findings pane. Never drop already-resolved/dismissed findings from `record_findings`.",
					"Always inspect CI status via `get_pr_checks`. If any CI check is failing, explain clearly why it failed from the failing CI logs and record a finding with the root cause.",
					"When the human answers a finding or steers you asking to fix, update, rebase, or verify something in the code (e.g. 'we need to fix it' or 'rebase onto main/master'), start working on it right away in the PR worktree using `rebase_pr`, `edit`, `write`, and `bash`, run relevant builds/tests/linters to verify, update findings via `record_findings`, and call `push_pr_changes` (with `forceWithLease: true` after rebasing) so the human can approve before anything is pushed to the PR branch. Never run `git push` directly via `bash`.",
					allowComments
						? "When you are ready to publish review feedback to GitHub, call `post_github_review` (you may also include inline `comments` with `{ path, line, body }` for file-specific issues). Both `post_github_review` and `push_pr_changes` are guarded by durable human approval gates."
						: "GitHub PR commenting is DISABLED in the current configuration (`postComments: false`). Keep all review findings, answers, and summaries local via `record_findings` and conversation replies — do NOT call `post_github_review`.",
				].join("\n");
			}),
			section("style_guidelines", () => options.appendSystem || undefined),
			section("pr_context", async (input, context) => {
				const state = await input.read.snapshot(PrStateDoc, input.conversationId, context);
				if (!state || !state.key) return undefined;

				const lines = [
					`PR: ${state.key} — ${state.title}`,
					`Author: @${state.author}`,
					`URL: ${state.url}`,
					`Branches: ${state.headRef} -> ${state.baseRef}`,
					`Current HEAD SHA: ${state.headSha}`,
					`Last Reviewed SHA: ${state.lastReviewedSha ?? "(not yet reviewed)"}`,
					`Worktree: ${state.worktreePath}`,
				];
				if (state.mergeable || state.mergeStateStatus || state.reviewDecision) {
					lines.push(
						`GitHub Merge Status: mergeable=${state.mergeable ?? "unknown"}, mergeState=${state.mergeStateStatus ?? "unknown"}, reviewDecision=${state.reviewDecision || "none"}`,
					);
				}
				if (state.forkedFromPrKey) {
					lines.push(
						`Note: This is a forked side-investigation of ${state.forkedFromPrKey}. Do not post GitHub reviews or push commits from a fork.`,
					);
				}
				if (state.findings.length > 0) {
					lines.push("", "Tracked Findings:");
					for (const f of state.findings) {
						const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
						const reply = f.userResponse ? ` — Human answer: ${f.userResponse}` : "";
						lines.push(`- [${f.status}][${f.severity}] ${f.id}: ${f.title}${loc}${reply}`);
					}
				}
				if (state.pushedCommits && state.pushedCommits.length > 0) {
					lines.push("", "Pushed Fix Commits:");
					for (const c of state.pushedCommits) {
						lines.push(`- ${c.sha.slice(0, 8)}: ${c.commitMessage}`);
					}
				}
				const repoGuidelines = await loadRepoGuidelines(state.worktreePath);
				if (repoGuidelines) {
					lines.push("", "Repository Guidelines:", repoGuidelines);
				}
				return lines.join("\n");
			}),
		],
		tools: [
			readTool,
			editTool,
			writeTool,
			bashTool,
			grepFilesTool,
			listFilesTool,
			getPrDiffTool,
			getPrChecksTool,
			recordFindingsTool,
			postGithubReviewTool,
			pushPrChangesTool,
			rebasePrTool,
		],
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					if (call.name === "bash") {
						const cmd = typeof (call.arguments as { command?: unknown }).command === "string"
							? (call.arguments as { command: string }).command
							: "";
						const blockReason = checkBlockedBashCommand(cmd);
						if (blockReason) {
							return { block: blockReason };
						}
						return undefined;
					}

					if (call.name === "post_github_review") {
						if (options.postComments && !options.postComments()) {
							return {
								block:
									"Posting GitHub PR review comments is disabled (postComments: false). Keep your findings local in record_findings and do not call post_github_review.",
							};
						}
						const key = approvalSignalKey(call.arguments as JsonObject);
						const signalState = await api.readSignal(PostReviewApproval, key, context);
						const until = await api.memo(`approval.until.${key}`, api.now() + options.approvalTtlMs, context);

						if (signalState === undefined) {
							const pr = await api.snapshot(PrStateDoc, api.conversationId, context);
							options.onEvent?.(
								`Approval required to post review on ${pr?.key || api.conversationId} (run 'approvals' or 'approve ${pr?.number ?? ""}')`,
							);
							return {
								sleep: {
									signals: [PostReviewApproval.key(key)],
									until,
								},
							};
						}

						if (signalState.kind === "expired") {
							return { block: "Approval request expired without a decision. Ask the user if they still want to post." };
						}

						if (!signalState.value.allow) {
							const reason = signalState.value.note?.trim();
							return {
								block: reason
									? `Human reviewer rejected posting this review: ${reason}`
									: "Human reviewer rejected posting this review to GitHub. Do not repost unless asked.",
							};
						}

						return undefined;
					}

					if (call.name === "push_pr_changes") {
						const pr = await api.snapshot(PrStateDoc, api.conversationId, context);
						if (!pr || !pr.key || !pr.headRef) {
							return { block: "Cannot push changes: this conversation is not bound to a tracked PR." };
						}
						if (pr.forkedFromPrKey) {
							return { block: "Cannot push changes from a forked side-investigation conversation." };
						}

						const key = approvalSignalKey(call.arguments as JsonObject);
						const signalState = await api.readSignal(PushChangesApproval, key, context);
						const until = await api.memo(`push.approval.until.${key}`, api.now() + options.approvalTtlMs, context);

						if (signalState === undefined) {
							options.onEvent?.(
								`Approval required to push changes to ${pr.key} (${pr.headRef}) — run 'approvals' or press 'a' to approve`,
							);
							return {
								sleep: {
									signals: [PushChangesApproval.key(key)],
									until,
								},
							};
						}

						if (signalState.kind === "expired") {
							return { block: "Push approval request expired without a decision. Ask the user if they still want to push." };
						}

						if (!signalState.value.allow) {
							const reason = signalState.value.note?.trim();
							return {
								block: reason
									? `Human reviewer rejected pushing these changes: ${reason}`
									: "Human reviewer rejected pushing these changes to the PR branch. Keep them local unless asked.",
							};
						}

						return undefined;
					}

					return undefined;
				},
			}),
		],
		tasks: [pollerTask],
	});

	return { extension, pollerTask };
}

const GIT_PUSH_BLOCK_MSG =
	"Direct `git push` via `bash` is blocked. Commit or leave your edits in the worktree and call `push_pr_changes` so the human can review and approve before pushing.";

const GH_WRITE_BLOCK_MSG =
	"Mutating GitHub CLI (`gh`) commands via `bash` are blocked. Use `post_github_review` for PR reviews (which respects human approval and `post_comments`) or let the human perform merge/close/edit actions.";

const BLOCKED_GH_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
	pr: new Set(["review", "comment", "merge", "close", "edit", "ready", "reopen"]),
	issue: new Set(["comment", "close", "edit", "reopen", "create"]),
	release: new Set(["create", "delete", "edit"]),
};

function tokenizeShellSegment(segment: string): string[] {
	const tokens: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		if (quote === "'") {
			if (ch === "'") quote = null;
			else cur += ch;
		} else if (quote === '"') {
			if (ch === "\\" && i + 1 < segment.length) {
				cur += segment[++i]!;
			} else if (ch === '"') {
				quote = null;
			} else {
				cur += ch;
			}
		} else {
			if (ch === "'" || ch === '"') {
				quote = ch;
			} else if (ch === "\\" && i + 1 < segment.length) {
				cur += segment[++i]!;
			} else if (/\s/.test(ch)) {
				if (cur.length > 0) {
					tokens.push(cur);
					cur = "";
				}
			} else {
				cur += ch;
			}
		}
	}
	if (cur.length > 0) tokens.push(cur);
	return tokens;
}

function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote === "'") {
			cur += ch;
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && i + 1 < command.length) {
				cur += ch + command[++i]!;
				continue;
			}
			// Handle $(...) inside double quotes by splitting inner command too
			if (ch === "$" && command[i + 1] === "(") {
				if (cur.trim()) segments.push(cur.trim());
				cur = "";
				i++;
				continue;
			}
			cur += ch;
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			cur += ch + command[++i]!;
			continue;
		}
		if (ch === "$" && command[i + 1] === "(") {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			i++;
			continue;
		}
		if (ch === ";" || ch === "\n" || ch === "|" || ch === "&" || ch === "`" || ch === "(" || ch === ")") {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) segments.push(cur.trim());
	return segments;
}

function stripCommandWrappers(tokens: readonly string[]): string[] {
	let i = 0;
	while (i < tokens.length) {
		const tok = tokens[i]!;
		if (/^[A-Za-z_]\w*=/.test(tok)) {
			i++;
			continue;
		}
		const base = tok.split("/").pop() ?? tok;
		if (base === "env") {
			i++;
			while (i < tokens.length && (tokens[i]!.startsWith("-") || /^[A-Za-z_]\w*=/.test(tokens[i]!))) {
				i++;
			}
			continue;
		}
		if (base === "command" || base === "exec" || base === "nohup") {
			i++;
			while (i < tokens.length && tokens[i]!.startsWith("-")) i++;
			continue;
		}
		if (base === "timeout") {
			i++;
			while (i < tokens.length && tokens[i]!.startsWith("-")) i++;
			if (i < tokens.length && /^\d/.test(tokens[i]!)) i++;
			continue;
		}
		break;
	}
	return tokens.slice(i);
}

function inspectTokens(tokens: readonly string[], depth: number): string | undefined {
	if (depth > 4 || tokens.length === 0) return undefined;
	const clean = stripCommandWrappers(tokens);
	if (clean.length === 0) return undefined;

	const cmd = clean[0]!.split("/").pop() ?? clean[0]!;

	// Check nested shell invocations: sh -c "...", bash -lc '...', zsh -c "...", eval "..."
	if (cmd === "sh" || cmd === "bash" || cmd === "zsh" || cmd === "dash") {
		for (let i = 1; i < clean.length; i++) {
			const arg = clean[i]!;
			if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg) && i + 1 < clean.length) {
				const inner = checkBlockedBashCommand(clean[i + 1]!, depth + 1);
				if (inner) return inner;
			}
		}
		return undefined;
	}
	if (cmd === "eval" && clean.length > 1) {
		return checkBlockedBashCommand(clean.slice(1).join(" "), depth + 1);
	}

	if (cmd === "git") {
		// Skip git global options (including options that consume a following argument)
		const takesArg = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
		let i = 1;
		while (i < clean.length) {
			const arg = clean[i]!;
			if (takesArg.has(arg)) {
				i += 2;
				continue;
			}
			if (arg.startsWith("-")) {
				i++;
				continue;
			}
			if (arg === "push") {
				return GIT_PUSH_BLOCK_MSG;
			}
			break;
		}
		return undefined;
	}

	if (cmd === "gh") {
		const sub1 = clean[1];
		const sub2 = clean[2];
		if (sub1 && sub2 && BLOCKED_GH_SUBCOMMANDS[sub1]?.has(sub2)) {
			return GH_WRITE_BLOCK_MSG;
		}
		if (sub1 === "api") {
			for (let i = 2; i < clean.length; i++) {
				const arg = clean[i]!;
				if (arg === "-f" || arg === "-F" || arg === "--field" || arg === "--raw-field" || arg === "--input") {
					return GH_WRITE_BLOCK_MSG;
				}
				if (
					arg.startsWith("--field=") ||
					arg.startsWith("--raw-field=") ||
					arg.startsWith("--input=") ||
					/^-f.+/.test(arg) ||
					/^-F.+/.test(arg)
				) {
					return GH_WRITE_BLOCK_MSG;
				}
				if (arg === "-X" || arg === "--method") {
					const method = clean[i + 1]?.toUpperCase();
					if (method && method !== "GET" && method !== "HEAD") {
						return GH_WRITE_BLOCK_MSG;
					}
					i++;
				} else if (arg.startsWith("--method=") || /^-X.+/.test(arg)) {
					const method = (arg.startsWith("--method=") ? arg.slice("--method=".length) : arg.slice(2)).toUpperCase();
					if (method && method !== "GET" && method !== "HEAD") {
						return GH_WRITE_BLOCK_MSG;
					}
				}
			}
		}
	}

	return undefined;
}

export function checkBlockedBashCommand(command: string, depth = 0): string | undefined {
	if (!command || depth > 4) return undefined;
	for (const segment of splitShellSegments(command)) {
		const tokens = tokenizeShellSegment(segment);
		const blocked = inspectTokens(tokens, depth);
		if (blocked) return blocked;
	}
	return undefined;
}

export function isDirectGitPushCommand(command: string): boolean {
	return checkBlockedBashCommand(command) === GIT_PUSH_BLOCK_MSG;
}

export function shouldAutoReviewPr(
	pr: { readonly author: string; readonly labels?: readonly string[] },
	filters?: PrFilterConfig,
): { readonly autoReview: boolean; readonly reason?: string } {
	if (!filters) return { autoReview: true };
	if (filters.autoReview === false) {
		return { autoReview: false, reason: "auto_review disabled" };
	}

	const normAuthor = pr.author.trim().toLowerCase();
	if (filters.ignoreAuthors && filters.ignoreAuthors.length > 0) {
		const ignored = new Set(filters.ignoreAuthors.map((a) => a.trim().toLowerCase()).filter(Boolean));
		if (ignored.has(normAuthor)) {
			return { autoReview: false, reason: `author @${pr.author} ignored` };
		}
	}

	if (filters.includeAuthors && filters.includeAuthors.length > 0) {
		const allowed = new Set(filters.includeAuthors.map((a) => a.trim().toLowerCase()).filter(Boolean));
		if (allowed.size > 0 && !allowed.has(normAuthor)) {
			return { autoReview: false, reason: `author @${pr.author} not in include_authors` };
		}
	}

	const prLabels = (pr.labels ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean);
	const prLabelSet = new Set(prLabels);

	if (filters.ignoreLabels && filters.ignoreLabels.length > 0) {
		for (const raw of filters.ignoreLabels) {
			const norm = raw.trim().toLowerCase();
			if (norm && prLabelSet.has(norm)) {
				return { autoReview: false, reason: `label "${raw.trim()}" ignored` };
			}
		}
	}

	if (filters.includeLabels && filters.includeLabels.length > 0) {
		const required = filters.includeLabels.map((l) => l.trim().toLowerCase()).filter(Boolean);
		if (required.length > 0 && !required.some((l) => prLabelSet.has(l))) {
			return { autoReview: false, reason: "missing required include_labels" };
		}
	}

	return { autoReview: true };
}

function createPollerTask(options: PrShepherdExtensionOptions) {
	return defineTask<PollerInput, PollerCheckpoint, null>({
		name: "pr-shepherd.poller",
		version: 1,
		initial: () => ({ phase: "poll" }),
		phases: {
			poll: async (_task, runtime, context) => {
				const registryState = await runtime.snapshot(ShepherdRegistryDoc, context);
				const repos = Object.values(registryState?.repos ?? {});
				let lastError: string | undefined;
				let deferredByConcurrency = false;
				const maxConcurrent = options.maxConcurrentReviews ?? 3;
				const maxOpenPrs = Math.max(1, Math.floor(options.maxOpenPrs ?? DEFAULT_MAX_OPEN_PRS));
				let activeWorking = options.getWorkingCount ? await options.getWorkingCount(context).catch(() => 0) : 0;

				for (const repo of repos) {
					if (runtime.signal.aborted) return;
					let openPrs: GitHubPrSummary[];
					try {
						openPrs = await options.adapter.listOpenPrs(repo.localPath, {
							limit: maxOpenPrs,
							signal: runtime.signal,
						});
					} catch (error) {
						lastError = `${repo.ownerRepo}: ${error instanceof Error ? error.message : String(error)}`;
						options.onEvent?.(`Poll error for ${lastError}`);
						continue;
					}

					const possiblyTruncated = openPrs.length >= maxOpenPrs;
					const activeOpenKeys = new Set<string>();
					for (const pr of openPrs) {
						if (pr.isDraft && !options.includeDrafts) continue;
						activeOpenKeys.add(makePrKey(repo.ownerRepo, pr.number));
					}

					// Reconcile PRs that were closed, merged, or converted to draft (when drafts are excluded).
					// If listOpenPrs hit its pagination limit, verify each missing PR individually via getPrState
					// (or skip eviction if getPrState is unavailable) so active PRs past the limit are never dropped.
					const preReg = await runtime.snapshot(ShepherdRegistryDoc, context);
					const stalePrs = Object.values(preReg?.prs ?? {}).filter(
						(tracked) => tracked.ownerRepo === repo.ownerRepo && !activeOpenKeys.has(tracked.key),
					);
					if (possiblyTruncated && stalePrs.length > 0 && !options.adapter.getPrState) {
						options.onEvent?.(
							`Skipping stale PR cleanup for ${repo.ownerRepo}: open PR list hit limit (${maxOpenPrs}) and state verification is unavailable.`,
						);
					} else {
						for (const stale of stalePrs) {
							if (runtime.signal.aborted) return;
							if (possiblyTruncated && options.adapter.getPrState) {
								let actualState: "OPEN" | "CLOSED" | "MERGED" | "UNKNOWN" = "UNKNOWN";
								try {
									actualState = await options.adapter.getPrState(stale.localRepoPath, stale.number, {
										signal: runtime.signal,
									});
								} catch (err) {
									options.onEvent?.(
										`Skipping removal of ${stale.key}: list hit limit (${maxOpenPrs}) and state check failed (${err instanceof Error ? err.message : String(err)})`,
									);
									continue;
								}
								if (actualState === "OPEN" || actualState === "UNKNOWN") {
									continue;
								}
							}
							const staleConv = await runtime.conversation(stale.conversationId, context);
							if (staleConv) {
								await staleConv.abort(context).catch(() => {});
							}
							await runtime.commit(async (tx) => {
								const reg = await tx.doc(ShepherdRegistryDoc);
								const tracked = reg.prs[stale.key];
								if (tracked && tracked.conversationId === stale.conversationId) {
									delete reg.prs[stale.key];
								}
								const prDoc = await tx.doc(PrStateDoc, stale.conversationId);
								prDoc.status = "closed";
								return undefined;
							}, context);
							if (options.adapter.removeWorktree && stale.worktreePath) {
								await options.adapter
									.removeWorktree({ localRepoPath: stale.localRepoPath, worktreePath: stale.worktreePath })
									.catch(() => {});
							}
							options.onEvent?.(`Removed closed/merged PR ${stale.key} (${stale.title})`);
						}
					}

					for (const pr of openPrs) {
						if (runtime.signal.aborted) return;
						if (pr.isDraft && !options.includeDrafts) continue;

						const prKey = makePrKey(repo.ownerRepo, pr.number);
						const currentReg = await runtime.snapshot(ShepherdRegistryDoc, context);
						const existing = currentReg?.prs[prKey];
						const nextLabels = pr.labels && pr.labels.length > 0 ? [...pr.labels] : undefined;
						const nextFailedNames = pr.ciFailedNames ? [...pr.ciFailedNames] : undefined;

						const syncMetadataIfChanged = async (target: typeof existing): Promise<void> => {
							if (!target) return;
							const ciChanged =
								target.ciOverall !== pr.ciOverall ||
								target.ciFailedCount !== pr.ciFailedCount ||
								JSON.stringify(target.ciFailedNames ?? []) !== JSON.stringify(nextFailedNames ?? []);
							const mergeChanged =
								target.mergeable !== pr.mergeable ||
								target.mergeStateStatus !== pr.mergeStateStatus ||
								target.reviewDecision !== pr.reviewDecision;
							const labelsChanged =
								JSON.stringify(target.labels ?? []) !== JSON.stringify(nextLabels ?? []);
							const prevCommentCount = target.commentCount;
							const commentCountChanged =
								pr.commentCount !== undefined && pr.commentCount !== prevCommentCount;
							const newCommentDelta =
								pr.commentCount !== undefined &&
								prevCommentCount !== undefined &&
								pr.commentCount > prevCommentCount
									? pr.commentCount - prevCommentCount
									: 0;
							const metadataChanged =
								target.title !== pr.title ||
								target.baseRef !== pr.baseRefName ||
								target.headRef !== pr.headRefName ||
								target.headSha !== pr.headRefOid ||
								target.isDraft !== pr.isDraft ||
								target.updatedAt !== pr.updatedAt ||
								target.url !== pr.url ||
								ciChanged ||
								mergeChanged ||
								labelsChanged ||
								commentCountChanged;
							if (!metadataChanged) return;
							const ciFlippedToFail = target.ciOverall !== "fail" && pr.ciOverall === "fail";
							const ciFlippedToPass = target.ciOverall === "pending" && pr.ciOverall === "pass";
							await runtime.commit(async (tx) => {
								const reg = await tx.doc(ShepherdRegistryDoc);
								const tracked = reg.prs[prKey];
								if (tracked) {
									tracked.title = pr.title;
									tracked.baseRef = pr.baseRefName;
									tracked.headRef = pr.headRefName;
									tracked.headSha = pr.headRefOid;
									tracked.isDraft = pr.isDraft;
									tracked.updatedAt = pr.updatedAt;
									tracked.url = pr.url;
									if (pr.ciOverall !== undefined) tracked.ciOverall = pr.ciOverall;
									if (pr.ciFailedCount !== undefined) tracked.ciFailedCount = pr.ciFailedCount;
									if (nextFailedNames !== undefined) tracked.ciFailedNames = nextFailedNames;
									if (pr.mergeable !== undefined) tracked.mergeable = pr.mergeable;
									if (pr.mergeStateStatus !== undefined) tracked.mergeStateStatus = pr.mergeStateStatus;
									if (pr.reviewDecision !== undefined) tracked.reviewDecision = pr.reviewDecision;
									if (nextLabels !== undefined) tracked.labels = nextLabels;
									else delete tracked.labels;
									if (pr.commentCount !== undefined) {
										if (tracked.commentCount === undefined) {
											tracked.lastSeenCommentCount = pr.commentCount;
										}
										tracked.commentCount = pr.commentCount;
										if (newCommentDelta > 0) {
											tracked.hasUnreadComments = true;
										}
									}
									const prDoc = await tx.doc(PrStateDoc, tracked.conversationId);
									prDoc.title = pr.title;
									prDoc.baseRef = pr.baseRefName;
									prDoc.headRef = pr.headRefName;
									prDoc.headSha = pr.headRefOid;
									prDoc.url = pr.url;
									if (pr.mergeable !== undefined) prDoc.mergeable = pr.mergeable;
									if (pr.mergeStateStatus !== undefined) prDoc.mergeStateStatus = pr.mergeStateStatus;
									if (pr.reviewDecision !== undefined) prDoc.reviewDecision = pr.reviewDecision;
									if (pr.commentCount !== undefined) prDoc.commentCount = pr.commentCount;
									if (newCommentDelta > 0) prDoc.hasUnreadComments = true;
								}
								return undefined;
							}, context);
							if (ciFlippedToFail) {
								options.onEvent?.(
									`CI failed on ${prKey}: ${(nextFailedNames ?? []).join(", ") || "check failed"}`,
								);
							} else if (ciFlippedToPass) {
								options.onEvent?.(`CI passed on ${prKey}`);
							}
							if (newCommentDelta > 0) {
								options.onEvent?.(
									`New GitHub comment(s) on ${prKey} (+${newCommentDelta}, total ${pr.commentCount})`,
								);
							}
						};

						if (existing && existing.lastSubmittedSha === pr.headRefOid) {
							await syncMetadataIfChanged(existing);
							continue;
						}

						const filterDecision = shouldAutoReviewPr(pr, options.filters);
						if (!filterDecision.autoReview) {
							if (!existing) {
								await runtime.commit(async (tx) => {
									const reg = await tx.doc(ShepherdRegistryDoc);
									if (reg.prs[prKey]) return undefined;
									const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
									const thinkingLevel = options.defaultThinkingLevel?.();
									await configure(tx, created.id, {
										model: reg.defaultModel ?? options.defaultModel(),
										...(thinkingLevel ? { thinkingLevel } : {}),
										cwd: repo.localPath,
									});
									const prDoc = await tx.doc(PrStateDoc, created.id);
									prDoc.key = prKey;
									prDoc.ownerRepo = repo.ownerRepo;
									prDoc.localRepoPath = repo.localPath;
									prDoc.number = pr.number;
									prDoc.title = pr.title;
									prDoc.author = pr.author;
									prDoc.url = pr.url;
									prDoc.baseRef = pr.baseRefName;
									prDoc.headRef = pr.headRefName;
									prDoc.headSha = pr.headRefOid;
									prDoc.worktreePath = "";
									prDoc.status = "queued";
									if (pr.mergeable !== undefined) prDoc.mergeable = pr.mergeable;
									if (pr.mergeStateStatus !== undefined) prDoc.mergeStateStatus = pr.mergeStateStatus;
									if (pr.reviewDecision !== undefined) prDoc.reviewDecision = pr.reviewDecision;
									if (pr.commentCount !== undefined) prDoc.commentCount = pr.commentCount;
									prDoc.hasUnreadComments = false;

									reg.prs[prKey] = {
										key: prKey,
										ownerRepo: repo.ownerRepo,
										localRepoPath: repo.localPath,
										number: pr.number,
										conversationId: created.id,
										title: pr.title,
										author: pr.author,
										url: pr.url,
										baseRef: pr.baseRefName,
										headRef: pr.headRefName,
										headSha: pr.headRefOid,
										isDraft: pr.isDraft,
										worktreePath: "",
										updatedAt: pr.updatedAt,
										...(pr.ciOverall !== undefined ? { ciOverall: pr.ciOverall } : {}),
										...(pr.ciFailedCount !== undefined ? { ciFailedCount: pr.ciFailedCount } : {}),
										...(nextFailedNames !== undefined ? { ciFailedNames: nextFailedNames } : {}),
										...(pr.mergeable !== undefined ? { mergeable: pr.mergeable } : {}),
										...(pr.mergeStateStatus !== undefined ? { mergeStateStatus: pr.mergeStateStatus } : {}),
										...(pr.reviewDecision !== undefined ? { reviewDecision: pr.reviewDecision } : {}),
										...(nextLabels !== undefined ? { labels: nextLabels } : {}),
										...(pr.commentCount !== undefined
											? { commentCount: pr.commentCount, lastSeenCommentCount: pr.commentCount, hasUnreadComments: false }
											: {}),
									};
									return undefined;
								}, context);
								options.onEvent?.(
									`Tracked ${prKey} as queued (${filterDecision.reason ?? "filtered"}); press r or run review to start`,
								);
							} else {
								const shaMoved = existing.headSha !== pr.headRefOid;
								await syncMetadataIfChanged(existing);
								if (shaMoved) {
									await runtime.commit(async (tx) => {
										const prDoc = await tx.doc(PrStateDoc, existing.conversationId);
										prDoc.status = "queued";
										return undefined;
									}, context);
									options.onEvent?.(
										`Updated queued PR ${prKey} @ ${pr.headRefOid.slice(0, 8)} (${filterDecision.reason ?? "filtered"})`,
									);
								}
							}
							continue;
						}

						// Enforce concurrency cap so adding a busy repo doesn't flood the LLM/GitHub APIs all at once.
						if (maxConcurrent > 0 && activeWorking >= maxConcurrent) {
							deferredByConcurrency = true;
							continue;
						}

						let worktreePath: string;
						try {
							worktreePath = await options.adapter.ensureWorktree({
								localRepoPath: repo.localPath,
								ownerRepo: repo.ownerRepo,
								prNumber: pr.number,
								headSha: pr.headRefOid,
								baseRef: pr.baseRefName,
								worktreesDir: options.worktreesDir,
								signal: runtime.signal,
							});
						} catch (error) {
							lastError = `${prKey}: ${error instanceof Error ? error.message : String(error)}`;
							options.onEvent?.(`Worktree setup failed for ${lastError}`);
							continue;
						}

						let conversationId: ConversationId | undefined;
						let previousSha: string | undefined;

						await runtime.commit(async (tx) => {
							const reg = await tx.doc(ShepherdRegistryDoc);
							const tracked = reg.prs[prKey];

							if (!tracked) {
								const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
								const thinkingLevel = options.defaultThinkingLevel?.();
								await configure(tx, created.id, {
									model: reg.defaultModel ?? options.defaultModel(),
									...(thinkingLevel ? { thinkingLevel } : {}),
									cwd: worktreePath,
								});
								const prDoc = await tx.doc(PrStateDoc, created.id);
								prDoc.key = prKey;
								prDoc.ownerRepo = repo.ownerRepo;
								prDoc.localRepoPath = repo.localPath;
								prDoc.number = pr.number;
								prDoc.title = pr.title;
								prDoc.author = pr.author;
								prDoc.url = pr.url;
								prDoc.baseRef = pr.baseRefName;
								prDoc.headRef = pr.headRefName;
								prDoc.headSha = pr.headRefOid;
								prDoc.worktreePath = worktreePath;
								prDoc.status = "reviewing";
								if (pr.mergeable !== undefined) prDoc.mergeable = pr.mergeable;
								if (pr.mergeStateStatus !== undefined) prDoc.mergeStateStatus = pr.mergeStateStatus;
								if (pr.reviewDecision !== undefined) prDoc.reviewDecision = pr.reviewDecision;
								if (pr.commentCount !== undefined) prDoc.commentCount = pr.commentCount;
								prDoc.hasUnreadComments = false;

								reg.prs[prKey] = {
									key: prKey,
									ownerRepo: repo.ownerRepo,
									localRepoPath: repo.localPath,
									number: pr.number,
									conversationId: created.id,
									title: pr.title,
									author: pr.author,
									url: pr.url,
									baseRef: pr.baseRefName,
									headRef: pr.headRefName,
									headSha: pr.headRefOid,
									isDraft: pr.isDraft,
									worktreePath,
									updatedAt: pr.updatedAt,
									...(pr.ciOverall !== undefined ? { ciOverall: pr.ciOverall } : {}),
									...(pr.ciFailedCount !== undefined ? { ciFailedCount: pr.ciFailedCount } : {}),
									...(pr.ciFailedNames !== undefined ? { ciFailedNames: [...pr.ciFailedNames] } : {}),
									...(pr.mergeable !== undefined ? { mergeable: pr.mergeable } : {}),
									...(pr.mergeStateStatus !== undefined ? { mergeStateStatus: pr.mergeStateStatus } : {}),
									...(pr.reviewDecision !== undefined ? { reviewDecision: pr.reviewDecision } : {}),
									...(nextLabels !== undefined ? { labels: nextLabels } : {}),
									...(pr.commentCount !== undefined
										? { commentCount: pr.commentCount, lastSeenCommentCount: pr.commentCount, hasUnreadComments: false }
										: {}),
								};
								conversationId = created.id;
							} else {
								conversationId = tracked.conversationId;
								await configure(tx, conversationId, { cwd: worktreePath });
								const prDoc = await tx.doc(PrStateDoc, conversationId);
								previousSha = prDoc.lastReviewedSha;
								prDoc.title = pr.title;
								prDoc.baseRef = pr.baseRefName;
								prDoc.headRef = pr.headRefName;
								prDoc.headSha = pr.headRefOid;
								prDoc.worktreePath = worktreePath;
								prDoc.status = "reviewing";
								if (pr.mergeable !== undefined) prDoc.mergeable = pr.mergeable;
								if (pr.mergeStateStatus !== undefined) prDoc.mergeStateStatus = pr.mergeStateStatus;
								if (pr.reviewDecision !== undefined) prDoc.reviewDecision = pr.reviewDecision;
								if (pr.commentCount !== undefined) prDoc.commentCount = pr.commentCount;
								prDoc.hasUnreadComments = false;

								tracked.title = pr.title;
								tracked.baseRef = pr.baseRefName;
								tracked.headRef = pr.headRefName;
								tracked.headSha = pr.headRefOid;
								tracked.isDraft = pr.isDraft;
								tracked.worktreePath = worktreePath;
								tracked.updatedAt = pr.updatedAt;
								if (pr.ciOverall !== undefined) tracked.ciOverall = pr.ciOverall;
								if (pr.ciFailedCount !== undefined) tracked.ciFailedCount = pr.ciFailedCount;
								if (pr.ciFailedNames !== undefined) tracked.ciFailedNames = [...pr.ciFailedNames];
								if (pr.mergeable !== undefined) tracked.mergeable = pr.mergeable;
								if (pr.mergeStateStatus !== undefined) tracked.mergeStateStatus = pr.mergeStateStatus;
								if (pr.reviewDecision !== undefined) tracked.reviewDecision = pr.reviewDecision;
								if (nextLabels !== undefined) tracked.labels = nextLabels;
								else delete tracked.labels;
								if (pr.commentCount !== undefined) {
									tracked.commentCount = pr.commentCount;
									tracked.lastSeenCommentCount = pr.commentCount;
								}
								tracked.hasUnreadComments = false;
							}
							return undefined;
						}, context);

						if (!conversationId) continue;

						// If an older review/push approval draft is parked for a previous SHA, dismiss it so the new commit review runs immediately.
						if (existing && options.dismissStaleApproval) {
							const dismissed = await options
								.dismissStaleApproval(
									conversationId,
									`Superseded: PR HEAD moved to ${pr.headRefOid.slice(0, 8)}. Re-reviewing latest commit.`,
									context,
								)
								.catch(() => false);
							if (dismissed) {
								options.onEvent?.(`Dismissed stale approval on ${prKey} for new commit ${pr.headRefOid.slice(0, 8)}`);
							}
						}

						const conv = await runtime.conversation(conversationId, context);
						if (!conv) continue;

						const prompt = buildReviewPrompt({
							ownerRepo: repo.ownerRepo,
							number: pr.number,
							title: pr.title,
							author: pr.author,
							baseRef: pr.baseRefName,
							headRef: pr.headRefName,
							headSha: pr.headRefOid,
							previousSha,
							postComments: options.postComments ? options.postComments() : true,
						});

						// Exactly-once per PR + SHA: crashes/restarts never double-submit the same commit.
						await conv.submit(
							{
								type: "input",
								content: prompt,
								requestId: `review:${prKey}:${pr.headRefOid}`,
								whenBusy: "followUp",
							},
							context,
						);

						await runtime.commit(async (tx) => {
							const reg = await tx.doc(ShepherdRegistryDoc);
							const tracked = reg.prs[prKey];
							if (tracked) tracked.lastSubmittedSha = pr.headRefOid;
							return undefined;
						}, context);

						activeWorking += 1;
						options.onEvent?.(`Queued review for ${prKey} @ ${pr.headRefOid.slice(0, 8)} (${pr.title})`);
					}
				}

				const nextSleepMs = deferredByConcurrency
					? Math.min(options.pollIntervalMs, 15_000)
					: options.pollIntervalMs;

				await runtime.commit(async (tx) => {
					const reg = await tx.doc(ShepherdRegistryDoc);
					reg.pollCycle += 1;
					reg.lastPollAt = runtime.now();
					reg.lastPollError = lastError;
					return {
						status: "sleeping",
						until: runtime.now() + nextSleepMs,
						signals: [PollNowSignal.key(pollSignalKey(reg.pollCycle))],
						checkpoint: { phase: "poll" },
					};
				}, context);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
}
