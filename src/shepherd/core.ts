import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId, Harness, ModelRef } from "@earendil-works/pi-durable";
import type { BudgetConfig, ConfigValueSource, ShepherdConfig } from "../config.ts";
import type { createPrShepherdExtension } from "../extension.ts";
import type { GitHubAdapter } from "../git.ts";
import type { SandboxManager } from "../sandbox/index.ts";
import type { PrShepherd } from "../shepherd.ts";

/** Internal state shared by the domain modules behind the `PrShepherd` facade. */
export interface ShepherdCore {
	/** The public facade. Use it to call other public methods (keeps overrides and mocks working). */
	readonly self: PrShepherd;
	readonly harness: Harness;
	readonly config: ShepherdConfig;
	readonly adapter: GitHubAdapter;
	readonly root: Conversation;
	readonly pollerTask: ReturnType<typeof createPrShepherdExtension>["pollerTask"];
	readonly defaultModelRef: { current: ModelRef };
	readonly thinkingLevelRef: { current: ModelThinkingLevel | undefined };
	readonly postCommentsRef: { current: boolean };
	readonly budgetRef: { current: BudgetConfig | undefined };
	readonly budgetOverrideConversations: Set<ConversationId>;
	readonly now: () => number;
	readonly onEvent?: (message: string) => void;
	readonly configSources: {
		model: ConfigValueSource;
		thinkingLevel: ConfigValueSource;
		postComments: ConfigValueSource;
	};
	readonly sandbox?: SandboxManager;
	readonly hadPriorPollCycles: boolean;
	started: boolean;
}
