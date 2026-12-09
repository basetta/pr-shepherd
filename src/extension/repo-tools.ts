import { defineTool, type JsonObject } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { approvalSignalKey, CreatePrApproval, type PrFinding, RepoRunDoc, ShepherdRegistryDoc } from "../state.ts";
import { freezeSandboxApproval, resolveConversationSandbox } from "./sandbox-bind.ts";
import type { PrShepherdExtensionOptions } from "./types.ts";

export function createRepoAgentTools(options: PrShepherdExtensionOptions) {
	const recordRepoReportTool = defineTool({
		name: "record_repo_report",
		description:
			"Save or update structured findings, executive summary, and optional Markdown report for this repository-level agent run.",
		parameters: obj({
			summary: str({ description: "Concise executive summary of what was analyzed/done and the overall outcome" }),
			reportMarkdown: opt(
				str({ description: "Optional longer Markdown report (tables, recommendations, verification notes)" }),
			),
			status: opt(oneOf(["running", "completed"])),
			findings: arr(
				obj({
					id: str({ description: "Stable short ID such as f-1, f-2" }),
					severity: oneOf(["critical", "major", "minor", "question"]),
					file: opt(str()),
					line: opt(int()),
					title: str(),
					details: str(),
					status: oneOf(["open", "resolved", "dismissed"]),
					userResponse: opt(str()),
					agentResponse: opt(str()),
				}),
			),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const updated = await api.commit(async (tx) => {
				const doc = await tx.doc(RepoRunDoc, api.conversationId);
				if (!doc.id) {
					throw new Error("This conversation is not bound to a repository run.");
				}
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
					const effectiveResponse =
						item.userResponse !== undefined ? item.userResponse.trim() || undefined : prevResponses.get(item.id);
					const effectiveAgentResponse =
						item.agentResponse !== undefined ? item.agentResponse.trim() || undefined : prevAgentResponses.get(item.id);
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
				for (const settled of prevSettled) {
					if (!nextIds.has(settled.id)) mapped.push(settled);
				}

				const now = api.now();
				const nextStatus = args.status ?? "completed";
				doc.summary = args.summary;
				if (args.reportMarkdown !== undefined) {
					doc.reportMarkdown = args.reportMarkdown;
				}
				doc.findings = mapped;
				doc.status = nextStatus;
				doc.updatedAt = now;

				const reg = await tx.doc(ShepherdRegistryDoc);
				const tracked = reg.repoRuns?.[doc.id];
				if (tracked) {
					tracked.status = nextStatus;
					tracked.updatedAt = now;
				}

				return {
					runId: doc.id,
					openCount: doc.findings.filter((f) => f.status === "open").length,
					totalCount: doc.findings.length,
				};
			}, context);

			return {
				output: [
					{
						type: "text",
						text: `Recorded repo report for ${updated.runId} (${updated.openCount} open / ${updated.totalCount} total finding(s)).`,
					},
				],
			};
		},
	});

	const createGithubPrTool = defineTool({
		name: "create_github_pr",
		description:
			"Commit any uncommitted edits in the isolated repo worktree, push them to a NEW feature branch, and open a GitHub pull request. Gated by durable human approval before pushing or creating the PR.",
		parameters: obj({
			branchName: str({ description: "New feature branch name (e.g. shepherd/fix-auth-check; never main/master)" }),
			commitMessage: str({ description: "Git commit message for uncommitted edits in the worktree" }),
			title: str({ description: "Pull request title" }),
			body: str({ description: "Markdown pull request description" }),
			draft: opt(bool({ description: "Create as a draft pull request (default: false)" })),
		}),
		// Intentionally NOT replay: "safe" because pushing a branch and creating a GitHub PR has external side effects.
		execute: async (args, api, context) => {
			const state = await api.snapshot(RepoRunDoc, api.conversationId, context);
			if (!state?.id || !state.worktreePath) {
				return {
					output: [{ type: "text", text: "This conversation is not bound to a repository run." }],
					isError: true,
				};
			}
			if (!options.adapter.createPrFromWorktree) {
				return {
					output: [{ type: "text", text: "Current GitHub adapter does not support creating PRs from repo worktrees." }],
					isError: true,
				};
			}

			let sigKey = approvalSignalKey(args as JsonObject);
			let frozenPatch: Awaited<ReturnType<typeof freezeSandboxApproval>>["snapshot"];
			if (options.sandbox?.mode === "sbx") {
				try {
					const frozen = await freezeSandboxApproval(options.sandbox, api, context, args as JsonObject, {
						headRef: args.branchName,
						remote: "origin",
					});
					sigKey = frozen.key;
					frozenPatch = frozen.snapshot;
				} catch (err) {
					const message = err instanceof Error ? err.message : "Could not freeze the sandbox patch.";
					return { output: [{ type: "text", text: message }], isError: true };
				}
			}
			const sigState = await api.readSignal(CreatePrApproval, sigKey, context);
			const sigVal = sigState?.kind === "value" ? sigState.value : undefined;
			const humanOverrideBranch = sigVal?.overrideBranch?.trim();
			const effectiveBranch = humanOverrideBranch || args.branchName;
			const effectiveCommitMessage = sigVal?.overrideCommitMessage?.trim() || args.commitMessage;
			const effectiveTitle = sigVal?.overrideTitle?.trim() || args.title;
			const effectiveBody = sigVal?.overrideBody ?? args.body;
			const effectiveDraft = sigVal?.overrideDraft ?? Boolean(args.draft);
			if (frozenPatch && (sigState?.kind !== "value" || !sigState.value.allow)) {
				return {
					output: [
						{
							type: "text",
							text: "The sandbox diff no longer matches the approved patch, or the base moved. Request approval again. The new sandbox contents were not published.",
						},
					],
					isError: true,
				};
			}
			if (frozenPatch && !humanOverrideBranch && effectiveBranch !== frozenPatch.headRef) {
				return {
					output: [
						{
							type: "text",
							text: `Approved patch is bound to branch ${frozenPatch.headRef}. Refusing to publish it to ${effectiveBranch}. Request approval again.`,
						},
					],
					isError: true,
				};
			}
			if (frozenPatch) {
				try {
					await options.sandbox?.publishFrozen(frozenPatch);
				} catch (err) {
					const message = err instanceof Error ? err.message : "Could not publish the approved patch.";
					return { output: [{ type: "text", text: message }], isError: true };
				}
			}

			let result: Awaited<ReturnType<NonNullable<typeof options.adapter.createPrFromWorktree>>>;
			try {
				result = await options.adapter.createPrFromWorktree({
					worktreePath: state.worktreePath,
					baseBranch: state.baseBranch,
					baseSha: state.baseSha,
					branchName: effectiveBranch,
					commitMessage: effectiveCommitMessage,
					title: effectiveTitle,
					body: effectiveBody,
					draft: effectiveDraft,
				});
			} catch (err) {
				if (frozenPatch) {
					await options.sandbox?.rollbackPublish(frozenPatch);
				}
				throw err;
			}

			if (frozenPatch) {
				await options.sandbox?.cleanupSnapshot(frozenPatch);
			}

			const now = api.now();
			await api.commit(async (tx) => {
				const doc = await tx.doc(RepoRunDoc, api.conversationId);
				doc.createdPr = {
					...(result.number !== undefined ? { number: result.number } : {}),
					url: result.url,
					branch: result.branch,
					title: result.title,
					draft: result.draft,
					createdAt: now,
				};
				doc.status = "completed";
				doc.updatedAt = now;
				const reg = await tx.doc(ShepherdRegistryDoc);
				const tracked = reg.repoRuns?.[doc.id];
				if (tracked) {
					tracked.status = "completed";
					tracked.createdPrUrl = result.url || result.branch;
					tracked.updatedAt = now;
				}
			}, context);

			if (options.sandbox?.mode === "sbx") {
				const target = await resolveConversationSandbox(options.sandbox, api, context);
				if (target) await options.sandbox.releaseId(target.id);
			}

			options.onEvent?.(`Created PR on ${state.ownerRepo} from repo run ${state.id}: ${result.url || result.branch}`);
			return {
				output: [
					{
						type: "text",
						text: `Created PR on branch ${result.branch}${result.url ? ` (${result.url})` : ""}: ${result.output}`,
					},
				],
			};
		},
	});

	return [recordRepoReportTool, createGithubPrTool];
}
