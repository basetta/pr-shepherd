import type { BudgetConfig } from "../config.ts";

export interface BudgetUsageSnapshot {
	readonly prCostUsd?: number;
	readonly sessionCostUsd?: number;
}

export interface BudgetCheckResult {
	readonly exceeded: boolean;
	readonly scope?: "session" | "pr";
	readonly currentUsd?: number;
	readonly limitUsd?: number;
	readonly reason?: string;
}

function formatBudgetUsd(value: number): string {
	return value > 0 && value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
}

export function checkBudgetExceeded(
	budget: BudgetConfig | undefined,
	usage: BudgetUsageSnapshot,
): BudgetCheckResult {
	if (!budget) return { exceeded: false };

	const sessionCost = usage.sessionCostUsd ?? 0;
	if (
		typeof budget.maxSessionCost === "number" &&
		Number.isFinite(budget.maxSessionCost) &&
		budget.maxSessionCost > 0 &&
		sessionCost >= budget.maxSessionCost
	) {
		return {
			exceeded: true,
			scope: "session",
			currentUsd: sessionCost,
			limitUsd: budget.maxSessionCost,
			reason: `Session budget reached (${formatBudgetUsd(sessionCost)} / ${formatBudgetUsd(budget.maxSessionCost)} max_session_cost)`,
		};
	}

	const prCost = usage.prCostUsd ?? 0;
	if (
		typeof budget.maxCostPerPr === "number" &&
		Number.isFinite(budget.maxCostPerPr) &&
		budget.maxCostPerPr > 0 &&
		prCost >= budget.maxCostPerPr
	) {
		return {
			exceeded: true,
			scope: "pr",
			currentUsd: prCost,
			limitUsd: budget.maxCostPerPr,
			reason: `PR budget reached (${formatBudgetUsd(prCost)} / ${formatBudgetUsd(budget.maxCostPerPr)} max_cost_per_pr)`,
		};
	}

	return { exceeded: false };
}
