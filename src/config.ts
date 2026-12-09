// Barrel: config loading, models, and CLI flags live in src/config/*; import from here to keep paths stable.

export { defaultUserConfigPath, defaultUserPromptPath, expandHomePath, loadConfigFile } from "./config/file.ts";
export {
	CLI_BOOLEAN_FLAGS,
	CLI_FLAG_SPECS,
	CLI_VALUE_FLAGS,
	type CliFlagSpec,
	extractPositionalArgs,
	normalizeCliArgv,
	renderOptionsHelp,
} from "./config/flags.ts";
export { collectAvailableModels, createConfiguredModels, detectModelFromEnv } from "./config/models.ts";
export { mergePrFilters, resolveRepoOverride, resolveRepoReviewPrompt } from "./config/overrides.ts";
export { loadShepherdRuntimeConfig, parseCliConfig } from "./config/runtime.ts";
export { writeStarterConfig } from "./config/starter.ts";
export type {
	BudgetConfig,
	ConfigValueSource,
	PrFilterConfig,
	ProviderDetection,
	RepoOverrideConfig,
	SelectableModel,
	ShepherdConfig,
	ShepherdConfigFile,
	ShepherdConfigSources,
} from "./config/types.ts";
