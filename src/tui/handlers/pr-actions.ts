import fs from "node:fs";
import type readline from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { buildEditorInvocation, copyToClipboard } from "../../notify.ts";
import type { PrSummaryRow } from "../../shepherd.ts";
import { CYAN, DIM, GREEN, RED, RESET, YELLOW } from "../ansi.ts";
import type { TuiContext } from "./context.ts";

export function handlePrActionKey(
	ctx: TuiContext,
	str: string,
	_key: readline.Key,
	current: PrSummaryRow | undefined,
): boolean {
	const {
		detailFor,
		ensurePrWatch,
		filteredRows,
		openPathInEditor,
		openWorktreeShell,
		options,
		pendingApprovalFor,
		refreshDetail,
		refreshPrDiff,
		refreshWorktreeChanges,
		render,
		runAsyncAction,
		startPrReview,
		ui,
	} = ctx;
	if (!current) return true;

	if (str === "y") {
		const res = copyToClipboard(current.ref.url);
		ui.statusMessage = res.ok
			? `${GREEN}Copied PR URL to clipboard: ${current.ref.url}${RESET}`
			: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
		render();
		return true;
	}
	if (str === "Y") {
		runAsyncAction(`Copying full Markdown review for ${current.ref.key}...`, async () => {
			const { ref, markdown } = await options.shepherd.exportPrMarkdown(current.ref.key, BACKGROUND_CONTEXT);
			const res = copyToClipboard(markdown);
			if (!res.ok) throw new Error(res.error ?? "Clipboard copy failed.");
			return `${GREEN}Copied full Markdown review for ${ref.key} to clipboard (${markdown.length} chars).${RESET}`;
		});
		return true;
	}
	if (str === "P") {
		runAsyncAction(`Drafting approval-gated GitHub review for ${current.ref.key}...`, async () => {
			const res = await options.shepherd.draftReviewForPr(current.ref.key, undefined, BACKGROUND_CONTEXT);
			return `${CYAN}Agent drafting GitHub review for ${res.ref.key} (${res.mode}) — check 2:Approval to approve/edit.${RESET}`;
		});
		return true;
	}

	if (str === "O") {
		const worktreePath = current.state?.worktreePath || current.ref.worktreePath;
		if (!worktreePath || !fs.existsSync(worktreePath)) {
			ui.statusMessage = `${YELLOW}Worktree not prepared yet for ${current.ref.key} — start a review first (r).${RESET}`;
			render();
			return true;
		}
		const inv = buildEditorInvocation(worktreePath);
		if (inv.mode === "gui") {
			openPathInEditor(worktreePath, current.ref.key);
		} else {
			ui.statusMessage = `${YELLOW}Open a file-anchored finding in 1:Findings with O (or set PR_SHEPHERD_EDITOR=cursor to open the worktree folder).${RESET}`;
			render();
		}
		return true;
	}

	if (str === "!") {
		const worktreePath = current.state?.worktreePath || current.ref.worktreePath;
		if (!worktreePath || !fs.existsSync(worktreePath)) {
			ui.statusMessage = `${YELLOW}Worktree not prepared yet for ${current.ref.key} — start a review first (r).${RESET}`;
			render();
			return true;
		}
		openWorktreeShell(worktreePath, current.ref.key);
		return true;
	}

	if (str === "o") {
		runAsyncAction(`Opening ${current.ref.key} in browser...`, async () => {
			const opened = await options.shepherd.openPr(current.ref.key, BACKGROUND_CONTEXT);
			return `${GREEN}Opened ${opened.url}${RESET}`;
		});
		return true;
	}
	if (str === "D") {
		const dDetail = detailFor(current);
		const jumpFile =
			ui.mode === "detail" && ui.detailTab === "findings"
				? dDetail?.findings[ui.selectedFindingIndex]?.file
				: ui.mode === "detail" && ui.detailTab === "comments"
					? dDetail?.commentsSnapshot?.comments[
							Math.max(
								0,
								Math.min(ui.selectedCommentIndex, Math.max(0, (dDetail?.commentsSnapshot?.comments.length ?? 1) - 1)),
							)
						]?.path
					: undefined;
		const prIdx = filteredRows().findIndex((r) => r.ref.key === current.ref.key);
		if (prIdx >= 0) {
			ui.selectedPrIndex = prIdx;
		} else {
			ui.filterMode = "all";
			const allIdx = ui.rows.findIndex((r) => r.ref.key === current.ref.key);
			if (allIdx >= 0) ui.selectedPrIndex = allIdx;
		}
		ui.mode = "detail";
		ui.activeDetailPrKey = current.ref.key;
		ui.detailTab = "changes";
		if (jumpFile) {
			ui.changesSubMode = "pr-diff";
			ui.pendingDiffJumpFile = jumpFile;
		}
		ui.textScrollOffset = 0;
		void ensurePrWatch(current.ref.key);
		render();
		void refreshDetail();
		void refreshPrDiff(current.ref.key);
		void refreshWorktreeChanges(current.ref.key);
		return true;
	}
	if (str === "i") {
		const prIdx = filteredRows().findIndex((r) => r.ref.key === current.ref.key);
		if (prIdx >= 0) {
			ui.selectedPrIndex = prIdx;
		} else {
			ui.filterMode = "all";
			const allIdx = ui.rows.findIndex((r) => r.ref.key === current.ref.key);
			if (allIdx >= 0) ui.selectedPrIndex = allIdx;
		}
		ui.mode = "detail";
		ui.activeDetailPrKey = current.ref.key;
		ui.detailTab = "ci";
		ui.textScrollOffset = 0;
		void ensurePrWatch(current.ref.key);
		runAsyncAction(`Fetching CI checks & failure logs for ${current.ref.key}...`, async () => {
			const { ciStatus } = await options.shepherd.getPrCiStatus(
				current.ref.key,
				{ refresh: true, includeLogs: true },
				BACKGROUND_CONTEXT,
			);
			return ciStatus.failed > 0
				? `${RED}CI failing on ${current.ref.key}: ${ciStatus.failed} check(s) failed.${RESET}`
				: `${GREEN}CI on ${current.ref.key}: ${ciStatus.overall} (${ciStatus.passed}/${ciStatus.total} passed).${RESET}`;
		});
		return true;
	}
	if (str === "c") {
		ui.promptState = {
			kind: "close-pr",
			label: `Close ${current.ref.key} on GitHub (optional comment, Enter to close)`,
			targetPrKey: current.ref.key,
			value: "",
		};
		render();
		return true;
	}
	if (str === "U") {
		const isBot = /^(renovate|dependabot)\//i.test(current.ref.headRef);
		ui.promptState = {
			kind: "rebase-pr",
			label: `Rebase ${current.ref.key} onto origin/<branch> & force-push with lease (Enter = ${current.ref.baseRef}${isBot ? " · ⚠ bot branch" : ""}, Esc = cancel)`,
			targetPrKey: current.ref.key,
			value: current.ref.baseRef,
		};
		render();
		return true;
	}
	if (str === "G") {
		ui.promptState = {
			kind: "merge-pr",
			label: `Merge ${current.ref.key} [squash|rebase|merge] [auto] [delete] (Enter = squash)`,
			targetPrKey: current.ref.key,
			value: "squash",
		};
		render();
		return true;
	}
	if (str === "K") {
		ui.promptState = {
			kind: "confirm-abort",
			label: `Abort active agent run/approval on ${current.ref.key}?`,
			targetPrKey: current.ref.key,
			value: "",
		};
		render();
		return true;
	}
	if (str === "X") {
		ui.promptState = {
			kind: "confirm-reset",
			label: `Discard ALL uncommitted worktree edits on ${current.ref.key}?`,
			targetPrKey: current.ref.key,
			value: "",
		};
		render();
		return true;
	}
	if (str === "r") {
		startPrReview(current.ref.key, `Submitting review for ${current.ref.key}...`, "Queued review");
		return true;
	}
	if (str === "s") {
		ui.promptState = {
			kind: "steer",
			label: `Steer / message ${current.ref.key}`,
			targetPrKey: current.ref.key,
			value: "",
		};
		render();
		return true;
	}
	if (str === "f") {
		ui.promptState = {
			kind: "fork",
			label: `Fork question for ${current.ref.key}`,
			targetPrKey: current.ref.key,
			value: "",
		};
		render();
		return true;
	}
	if (str === "a") {
		const pending = pendingApprovalFor(current);
		if (pending) {
			const actionLabel =
				pending.kind === "push" ? `git push to ${pending.headRef ?? current.ref.headRef}` : `${pending.event} review`;
			runAsyncAction(`Approving ${actionLabel} on ${current.ref.key}...`, async () => {
				const res = await options.shepherd.decideApproval(String(pending.taskId), { allow: true }, BACKGROUND_CONTEXT);
				const what = res.approval.kind === "push" ? "git push" : `${res.approval.event} review`;
				return `${GREEN}Approved ${what} on ${res.approval.prKey} (${res.result}).${RESET}`;
			});
		} else {
			ui.promptState = {
				kind: "approve-pr",
				label: `Approve ${current.ref.key} on GitHub (optional comment, Enter to approve)`,
				targetPrKey: current.ref.key,
				value: "",
			};
			render();
		}
		return true;
	}
	if (str === "x") {
		const pending = pendingApprovalFor(current);
		if (!pending) {
			ui.statusMessage = `${DIM}No pending review or git push approval on ${current.ref.key}.${RESET}`;
			render();
			return true;
		}
		const what = pending.kind === "push" ? "git push" : "review draft";
		ui.promptState = {
			kind: "reject",
			label: `Reject ${what} on ${current.ref.key} (optional feedback)`,
			targetPrKey: current.ref.key,
			targetTaskId: String(pending.taskId),
			value: "",
		};
		render();
		return true;
	}
	return false;
}
