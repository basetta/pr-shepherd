import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { PiProviderConfig } from "../pi-models.ts";
import type { SandboxNetwork } from "../sandbox/argv.ts";
import type { SkillSource } from "../skills.ts";

export interface SelectableModel {
	readonly provider: string;
	readonly modelId: string;
	readonly api: string;
	readonly reasoning: boolean;
	readonly tag: string;
}

export interface BudgetConfig {
	/** Maximum cumulative USD spend allowed for a single PR conversation. */
	readonly maxCostPerPr?: number;
	/** Maximum cumulative USD spend allowed for a single repo-level agent run (defaults to maxCostPerPr if unset). */
	readonly maxCostPerRun?: number;
	/** Maximum cumulative USD spend allowed in a single UTC day. */
	readonly maxDailyCost?: number;
	/** Maximum cumulative USD spend allowed across the entire session/DB. */
	readonly maxSessionCost?: number;
}

export interface PrFilterConfig {
	readonly autoReview?: boolean;
	/** Skip auto-reviewing PRs already approved on GitHub by another reviewer (default: true). */
	readonly skipApproved?: boolean;
	/** Skip auto-reviewing PRs authored by the signed-in GitHub user (default: false). */
	readonly skipOwnPrs?: boolean;
	readonly ignoreAuthors?: readonly string[];
	readonly includeAuthors?: readonly string[];
	readonly includeLabels?: readonly string[];
	readonly ignoreLabels?: readonly string[];
}

export interface RepoOverrideConfig {
	readonly model?: ModelRef;
	readonly thinkingLevel?: ModelThinkingLevel;
	readonly postComments?: boolean;
	readonly autoInvestigateCi?: boolean;
	readonly defaultBranch?: string;
	readonly enabledSkills?: readonly string[];
	readonly defaultSkills?: readonly string[];
	readonly filters?: PrFilterConfig;
	readonly reviewPrompt?: string;
	readonly reviewPromptFile?: string;
	readonly sandboxNetwork?: SandboxNetwork;
	readonly sandboxNetworkAllow?: readonly string[];
}

export interface ShepherdConfigFile {
	readonly dbPath?: string;
	readonly worktreesDir?: string;
	readonly postComments?: boolean;
	readonly pollIntervalMs?: number;
	readonly approvalTtlMs?: number;
	readonly includeDrafts?: boolean;
	readonly autoInvestigateCi?: boolean;
	readonly maxConcurrentReviews?: number;
	readonly maxOpenPrs?: number;
	readonly budget?: BudgetConfig;
	readonly filters?: PrFilterConfig;
	readonly repoOverrides?: Record<string, RepoOverrideConfig>;
	readonly notify?: boolean;
	readonly model?: string;
	readonly thinkingLevel?: ModelThinkingLevel;
	readonly enabledModels?: readonly string[];
	readonly providers?: Record<string, PiProviderConfig>;
	readonly piAgentDir?: string;
	readonly repos?: readonly string[];
	readonly skillDirs?: readonly string[];
	readonly skillSources?: readonly SkillSource[];
	readonly enabledSkills?: readonly string[];
	readonly disabledSkills?: readonly string[];
	readonly reviewPrompt?: string;
	readonly reviewPromptFile?: string;
	/** `sbx` runs agent code in Docker Sandboxes. `off` is an explicit unsandboxed opt-out. */
	readonly sandbox?: "sbx" | "off";
	readonly sandboxNetwork?: SandboxNetwork;
	readonly sandboxNetworkAllow?: readonly string[];
	readonly sandboxAgent?: string;
	readonly sandboxTemplate?: string;
}

export type ConfigValueSource = "cli" | "env" | "config.toml" | "pi" | "sqlite (persisted override)" | "auto";

export interface ShepherdConfigSources {
	readonly model: ConfigValueSource;
	readonly thinkingLevel: ConfigValueSource;
	readonly postComments: ConfigValueSource;
}

export interface ShepherdConfig {
	readonly configPath?: string;
	readonly dbPath: string;
	readonly worktreesDir: string;
	readonly postComments?: boolean;
	readonly explicitPostComments?: boolean;
	readonly pollIntervalMs: number;
	readonly approvalTtlMs: number;
	readonly includeDrafts: boolean;
	readonly autoInvestigateCi?: boolean;
	readonly maxConcurrentReviews?: number;
	readonly maxOpenPrs?: number;
	readonly budget?: BudgetConfig;
	readonly filters?: PrFilterConfig;
	readonly repoOverrides?: Readonly<Record<string, RepoOverrideConfig>>;
	readonly notify?: boolean;
	readonly model: ModelRef;
	readonly explicitModel?: boolean;
	readonly thinkingLevel?: ModelThinkingLevel;
	readonly explicitThinkingLevel?: boolean;
	readonly configSources?: ShepherdConfigSources;
	readonly enabledModels?: readonly string[];
	readonly customProviders?: readonly string[];
	readonly appendSystem?: string;
	readonly reviewPrompt?: string;
	readonly reviewPromptPath?: string;
	readonly initialRepos: readonly string[];
	readonly skillDirs?: readonly string[];
	readonly skillSources?: readonly SkillSource[];
	readonly enabledSkills?: readonly string[];
	readonly disabledSkills?: readonly string[];
	readonly piAgentDir?: string;
	/** Resolved by the CLI. Omitted by in-process callers that should keep host tools. */
	readonly sandbox?: "sbx" | "off";
	readonly sandboxNetwork?: SandboxNetwork;
	readonly sandboxNetworkAllow?: readonly string[];
	readonly sandboxAgent?: string;
	readonly sandboxTemplate?: string;
}

export interface ProviderDetection {
	readonly model: ModelRef;
	readonly configured: boolean;
	readonly source: string;
}
