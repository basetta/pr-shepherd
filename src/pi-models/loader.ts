import fs from "node:fs";
import path from "node:path";
import type { ModelThinkingLevel, MutableModels } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { resolvePiAgentDir } from "./credentials.ts";
import { registerCustomProviders } from "./providers.ts";
import { type LoadedPiConfig, type PiModelsFile, type PiSettingsFile, VALID_THINKING_LEVELS } from "./types.ts";

export function loadPiCustomProviders(
	models: MutableModels,
	options?: {
		readonly agentDir?: string;
		readonly modelsJsonPath?: string;
		readonly env?: NodeJS.ProcessEnv;
	},
): LoadedPiConfig {
	const env = options?.env ?? process.env;
	const agentDir = options?.agentDir ?? resolvePiAgentDir(env);
	const modelsPath = options?.modelsJsonPath ?? path.join(agentDir, "models.json");
	const settingsPath = path.join(agentDir, "settings.json");
	const authPath = path.join(agentDir, "auth.json");
	const appendSystemPath = path.join(agentDir, "APPEND_SYSTEM.md");

	const loadedProviders: string[] = [];

	if (fs.existsSync(modelsPath)) {
		const raw = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as PiModelsFile;
		loadedProviders.push(...registerCustomProviders(models, raw.providers ?? {}, modelsPath, { env: options?.env }));
	}

	let authProviders: string[] = [];
	if (fs.existsSync(authPath)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				authProviders = Object.keys(parsed);
			}
		} catch {
			// Ignore malformed auth.json
		}
	}

	let defaultModel: ModelRef | undefined;
	let defaultThinkingLevel: ModelThinkingLevel | undefined;
	let enabledModels: string[] = [];
	if (fs.existsSync(settingsPath)) {
		try {
			const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as PiSettingsFile;
			if (settings.defaultProvider && settings.defaultModel) {
				if (models.getModel(settings.defaultProvider, settings.defaultModel)) {
					defaultModel = {
						provider: settings.defaultProvider,
						modelId: settings.defaultModel,
					};
				}
			}
			if (settings.defaultThinkingLevel && VALID_THINKING_LEVELS.has(settings.defaultThinkingLevel)) {
				defaultThinkingLevel = settings.defaultThinkingLevel;
			}
			if (Array.isArray(settings.enabledModels)) {
				enabledModels = settings.enabledModels.filter((entry): entry is string => typeof entry === "string");
			}
		} catch {
			// Ignore malformed settings.json and fall back to env detection.
		}
	}

	let appendSystem: string | undefined;
	if (fs.existsSync(appendSystemPath)) {
		const text = fs.readFileSync(appendSystemPath, "utf8").trim();
		if (text) appendSystem = text;
	}

	return {
		agentDir,
		modelsPath: fs.existsSync(modelsPath) ? modelsPath : undefined,
		authPath: fs.existsSync(authPath) ? authPath : undefined,
		loadedProviders,
		authProviders,
		defaultModel,
		defaultThinkingLevel,
		enabledModels,
		appendSystem,
	};
}
