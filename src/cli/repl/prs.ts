import fs from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { MergeMethod } from "../../state.ts";
import { BOLD, CYAN, DIM, GREEN, RED, RESET, YELLOW } from "../colors.ts";
import { formatDurationMs } from "../format.ts";
import type { ReplContext } from "./context.ts";
import { watchConversationInteractive } from "./helpers.ts";

export async function handlePrCommand(ctx: ReplContext, cmd: string, rest: string[]): Promise<boolean> {
	const { shepherd, rl } = ctx;
	switch (cmd) {
		case "list":
		case "ls":
		case "prs": {
			const [rows, activity] = await Promise.all([
				shepherd.listPrs(BACKGROUND_CONTEXT),
				shepherd.getAgentActivity(BACKGROUND_CONTEXT),
			]);
			const now = Date.now();
			console.log(
				`${DIM}Working agents: ${activity.workingCount} | Awaiting approval: ${activity.awaitingApprovalCount}${activity.polling ? " | Poller: running" : ""}${RESET}`,
			);
			if (rows.length === 0) {
				console.log("No PRs tracked yet. Add a repo and run 'poll'.");
			} else {
				for (const row of rows) {
					const openFindings = row.state?.findings.filter((f) => f.status === "open").length ?? 0;
					const elapsed = row.busy && row.startedAt !== undefined ? ` ${formatDurationMs(now - row.startedAt)}` : "";
					const isApproved = Boolean(
						row.state?.postedReviews.some((r) => r.sha === row.ref.headSha && r.event === "APPROVE"),
					);
					const badge = row.busy
						? `${CYAN}WORKING${elapsed}${row.activity ? ` · ${row.activity}` : ""}${RESET}`
						: row.awaitingApproval
							? `${YELLOW}${row.approvalKind === "push" ? "AWAITING PUSH APPROVAL" : "AWAITING APPROVAL"}${RESET}`
							: isApproved
								? `${GREEN}${BOLD}APPROVED${RESET}`
								: `${GREEN}${(row.state?.status ?? "idle").toUpperCase()}${RESET}`;
					const ciOverall = row.ref.ciOverall ?? row.state?.ciStatus?.overall;
					const ciBadge =
						ciOverall === "fail"
							? ` ${RED}[CI:FAIL${row.ref.ciFailedCount ? `:${row.ref.ciFailedCount}` : ""}]${RESET}`
							: ciOverall === "pending"
								? ` ${YELLOW}[CI:PEND]${RESET}`
								: ciOverall === "pass"
									? ` ${GREEN}[CI:OK]${RESET}`
									: "";
					console.log(
						`  ${BOLD}#${row.ref.number}${RESET} ${row.ref.ownerRepo}  [${badge}]${ciBadge}  sha:${row.ref.headSha.slice(0, 7)}  findings:${openFindings}  ${row.ref.title}`,
					);
					if (row.busy && row.activityDetail) {
						console.log(`      ${DIM}↳ ${row.activityDetail}${RESET}`);
					}
				}
			}
			break;
		}

		case "open":
		case "browse": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: open <pr-number|owner/repo#number>");
				break;
			}
			const { ref, url } = await shepherd.openPr(id, BACKGROUND_CONTEXT);
			console.log(`${GREEN}Opened ${ref.key}:${RESET} ${url}`);
			break;
		}

		case "close":
		case "close-pr": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: close <pr-number|owner/repo#number> [--delete-branch] [comment]");
				break;
			}
			const tail = rest.slice(1);
			const deleteBranch = tail.includes("--delete-branch");
			const comment =
				tail
					.filter((t) => t !== "--delete-branch")
					.join(" ")
					.trim() || undefined;
			const { ref, output: resOut } = await shepherd.closePr(
				id,
				{ ...(comment ? { comment } : {}), ...(deleteBranch ? { deleteBranch } : {}) },
				BACKGROUND_CONTEXT,
			);
			console.log(
				`${YELLOW}Closed ${ref.key} on GitHub and removed from tracking.${RESET}${resOut ? ` ${DIM}(${resOut})${RESET}` : ""}`,
			);
			break;
		}

		case "merge":
		case "merge-pr": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: merge <pr> [--squash|--rebase|--merge] [--auto] [--delete-branch]");
				break;
			}
			const flags = rest.slice(1);
			const method: MergeMethod = flags.includes("--rebase")
				? "rebase"
				: flags.includes("--merge")
					? "merge"
					: "squash";
			const auto = flags.includes("--auto");
			const deleteBranch = flags.includes("--delete-branch");
			const res = await shepherd.mergePr(id, { method, auto, deleteBranch }, BACKGROUND_CONTEXT);
			console.log(
				`${GREEN}${res.mergedImmediately ? "Merged" : "Enabled auto-merge on"} ${res.ref.key} (${method}).${RESET}${res.output ? ` ${DIM}(${res.output})${RESET}` : ""}`,
			);
			break;
		}

		case "rebase": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: rebase <pr> [target-branch] [--agent-on-conflict]");
				break;
			}
			const tail = rest.slice(1);
			const askAgentOnConflict = tail.includes("--agent-on-conflict");
			const targetBranch = tail
				.find((t) => !t.startsWith("-"))
				?.replace(/^origin\//, "")
				.trim();
			const res = await shepherd.rebasePr(
				id,
				{ ...(targetBranch ? { targetBranch } : {}), askAgentOnConflict },
				BACKGROUND_CONTEXT,
			);
			if (res.result.status === "rebased") {
				console.log(
					`${GREEN}Rebased ${res.ref.key} onto origin/${res.targetBase} -> ${res.result.headSha.slice(0, 8)} (pushed with lease).${RESET}`,
				);
			} else if (res.result.status === "up_to_date") {
				console.log(`${DIM}${res.result.output}${RESET}`);
			} else {
				console.log(
					`${YELLOW}Rebase conflict on ${res.ref.key} (onto origin/${res.targetBase}):${RESET} ${res.result.conflictFiles?.join(", ") || res.result.output}${res.handedToAgent ? " (handed to agent)" : ""}`,
				);
			}
			break;
		}

		case "abort": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: abort <pr>");
				break;
			}
			const ref = await shepherd.abortPr(id, BACKGROUND_CONTEXT);
			console.log(`${YELLOW}Aborted active run/approval on ${ref.key}.${RESET}`);
			break;
		}

		case "reset": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: reset <pr>");
				break;
			}
			const ref = await shepherd.resetPrWorktree(id, BACKGROUND_CONTEXT);
			console.log(`${YELLOW}Discarded uncommitted worktree edits on ${ref.key}.${RESET}`);
			break;
		}

		case "comments": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: comments <pr-number|owner/repo#number>");
				break;
			}
			const { ref, comments } = await shepherd.getPrComments(id, { refresh: true }, BACKGROUND_CONTEXT);
			console.log(`\n${BOLD}${ref.key} — GitHub Comments & Reviews (${comments.comments.length})${RESET}`);
			if (comments.error) {
				console.log(`  ${RED}${comments.error}${RESET}`);
			}
			if (comments.comments.length === 0) {
				console.log(`  ${DIM}No comments or reviews yet.${RESET}\n`);
				break;
			}
			for (const c of comments.comments) {
				const ts = c.createdAt ? ` ${DIM}${c.createdAt}${RESET}` : "";
				const tag =
					c.kind === "review"
						? `[${c.state ?? "REVIEW"}]`
						: c.kind === "review_comment"
							? `[INLINE ${c.path ?? ""}${c.line ? `:${c.line}` : ""}]`
							: "[COMMENT]";
				const resolvedBadge = c.isResolved
					? ` ${GREEN}[RESOLVED]${RESET}`
					: c.isOutdated
						? ` ${DIM}[OUTDATED]${RESET}`
						: "";
				console.log(`  ${CYAN}${tag}${RESET}${resolvedBadge} @${c.author}${ts}`);
				for (const bodyLine of c.body.split("\n")) {
					console.log(`    ${bodyLine}`);
				}
			}
			console.log("");
			break;
		}

		case "export": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: export <pr-number|owner/repo#number> [file.md]");
				break;
			}
			const { ref, markdown } = await shepherd.exportPrMarkdown(id, BACKGROUND_CONTEXT);
			const outFile = rest[1];
			if (outFile) {
				const resolved = path.resolve(outFile);
				await fs.mkdir(path.dirname(resolved), { recursive: true });
				await fs.writeFile(resolved, markdown, "utf8");
				console.log(`${GREEN}Exported ${ref.key} review to ${resolved}${RESET}`);
			} else {
				console.log(`\n${markdown}`);
			}
			break;
		}

		case "diff":
		case "changes": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: diff <pr-number|owner/repo#number>");
				break;
			}
			const { ref, changes } = await shepherd.getAgentChanges(id, BACKGROUND_CONTEXT);
			const headerTag =
				changes.source === "worktree"
					? `${GREEN}${BOLD}UNPUSHED AGENT CHANGES${RESET}`
					: changes.source === "pushed_commit"
						? `${CYAN}${BOLD}LATEST AGENT-PUSHED COMMIT${RESET}`
						: `${DIM}NO AGENT CHANGES${RESET}`;
			console.log(`\n${BOLD}${ref.key}${RESET}  [${headerTag}]`);
			console.log(`${DIM}Worktree: ${changes.worktreePath}${RESET}`);
			if (changes.note) console.log(`${DIM}${changes.note}${RESET}`);
			if (changes.localCommits.length > 0) {
				console.log(`\n${YELLOW}${BOLD}Local unpushed commits:${RESET}`);
				for (const c of changes.localCommits) {
					console.log(`  ${YELLOW}${c.sha.slice(0, 8)}${RESET} ${c.subject}`);
				}
			}
			if (changes.diffStat) {
				console.log(`\n${BOLD}Summary:${RESET}\n${changes.diffStat}`);
			}
			if (changes.hasChanges && changes.diff.trim().length > 0) {
				console.log("");
				for (const rawLine of changes.diff.split("\n")) {
					if (rawLine.startsWith("diff --git ") || rawLine.startsWith("new file ")) {
						console.log(`${YELLOW}${BOLD}${rawLine}${RESET}`);
					} else if (rawLine.startsWith("+++ ") || rawLine.startsWith("--- ")) {
						console.log(`${BOLD}${rawLine}${RESET}`);
					} else if (rawLine.startsWith("@@ ")) {
						console.log(`${CYAN}${rawLine}${RESET}`);
					} else if (rawLine.startsWith("+")) {
						console.log(`${GREEN}${rawLine}${RESET}`);
					} else if (rawLine.startsWith("-")) {
						console.log(`${RED}${rawLine}${RESET}`);
					} else {
						console.log(rawLine);
					}
				}
			}
			console.log("");
			break;
		}

		case "review": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: review <pr-number|owner/repo#number>");
				break;
			}
			const ref = await shepherd.reviewPrNow(id, BACKGROUND_CONTEXT);
			console.log(`Submitted review run for ${ref.key} @ ${ref.headSha.slice(0, 8)}.`);
			break;
		}

		case "show": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: show <pr-number|owner/repo#number>");
				break;
			}
			const details = await shepherd.getPrDetails(id, BACKGROUND_CONTEXT);
			console.log(`\n${BOLD}${details.ref.key}: ${details.ref.title}${RESET}`);
			console.log(
				`URL: ${details.ref.url} | HEAD: ${details.ref.headSha.slice(0, 8)} | Reviewed: ${details.state?.lastReviewedSha?.slice(0, 8) ?? "none"}`,
			);
			console.log(`Worktree: ${details.ref.worktreePath}`);
			if (details.model) {
				console.log(`Model: ${details.model.provider}/${details.model.modelId}`);
			}
			if (details.state?.summary) {
				console.log(`\n${BOLD}Summary:${RESET}\n${details.state.summary}`);
			}
			if (details.state && details.state.findings.length > 0) {
				console.log(`\n${BOLD}Findings:${RESET}`);
				for (const f of details.state.findings) {
					const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
					console.log(
						`  - [${f.status}][${f.severity}] ${BOLD}${f.id}${RESET}: ${f.title}${loc}\n    ${DIM}${f.details}${RESET}`,
					);
					if (f.userResponse) {
						console.log(`    ${GREEN}Your answer:${RESET} ${f.userResponse}`);
					}
				}
			}
			if (details.state?.pushedCommits && details.state.pushedCommits.length > 0) {
				console.log(`\n${BOLD}Pushed Fix Commits:${RESET}`);
				for (const c of details.state.pushedCommits) {
					console.log(`  - ${GREEN}${c.sha.slice(0, 8)}${RESET} ${c.commitMessage}`);
				}
			}
			if (details.pendingApproval) {
				const header =
					details.pendingApproval.kind === "push"
						? `Pending Git Push Approval (origin/${details.pendingApproval.headRef ?? details.ref.headRef}):`
						: `Pending GitHub Review Approval [${details.pendingApproval.event}]:`;
				console.log(`\n${YELLOW}${BOLD}${header}${RESET}`);
				console.log(details.pendingApproval.body);
				console.log(`${DIM}Run 'approve ${details.ref.number}' or 'reject ${details.ref.number} <reason>'${RESET}`);
			}
			if (details.recentMessages.length > 0) {
				console.log(`\n${BOLD}Recent Transcript (last 6):${RESET}`);
				for (const m of details.recentMessages.slice(-6)) {
					const preview = m.text.length > 300 ? `${m.text.slice(0, 300)}...` : m.text;
					console.log(`  ${DIM}${m.role}:${RESET} ${preview}`);
				}
			}
			console.log("");
			break;
		}

		case "answer": {
			const prId = rest[0];
			const findingId = rest[1];
			const reply = rest.slice(2).join(" ").trim();
			if (!prId || !findingId || !reply) {
				console.log("Usage: answer <pr-number> <finding-id> <your answer>");
				break;
			}
			const res = await shepherd.answerFinding(prId, findingId, reply, BACKGROUND_CONTEXT);
			console.log(
				`${GREEN}Answered ${res.findingId} on ${res.ref.key} — agent started working (${res.delivery}).${RESET}`,
			);
			break;
		}

		case "steer": {
			const id = rest[0];
			const msg = rest.slice(1).join(" ").trim();
			if (!id || !msg) {
				console.log("Usage: steer <pr-number> <instruction or follow-up>");
				break;
			}
			const { ref, mode } = await shepherd.steerPr(id, msg, BACKGROUND_CONTEXT);
			console.log(`${GREEN}Sent (${mode}) to ${ref.key}.${RESET}`);
			break;
		}

		case "fork": {
			const id = rest[0];
			const question = rest.slice(1).join(" ").trim();
			if (!id || !question) {
				console.log("Usage: fork <pr-number> <side-investigation question>");
				break;
			}
			console.log(`${DIM}Forking PR conversation and waiting for side-investigation answer...${RESET}`);
			const res = await shepherd.forkPr(id, question, BACKGROUND_CONTEXT);
			console.log(`\n${BOLD}Fork ${res.forkConversationId} (from ${res.ref.key}):${RESET}\n${res.answer}\n`);
			break;
		}

		case "watch": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: watch <pr-number>");
				break;
			}
			await watchConversationInteractive(shepherd, id, rl);
			break;
		}
		default:
			return false;
	}
	return true;
}
