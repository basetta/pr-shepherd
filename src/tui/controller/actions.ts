import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { isBudgetExceededError } from "../../extension.ts";
import { buildEditorInvocation, sendDesktopNotification, spawnDetachedEditor } from "../../notify.ts";
import type { PendingApproval } from "../../shepherd.ts";
import type { ReviewEvent } from "../../state.ts";
import { BOLD, CYAN, DIM, ESC, GREEN, RED, RESET, stripAnsi, YELLOW } from "../ansi.ts";
import type { TuiContext } from "../handlers/context.ts";

export function recordLocalEvent(ctx: TuiContext, msg: string) {
	const { ui } = ctx;

	const clean = stripAnsi(msg)
		.replace(/[\r\n]+/g, " ")
		.trim();
	if (!clean) return;
	ui.localEventLog.push({ at: Date.now(), message: clean });
	if (ui.localEventLog.length > 200) {
		ui.localEventLog.splice(0, ui.localEventLog.length - 200);
	}
}

export function notifyIfEnabled(ctx: TuiContext, title: string, message: string) {
	const { output, ui } = ctx;

	if (!ui.notifyEnabled) return;
	sendDesktopNotification({
		title,
		message,
		bell: output.isTTY,
		writeBell: () => {
			if (output.isTTY) output.write("\x07");
		},
	});
}

export function runAsyncAction(ctx: TuiContext, label: string, fn: () => Promise<string>) {
	const { recordLocalEvent, refreshData, render, syncActivityTimers, ui } = ctx;

	ui.busyAction = true;
	ui.statusMessage = label;
	syncActivityTimers();
	render();
	void fn()
		.then((msg) => {
			ui.statusMessage = msg;
			recordLocalEvent(msg);
		})
		.catch((err) => {
			const errMsg = `${RED}Error: ${err instanceof Error ? err.message : String(err)}${RESET}`;
			ui.statusMessage = errMsg;
			recordLocalEvent(errMsg);
		})
		.finally(() => {
			ui.busyAction = false;
			syncActivityTimers();
			void refreshData();
		});
}

export function startPrReview(ctx: TuiContext, targetKey: string, label: string, successVerb = "Queued review") {
	const { options, recordLocalEvent, refreshData, render, syncActivityTimers, ui } = ctx;

	ui.busyAction = true;
	ui.statusMessage = label;
	syncActivityTimers();
	render();
	void options.shepherd
		.reviewPrNow(targetKey, BACKGROUND_CONTEXT)
		.then((ref) => {
			const msg = `${CYAN}${successVerb} for ${ref.key} @ ${ref.headSha.slice(0, 8)}.${RESET}`;
			ui.statusMessage = msg;
			recordLocalEvent(msg);
		})
		.catch((err) => {
			if (isBudgetExceededError(err)) {
				const reason = err.check.reason ?? "Budget limit reached";
				ui.promptState = {
					kind: "confirm-budget-override",
					label: `${reason} — force review ${targetKey} anyway?`,
					targetPrKey: targetKey,
					value: "",
				};
				ui.statusMessage = `${YELLOW}${reason}. Press y to override once, or B to adjust limits.${RESET}`;
				recordLocalEvent(`Budget guardrail paused manual review for ${targetKey}: ${reason}`);
			} else {
				const errMsg = `${RED}Error: ${err instanceof Error ? err.message : String(err)}${RESET}`;
				ui.statusMessage = errMsg;
				recordLocalEvent(errMsg);
			}
		})
		.finally(() => {
			ui.busyAction = false;
			syncActivityTimers();
			void refreshData();
		});
}

export function openPathInEditor(ctx: TuiContext, targetPath: string, displayLabel: string, line?: number) {
	const { input, output, render, ui } = ctx;

	const invocation = buildEditorInvocation(targetPath, line);
	if (invocation.mode === "gui") {
		void spawnDetachedEditor(invocation)
			.then(() => {
				ui.statusMessage = `${GREEN}Opened ${displayLabel} in ${invocation.label}.${RESET}`;
				render();
			})
			.catch((err) => {
				ui.statusMessage = `${RED}Could not open ${invocation.label}: ${err instanceof Error ? err.message : String(err)}${RESET}`;
				render();
			});
		return;
	}

	// Terminal editor: suspend raw mode & alternate screen cleanly, then restore.
	if (input.isTTY) input.setRawMode(false);
	output.write(`${ESC}[?25h${ESC}[?1049l`);
	let editorErr: string | undefined;
	try {
		const res = spawnSync(invocation.cmd, [...invocation.args], { stdio: "inherit" });
		if (res.error) {
			editorErr = res.error.message;
		} else if (res.status !== 0 && res.status !== null) {
			editorErr = `${invocation.cmd} exited with status ${res.status}`;
		}
	} catch (e) {
		editorErr = e instanceof Error ? e.message : String(e);
	} finally {
		output.write(`${ESC}[?1049h${ESC}[?25l`);
		if (input.isTTY) input.setRawMode(true);
		input.resume();
	}

	ui.statusMessage = editorErr
		? `${RED}Editor error: ${editorErr}${RESET}`
		: `${GREEN}Closed ${invocation.label} (${displayLabel}).${RESET}`;
	render();
}

export function openWorktreeShell(ctx: TuiContext, worktreePath: string, prKey: string) {
	const { input, options, output, refreshData, refreshPrDiff, refreshWorktreeChanges, render, ui } = ctx;

	if (input.isTTY) input.setRawMode(false);
	output.write(`${ESC}[?25h${ESC}[?1049l`);
	let shellErr: string | undefined;
	try {
		if (options.spawnShell) {
			const res = options.spawnShell(worktreePath, prKey);
			if (res.error) shellErr = res.error.message;
			else if (res.status !== 0 && res.status !== null && res.status !== undefined) {
				shellErr = `shell exited with status ${res.status}`;
			}
		} else {
			const shellBin =
				process.platform === "win32"
					? process.env.ComSpec?.trim() || "cmd.exe"
					: process.env.SHELL?.trim() || "/bin/sh";
			output.write(
				`\n${CYAN}${BOLD}PR Shepherd${RESET} — interactive shell in ${BOLD}${prKey}${RESET} (${worktreePath})\n${DIM}Type 'exit' or press Ctrl+D to return to PR Shepherd.${RESET}\n\n`,
			);
			const res = spawnSync(shellBin, [], {
				cwd: worktreePath,
				stdio: "inherit",
				env: {
					...process.env,
					PR_SHEPHERD_PR_KEY: prKey,
					PR_SHEPHERD_WORKTREE: worktreePath,
				},
			});
			if (res.error) shellErr = res.error.message;
			else if (res.status !== 0 && res.status !== null) {
				shellErr = `${path.basename(shellBin)} exited with status ${res.status}`;
			}
		}
	} catch (e) {
		shellErr = e instanceof Error ? e.message : String(e);
	} finally {
		output.write(`${ESC}[?1049h${ESC}[?25l`);
		if (input.isTTY) input.setRawMode(true);
		input.resume();
	}

	ui.statusMessage = shellErr
		? `${YELLOW}Shell returned (${prKey}): ${shellErr}${RESET}`
		: `${GREEN}Returned from shell in ${prKey}.${RESET}`;
	render();
	void refreshData();
	void refreshWorktreeChanges(prKey);
	if (ui.mode === "detail" && ui.detailTab === "changes" && ui.changesSubMode === "pr-diff") {
		void refreshPrDiff(prKey);
	}
}

export function editPendingApprovalInEditor(ctx: TuiContext, pending: PendingApproval) {
	const { input, options, output, render, runAsyncAction, ui } = ctx;

	const editorCmd = process.env.VISUAL?.trim() || process.env.EDITOR?.trim() || "vi";
	const tmpFile = path.join(os.tmpdir(), `pr-shepherd-approval-${pending.taskId}-${Date.now()}.md`);
	const initialContent =
		pending.kind === "create_pr"
			? [
					`# Title: ${pending.prTitle}`,
					`# Branch: ${pending.branchName ?? ""}`,
					`# Commit: ${pending.commitMessage ?? pending.prTitle}`,
					`# Draft: ${pending.prDraft ? "true" : "false"}`,
					"# Edit PR title, branch, commit message, draft flag, or Markdown body below.",
					"",
					pending.body,
					"",
				].join("\n")
			: pending.kind === "push"
				? [
						`# Edit commit message for push to origin/${pending.headRef ?? "(branch)"}`,
						"# Lines starting with '#' are ignored. Save empty file to cancel.",
						pending.commitMessage ?? "",
						"",
					].join("\n")
				: [
						`# Event: ${pending.event}`,
						"# Allowed events: COMMENT | APPROVE | REQUEST_CHANGES",
						"# Edit the review markdown below. Save an empty body to cancel.",
						"",
						pending.body,
						"",
					].join("\n");

	fs.writeFileSync(tmpFile, initialContent, "utf8");

	// Temporarily leave raw mode and alternate screen so $EDITOR owns the terminal cleanly
	if (input.isTTY) input.setRawMode(false);
	output.write(`${ESC}[?25h${ESC}[?1049l`);
	let edited: string | undefined;
	let editorErr: string | undefined;
	try {
		const parts = editorCmd.split(/\s+/).filter(Boolean);
		const res = spawnSync(parts[0]!, [...parts.slice(1), tmpFile], { stdio: "inherit" });
		if (res.error) {
			editorErr = res.error.message;
		} else if (res.status !== 0) {
			editorErr = `${editorCmd} exited with status ${res.status ?? 1}`;
		} else {
			edited = fs.readFileSync(tmpFile, "utf8");
		}
	} catch (e) {
		editorErr = e instanceof Error ? e.message : String(e);
	} finally {
		try {
			fs.unlinkSync(tmpFile);
		} catch {
			// ignore
		}
		output.write(`${ESC}[?1049h${ESC}[?25l`);
		if (input.isTTY) input.setRawMode(true);
		input.resume();
	}

	if (editorErr) {
		ui.statusMessage = `${RED}Editor error: ${editorErr}${RESET}`;
		render();
		return;
	}
	if (edited === undefined) {
		ui.statusMessage = "Edit cancelled.";
		render();
		return;
	}

	if (pending.kind === "create_pr") {
		let nextTitle = pending.prTitle;
		let nextBranch = pending.branchName;
		let nextCommit = pending.commitMessage;
		let nextDraft = Boolean(pending.prDraft);
		const bodyLines: string[] = [];
		for (const line of edited.split(/\r?\n/)) {
			const titleMatch = line.match(/^#\s*Title:\s*(.+)\s*$/i);
			if (titleMatch) {
				nextTitle = titleMatch[1]!.trim();
				continue;
			}
			const branchMatch = line.match(/^#\s*Branch:\s*(.+)\s*$/i);
			if (branchMatch) {
				nextBranch = branchMatch[1]!.trim();
				continue;
			}
			const commitMatch = line.match(/^#\s*Commit:\s*(.+)\s*$/i);
			if (commitMatch) {
				nextCommit = commitMatch[1]!.trim();
				continue;
			}
			const draftMatch = line.match(/^#\s*Draft:\s*(true|false)\s*$/i);
			if (draftMatch) {
				nextDraft = draftMatch[1]!.toLowerCase() === "true";
				continue;
			}
			if (line.startsWith("# Edit PR title")) continue;
			bodyLines.push(line);
		}
		const nextBody = bodyLines.join("\n").trim();
		if (!nextTitle) {
			ui.statusMessage = "PR creation edit cancelled (empty title).";
			render();
			return;
		}
		runAsyncAction(`Approving PR creation on ${pending.ownerRepo ?? pending.prKey}...`, async () => {
			const res = await options.shepherd.decideApproval(
				String(pending.taskId),
				{
					allow: true,
					overrideTitle: nextTitle,
					...(nextBranch ? { overrideBranchName: nextBranch } : {}),
					...(nextCommit ? { overrideCommitMessage: nextCommit } : {}),
					overrideBody: nextBody,
					overrideDraft: nextDraft,
				},
				BACKGROUND_CONTEXT,
			);
			return `${GREEN}Approved PR creation for ${res.approval.prKey} (${res.result}).${RESET}`;
		});
		return;
	}

	if (pending.kind === "push") {
		const nextMsg = edited
			.split(/\r?\n/)
			.filter((l) => !l.trimStart().startsWith("#"))
			.join("\n")
			.trim();
		if (!nextMsg) {
			ui.statusMessage = "Push approval edit cancelled (empty commit message).";
			render();
			return;
		}
		runAsyncAction(`Approving push on ${pending.prKey} with edited commit message...`, async () => {
			const res = await options.shepherd.decideApproval(
				String(pending.taskId),
				{ allow: true, overrideCommitMessage: nextMsg },
				BACKGROUND_CONTEXT,
			);
			return `${GREEN}Approved git push on ${res.approval.prKey} with edited commit message (${res.result}).${RESET}`;
		});
		return;
	}

	let nextEvent: ReviewEvent = pending.event === "PUSH" || pending.event === "CREATE_PR" ? "COMMENT" : pending.event;
	const bodyLines: string[] = [];
	for (const line of edited.split(/\r?\n/)) {
		const evMatch = line.match(/^#\s*Event:\s*(COMMENT|APPROVE|REQUEST_CHANGES)\s*$/i);
		if (evMatch) {
			nextEvent = evMatch[1]!.toUpperCase() as ReviewEvent;
			continue;
		}
		if (line.startsWith("# Allowed events:") || line.startsWith("# Edit the review markdown")) {
			continue;
		}
		bodyLines.push(line);
	}
	const nextBody = bodyLines.join("\n").trim();
	if (!nextBody && nextEvent !== "APPROVE") {
		ui.statusMessage = "Review approval edit cancelled (empty body).";
		render();
		return;
	}
	runAsyncAction(`Posting edited ${nextEvent} review on ${pending.prKey}...`, async () => {
		const res = await options.shepherd.decideApproval(
			String(pending.taskId),
			{ allow: true, overrideEvent: nextEvent, overrideBody: nextBody },
			BACKGROUND_CONTEXT,
		);
		return `${GREEN}Approved edited ${nextEvent} review on ${res.approval.prKey} (${res.result}).${RESET}`;
	});
}

export function launchRepoRun(
	ctx: TuiContext,
	ownerRepo: string,
	taskPrompt: string,
	skills: readonly string[],
	ignoreBudget = false,
) {
	const { openRepoDetail, options, runAsyncAction, ui } = ctx;

	runAsyncAction(`Starting repo agent on ${ownerRepo}...`, async () => {
		try {
			const started = await options.shepherd.startRepoRun(
				ownerRepo,
				{ prompt: taskPrompt, skills, ...(ignoreBudget ? { ignoreBudget: true } : {}) },
				BACKGROUND_CONTEXT,
			);
			openRepoDetail(ownerRepo, { tab: "live", runId: started.ref.id, returnMode: "repos" });
			return `${GREEN}Started repo run ${started.ref.id} on ${ownerRepo}${skills.length > 0 ? ` [${skills.join(", ")}]` : ""}.${RESET}`;
		} catch (err) {
			if (!ignoreBudget && isBudgetExceededError(err)) {
				ui.promptState = {
					kind: "confirm-repo-budget-override",
					label: `${err.check.reason ?? "Budget limit reached"}. Start repo run on ${ownerRepo} anyway?`,
					targetOwnerRepo: ownerRepo,
					targetPrompt: taskPrompt,
					targetSkills: [...skills],
					value: "",
				};
				return `${YELLOW}${err.check.reason ?? "Budget limit reached"} — confirm override [y/N].${RESET}`;
			}
			throw err;
		}
	});
}
