import fs from "node:fs";
import type readline from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { formatApprovalMarkdown, formatFindingMarkdown } from "../../export.ts";
import { buildEditorInvocation, copyToClipboard, resolveWorktreeFilePath } from "../../notify.ts";
import type { PrSummaryRow } from "../../shepherd.ts";
import type { FindingStatus } from "../../state.ts";
import { CYAN, DIM, GREEN, RED, RESET, truncatePlain, YELLOW } from "../ansi.ts";
import type { DetailTab } from "../types.ts";
import type { TuiContext } from "./context.ts";

export function handleDetailKey(
	ctx: TuiContext,
	str: string,
	key: readline.Key,
	current: PrSummaryRow | undefined,
): boolean {
	const {
		detailFor,
		editPendingApprovalInEditor,
		ensurePrWatch,
		filteredRows,
		openPathInEditor,
		options,
		pendingApprovalFor,
		refreshDetail,
		refreshPrDiff,
		refreshWorktreeChanges,
		render,
		runAsyncAction,
		stopPrWatch,
		ui,
	} = ctx;
	if (key.name === "escape" && ui.detailSearchQuery.trim()) {
		ui.detailSearchQuery = "";
		ui.detailSearchMatchIdx = 0;
		ui.statusMessage = "Cleared in-tab search.";
		render();
		return true;
	}
	if (key.name === "escape" || key.name === "left" || str === "h" || str === "b" || str === "q") {
		ui.mode = ui.prDetailReturnMode;
		ui.prDetailReturnMode = "table";
		ui.activeDetailPrKey = undefined;
		ui.detailSearchQuery = "";
		ui.detailSearchMatchIdx = 0;
		ui.pendingDiffJumpFile = undefined;
		void stopPrWatch();
		render();
		return true;
	}
	if (str === "/") {
		ui.promptState = {
			kind: "detail-search",
			label: `Search in ${ui.detailTab}`,
			previousValue: ui.detailSearchQuery,
			value: ui.detailSearchQuery,
			cursor: ui.detailSearchQuery.length,
		};
		render();
		return true;
	}
	if ((str === "n" || str === "N") && ui.detailSearchQuery.trim()) {
		const matches = ui.lastDetailLinesMeta.matchLines;
		if (matches.length === 0) {
			ui.statusMessage = `${YELLOW}No matches for "${ui.detailSearchQuery.trim()}" in this tab.${RESET}`;
			render();
			return true;
		}
		const delta = str === "n" ? 1 : -1;
		ui.detailSearchMatchIdx = (ui.detailSearchMatchIdx + delta + matches.length) % matches.length;
		const targetLine = matches[ui.detailSearchMatchIdx]!;
		ui.textScrollOffset = Math.max(0, targetLine - 2);
		ui.statusMessage = `${YELLOW}Match ${ui.detailSearchMatchIdx + 1}/${matches.length} for "${ui.detailSearchQuery.trim()}"${RESET} ${DIM}(n/N: next/prev · Esc: clear)${RESET}`;
		render();
		return true;
	}
	if (str === "{" || str === "}") {
		const sections = ui.lastDetailLinesMeta.sectionLines;
		if (sections.length === 0) {
			ui.statusMessage = `${DIM}No navigable sections in this tab.${RESET}`;
			render();
			return true;
		}
		let targetIdx: number;
		if (str === "}") {
			const next = sections.findIndex((s) => s.line > ui.textScrollOffset);
			targetIdx = Math.max(next, 0);
		} else {
			let prev = -1;
			for (let i = sections.length - 1; i >= 0; i--) {
				if (sections[i]!.line < ui.textScrollOffset) {
					prev = i;
					break;
				}
			}
			targetIdx = prev >= 0 ? prev : sections.length - 1;
		}
		const target = sections[targetIdx]!;
		ui.textScrollOffset = target.line;
		const kindLabel =
			ui.detailTab === "changes"
				? "File"
				: ui.detailTab === "ci"
					? "Check"
					: ui.detailTab === "comments"
						? "Comment"
						: "Entry";
		ui.statusMessage = `${CYAN}${kindLabel} ${targetIdx + 1}/${sections.length}:${RESET} ${target.label}`;
		render();
		return true;
	}
	if (key.name === "tab") {
		const tabOrder: readonly DetailTab[] = ["findings", "draft", "transcript", "changes", "ci", "comments"];
		const delta = key.shift ? -1 : 1;
		ui.detailTab = tabOrder[(tabOrder.indexOf(ui.detailTab) + delta + tabOrder.length) % tabOrder.length]!;
		ui.textScrollOffset = 0;
		render();
		if (ui.detailTab === "changes") {
			void refreshPrDiff(current?.ref.key);
			void refreshWorktreeChanges(current?.ref.key);
		} else if (ui.detailTab === "draft" && current && pendingApprovalFor(current)?.kind === "push") {
			void refreshWorktreeChanges(current.ref.key);
		}
		if (ui.detailTab === "ci" && current && !detailFor(current)?.ciStatus) {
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
		}
		if (ui.detailTab === "comments" && current && !detailFor(current)?.commentsSnapshot) {
			runAsyncAction(`Fetching GitHub comments for ${current.ref.key}...`, async () => {
				const { comments } = await options.shepherd.getPrComments(
					current.ref.key,
					{ refresh: true },
					BACKGROUND_CONTEXT,
				);
				return `${CYAN}Loaded ${comments.comments.length} comment(s)/review(s) on ${current.ref.key}.${RESET}`;
			});
		}
		return true;
	}
	if (str === "1") {
		ui.detailTab = "findings";
		render();
		return true;
	}
	if (str === "2") {
		ui.detailTab = "draft";
		ui.textScrollOffset = 0;
		render();
		if (current && pendingApprovalFor(current)?.kind === "push") {
			void refreshWorktreeChanges(current.ref.key);
		}
		return true;
	}
	if (str === "3") {
		ui.detailTab = "transcript";
		ui.textScrollOffset = 0;
		render();
		return true;
	}
	if (str === "4") {
		ui.detailTab = "changes";
		ui.textScrollOffset = 0;
		render();
		void refreshPrDiff(current?.ref.key);
		void refreshWorktreeChanges(current?.ref.key);
		return true;
	}
	if (str === "v" && ui.detailTab === "changes") {
		ui.changesSubMode = ui.changesSubMode === "pr-diff" ? "agent-edits" : "pr-diff";
		ui.textScrollOffset = 0;
		ui.statusMessage =
			ui.changesSubMode === "pr-diff" ? "Changes view: Full PR diff (base..head)" : "Changes view: Local agent edits";
		render();
		if (ui.changesSubMode === "pr-diff") void refreshPrDiff(current?.ref.key);
		else void refreshWorktreeChanges(current?.ref.key);
		return true;
	}
	if (str === "w" && ui.detailTab === "changes") {
		ui.diffLayout = ui.diffLayout === "unified" ? "side-by-side" : "unified";
		ui.statusMessage =
			ui.diffLayout === "side-by-side"
				? `${CYAN}Diff layout: Side-by-Side${RESET}`
				: `${CYAN}Diff layout: Unified${RESET}`;
		render();
		return true;
	}
	if (str === "5") {
		ui.detailTab = "ci";
		ui.textScrollOffset = 0;
		render();
		if (current && !detailFor(current)?.ciStatus) {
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
		}
		return true;
	}
	if (str === "6") {
		const alreadyOnComments = ui.detailTab === "comments";
		ui.detailTab = "comments";
		ui.textScrollOffset = 0;
		render();
		if (current && (alreadyOnComments || !detailFor(current)?.commentsSnapshot)) {
			runAsyncAction(`Fetching GitHub comments for ${current.ref.key}...`, async () => {
				const { comments } = await options.shepherd.getPrComments(
					current.ref.key,
					{ refresh: true },
					BACKGROUND_CONTEXT,
				);
				return `${CYAN}Loaded ${comments.comments.length} comment(s)/review(s) on ${current.ref.key}.${RESET}`;
			});
		}
		return true;
	}
	if (str === "e" && ui.detailTab === "draft" && current) {
		const pending = pendingApprovalFor(current);
		if (!pending) {
			ui.statusMessage = `${DIM}No pending approval draft to edit on ${current.ref.key}.${RESET}`;
			render();
			return true;
		}
		editPendingApprovalInEditor(pending);
		return true;
	}
	if (str === "w" && ui.detailTab === "ci" && current) {
		runAsyncAction(`Sending failing CI logs on ${current.ref.key} to agent...`, async () => {
			const res = await options.shepherd.investigateCiFailure(current.ref.key, BACKGROUND_CONTEXT);
			return `${CYAN}Agent started investigating CI failure on ${res.ref.key} (${res.mode}).${RESET}`;
		});
		return true;
	}
	if (str === "R" && ui.detailTab === "ci" && current) {
		runAsyncAction(`Re-running failed GitHub Actions jobs on ${current.ref.key}...`, async () => {
			const res = await options.shepherd.rerunFailedCi(current.ref.key, BACKGROUND_CONTEXT);
			if (res.result.rerunIds.length === 0 && res.result.failed.length > 0) {
				throw new Error(res.result.failed[0]!.error);
			}
			const failedPart = res.result.failed.length > 0 ? ` (${res.result.failed.length} failed to trigger)` : "";
			return `${GREEN}Re-ran ${res.result.rerunIds.length} failed GitHub Actions workflow run(s) on ${res.ref.key}${failedPart}.${RESET}`;
		});
		return true;
	}
	if (key.name === "up" || str === "k") {
		const curDetail = detailFor(current);
		if (ui.detailTab === "findings" && (curDetail?.findings.length ?? 0) > 1) {
			const prevIdx = ui.selectedFindingIndex;
			ui.selectedFindingIndex = Math.max(0, ui.selectedFindingIndex - 1);
			if (ui.selectedFindingIndex !== prevIdx) ui.textScrollOffset = 0;
		} else if (ui.detailTab === "comments" && (curDetail?.commentsSnapshot?.comments.length ?? 0) > 0) {
			const total = curDetail!.commentsSnapshot!.comments.length;
			ui.selectedCommentIndex = Math.max(0, Math.min(ui.selectedCommentIndex, total - 1) - 1);
			const targetLine = ui.lastDetailLinesMeta.sectionLines[ui.selectedCommentIndex]?.line;
			if (targetLine !== undefined) ui.textScrollOffset = Math.max(0, targetLine - 2);
		} else {
			ui.textScrollOffset = Math.max(0, ui.textScrollOffset - 1);
		}
		render();
		return true;
	}
	if (key.name === "down" || str === "j") {
		const curDetail = detailFor(current);
		if (ui.detailTab === "findings" && (curDetail?.findings.length ?? 0) > 1) {
			const prevIdx = ui.selectedFindingIndex;
			const maxIdx = Math.max(0, (curDetail?.findings.length ?? 1) - 1);
			ui.selectedFindingIndex = Math.min(maxIdx, ui.selectedFindingIndex + 1);
			if (ui.selectedFindingIndex !== prevIdx) ui.textScrollOffset = 0;
		} else if (ui.detailTab === "comments" && (curDetail?.commentsSnapshot?.comments.length ?? 0) > 0) {
			const maxIdx = Math.max(0, curDetail!.commentsSnapshot!.comments.length - 1);
			ui.selectedCommentIndex = Math.min(maxIdx, ui.selectedCommentIndex + 1);
			const targetLine = ui.lastDetailLinesMeta.sectionLines[ui.selectedCommentIndex]?.line;
			if (targetLine !== undefined) ui.textScrollOffset = Math.max(0, targetLine - 2);
		} else {
			ui.textScrollOffset += 1;
		}
		render();
		return true;
	}
	if (key.name === "pageup" || str === "u" || (key.ctrl && key.name === "u")) {
		ui.textScrollOffset = Math.max(0, ui.textScrollOffset - (ui.detailTab === "findings" ? 6 : 12));
		render();
		return true;
	}
	if (key.name === "pagedown" || str === " " || (key.ctrl && key.name === "d")) {
		ui.textScrollOffset += ui.detailTab === "findings" ? 6 : 12;
		render();
		return true;
	}
	if (key.name === "home") {
		if (ui.detailTab === "findings" && ui.textScrollOffset === 0) {
			ui.selectedFindingIndex = 0;
		} else if (ui.detailTab === "comments") {
			ui.selectedCommentIndex = 0;
		}
		ui.textScrollOffset = 0;
		render();
		return true;
	}
	if (key.name === "end") {
		if (ui.detailTab === "comments") {
			const count = detailFor(current)?.commentsSnapshot?.comments.length ?? 0;
			if (count > 0) ui.selectedCommentIndex = count - 1;
		}
		ui.textScrollOffset = Number.MAX_SAFE_INTEGER;
		render();
		return true;
	}
	if (str === "[" || str === "]") {
		const list = filteredRows();
		if (list.length === 0) return true;
		const curIdx = current ? list.findIndex((r) => r.ref.key === current.ref.key) : ui.selectedPrIndex;
		const baseIdx = curIdx >= 0 ? curIdx : Math.min(ui.selectedPrIndex, list.length - 1);
		const nextIdx = str === "[" ? baseIdx - 1 : baseIdx + 1;
		if (nextIdx < 0 || nextIdx >= list.length) {
			ui.statusMessage = `${DIM}${str === "[" ? "Already at first" : "Already at last"} PR (${baseIdx + 1}/${list.length}).${RESET}`;
			render();
			return true;
		}
		const nextRow = list[nextIdx]!;
		ui.selectedPrIndex = nextIdx;
		ui.activeDetailPrKey = nextRow.ref.key;
		ui.selectedFindingIndex = 0;
		ui.findingScrollOffset = 0;
		ui.selectedCommentIndex = 0;
		ui.textScrollOffset = 0;
		if (nextRow.ref.hasUnreadComments || nextRow.state?.hasUnreadComments) {
			void options.shepherd.markCommentsSeen(nextRow.ref.key, BACKGROUND_CONTEXT).catch(() => {});
		}
		void ensurePrWatch(nextRow.ref.key);
		ui.statusMessage = `${CYAN}PR ${nextIdx + 1}/${list.length}:${RESET} ${nextRow.ref.key} — ${truncatePlain(nextRow.ref.title, 50)}`;
		render();
		void refreshDetail();
		if (ui.detailTab === "changes") {
			void refreshPrDiff(nextRow.ref.key);
			void refreshWorktreeChanges(nextRow.ref.key);
		} else if (ui.detailTab === "draft" && pendingApprovalFor(nextRow)?.kind === "push") {
			void refreshWorktreeChanges(nextRow.ref.key);
		}
		return true;
	}
	const curDetailForAction = detailFor(current);
	const commentList = curDetailForAction?.commentsSnapshot?.comments ?? [];
	const clampedCommentIdx = Math.max(0, Math.min(ui.selectedCommentIndex, Math.max(0, commentList.length - 1)));
	const selectedComment = ui.detailTab === "comments" ? commentList[clampedCommentIdx] : undefined;
	if (ui.detailTab === "comments" && current && selectedComment) {
		if (str === "w" || key.name === "return" || key.name === "enter") {
			const loc = selectedComment.path
				? `${selectedComment.path}${selectedComment.line ? `:${selectedComment.line}` : ""}`
				: `@${selectedComment.author}`;
			ui.promptState = {
				kind: "address-comment",
				label: `Address @${selectedComment.author} (${truncatePlain(loc, 36)}) [Enter for default]`,
				targetPrKey: current.ref.key,
				targetCommentId: selectedComment.id,
				value: "",
			};
			render();
			return true;
		}
		if (str === "R") {
			const targetLabel =
				selectedComment.kind === "review_comment"
					? `Reply to @${selectedComment.author} inline thread`
					: `Reply on PR #${current.ref.number}`;
			ui.promptState = {
				kind: "reply-comment",
				label: targetLabel,
				targetPrKey: current.ref.key,
				targetCommentId: selectedComment.id,
				value: "",
			};
			render();
			return true;
		}
		if (str === "d") {
			if (!selectedComment.threadId) {
				ui.statusMessage = `${YELLOW}Only inline GitHub review threads can be resolved/unresolved.${RESET}`;
				render();
				return true;
			}
			const verb = selectedComment.isResolved ? "Unresolving" : "Resolving";
			runAsyncAction(`${verb} review thread on ${current.ref.key}...`, async () => {
				const res = await options.shepherd.toggleReviewThreadResolved(
					current.ref.key,
					selectedComment.id,
					undefined,
					BACKGROUND_CONTEXT,
				);
				if (ui.detail && ui.detail.prKey === res.ref.key) {
					ui.detail = { ...ui.detail, commentsSnapshot: res.comments };
				}
				return `${GREEN}${res.isResolved ? "Resolved" : "Unresolved"} review thread on ${res.ref.key}.${RESET}`;
			});
			return true;
		}
		if (str === "y") {
			const header = selectedComment.path
				? `@${selectedComment.author} (${selectedComment.path}${selectedComment.line ? `:${selectedComment.line}` : ""})`
				: `@${selectedComment.author}`;
			const textToCopy = `${header}\n\n${selectedComment.body}${selectedComment.url ? `\n\n${selectedComment.url}` : ""}`;
			const res = copyToClipboard(textToCopy);
			ui.statusMessage = res.ok
				? `${GREEN}Copied comment from @${selectedComment.author} to clipboard.${RESET}`
				: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
			render();
			return true;
		}
		if (str === "O" && selectedComment.path) {
			const worktreePath = current.state?.worktreePath || current.ref.worktreePath;
			if (!worktreePath || !fs.existsSync(worktreePath)) {
				ui.statusMessage = `${YELLOW}Worktree not prepared yet for ${current.ref.key} — start a review first (r).${RESET}`;
				render();
				return true;
			}
			const absPath = resolveWorktreeFilePath(worktreePath, selectedComment.path);
			if (!absPath || !fs.existsSync(absPath)) {
				ui.statusMessage = `${RED}File not found in worktree: ${selectedComment.path}${RESET}`;
				render();
				return true;
			}
			const locLabel = selectedComment.line ? `${selectedComment.path}:${selectedComment.line}` : selectedComment.path;
			openPathInEditor(absPath, locLabel, selectedComment.line);
			return true;
		}
	}
	if (
		(key.name === "return" || key.name === "enter" || str === "w") &&
		ui.detailTab === "findings" &&
		current &&
		curDetailForAction?.findings[ui.selectedFindingIndex]
	) {
		const finding = curDetailForAction.findings[ui.selectedFindingIndex]!;
		ui.promptState = {
			kind: "answer-finding",
			label: `Answer ${finding.id} (${truncatePlain(finding.title, 45)})`,
			targetPrKey: current.ref.key,
			targetFindingId: finding.id,
			value: "",
		};
		render();
		return true;
	}
	if (str === "d" && ui.detailTab === "findings" && current && curDetailForAction?.findings[ui.selectedFindingIndex]) {
		const finding = curDetailForAction.findings[ui.selectedFindingIndex]!;
		const nextStatus: FindingStatus =
			finding.status === "open" ? "dismissed" : finding.status === "dismissed" ? "resolved" : "open";
		runAsyncAction(`Marking ${finding.id} as ${nextStatus}...`, async () => {
			await options.shepherd.updateFindingStatus(current.ref.key, finding.id, nextStatus, BACKGROUND_CONTEXT);
			return `${GREEN}Updated finding ${finding.id} -> ${nextStatus}.${RESET}`;
		});
		return true;
	}
	if (str === "y" && ui.detailTab === "findings" && current && curDetailForAction?.findings[ui.selectedFindingIndex]) {
		const finding = curDetailForAction.findings[ui.selectedFindingIndex]!;
		const md = formatFindingMarkdown(finding, { prKey: current.ref.key, prUrl: current.ref.url });
		const res = copyToClipboard(md);
		ui.statusMessage = res.ok
			? `${GREEN}Copied finding ${finding.id} Markdown to clipboard (${md.length} chars).${RESET}`
			: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
		render();
		return true;
	}
	if (str === "y" && ui.detailTab === "draft" && current) {
		const pending = pendingApprovalFor(current);
		if (pending) {
			const md = formatApprovalMarkdown(pending);
			const res = copyToClipboard(md);
			ui.statusMessage = res.ok
				? `${GREEN}Copied approval draft for ${current.ref.key} to clipboard (${md.length} chars).${RESET}`
				: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
			render();
			return true;
		}
	}
	if (str === "O" && ui.detailTab === "findings" && current && curDetailForAction?.findings[ui.selectedFindingIndex]) {
		const finding = curDetailForAction.findings[ui.selectedFindingIndex]!;
		const worktreePath = current.state?.worktreePath || current.ref.worktreePath;
		if (!worktreePath || !fs.existsSync(worktreePath)) {
			ui.statusMessage = `${YELLOW}Worktree not prepared yet for ${current.ref.key} — start a review first (r).${RESET}`;
			render();
			return true;
		}
		if (!finding.file) {
			const inv = buildEditorInvocation(worktreePath);
			if (inv.mode === "gui") {
				openPathInEditor(worktreePath, current.ref.key);
			} else {
				ui.statusMessage = `${YELLOW}Finding ${finding.id} has no file path; open a file-anchored finding or set PR_SHEPHERD_EDITOR=cursor.${RESET}`;
				render();
			}
			return true;
		}
		const absPath = resolveWorktreeFilePath(worktreePath, finding.file);
		if (!absPath || !fs.existsSync(absPath)) {
			ui.statusMessage = `${RED}File not found in worktree: ${finding.file}${RESET}`;
			render();
			return true;
		}
		const locLabel = finding.line ? `${finding.file}:${finding.line}` : finding.file;
		openPathInEditor(absPath, locLabel, finding.line);
		return true;
	}
	if (str === "P" && ui.detailTab === "findings" && current && curDetailForAction?.findings[ui.selectedFindingIndex]) {
		const finding = curDetailForAction.findings[ui.selectedFindingIndex]!;
		runAsyncAction(`Drafting approval-gated GitHub review for ${finding.id} on ${current.ref.key}...`, async () => {
			const res = await options.shepherd.draftReviewForPr(
				current.ref.key,
				{ findingId: finding.id },
				BACKGROUND_CONTEXT,
			);
			return `${CYAN}Agent drafting GitHub comment for ${res.findingId} on ${res.ref.key} (${res.mode}) — check 2:Approval to approve/edit.${RESET}`;
		});
		return true;
	}
	return false;
}
