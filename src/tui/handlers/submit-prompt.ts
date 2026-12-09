import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { formatBudgetInline, parseBudgetInput } from "../../extension.ts";
import type { MergeMethod } from "../../state.ts";
import { CYAN, DIM, GREEN, RED, RESET, YELLOW } from "../ansi.ts";
import type { InputPromptState } from "../types.ts";
import type { TuiContext } from "./context.ts";

export function submitPrompt(ctx: TuiContext, state: InputPromptState) {
	const { launchRepoRun, options, refreshData, render, runAsyncAction, ui } = ctx;

	const text = state.value.trim();
	ui.promptState = undefined;
	if (state.kind === "search") {
		ui.searchQuery = text;
		ui.selectedPrIndex = 0;
		ui.prScrollOffset = 0;
		ui.statusMessage = text ? `Search: "${text}" (press '/' then Enter to clear)` : "Cleared search filter.";
		render();
		void refreshData();
		return;
	}
	if (state.kind === "detail-search") {
		if (ui.mode === "repo-detail") {
			ui.repoDetailSearchQuery = text;
			ui.repoDetailSearchMatchIdx = 0;
			if (!text) {
				ui.statusMessage = "Cleared in-tab search.";
				render();
				return;
			}
			render();
			if (ui.lastRepoDetailLinesMeta.matchLines.length > 0) {
				ui.repoDetailScrollOffset = Math.max(0, ui.lastRepoDetailLinesMeta.matchLines[0]! - 2);
				ui.statusMessage = `${YELLOW}Match 1/${ui.lastRepoDetailLinesMeta.matchLines.length} for "${text}"${RESET} ${DIM}(n/N: next/prev · Esc: clear)${RESET}`;
				render();
			} else {
				ui.statusMessage = `${YELLOW}No matches for "${text}" in this tab.${RESET}`;
				render();
			}
			return;
		}
		ui.detailSearchQuery = text;
		ui.detailSearchMatchIdx = 0;
		if (!text) {
			ui.statusMessage = "Cleared in-tab search.";
			render();
			return;
		}
		// Render once to compute fresh matchLines, then jump to first match if found
		render();
		if (ui.lastDetailLinesMeta.matchLines.length > 0) {
			ui.textScrollOffset = Math.max(0, ui.lastDetailLinesMeta.matchLines[0]! - 2);
			ui.statusMessage = `${YELLOW}Match 1/${ui.lastDetailLinesMeta.matchLines.length} for "${text}"${RESET} ${DIM}(n/N: next/prev · Esc: clear)${RESET}`;
			render();
		} else {
			ui.statusMessage = `${YELLOW}No matches for "${text}" in this tab.${RESET}`;
			render();
		}
		return;
	}
	if (
		!text &&
		state.kind !== "reject" &&
		state.kind !== "address-comment" &&
		state.kind !== "approve-pr" &&
		state.kind !== "batch-approve-pr" &&
		state.kind !== "close-pr" &&
		state.kind !== "merge-pr" &&
		state.kind !== "rebase-pr" &&
		state.kind !== "set-budget"
	) {
		ui.statusMessage = "Cancelled (empty input).";
		render();
		return;
	}
	if (state.kind === "add-repo") {
		runAsyncAction(`Adding repo ${text}...`, async () => {
			const added = await options.shepherd.addRepo(text, BACKGROUND_CONTEXT);
			await options.shepherd.triggerPoll("tui-add-repo", BACKGROUND_CONTEXT);
			return `${GREEN}Watching ${added.ownerRepo}${RESET} — polling open PRs...`;
		});
	} else if (state.kind === "remove-repo") {
		runAsyncAction(`Removing repo ${text}...`, async () => {
			const removed = await options.shepherd.removeRepo(text, BACKGROUND_CONTEXT);
			return `${YELLOW}Stopped watching ${removed.ownerRepo}.${RESET}`;
		});
	} else if (state.kind === "steer" && state.targetPrKey) {
		runAsyncAction(`Sending steer to ${state.targetPrKey}...`, async () => {
			const res = await options.shepherd.steerPr(state.targetPrKey!, text, BACKGROUND_CONTEXT);
			return `${GREEN}Sent (${res.mode}) to ${res.ref.key} — agent started working.${RESET}`;
		});
	} else if (state.kind === "fork" && state.targetPrKey) {
		const forkPrKey = state.targetPrKey;
		runAsyncAction(`Forking ${forkPrKey} for side investigation...`, async () => {
			const res = await options.shepherd.forkPr(forkPrKey, text, BACKGROUND_CONTEXT);
			ui.textModal = {
				title: `Fork Answer · ${forkPrKey}`,
				subtitle: `Q: ${text}`,
				rawText: res.answer,
				scrollOffset: 0,
			};
			return `${GREEN}Fork answer ready for ${forkPrKey}${RESET} ${DIM}(y to copy · Esc to close)${RESET}`;
		});
	} else if (state.kind === "reject" && state.targetPrKey) {
		runAsyncAction(`Rejecting approval on ${state.targetPrKey}...`, async () => {
			const res = await options.shepherd.decideApproval(
				state.targetTaskId ?? state.targetPrKey!,
				{ allow: false, note: text || undefined },
				BACKGROUND_CONTEXT,
			);
			const label = res.approval.kind === "push" ? "push" : "review";
			return `${YELLOW}Rejected ${label} on ${res.approval.prKey} (${res.result}).${RESET}`;
		});
	} else if (state.kind === "approve-pr" && state.targetPrKey) {
		runAsyncAction(`Approving ${state.targetPrKey} on GitHub...`, async () => {
			const res = await options.shepherd.approvePr(state.targetPrKey!, text, BACKGROUND_CONTEXT);
			return `${GREEN}Approved ${res.ref.key} on GitHub.${RESET}`;
		});
	} else if (state.kind === "close-pr" && state.targetPrKey) {
		runAsyncAction(`Closing ${state.targetPrKey} on GitHub...`, async () => {
			const res = await options.shepherd.closePr(
				state.targetPrKey!,
				text ? { comment: text } : undefined,
				BACKGROUND_CONTEXT,
			);
			return `${YELLOW}Closed ${res.ref.key} on GitHub and removed from table.${RESET}`;
		});
	} else if (state.kind === "merge-pr" && state.targetPrKey) {
		const tokens = text.toLowerCase().split(/\s+/).filter(Boolean);
		const method: MergeMethod = tokens.includes("rebase") ? "rebase" : tokens.includes("merge") ? "merge" : "squash";
		const auto = tokens.includes("auto") || tokens.includes("--auto");
		const deleteBranch = tokens.includes("delete") || tokens.includes("--delete-branch");
		runAsyncAction(`${auto ? "Enabling auto-merge" : "Merging"} ${state.targetPrKey} (${method})...`, async () => {
			const res = await options.shepherd.mergePr(
				state.targetPrKey!,
				{ method, auto, deleteBranch },
				BACKGROUND_CONTEXT,
			);
			return res.mergedImmediately
				? `${GREEN}Merged ${res.ref.key} (${method}) and removed from table.${RESET}`
				: `${GREEN}Enabled auto-merge (${method}) on ${res.ref.key}.${RESET}`;
		});
	} else if (state.kind === "rebase-pr" && state.targetPrKey) {
		const targetBranch = text.replace(/^origin\//, "").trim() || undefined;
		runAsyncAction(`Rebasing ${state.targetPrKey} onto origin/${targetBranch ?? "base"}...`, async () => {
			const res = await options.shepherd.rebasePr(
				state.targetPrKey!,
				{ ...(targetBranch ? { targetBranch } : {}), askAgentOnConflict: true },
				BACKGROUND_CONTEXT,
			);
			if (res.result.status === "rebased") {
				return `${GREEN}Rebased ${res.ref.key} onto origin/${res.targetBase} -> ${res.result.headSha.slice(0, 8)} (pushed with lease).${RESET}`;
			}
			if (res.result.status === "up_to_date") {
				return `${DIM}${res.result.output}${RESET}`;
			}
			return `${YELLOW}Rebase conflict on ${res.ref.key} (onto origin/${res.targetBase}) — handed to agent to resolve.${RESET}`;
		});
	} else if (state.kind === "confirm-abort" && state.targetPrKey) {
		if (!/^y(es)?$/i.test(text)) {
			ui.statusMessage = "Cancelled abort.";
			render();
			return;
		}
		runAsyncAction(`Aborting agent on ${state.targetPrKey}...`, async () => {
			const ref = await options.shepherd.abortPr(state.targetPrKey!, BACKGROUND_CONTEXT);
			return `${YELLOW}Aborted active run/approval on ${ref.key}.${RESET}`;
		});
	} else if (state.kind === "confirm-reset" && state.targetPrKey) {
		if (!/^y(es)?$/i.test(text)) {
			ui.statusMessage = "Cancelled worktree reset.";
			render();
			return;
		}
		runAsyncAction(`Resetting local worktree changes on ${state.targetPrKey}...`, async () => {
			const ref = await options.shepherd.resetPrWorktree(state.targetPrKey!, BACKGROUND_CONTEXT);
			return `${YELLOW}Discarded uncommitted worktree changes on ${ref.key}.${RESET}`;
		});
	} else if (state.kind === "confirm-budget-override" && state.targetPrKey) {
		if (!/^y(es)?$/i.test(text)) {
			ui.statusMessage = "Cancelled review (budget cap kept).";
			render();
			return;
		}
		const targetKey = state.targetPrKey;
		runAsyncAction(`Force-starting review for ${targetKey} (budget override)...`, async () => {
			const ref = await options.shepherd.reviewPrNow(targetKey, BACKGROUND_CONTEXT, { ignoreBudget: true });
			return `${YELLOW}Queued review for ${ref.key} @ ${ref.headSha.slice(0, 8)} (budget overridden for this run).${RESET}`;
		});
	} else if (state.kind === "set-budget") {
		const parsed = parseBudgetInput(text);
		if (!parsed.ok) {
			ui.statusMessage = `${RED}${parsed.error}${RESET}`;
			render();
			return;
		}
		runAsyncAction("Updating live budget limits...", async () => {
			const updated = await options.shepherd.setBudget(parsed.budget, BACKGROUND_CONTEXT);
			if (!updated) {
				return `${YELLOW}Budget limits cleared (unlimited spend; persisted in SQLite).${RESET}`;
			}
			return `${GREEN}Budget updated: ${formatBudgetInline(updated)} (live & persisted in SQLite).${RESET}`;
		});
	} else if (state.kind === "answer-finding" && state.targetPrKey && state.targetFindingId) {
		runAsyncAction(`Starting agent on ${state.targetFindingId} (${state.targetPrKey})...`, async () => {
			const res = await options.shepherd.answerFinding(
				state.targetPrKey!,
				state.targetFindingId!,
				text,
				BACKGROUND_CONTEXT,
			);
			const how =
				res.delivery === "woke_approval" ? "unparked approval gate — agent working" : `agent working (${res.delivery})`;
			return `${GREEN}Answered ${res.findingId} on ${res.ref.key} — ${how}.${RESET}`;
		});
	} else if (state.kind === "address-comment" && state.targetPrKey && state.targetCommentId) {
		runAsyncAction(`Steering agent to address comment on ${state.targetPrKey}...`, async () => {
			const res = await options.shepherd.addressPrComment(
				state.targetPrKey!,
				state.targetCommentId!,
				text || undefined,
				BACKGROUND_CONTEXT,
			);
			return `${CYAN}Agent addressing GitHub comment on ${res.ref.key} (${res.mode}).${RESET}`;
		});
	} else if (state.kind === "reply-comment" && state.targetPrKey && state.targetCommentId) {
		runAsyncAction(`Posting reply on GitHub (${state.targetPrKey})...`, async () => {
			const res = await options.shepherd.replyToPrComment(
				state.targetPrKey!,
				state.targetCommentId!,
				text,
				BACKGROUND_CONTEXT,
			);
			if (ui.detail && ui.detail.prKey === res.ref.key) {
				ui.detail = { ...ui.detail, commentsSnapshot: res.comments };
			}
			return `${GREEN}Posted reply on ${res.ref.key} (${res.comments.comments.length} comment(s)).${RESET}`;
		});
	} else if (state.kind === "batch-steer" && state.targetPrKeys && state.targetPrKeys.length > 0) {
		const keys = [...state.targetPrKeys];
		ui.selectedPrKeys.clear();
		runAsyncAction(`Steering ${keys.length} selected PR(s)...`, async () => {
			let ok = 0;
			const errors: string[] = [];
			for (const prKey of keys) {
				try {
					await options.shepherd.steerPr(prKey, text, BACKGROUND_CONTEXT);
					ok++;
				} catch (err) {
					errors.push(`${prKey}: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			return errors.length > 0
				? `${YELLOW}Steered ${ok}/${keys.length} PR(s) (${errors.length} failed: ${errors[0]}).${RESET}`
				: `${GREEN}Steered ${ok} PR(s) — agents working.${RESET}`;
		});
	} else if (state.kind === "batch-approve-pr" && state.targetPrKeys && state.targetPrKeys.length > 0) {
		const keys = [...state.targetPrKeys];
		ui.selectedPrKeys.clear();
		runAsyncAction(`Approving ${keys.length} selected PR(s) on GitHub...`, async () => {
			let ok = 0;
			const errors: string[] = [];
			for (const prKey of keys) {
				try {
					await options.shepherd.approvePr(prKey, text, BACKGROUND_CONTEXT);
					ok++;
				} catch (err) {
					errors.push(`${prKey}: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			return errors.length > 0
				? `${YELLOW}Approved ${ok}/${keys.length} PR(s) on GitHub (${errors.length} failed: ${errors[0]}).${RESET}`
				: `${GREEN}Approved ${ok} PR(s) on GitHub.${RESET}`;
		});
	} else if (state.kind === "confirm-batch-abort" && state.targetPrKeys && state.targetPrKeys.length > 0) {
		if (!/^y(es)?$/i.test(text)) {
			ui.statusMessage = "Cancelled batch abort.";
			render();
			return;
		}
		const keys = [...state.targetPrKeys];
		ui.selectedPrKeys.clear();
		runAsyncAction(`Aborting ${keys.length} selected PR(s)...`, async () => {
			let ok = 0;
			const errors: string[] = [];
			for (const prKey of keys) {
				try {
					await options.shepherd.abortPr(prKey, BACKGROUND_CONTEXT);
					ok++;
				} catch (err) {
					errors.push(`${prKey}: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			return errors.length > 0
				? `${YELLOW}Aborted ${ok}/${keys.length} PR(s) (${errors.length} failed: ${errors[0]}).${RESET}`
				: `${YELLOW}Aborted ${ok} selected PR(s).${RESET}`;
		});
	} else if (state.kind === "confirm-batch-rebase" && state.targetPrKeys && state.targetPrKeys.length > 0) {
		if (!/^y(es)?$/i.test(text)) {
			ui.statusMessage = "Cancelled batch rebase.";
			render();
			return;
		}
		const keys = [...state.targetPrKeys];
		ui.selectedPrKeys.clear();
		runAsyncAction(`Rebasing ${keys.length} selected PR(s)...`, async () => {
			let rebased = 0;
			let upToDate = 0;
			let conflicts = 0;
			const errors: string[] = [];
			for (const prKey of keys) {
				try {
					const res = await options.shepherd.rebasePr(prKey, { askAgentOnConflict: true }, BACKGROUND_CONTEXT);
					if (res.result.status === "rebased") rebased++;
					else if (res.result.status === "up_to_date") upToDate++;
					else conflicts++;
				} catch (err) {
					errors.push(`${prKey}: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			const parts = [
				...(rebased > 0 ? [`${rebased} rebased`] : []),
				...(upToDate > 0 ? [`${upToDate} up-to-date`] : []),
				...(conflicts > 0 ? [`${conflicts} handed to agent`] : []),
				...(errors.length > 0 ? [`${errors.length} failed`] : []),
			];
			return `${errors.length > 0 ? YELLOW : GREEN}Batch rebase (${keys.length}): ${parts.join(", ") || "done"}.${RESET}`;
		});
	} else if (state.kind === "repo-run-prompt" && state.targetOwnerRepo) {
		const ownerRepo = state.targetOwnerRepo;
		const skills = state.targetSkills ?? [];
		if (!text && skills.length === 0) {
			ui.statusMessage = "Repo run cancelled (provide a task prompt or select at least one skill).";
			render();
			return;
		}
		launchRepoRun(ownerRepo, text, skills, false);
	} else if (state.kind === "confirm-repo-budget-override" && state.targetOwnerRepo) {
		if (text.toLowerCase() !== "y") {
			ui.statusMessage = "Repo run cancelled (budget cap kept).";
			render();
			return;
		}
		launchRepoRun(state.targetOwnerRepo, state.targetPrompt ?? "", state.targetSkills ?? [], true);
	} else if (state.kind === "steer-repo-run" && state.targetRunId) {
		const runId = state.targetRunId;
		if (!text) {
			ui.statusMessage = "Steer cancelled (empty prompt).";
			render();
			return;
		}
		runAsyncAction(`Steering repo run ${runId}...`, async () => {
			const res = await options.shepherd.steerRepoRun(runId, text, BACKGROUND_CONTEXT);
			return `${CYAN}Sent steer instruction to ${res.ref.id} (${res.mode}).${RESET}`;
		});
	} else if (state.kind === "answer-repo-finding" && state.targetRunId && state.targetFindingId) {
		const runId = state.targetRunId;
		const findingId = state.targetFindingId;
		if (!text) {
			ui.statusMessage = "Finding reply cancelled (empty answer).";
			render();
			return;
		}
		runAsyncAction(`Submitting response to ${findingId} on ${runId}...`, async () => {
			const res = await options.shepherd.answerRepoFinding(runId, findingId, text, BACKGROUND_CONTEXT);
			return `${GREEN}Delivered reply to ${res.findingId} on ${res.ref.id} (${res.delivery}).${RESET}`;
		});
	} else if (state.kind === "confirm-abort-repo-run" && state.targetRunId) {
		const runId = state.targetRunId;
		if (text.toLowerCase() !== "y") {
			ui.statusMessage = "Abort cancelled.";
			render();
			return;
		}
		runAsyncAction(`Aborting repo run ${runId}...`, async () => {
			await options.shepherd.abortRepoRun(runId, BACKGROUND_CONTEXT);
			return `${YELLOW}Aborted repo run ${runId}.${RESET}`;
		});
	} else if (state.kind === "confirm-delete-repo-run" && state.targetRunId) {
		const runId = state.targetRunId;
		if (text.toLowerCase() !== "y") {
			ui.statusMessage = "Delete cancelled.";
			render();
			return;
		}
		runAsyncAction(`Deleting repo run ${runId} and its worktree...`, async () => {
			await options.shepherd.deleteRepoRun(runId, BACKGROUND_CONTEXT);
			ui.repoRunDetail = undefined;
			ui.repoDetailRunIndex = Math.max(0, ui.repoDetailRunIndex - 1);
			return `${YELLOW}Deleted repo run ${runId} and cleaned up worktree.${RESET}`;
		});
	}
}
