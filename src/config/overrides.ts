import type { PrFilterConfig, RepoOverrideConfig } from "./types.ts";

export function resolveRepoOverride(
	overrides: Readonly<Record<string, RepoOverrideConfig>> | undefined,
	ownerRepo: string | undefined,
): RepoOverrideConfig | undefined {
	if (!overrides || !ownerRepo) return undefined;
	return overrides[ownerRepo.trim().toLowerCase()];
}

export function resolveRepoReviewPrompt(
	config: { readonly reviewPrompt?: string; readonly repoOverrides?: Readonly<Record<string, RepoOverrideConfig>> },
	ownerRepo: string | undefined,
): string | undefined {
	const parts: string[] = [];
	if (config.reviewPrompt?.trim()) parts.push(config.reviewPrompt.trim());
	const ov = resolveRepoOverride(config.repoOverrides, ownerRepo);
	if (ov?.reviewPrompt?.trim()) parts.push(ov.reviewPrompt.trim());
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

export function mergePrFilters(
	base: PrFilterConfig | undefined,
	override: PrFilterConfig | undefined,
): PrFilterConfig | undefined {
	if (!base && !override) return undefined;
	if (!override) return base;
	if (!base) return override;
	return {
		...base,
		...override,
	};
}
