import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ConversationId, ModelRef } from "@earendil-works/pi-durable";
import type { PrFilterConfig } from "../config.ts";
import type { GitHubAdapter } from "../git.ts";

export interface PrShepherdExtensionOptions {
	readonly adapter: GitHubAdapter;
	readonly worktreesDir: string;
	readonly pollIntervalMs: number;
	readonly approvalTtlMs: number;
	readonly includeDrafts: boolean;
	readonly postComments?: () => boolean;
	readonly maxConcurrentReviews?: number;
	readonly maxOpenPrs?: number;
	readonly filters?: PrFilterConfig;
	readonly defaultModel: () => ModelRef;
	readonly defaultThinkingLevel?: () => ModelThinkingLevel | undefined;
	readonly appendSystem?: string;
	readonly onEvent?: (message: string) => void;
	readonly getWorkingCount?: (context: Context) => Promise<number>;
	readonly dismissStaleApproval?: (conversationId: ConversationId, reason: string, context: Context) => Promise<boolean>;
}

export type PollerInput = Record<string, never>;
export type PollerCheckpoint = { phase: "poll" };
