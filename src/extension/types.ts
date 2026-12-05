import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ConversationId, ModelRef } from "@earendil-works/pi-durable";
import type { BudgetConfig, PrFilterConfig, SandboxMode } from "../config.ts";
import type { GitHubAdapter } from "../git.ts";
import type { BudgetUsageSnapshot } from "./budget.ts";

export interface PrShepherdExtensionOptions {
	readonly adapter: GitHubAdapter;
	readonly worktreesDir: string;
	/** Agent bash sandbox. Defaults to `auto` when omitted. */
	readonly sandbox?: SandboxMode;
	readonly pollIntervalMs: number;
	readonly approvalTtlMs: number;
	readonly includeDrafts: boolean;
	readonly postComments?: (ownerRepo?: string) => boolean;
	readonly autoInvestigateCi?: (ownerRepo?: string) => boolean;
	readonly investigateCiFailure?: (prKey: string, context: Context) => Promise<void>;
	readonly maxConcurrentReviews?: number;
	readonly maxOpenPrs?: number;
	readonly budget?: BudgetConfig | (() => BudgetConfig | undefined);
	readonly isBudgetOverridden?: (conversationId: ConversationId) => boolean;
	readonly getBudgetUsage?: (
		conversationId: ConversationId | undefined,
		context: Context,
	) => Promise<BudgetUsageSnapshot>;
	readonly filters?: PrFilterConfig;
	readonly filtersForRepo?: (ownerRepo: string) => PrFilterConfig | undefined;
	readonly defaultModel: (ownerRepo?: string) => ModelRef;
	readonly defaultThinkingLevel?: (ownerRepo?: string) => ModelThinkingLevel | undefined;
	readonly appendSystem?: string;
	readonly reviewPrompt?: (ownerRepo?: string) => string | undefined;
	readonly onEvent?: (message: string) => void;
	readonly getWorkingCount?: (context: Context) => Promise<number>;
	readonly dismissStaleApproval?: (conversationId: ConversationId, reason: string, context: Context) => Promise<boolean>;
}

export type PollerInput = Record<string, never>;
export type PollerCheckpoint = { phase: "poll" };
