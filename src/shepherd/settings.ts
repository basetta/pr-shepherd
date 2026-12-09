import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { type ConversationId, type ModelRef, UsageDoc } from "@earendil-works/pi-durable";
import {
	type BudgetConfig,
	mergePrFilters,
	type PrFilterConfig,
	type RepoOverrideConfig,
	resolveRepoOverride,
	type ShepherdConfigSources,
} from "../config.ts";
import { type BudgetCheckResult, checkBudgetExceeded, utcDayKey } from "../extension.ts";
import { RepoRunDoc, ShepherdRegistryDoc } from "../state.ts";
import { summarizeUsageState } from "./activity.ts";
import type { ShepherdCore } from "./core.ts";

export function getDefaultModel(core: ShepherdCore, ownerRepo?: string): ModelRef {
	const ov = resolveRepoOverride(core.config.repoOverrides, ownerRepo);
	return ov?.model ?? core.defaultModelRef.current;
}

export function getThinkingLevel(core: ShepherdCore, ownerRepo?: string): ModelThinkingLevel | undefined {
	const ov = resolveRepoOverride(core.config.repoOverrides, ownerRepo);
	return ov?.thinkingLevel ?? core.thinkingLevelRef.current;
}

export function getFiltersForRepo(core: ShepherdCore, ownerRepo: string): PrFilterConfig | undefined {
	const ov = resolveRepoOverride(core.config.repoOverrides, ownerRepo);
	return mergePrFilters(core.config.filters, ov?.filters);
}

export function getRepoOverrides(core: ShepherdCore): Readonly<Record<string, RepoOverrideConfig>> {
	return core.config.repoOverrides ?? {};
}

export async function setThinkingLevel(
	core: ShepherdCore,
	level: ModelThinkingLevel | undefined,
	context: Context = BACKGROUND_CONTEXT,
	options?: { readonly applyToExistingPrs?: boolean },
): Promise<ModelThinkingLevel | undefined> {
	core.thinkingLevelRef.current = level;
	core.configSources.thinkingLevel = level
		? "sqlite (persisted override)"
		: (core.config.configSources?.thinkingLevel ?? "auto");
	await core.root.commit(async (tx) => {
		const doc = await tx.doc(ShepherdRegistryDoc);
		if (level) {
			doc.thinkingLevel = level;
		} else {
			delete doc.thinkingLevel;
		}
	}, context);
	await core.root.configure({ thinkingLevel: level ?? null }, context);
	if (options?.applyToExistingPrs !== false) {
		const reg = await core.harness.snapshot(ShepherdRegistryDoc, context);
		for (const ref of Object.values(reg?.prs ?? {})) {
			const conv = await core.harness.conversation(ref.conversationId, context);
			await conv?.configure({ thinkingLevel: level ?? null }, context);
		}
	}
	return level;
}

export function getConfigSources(core: ShepherdCore): ShepherdConfigSources {
	return { ...core.configSources };
}

export function getPostComments(core: ShepherdCore, ownerRepo?: string): boolean {
	const ov = resolveRepoOverride(core.config.repoOverrides, ownerRepo);
	return ov?.postComments !== undefined ? ov.postComments : core.postCommentsRef.current;
}

export async function setPostComments(
	core: ShepherdCore,
	enabled: boolean,
	context: Context = BACKGROUND_CONTEXT,
): Promise<boolean> {
	core.postCommentsRef.current = enabled;
	core.configSources.postComments = "sqlite (persisted override)";
	await core.root.commit(async (tx) => {
		const doc = await tx.doc(ShepherdRegistryDoc);
		doc.postComments = enabled;
	}, context);
	return enabled;
}

export function getBudget(core: ShepherdCore): BudgetConfig | undefined {
	return core.budgetRef.current;
}

export async function setBudget(
	core: ShepherdCore,
	next: BudgetConfig | undefined,
	context: Context = BACKGROUND_CONTEXT,
): Promise<BudgetConfig | undefined> {
	const cleanPositive = (v: number | undefined): number | undefined =>
		typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
	const maxCostPerPr = cleanPositive(next?.maxCostPerPr);
	const maxCostPerRun = cleanPositive(next?.maxCostPerRun);
	const maxDailyCost = cleanPositive(next?.maxDailyCost);
	const maxSessionCost = cleanPositive(next?.maxSessionCost);
	const normalized: BudgetConfig | undefined =
		maxCostPerPr !== undefined ||
		maxCostPerRun !== undefined ||
		maxDailyCost !== undefined ||
		maxSessionCost !== undefined
			? {
					...(maxCostPerPr !== undefined ? { maxCostPerPr } : {}),
					...(maxCostPerRun !== undefined ? { maxCostPerRun } : {}),
					...(maxDailyCost !== undefined ? { maxDailyCost } : {}),
					...(maxSessionCost !== undefined ? { maxSessionCost } : {}),
				}
			: undefined;
	core.budgetRef.current = normalized;
	core.budgetOverrideConversations.clear();
	await core.root.commit(async (tx) => {
		const reg = await tx.doc(ShepherdRegistryDoc);
		if (normalized) {
			reg.budget = { ...normalized };
		} else {
			delete reg.budget;
		}
		return undefined;
	}, context);
	return normalized;
}

export async function getBudgetUsageSnapshot(
	core: ShepherdCore,
	conversationId: ConversationId | undefined,
	context: Context,
): Promise<{
	readonly sessionCostUsd: number;
	readonly dailyCostUsd: number;
	readonly prCostUsd: number;
	readonly runCostUsd?: number;
}> {
	const [rawSession, rawConv, repoRunDoc, reg] = await Promise.all([
		core.harness.usage(context),
		conversationId ? core.harness.snapshot(UsageDoc, conversationId, context) : Promise.resolve(undefined),
		conversationId ? core.harness.snapshot(RepoRunDoc, conversationId, context) : Promise.resolve(undefined),
		core.harness.snapshot(ShepherdRegistryDoc, context),
	]);
	const sessionCostUsd = summarizeUsageState(rawSession).totalCost;
	const convCostUsd = summarizeUsageState(rawConv).totalCost;
	const isRepoRun = Boolean(repoRunDoc?.id);
	const todayKey = utcDayKey(core.now());

	let dailyCostUsd: number;
	if (reg?.dailySpend?.date === todayKey) {
		dailyCostUsd = Math.max(0, sessionCostUsd - reg.dailySpend.baselineSessionCostUsd);
	} else {
		// New UTC day rolled over while running — anchor today's baseline to current cumulative spend.
		dailyCostUsd = 0;
		await core.root
			.commit(async (tx) => {
				const doc = await tx.doc(ShepherdRegistryDoc);
				if (doc.dailySpend?.date !== todayKey) {
					doc.dailySpend = {
						date: todayKey,
						baselineSessionCostUsd: sessionCostUsd,
					};
				}
				return undefined;
			}, context)
			.catch(() => {});
	}
	return isRepoRun
		? { sessionCostUsd, dailyCostUsd, prCostUsd: 0, runCostUsd: convCostUsd }
		: { sessionCostUsd, dailyCostUsd, prCostUsd: convCostUsd };
}

export async function getDailyCostUsd(core: ShepherdCore, context: Context = BACKGROUND_CONTEXT): Promise<number> {
	const snapshot = await getBudgetUsageSnapshot(core, undefined, context);
	return snapshot.dailyCostUsd;
}

export async function getBudgetStatus(
	core: ShepherdCore,
	identifier?: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<BudgetCheckResult> {
	const activeBudget = core.budgetRef.current;
	if (!activeBudget) return { exceeded: false };
	const convId = identifier ? (await core.self.resolvePr(identifier, context)).conversationId : undefined;
	const usage = await getBudgetUsageSnapshot(core, convId, context);
	return checkBudgetExceeded(activeBudget, usage);
}

export async function setModel(
	core: ShepherdCore,
	model: ModelRef,
	context: Context = BACKGROUND_CONTEXT,
	options?: { readonly applyToExistingPrs?: boolean },
): Promise<void> {
	core.defaultModelRef.current = model;
	core.configSources.model = "sqlite (persisted override)";
	await core.root.commit(async (tx) => {
		const doc = await tx.doc(ShepherdRegistryDoc);
		doc.defaultModel = model;
	}, context);
	await core.root.configure({ model }, context);
	if (options?.applyToExistingPrs !== false) {
		const reg = await core.harness.snapshot(ShepherdRegistryDoc, context);
		for (const ref of Object.values(reg?.prs ?? {})) {
			const conv = await core.harness.conversation(ref.conversationId, context);
			await conv?.configure({ model }, context);
		}
		for (const run of Object.values(reg?.repoRuns ?? {})) {
			const conv = await core.harness.conversation(run.conversationId, context);
			await conv?.configure({ model }, context);
		}
	}
}
