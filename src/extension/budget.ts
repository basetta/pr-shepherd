import type { BudgetConfig } from "../config.ts";

export interface BudgetUsageSnapshot {
	readonly prCostUsd?: number;
	readonly runCostUsd?: number;
	readonly dailyCostUsd?: number;
	readonly sessionCostUsd?: number;
}

export interface BudgetCheckResult {
	readonly exceeded: boolean;
	readonly scope?: "session" | "daily" | "pr" | "run";
	readonly currentUsd?: number;
	readonly limitUsd?: number;
	readonly reason?: string;
}

export class BudgetExceededError extends Error {
	readonly check: BudgetCheckResult;

	constructor(check: BudgetCheckResult, message?: string) {
		super(
			message ??
				`${check.reason ?? "Budget limit reached"}. Press 'B' to adjust limits, override once, or increase [budget] in config.toml.`,
		);
		this.name = "BudgetExceededError";
		this.check = check;
	}
}

export function isBudgetExceededError(error: unknown): error is BudgetExceededError {
	return error instanceof BudgetExceededError || (error instanceof Error && error.name === "BudgetExceededError");
}

export function utcDayKey(nowMs: number = Date.now()): string {
	return new Date(nowMs).toISOString().slice(0, 10);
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

	const dailyCost = usage.dailyCostUsd ?? 0;
	if (
		typeof budget.maxDailyCost === "number" &&
		Number.isFinite(budget.maxDailyCost) &&
		budget.maxDailyCost > 0 &&
		dailyCost >= budget.maxDailyCost
	) {
		return {
			exceeded: true,
			scope: "daily",
			currentUsd: dailyCost,
			limitUsd: budget.maxDailyCost,
			reason: `Daily budget reached (${formatBudgetUsd(dailyCost)} / ${formatBudgetUsd(budget.maxDailyCost)} max_daily_cost)`,
		};
	}

	if (usage.runCostUsd !== undefined) {
		const runLimit =
			typeof budget.maxCostPerRun === "number" && Number.isFinite(budget.maxCostPerRun) && budget.maxCostPerRun > 0
				? budget.maxCostPerRun
				: typeof budget.maxCostPerPr === "number" && Number.isFinite(budget.maxCostPerPr) && budget.maxCostPerPr > 0
					? budget.maxCostPerPr
					: undefined;
		if (runLimit !== undefined && usage.runCostUsd >= runLimit) {
			return {
				exceeded: true,
				scope: "run",
				currentUsd: usage.runCostUsd,
				limitUsd: runLimit,
				reason: `Repo run budget reached (${formatBudgetUsd(usage.runCostUsd)} / ${formatBudgetUsd(runLimit)} max_cost_per_run)`,
			};
		}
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

export function formatBudgetInline(budget: BudgetConfig | undefined): string {
	if (!budget) return "";
	const parts: string[] = [];
	if (budget.maxSessionCost !== undefined) parts.push(`session=${budget.maxSessionCost}`);
	if (budget.maxDailyCost !== undefined) parts.push(`daily=${budget.maxDailyCost}`);
	if (budget.maxCostPerPr !== undefined) parts.push(`pr=${budget.maxCostPerPr}`);
	if (budget.maxCostPerRun !== undefined) parts.push(`run=${budget.maxCostPerRun}`);
	return parts.join(" ");
}

/**
 * Parse live budget editor input such as:
 * - `clear` / `off` / `none` -> `undefined` (clears all caps)
 * - `session=10 daily=5 pr=1.5` (supports `s=`, `d=`, `p=`, optional `$`, `0`/`off` to clear one field)
 */
export function parseBudgetInput(
	raw: string,
): { readonly ok: true; readonly budget: BudgetConfig | undefined } | { readonly ok: false; readonly error: string } {
	const trimmed = raw.trim();
	if (!trimmed || /^(clear|off|none|unlimited|reset)$/i.test(trimmed)) {
		return { ok: true, budget: undefined };
	}

	let maxSessionCost: number | undefined;
	let maxDailyCost: number | undefined;
	let maxCostPerPr: number | undefined;
	let maxCostPerRun: number | undefined;

	const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
	for (const token of tokens) {
		const eq = token.indexOf("=");
		if (eq <= 0) {
			return {
				ok: false,
				error: `Invalid token "${token}". Use session=<$>, daily=<$>, pr=<$> (or 'clear').`,
			};
		}
		const key = token.slice(0, eq).trim().toLowerCase();
		const valStr = token
			.slice(eq + 1)
			.trim()
			.replace(/^\$/, "");

		let parsedVal: number | undefined;
		if (/^(off|none|clear|unlimited|0(\.0+)?)$/i.test(valStr)) {
			parsedVal = undefined;
		} else {
			const num = Number.parseFloat(valStr);
			if (!Number.isFinite(num) || num < 0) {
				return { ok: false, error: `Invalid USD amount "${valStr}" for ${key}.` };
			}
			parsedVal = num > 0 ? num : undefined;
		}

		if (key === "session" || key === "s" || key === "max_session_cost") {
			maxSessionCost = parsedVal;
		} else if (key === "daily" || key === "day" || key === "d" || key === "max_daily_cost") {
			maxDailyCost = parsedVal;
		} else if (key === "pr" || key === "p" || key === "max_cost_per_pr") {
			maxCostPerPr = parsedVal;
		} else if (key === "run" || key === "r" || key === "max_cost_per_run") {
			maxCostPerRun = parsedVal;
		} else {
			return {
				ok: false,
				error: `Unknown budget key "${key}". Use session=, daily=, pr=, or run=.`,
			};
		}
	}

	const next: BudgetConfig | undefined =
		maxSessionCost !== undefined ||
		maxDailyCost !== undefined ||
		maxCostPerPr !== undefined ||
		maxCostPerRun !== undefined
			? {
					...(maxCostPerPr !== undefined ? { maxCostPerPr } : {}),
					...(maxCostPerRun !== undefined ? { maxCostPerRun } : {}),
					...(maxDailyCost !== undefined ? { maxDailyCost } : {}),
					...(maxSessionCost !== undefined ? { maxSessionCost } : {}),
				}
			: undefined;
	return { ok: true, budget: next };
}
