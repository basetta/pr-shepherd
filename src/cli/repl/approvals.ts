import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { BOLD, CYAN, DIM, GREEN, RED, RESET, YELLOW } from "../colors.ts";
import type { ReplContext } from "./context.ts";

export async function handleApprovalCommand(ctx: ReplContext, cmd: string, rest: string[]): Promise<boolean> {
	const { shepherd } = ctx;
	switch (cmd) {
		case "approvals": {
			const pending = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
			if (pending.length === 0) {
				console.log("No pending review, git push, or PR creation approvals.");
			} else {
				for (const a of pending) {
					if (a.kind === "create_pr") {
						const target = a.ownerRepo ?? a.prKey;
						const idHint = a.runId ?? String(a.taskId);
						const draftTag = a.prDraft ? " [DRAFT]" : "";
						console.log(
							`\n${YELLOW}${BOLD}[${target}] Run ${idHint} (Task ${a.taskId}) — CREATE PR${draftTag}${RESET} (${a.prTitle})`,
						);
						if (a.branchName) {
							console.log(`${DIM}Branch: ${a.branchName} → ${a.baseBranch ?? "default"}${RESET}`);
						}
						console.log(a.body);
						console.log(`${DIM}Approve: approve ${idHint}   |   Reject: reject ${idHint} <feedback>${RESET}`);
					} else {
						const kindLabel =
							a.kind === "push" ? (a.forceWithLease ? "FORCE PUSH (--force-with-lease)" : "PUSH") : a.event;
						console.log(`\n${YELLOW}${BOLD}[${a.prKey}] Task ${a.taskId} — ${kindLabel}${RESET} (${a.prTitle})`);
						console.log(a.body);
						console.log(`${DIM}Approve: approve ${a.prNumber}   |   Reject: reject ${a.prNumber} <feedback>${RESET}`);
					}
				}
				console.log("");
			}
			break;
		}

		case "approve": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: approve <pr-number|run-id|task-id>");
				break;
			}
			const { approval, result: sigRes } = await shepherd.decideApproval(id, { allow: true }, BACKGROUND_CONTEXT);
			const what =
				approval.kind === "create_pr"
					? "PR creation"
					: approval.kind === "push"
						? "git push"
						: `${approval.event} review`;
			const target = approval.kind === "create_pr" ? (approval.ownerRepo ?? approval.prKey) : approval.prKey;
			console.log(`${GREEN}Approved ${what} for ${target} (signal: ${sigRes}).${RESET}`);
			break;
		}

		case "approve-pr": {
			const id = rest[0];
			const body = rest.slice(1).join(" ").trim();
			if (!id) {
				console.log("Usage: approve-pr <pr-number|owner/repo#number> [comment]");
				break;
			}
			const { ref, output: resOut } = await shepherd.approvePr(id, body, BACKGROUND_CONTEXT);
			console.log(`${GREEN}Approved ${ref.key} on GitHub.${RESET}${resOut ? ` ${DIM}(${resOut})${RESET}` : ""}`);
			break;
		}

		case "draft-review": {
			const id = rest[0];
			const maybeFinding = rest[1]?.trim();
			const findingId = maybeFinding && /^f-\d+$/i.test(maybeFinding) ? maybeFinding : undefined;
			const instruction = (findingId ? rest.slice(2) : rest.slice(1)).join(" ").trim() || undefined;
			if (!id) {
				console.log("Usage: draft-review <pr-number|owner/repo#number> [finding-id] [instruction]");
				break;
			}
			const res = await shepherd.draftReviewForPr(
				id,
				{ ...(findingId ? { findingId } : {}), ...(instruction ? { instruction } : {}) },
				BACKGROUND_CONTEXT,
			);
			console.log(
				`${CYAN}Requested approval-gated GitHub review draft for ${res.ref.key}${res.findingId ? ` (${res.findingId})` : ""} (${res.mode}).${RESET}`,
			);
			break;
		}

		case "reject": {
			const id = rest[0];
			const note = rest.slice(1).join(" ").trim() || undefined;
			if (!id) {
				console.log("Usage: reject <pr-number|run-id|task-id> [feedback for the agent]");
				break;
			}
			const { approval, result: sigRes } = await shepherd.decideApproval(
				id,
				{ allow: false, note },
				BACKGROUND_CONTEXT,
			);
			const what = approval.kind === "create_pr" ? "PR creation" : approval.kind === "push" ? "git push" : "review";
			const target = approval.kind === "create_pr" ? (approval.ownerRepo ?? approval.prKey) : approval.prKey;
			console.log(`${RED}Rejected ${what} for ${target} (signal: ${sigRes}).${RESET}`);
			break;
		}
		default:
			return false;
	}
	return true;
}
