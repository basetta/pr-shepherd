import fs from "node:fs";
import type readline from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { formatFindingMarkdown } from "../../export.ts";
import { openExternalUrl } from "../../git.ts";
import { buildEditorInvocation, copyToClipboard, resolveWorktreeFilePath } from "../../notify.ts";
import type { FindingStatus } from "../../state.ts";
import { CYAN, DIM, GREEN, RED, RESET, truncatePlain, YELLOW } from "../ansi.ts";
import type { RepoDetailTab } from "../types.ts";
import type { TuiContext } from "./context.ts";

export function handleRepoDetailKey(ctx: TuiContext, str: string, key: readline.Key): boolean {
	const {
		activeRepoForDetail,
		editPendingApprovalInEditor,
		ensurePrWatch,
		ensureRepoRunWatch,
		filteredRows,
		loadSkillsForRepo,
		openPathInEditor,
		openSkillPicker,
		openWorktreeShell,
		options,
		refreshDetail,
		refreshRepoRunDetail,
		render,
		runAsyncAction,
		runsForRepo,
		selectedRepoRun,
		stopRepoRunWatch,
		ui,
	} = ctx;
	const activeRepo = activeRepoForDetail();
	const rPrs = activeRepo ? ui.rows.filter((r) => r.ref.ownerRepo === activeRepo.ownerRepo) : [];
	const rRuns = runsForRepo(activeRepo?.ownerRepo);
	const rSkills = activeRepo ? (ui.repoSkillsCache.get(activeRepo.ownerRepo) ?? []) : [];
	const activeRun = selectedRepoRun();
	const activeDetail = activeRun && ui.repoRunDetail?.runId === activeRun.ref.id ? ui.repoRunDetail : undefined;

	if (key.name === "escape" && ui.repoDetailSearchQuery.trim()) {
		ui.repoDetailSearchQuery = "";
		ui.repoDetailSearchMatchIdx = 0;
		ui.statusMessage = "Cleared in-tab search.";
		render();
		return true;
	}
	if (key.name === "escape" || key.name === "left" || str === "h" || str === "b" || str === "q") {
		ui.repoDetailSearchQuery = "";
		ui.repoDetailSearchMatchIdx = 0;
		ui.pendingRepoDiffJumpFile = undefined;
		void stopRepoRunWatch();
		ui.mode = ui.repoDetailReturnMode;
		render();
		return true;
	}
	if (str === "/" && ui.repoDetailTab !== "prs" && ui.repoDetailTab !== "skills") {
		ui.promptState = {
			kind: "detail-search",
			label: `Search in ${ui.repoDetailTab}`,
			previousValue: ui.repoDetailSearchQuery,
			value: ui.repoDetailSearchQuery,
			cursor: ui.repoDetailSearchQuery.length,
		};
		render();
		return true;
	}
	if ((str === "n" || str === "N") && ui.repoDetailSearchQuery.trim()) {
		const matches = ui.lastRepoDetailLinesMeta.matchLines;
		if (matches.length === 0) {
			ui.statusMessage = `${YELLOW}No matches for "${ui.repoDetailSearchQuery.trim()}" in this tab.${RESET}`;
			render();
			return true;
		}
		const delta = str === "n" ? 1 : -1;
		ui.repoDetailSearchMatchIdx = (ui.repoDetailSearchMatchIdx + delta + matches.length) % matches.length;
		const targetLine = matches[ui.repoDetailSearchMatchIdx]!;
		ui.repoDetailScrollOffset = Math.max(0, targetLine - 2);
		ui.statusMessage = `${YELLOW}Match ${ui.repoDetailSearchMatchIdx + 1}/${matches.length} for "${ui.repoDetailSearchQuery.trim()}"${RESET} ${DIM}(n/N: next/prev · Esc: clear)${RESET}`;
		render();
		return true;
	}
	if (str === "{" || str === "}") {
		const sections = ui.lastRepoDetailLinesMeta.sectionLines;
		if (sections.length === 0) {
			ui.statusMessage = `${DIM}No sections to jump in ${ui.repoDetailTab}.${RESET}`;
			render();
			return true;
		}
		const target =
			str === "}"
				? (sections.find((s) => s.line > ui.repoDetailScrollOffset) ?? sections[0]!)
				: ([...sections].reverse().find((s) => s.line < ui.repoDetailScrollOffset) ?? sections[sections.length - 1]!);
		ui.repoDetailScrollOffset = Math.max(0, target.line);
		ui.statusMessage = `${CYAN}Jumped to ${target.label}${RESET} ${DIM}({ / }: prev/next)${RESET}`;
		render();
		return true;
	}
	const repoTabOrder: readonly RepoDetailTab[] = ["prs", "runs", "approval", "live", "changes", "skills"];
	if (key.name === "tab") {
		const delta = key.shift ? -1 : 1;
		ui.repoDetailTab =
			repoTabOrder[(repoTabOrder.indexOf(ui.repoDetailTab) + delta + repoTabOrder.length) % repoTabOrder.length]!;
		ui.repoDetailScrollOffset = 0;
		render();
		if (
			ui.repoDetailTab === "runs" ||
			ui.repoDetailTab === "approval" ||
			ui.repoDetailTab === "live" ||
			ui.repoDetailTab === "changes"
		) {
			void refreshRepoRunDetail();
		}
		return true;
	}
	if (str >= "1" && str <= "6") {
		ui.repoDetailTab = repoTabOrder[Number(str) - 1]!;
		ui.repoDetailScrollOffset = 0;
		render();
		if (
			ui.repoDetailTab === "runs" ||
			ui.repoDetailTab === "approval" ||
			ui.repoDetailTab === "live" ||
			ui.repoDetailTab === "changes"
		) {
			void refreshRepoRunDetail();
		} else if (ui.repoDetailTab === "skills" && activeRepo) {
			void loadSkillsForRepo(activeRepo.ownerRepo);
		}
		return true;
	}
	if (str === "n" && activeRepo) {
		openSkillPicker(activeRepo.ownerRepo, "repo-detail");
		return true;
	}
	if ((str === "[" || str === "]") && rRuns.length > 1) {
		const delta = str === "[" ? -1 : 1;
		ui.repoDetailRunIndex = (ui.repoDetailRunIndex + delta + rRuns.length) % rRuns.length;
		ui.repoDetailFindingIndex = 0;
		ui.repoDetailScrollOffset = 0;
		const nextRun = rRuns[ui.repoDetailRunIndex];
		ui.statusMessage = nextRun ? `${CYAN}Switched to repo run ${nextRun.ref.id}.${RESET}` : ui.statusMessage;
		render();
		void refreshRepoRunDetail(nextRun?.ref.id);
		void ensureRepoRunWatch(nextRun?.ref.id);
		return true;
	}
	if (ui.repoDetailTab === "prs") {
		if (key.name === "up" || str === "k") {
			ui.repoDetailPrIndex = Math.max(0, ui.repoDetailPrIndex - 1);
			render();
			return true;
		}
		if (key.name === "down" || str === "j") {
			ui.repoDetailPrIndex = Math.min(Math.max(0, rPrs.length - 1), ui.repoDetailPrIndex + 1);
			render();
			return true;
		}
		if (key.name === "return" || key.name === "enter" || key.name === "right" || str === "l") {
			const chosenPr = rPrs[Math.max(0, Math.min(ui.repoDetailPrIndex, rPrs.length - 1))];
			if (chosenPr) {
				const prIdx = filteredRows().findIndex((r) => r.ref.key === chosenPr.ref.key);
				if (prIdx >= 0) {
					ui.selectedPrIndex = prIdx;
				} else {
					ui.filterMode = "all";
					ui.statusFilter = "all";
					ui.repoFilter = undefined;
					const allIdx = ui.rows.findIndex((r) => r.ref.key === chosenPr.ref.key);
					if (allIdx >= 0) ui.selectedPrIndex = allIdx;
				}
				ui.prDetailReturnMode = "repo-detail";
				ui.mode = "detail";
				ui.activeDetailPrKey = chosenPr.ref.key;
				ui.detailTab = "findings";
				ui.selectedFindingIndex = 0;
				ui.findingScrollOffset = 0;
				ui.textScrollOffset = 0;
				void ensurePrWatch(chosenPr.ref.key);
				render();
				void refreshDetail();
			}
			return true;
		}
		return true;
	}
	if (ui.repoDetailTab === "skills") {
		if (key.name === "up" || str === "k") {
			ui.repoDetailSkillIndex = Math.max(0, ui.repoDetailSkillIndex - 1);
			render();
			return true;
		}
		if (key.name === "down" || str === "j") {
			ui.repoDetailSkillIndex = Math.min(Math.max(0, rSkills.length - 1), ui.repoDetailSkillIndex + 1);
			render();
			return true;
		}
		if (str === "r" && activeRepo) {
			runAsyncAction(`Reloading skills for ${activeRepo.ownerRepo}...`, async () => {
				const loaded = await loadSkillsForRepo(activeRepo.ownerRepo);
				return `${GREEN}Discovered ${loaded.length} skill(s) for ${activeRepo.ownerRepo}.${RESET}`;
			});
			return true;
		}
		if ((key.name === "return" || key.name === "enter") && activeRepo) {
			const chosenSkill = rSkills[Math.max(0, Math.min(ui.repoDetailSkillIndex, rSkills.length - 1))];
			if (chosenSkill) {
				ui.promptState = {
					kind: "repo-run-prompt",
					label: `Task for ${activeRepo.ownerRepo} [${chosenSkill.name}]`,
					targetOwnerRepo: activeRepo.ownerRepo,
					targetSkills: [chosenSkill.name],
					value: "",
				};
				render();
			}
			return true;
		}
		return true;
	}
	// Scrolling & finding navigation for runs/approval/live/changes
	if (key.name === "up" || str === "k") {
		if (
			ui.repoDetailTab === "runs" &&
			(activeDetail?.state?.findings.length ?? 0) > 0 &&
			ui.repoDetailScrollOffset === 0
		) {
			ui.repoDetailFindingIndex = Math.max(0, ui.repoDetailFindingIndex - 1);
		} else {
			ui.repoDetailScrollOffset = Math.max(0, ui.repoDetailScrollOffset - 1);
		}
		render();
		return true;
	}
	if (key.name === "down" || str === "j") {
		const findingsLen = activeDetail?.state?.findings.length ?? 0;
		if (ui.repoDetailTab === "runs" && findingsLen > 0 && ui.repoDetailFindingIndex < findingsLen - 1) {
			ui.repoDetailFindingIndex += 1;
		} else {
			ui.repoDetailScrollOffset += 1;
		}
		render();
		return true;
	}
	if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
		ui.repoDetailScrollOffset = Math.max(0, ui.repoDetailScrollOffset - 12);
		render();
		return true;
	}
	if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
		ui.repoDetailScrollOffset += 12;
		render();
		return true;
	}
	if (key.name === "home") {
		ui.repoDetailScrollOffset = 0;
		ui.repoDetailFindingIndex = 0;
		render();
		return true;
	}
	if (ui.repoDetailTab === "runs" && activeRun && (key.name === "return" || key.name === "enter" || str === "w")) {
		const findings = activeDetail?.state?.findings ?? [];
		const target = findings[Math.max(0, Math.min(ui.repoDetailFindingIndex, findings.length - 1))];
		if (target) {
			ui.promptState = {
				kind: "answer-repo-finding",
				label: `Reply to ${target.id} (${truncatePlain(target.title, 40)})`,
				targetRunId: activeRun.ref.id,
				targetFindingId: target.id,
				value: "",
			};
			render();
		}
		return true;
	}
	if (ui.repoDetailTab === "changes" && str === "w") {
		ui.diffLayout = ui.diffLayout === "unified" ? "side-by-side" : "unified";
		ui.statusMessage =
			ui.diffLayout === "side-by-side"
				? `${CYAN}Diff layout: Side-by-Side${RESET}`
				: `${CYAN}Diff layout: Unified${RESET}`;
		render();
		return true;
	}
	if (str === "!" && activeRun) {
		if (!activeRun.ref.worktreePath || !fs.existsSync(activeRun.ref.worktreePath)) {
			ui.statusMessage = `${YELLOW}Worktree not found for ${activeRun.ref.id}.${RESET}`;
			render();
			return true;
		}
		openWorktreeShell(activeRun.ref.worktreePath, `${activeRun.ref.ownerRepo}#${activeRun.ref.id}`);
		return true;
	}
	if (str === "s" && activeRun) {
		ui.promptState = {
			kind: "steer-repo-run",
			label: `Steer repo run ${activeRun.ref.id}`,
			targetRunId: activeRun.ref.id,
			value: "",
		};
		render();
		return true;
	}
	if (str === "K" && activeRun) {
		ui.promptState = {
			kind: "confirm-abort-repo-run",
			label: `Abort repo run ${activeRun.ref.id}?`,
			targetRunId: activeRun.ref.id,
			value: "",
		};
		render();
		return true;
	}
	if (str === "X" && activeRun) {
		ui.promptState = {
			kind: "confirm-delete-repo-run",
			label: `Delete repo run ${activeRun.ref.id} and remove its worktree?`,
			targetRunId: activeRun.ref.id,
			value: "",
		};
		render();
		return true;
	}
	if (ui.repoDetailTab === "runs" && activeRun && str === "d") {
		const findings = activeDetail?.state?.findings ?? [];
		const target = findings[Math.max(0, Math.min(ui.repoDetailFindingIndex, findings.length - 1))];
		if (target && typeof options.shepherd.updateRepoFindingStatus === "function") {
			const nextStatus: FindingStatus =
				target.status === "open" ? "dismissed" : target.status === "dismissed" ? "resolved" : "open";
			runAsyncAction(`Marking ${target.id} as ${nextStatus}...`, async () => {
				await options.shepherd.updateRepoFindingStatus(activeRun.ref.id, target.id, nextStatus, BACKGROUND_CONTEXT);
				return `${GREEN}Updated finding ${target.id} -> ${nextStatus}.${RESET}`;
			});
		}
		return true;
	}
	if (ui.repoDetailTab === "runs" && activeRun && str === "D") {
		const findings = activeDetail?.state?.findings ?? [];
		const target = findings[Math.max(0, Math.min(ui.repoDetailFindingIndex, findings.length - 1))];
		ui.pendingRepoDiffJumpFile = target?.file;
		ui.repoDetailTab = "changes";
		ui.repoDetailScrollOffset = 0;
		render();
		void refreshRepoRunDetail(activeRun.ref.id);
		return true;
	}
	if (str === "O" && activeRepo) {
		const worktreePath = activeRun?.ref.worktreePath;
		const hasWorktree = Boolean(worktreePath && fs.existsSync(worktreePath));
		if (ui.repoDetailTab === "runs" && activeRun) {
			const findings = activeDetail?.state?.findings ?? [];
			const target = findings[Math.max(0, Math.min(ui.repoDetailFindingIndex, findings.length - 1))];
			if (target?.file) {
				const baseDir = hasWorktree ? worktreePath! : activeRepo.localPath;
				const absPath = resolveWorktreeFilePath(baseDir, target.file);
				if (!absPath || !fs.existsSync(absPath)) {
					ui.statusMessage = `${RED}File not found: ${target.file}${RESET}`;
					render();
					return true;
				}
				const locLabel = target.line ? `${target.file}:${target.line}` : target.file;
				openPathInEditor(absPath, locLabel, target.line);
				return true;
			}
		}
		const dirToOpen = hasWorktree ? worktreePath! : activeRepo.localPath;
		if (!dirToOpen || !fs.existsSync(dirToOpen)) {
			ui.statusMessage = `${YELLOW}Repository path not found on disk.${RESET}`;
			render();
			return true;
		}
		const inv = buildEditorInvocation(dirToOpen);
		if (inv.mode === "gui") {
			openPathInEditor(dirToOpen, activeRun ? `${activeRepo.ownerRepo}#${activeRun.ref.id}` : activeRepo.ownerRepo);
		} else {
			ui.statusMessage = `${YELLOW}Select a file-anchored finding in 2:Runs & Report with O, or set PR_SHEPHERD_EDITOR=cursor.${RESET}`;
			render();
		}
		return true;
	}
	if (str === "o" && activeRepo) {
		const targetUrl =
			activeDetail?.state?.createdPr?.url ||
			activeRun?.ref.createdPrUrl ||
			`https://github.com/${activeRepo.ownerRepo}`;
		runAsyncAction(`Opening ${targetUrl} in browser...`, async () => {
			await openExternalUrl(targetUrl);
			return `${GREEN}Opened ${targetUrl}${RESET}`;
		});
		return true;
	}
	if (str === "y" && ui.repoDetailTab === "runs" && activeRun) {
		const findings = activeDetail?.state?.findings ?? [];
		const target = findings[Math.max(0, Math.min(ui.repoDetailFindingIndex, findings.length - 1))];
		if (target) {
			const md = formatFindingMarkdown(target, {
				prKey: `${activeRun.ref.ownerRepo} (${activeRun.ref.id})`,
				prUrl: activeDetail?.state?.createdPr?.url || activeRun.ref.createdPrUrl,
			});
			const clip = copyToClipboard(md);
			ui.statusMessage = clip.ok
				? `${GREEN}Copied finding ${target.id} Markdown to clipboard.${RESET}`
				: `${RED}${clip.error ?? "Clipboard copy failed."}${RESET}`;
			render();
			return true;
		}
	}
	if ((str === "y" || str === "Y") && activeRun) {
		runAsyncAction(`Exporting Markdown for ${activeRun.ref.id}...`, async () => {
			const { markdown } = await options.shepherd.exportRepoRunMarkdown(activeRun.ref.id, BACKGROUND_CONTEXT);
			const clip = copyToClipboard(markdown);
			return clip.ok
				? `${GREEN}Copied repo run ${activeRun.ref.id} Markdown (${markdown.length} chars) to clipboard.${RESET}`
				: `${RED}${clip.error ?? "Clipboard copy failed."}${RESET}`;
		});
		return true;
	}
	if (str === "a" && activeRun) {
		const pending =
			activeDetail?.pendingApproval ??
			ui.pendingApprovals.find((p) => p.conversationId === activeRun.ref.conversationId);
		if (pending) {
			runAsyncAction(`Approving PR creation for ${activeRun.ref.id}...`, async () => {
				const res = await options.shepherd.decideApproval(String(pending.taskId), { allow: true }, BACKGROUND_CONTEXT);
				return `${GREEN}Approved PR creation for ${res.approval.prKey} (${res.result}).${RESET}`;
			});
		} else {
			ui.statusMessage = `${DIM}No pending PR creation approval for ${activeRun.ref.id}.${RESET}`;
			render();
		}
		return true;
	}
	if (str === "e" && activeRun) {
		const pending =
			activeDetail?.pendingApproval ??
			ui.pendingApprovals.find((p) => p.conversationId === activeRun.ref.conversationId);
		if (pending) {
			editPendingApprovalInEditor(pending);
		} else {
			ui.statusMessage = `${DIM}No pending PR creation approval to edit for ${activeRun.ref.id}.${RESET}`;
			render();
		}
		return true;
	}
	if (str === "x" && activeRun) {
		const pending =
			activeDetail?.pendingApproval ??
			ui.pendingApprovals.find((p) => p.conversationId === activeRun.ref.conversationId);
		if (pending) {
			ui.promptState = {
				kind: "reject",
				label: `Reject PR creation for ${activeRun.ref.id} (optional feedback)`,
				targetTaskId: String(pending.taskId),
				value: "",
			};
			render();
		} else {
			ui.statusMessage = `${DIM}No pending PR creation approval to reject for ${activeRun.ref.id}.${RESET}`;
			render();
		}
		return true;
	}
	return true;
}
