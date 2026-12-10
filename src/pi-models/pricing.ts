import type { MutableModels } from "@earendil-works/pi-ai";

export interface ModelPricingRates {
	/** USD per 1M tokens */
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

/**
 * Fallback per-million-token pricing for proxy models (e.g. `hai-proxy/anthropic--claude-4.6-sonnet`)
 * when `models.json` does not include explicit `cost` fields.
 * First tries to match an existing builtin model with non-zero cost, then falls back to family rates.
 */
export function inferModelPricing(modelIdOrKey: string, models?: MutableModels): ModelPricingRates {
	const rawId = modelIdOrKey.includes("/") ? modelIdOrKey.slice(modelIdOrKey.indexOf("/") + 1) : modelIdOrKey;
	const normalized = rawId
		.replace(/^[a-z0-9_-]+--/i, "")
		.toLowerCase()
		.trim();

	if (models) {
		for (const prov of ["anthropic", "openai", "google", "deepseek", "mistral"]) {
			for (const candidate of models.getModels(prov)) {
				const cid = candidate.id.toLowerCase();
				if (
					(cid === normalized || cid.startsWith(normalized) || normalized.startsWith(cid)) &&
					candidate.cost.input > 0
				) {
					return {
						input: candidate.cost.input,
						output: candidate.cost.output,
						cacheRead: candidate.cost.cacheRead,
						cacheWrite: candidate.cost.cacheWrite,
					};
				}
			}
		}
	}

	if (normalized.includes("claude")) {
		if (normalized.includes("opus")) return { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 };
		if (normalized.includes("haiku")) return { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1.0 };
		return { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
	}
	if (normalized.includes("gpt-")) {
		if (normalized.includes("mini") || normalized.includes("nano")) {
			return { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 };
		}
		return { input: 2.5, output: 10, cacheRead: 0.625, cacheWrite: 0 };
	}
	if (normalized.includes("gemini")) {
		if (normalized.includes("flash")) return { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0 };
		return { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 0 };
	}
	if (normalized.includes("deepseek")) {
		return { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 };
	}
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}
