import { PALETTE_ACTIONS, type PaletteAction, type PaletteEnv } from "./actions.ts";

/** Actions that apply to the current view and state, in registry order. */
export function availablePaletteActions(env: PaletteEnv): PaletteAction[] {
	return PALETTE_ACTIONS.filter((a) => {
		if (!a.views.includes(env.mode)) return false;
		if (a.detailTabs && !(env.mode === "detail" && a.detailTabs.includes(env.detailTab))) return false;
		if (a.repoTabs && !(env.mode === "repo-detail" && a.repoTabs.includes(env.repoDetailTab))) return false;
		const multi = env.mode === "table" && env.multiSelected > 0;
		if (a.needs === "multi") return multi;
		// While PRs are multi-selected the table's one-PR actions would act on a different target.
		if (multi && env.mode === "table" && a.id !== "clear" && a.id !== "select-all" && a.id !== "select") {
			if (a.needs === "pr" || a.needs === "approval") return false;
		}
		if (a.needs === "pr") return env.hasPr;
		if (a.needs === "approval") return env.hasPr && env.hasApproval;
		if (a.needs === "run") return env.hasRun;
		if (a.needs === "repo") return env.hasRepo;
		return true;
	});
}

export interface RankedPaletteAction {
	readonly action: PaletteAction;
	readonly score: number;
}

function scoreToken(haystack: string, token: string): number | undefined {
	const at = haystack.indexOf(token);
	if (at >= 0) {
		const wordStart = at === 0 || /[^a-z0-9]/.test(haystack[at - 1] ?? "");
		return 1000 - at + (wordStart ? 200 : 0) + (at === 0 ? 100 : 0);
	}
	// In-order subsequence match, rewarding tight clusters.
	let pos = -1;
	let first = -1;
	let gaps = 0;
	for (const ch of token) {
		const next = haystack.indexOf(ch, pos + 1);
		if (next < 0) return undefined;
		if (first < 0) first = next;
		else gaps += next - pos - 1;
		pos = next;
	}
	return Math.max(1, 400 - gaps * 8 - first);
}

/**
 * Fuzzy-filters and ranks actions. Every whitespace-separated token must match the action's label,
 * hotkey, or keywords (substring first, then in-order letters). An empty query keeps registry order.
 */
export function rankPaletteActions(actions: readonly PaletteAction[], query: string): RankedPaletteAction[] {
	const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return actions.map((action) => ({ action, score: 0 }));
	const ranked: Array<RankedPaletteAction & { order: number }> = [];
	actions.forEach((action, order) => {
		const label = action.label.toLowerCase();
		const extra = `${action.hotkey.toLowerCase()} ${(action.keywords ?? "").toLowerCase()}`;
		let total = 0;
		for (const token of tokens) {
			const inLabel = scoreToken(label, token);
			const inExtra = scoreToken(extra, token);
			const best =
				inLabel !== undefined
					? Math.max(inLabel, (inExtra ?? 0) - 300)
					: inExtra !== undefined
						? inExtra - 300
						: undefined;
			if (best === undefined) return;
			total += best;
		}
		ranked.push({ action, score: total, order });
	});
	return ranked.sort((a, b) => b.score - a.score || a.order - b.order).map(({ action, score }) => ({ action, score }));
}
