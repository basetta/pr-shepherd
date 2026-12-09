import type readline from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyToClipboard } from "../../notify.ts";
import type { PendingApproval } from "../../shepherd.ts";
import { CYAN, GREEN, RED, RESET, YELLOW } from "../ansi.ts";
import type { TuiContext } from "./context.ts";

export function handleBatchKey(ctx: TuiContext, str: string, _key: readline.Key): boolean {
	const { options, pendingApprovalFor, render, runAsyncAction, ui } = ctx;
	if (ui.mode === "table" && ui.selectedPrKeys.size > 0) {
		const batchRows = ui.rows.filter((r) => ui.selectedPrKeys.has(r.ref.key));
		const batchKeys = batchRows.map((r) => r.ref.key);
		if (batchKeys.length > 0) {
			if (str === "r") {
				ui.selectedPrKeys.clear();
				runAsyncAction(`Starting reviews for ${batchKeys.length} selected PR(s)...`, async () => {
					let ok = 0;
					const errors: string[] = [];
					for (const prKey of batchKeys) {
						try {
							await options.shepherd.reviewPrNow(prKey, BACKGROUND_CONTEXT);
							ok++;
						} catch (err) {
							errors.push(`${prKey}: ${err instanceof Error ? err.message : String(err)}`);
						}
					}
					return errors.length > 0
						? `${YELLOW}Queued ${ok}/${batchKeys.length} PR(s) (${errors.length} failed: ${errors[0]}).${RESET}`
						: `${CYAN}Queued reviews for ${ok} selected PR(s).${RESET}`;
				});
				return true;
			}
			if (str === "a") {
				const batchApprovals = batchRows
					.map((r) => pendingApprovalFor(r))
					.filter((a): a is PendingApproval => Boolean(a));
				if (batchApprovals.length > 0) {
					ui.selectedPrKeys.clear();
					runAsyncAction(`Approving ${batchApprovals.length} pending approval(s)...`, async () => {
						let ok = 0;
						const errors: string[] = [];
						for (const appr of batchApprovals) {
							try {
								await options.shepherd.decideApproval(String(appr.taskId), { allow: true }, BACKGROUND_CONTEXT);
								ok++;
							} catch (err) {
								errors.push(`${appr.prKey}: ${err instanceof Error ? err.message : String(err)}`);
							}
						}
						return errors.length > 0
							? `${YELLOW}Approved ${ok}/${batchApprovals.length} pending approval(s) (${errors.length} failed: ${errors[0]}).${RESET}`
							: `${GREEN}Approved ${ok} pending approval(s).${RESET}`;
					});
				} else {
					ui.promptState = {
						kind: "batch-approve-pr",
						label: `Approve ${batchKeys.length} selected PR(s) on GitHub (optional comment, Enter to approve)`,
						targetPrKeys: batchKeys,
						value: "",
					};
					render();
				}
				return true;
			}
			if (str === "s") {
				ui.promptState = {
					kind: "batch-steer",
					label: `Steer / message ${batchKeys.length} selected PR(s)`,
					targetPrKeys: batchKeys,
					value: "",
				};
				render();
				return true;
			}
			if (str === "K") {
				ui.promptState = {
					kind: "confirm-batch-abort",
					label: `Abort active agent runs/approvals on ${batchKeys.length} selected PR(s)?`,
					targetPrKeys: batchKeys,
					value: "",
				};
				render();
				return true;
			}
			if (str === "U") {
				ui.promptState = {
					kind: "confirm-batch-rebase",
					label: `Rebase ${batchKeys.length} selected PR(s) onto their base branches & force-push with lease?`,
					targetPrKeys: batchKeys,
					value: "",
				};
				render();
				return true;
			}
			if (str === "y") {
				const urls = batchRows.map((r) => r.ref.url).join("\n");
				const res = copyToClipboard(urls);
				ui.statusMessage = res.ok
					? `${GREEN}Copied ${batchRows.length} PR URL(s) to clipboard.${RESET}`
					: `${RED}${res.error ?? "Clipboard copy failed."}${RESET}`;
				render();
				return true;
			}
			if (str === "o") {
				ui.selectedPrKeys.clear();
				runAsyncAction(`Opening ${batchKeys.length} selected PR(s) in browser...`, async () => {
					let ok = 0;
					for (const prKey of batchKeys) {
						try {
							await options.shepherd.openPr(prKey, BACKGROUND_CONTEXT);
							ok++;
						} catch {
							// keep opening remaining PRs
						}
					}
					return `${GREEN}Opened ${ok}/${batchKeys.length} PR(s) in browser.${RESET}`;
				});
				return true;
			}
		}
	}
	return false;
}
