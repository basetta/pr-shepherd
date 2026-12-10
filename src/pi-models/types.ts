import type { ModelThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";

export interface PiModelsFile {
	providers?: Record<string, PiProviderConfig>;
}

export interface PiModelOverrideConfig {
	name?: string;
	reasoning?: boolean;
	input?: ("text" | "image")[];
	contextWindow?: number;
	maxTokens?: number;
	maxTokensField?: string;
	thinkingLevelMap?: ThinkingLevelMap;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	cost?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
}

export interface PiProviderConfig {
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	api?: string;
	headers?: Record<string, string>;
	authHeader?: boolean;
	compat?: Record<string, unknown>;
	models?: PiModelConfig[];
	modelOverrides?: Record<string, PiModelOverrideConfig>;
}

export interface PiModelConfig extends PiModelOverrideConfig {
	id: string;
	api?: string;
	baseUrl?: string;
}

export interface PiSettingsFile {
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: ModelThinkingLevel;
	enabledModels?: string[];
}

export interface LoadedPiConfig {
	readonly agentDir: string;
	readonly modelsPath?: string;
	readonly authPath?: string;
	readonly loadedProviders: readonly string[];
	readonly configProviders?: readonly string[];
	readonly authProviders: readonly string[];
	readonly defaultModel?: ModelRef;
	readonly defaultThinkingLevel?: ModelThinkingLevel;
	readonly enabledModels: readonly string[];
	readonly appendSystem?: string;
}

export interface RegisterProvidersOptions {
	readonly env?: NodeJS.ProcessEnv;
}

export const VALID_THINKING_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
