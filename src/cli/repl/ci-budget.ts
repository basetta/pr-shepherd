import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { formatBudgetInline, parseBudgetInput } from "../../extension.ts";
import { BOLD, DIM, GREEN, RED, RESET, YELLOW } from "../colors.ts";
import type { ReplContext } from "./context.ts";

export async function handleCiBudgetCommand(ctx: ReplContext, cmd: string, rest: string[]): Promise<boolean> {
	const { shepherd } = ctx;
	switch (cmd) {
		case "ci":
		case "checks": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: ci <pr-number|owner/repo#number>");
				break;
			}
			const { ref, ciStatus } = await shepherd.getPrCiStatus(
				id,
				{ refresh: true, includeLogs: true },
				BACKGROUND_CONTEXT,
			);
			const overallStr =
				ciStatus.overall === "fail"
					? `${RED}${BOLD}FAIL (${ciStatus.failed} failed / ${ciStatus.passed} passed / ${ciStatus.pending} pending)${RESET}`
					: ciStatus.overall === "pending"
						? `${YELLOW}${BOLD}PENDING (${ciStatus.pending} running / ${ciStatus.passed} passed)${RESET}`
						: ciStatus.overall === "pass"
							? `${GREEN}${BOLD}PASS (${ciStatus.passed}/${ciStatus.total})${RESET}`
							: `${DIM}${ciStatus.overall}${RESET}`;
			console.log(`\n${BOLD}${ref.key} CI:${RESET} ${overallStr}`);
			if (ciStatus.error) console.log(`${YELLOW}${ciStatus.error}${RESET}`);
			for (const check of ciStatus.checks) {
				const tag =
					check.bucket === "fail"
						? `${RED}${BOLD}✗ FAIL${RESET}`
						: check.bucket === "pass"
							? `${GREEN}✓ PASS${RESET}`
							: check.bucket === "pending"
								? `${YELLOW}⋯ PEND${RESET}`
								: `${DIM}· ${check.bucket.toUpperCase()}${RESET}`;
				const wf = check.workflow ? ` ${DIM}(${check.workflow})${RESET}` : "";
				console.log(`  ${tag}  ${BOLD}${check.name}${RESET}${wf}`);
				if (check.bucket === "fail") {
					if (check.description) console.log(`    ${YELLOW}${check.description}${RESET}`);
					if (check.link) console.log(`    ${DIM}${check.link}${RESET}`);
					if (check.failureLog) {
						console.log(`    ${RED}${BOLD}Failure log:${RESET}`);
						for (const l of check.failureLog.split("\n")) {
							console.log(`      ${l}`);
						}
					}
				}
			}
			console.log("");
			break;
		}

		case "fix-ci": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: fix-ci <pr-number|owner/repo#number>");
				break;
			}
			const res = await shepherd.investigateCiFailure(id, BACKGROUND_CONTEXT);
			console.log(`${GREEN}Sent failing CI logs to agent on ${res.ref.key} (${res.mode}).${RESET}`);
			break;
		}

		case "rerun-ci": {
			const id = rest[0];
			if (!id) {
				console.log("Usage: rerun-ci <pr-number|owner/repo#number>");
				break;
			}
			const res = await shepherd.rerunFailedCi(id, BACKGROUND_CONTEXT);
			if (res.result.rerunIds.length === 0 && res.result.failed.length > 0) {
				console.log(`${RED}Failed to re-run CI on ${res.ref.key}: ${res.result.failed[0]!.error}${RESET}`);
			} else {
				const failedPart = res.result.failed.length > 0 ? ` (${res.result.failed.length} failed to trigger)` : "";
				console.log(
					`${GREEN}Re-ran ${res.result.rerunIds.length} failed GitHub Actions workflow run(s) on ${res.ref.key}${failedPart}.${RESET}`,
				);
			}
			break;
		}

		case "budget": {
			if (rest.length === 0) {
				const cur = shepherd.getBudget();
				const dailyCost = await shepherd.getDailyCostUsd(BACKGROUND_CONTEXT);
				const status = await shepherd.getBudgetStatus(undefined, BACKGROUND_CONTEXT);
				console.log(
					`${BOLD}Budget:${RESET} ${cur ? formatBudgetInline(cur) : "(unlimited)"}   ${DIM}today: $${dailyCost.toFixed(4)}${RESET}`,
				);
				if (status.exceeded) {
					console.log(`  ${RED}${status.reason}${RESET}`);
				}
				break;
			}
			const parsed = parseBudgetInput(rest.join(" "));
			if (!parsed.ok) {
				console.log(`${RED}${parsed.error}${RESET}`);
				break;
			}
			const updated = await shepherd.setBudget(parsed.budget, BACKGROUND_CONTEXT);
			console.log(
				updated
					? `${GREEN}Budget updated: ${formatBudgetInline(updated)} (persisted in SQLite).${RESET}`
					: `${YELLOW}Budget limits cleared (unlimited spend; persisted in SQLite).${RESET}`,
			);
			break;
		}
		default:
			return false;
	}
	return true;
}
