import type { AnyModel, AuthResult, MutableModels, Provider, ProviderAuth } from "@earendil-works/pi-ai";
import { ModelsError } from "@earendil-works/pi-ai";
import {
	type EnvLookup,
	getConfigValueEnvVarNames,
	isCommandConfigValue,
	mergeHeadersCaseInsensitive,
	resolveConfigValueOrThrow,
	resolveHeadersOrThrow,
} from "../pi-config-value.ts";
import type { PiProviderConfig } from "./types.ts";

/**
 * Environment variable name for a configured `apiKey`.
 * Pi's `models.json` writes env references as `$NAME` or `${NAME}`; a bare `NAME` also works.
 * Anything else (a literal key) is returned unchanged and is looked up as-is.
 */
export function envReferenceName(configured: string): string {
	const match =
		configured.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/) ?? configured.match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/);
	return match?.[1] ?? configured;
}

export interface ModelHeadersState {
	readonly headersByModel: Map<string, Record<string, string>>;
	env?: NodeJS.ProcessEnv;
}

const MODEL_HEADERS_STATE = new WeakMap<MutableModels, ModelHeadersState>();

function nonEmptyEnvValue(
	env: NodeJS.ProcessEnv | Record<string, string> | undefined,
	name: string,
): string | undefined {
	const value = env?.[name];
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function combineCommandEnv(
	...envs: (NodeJS.ProcessEnv | Record<string, string> | undefined)[]
): NodeJS.ProcessEnv | undefined {
	const defined = envs.filter((entry): entry is NodeJS.ProcessEnv | Record<string, string> => entry !== undefined);
	if (defined.length === 0) return undefined;
	return Object.assign({}, ...defined) as NodeJS.ProcessEnv;
}

export function getOrInstallModelHeadersState(models: MutableModels, env?: NodeJS.ProcessEnv): ModelHeadersState {
	const existing = MODEL_HEADERS_STATE.get(models);
	if (existing) {
		if (env !== undefined) existing.env = env;
		return existing;
	}

	const state: ModelHeadersState = {
		headersByModel: new Map(),
		env,
	};
	MODEL_HEADERS_STATE.set(models, state);

	type GetAuthOverrides = Parameters<MutableModels["getAuth"]>[1];
	const originalGetAuth = models.getAuth.bind(models) as (
		providerOrModel: string | AnyModel,
		overrides?: GetAuthOverrides,
	) => Promise<AuthResult | undefined>;

	models.getAuth = (async (
		providerOrModel: string | AnyModel,
		overrides?: GetAuthOverrides,
	): Promise<AuthResult | undefined> => {
		const result = await originalGetAuth(providerOrModel, overrides);
		if (!result || typeof providerOrModel === "string") return result;

		const rawHeaders = state.headersByModel.get(`${providerOrModel.provider}\0${providerOrModel.id}`);
		if (!rawHeaders) return result;

		const lookupEnv: EnvLookup = async (name) =>
			nonEmptyEnvValue(overrides?.env, name) ??
			nonEmptyEnvValue(result.env, name) ??
			nonEmptyEnvValue(state.env ?? process.env, name);
		const commandEnv = combineCommandEnv(state.env, result.env, overrides?.env);

		try {
			const resolvedHeaders = await resolveHeadersOrThrow(
				rawHeaders,
				`model "${providerOrModel.provider}/${providerOrModel.id}"`,
				lookupEnv,
				overrides?.signal,
				commandEnv,
			);
			return {
				...result,
				auth: {
					...result.auth,
					headers: mergeHeadersCaseInsensitive(result.auth.headers, resolvedHeaders),
				},
			};
		} catch (error) {
			if (overrides?.signal?.aborted) throw error;
			throw new ModelsError(
				"auth",
				`Header resolution failed for model ${providerOrModel.provider}/${providerOrModel.id}`,
				{
					cause: error,
				},
			);
		}
	}) as MutableModels["getAuth"];

	return state;
}

export function recordModelHeaders(
	state: ModelHeadersState,
	providerId: string,
	modelId: string,
	...headerMaps: (Record<string, string> | undefined)[]
): void {
	const merged = mergeHeadersCaseInsensitive(...headerMaps) as Record<string, string> | undefined;
	const key = `${providerId}\0${modelId}`;
	if (merged && Object.keys(merged).length > 0) {
		state.headersByModel.set(key, merged);
	}
}

async function applyProviderHeadersAndAuthHeader(
	result: AuthResult,
	providerId: string,
	cfg: PiProviderConfig,
	lookupEnv: EnvLookup,
	signal: AbortSignal | undefined,
	commandEnv: NodeJS.ProcessEnv | undefined,
): Promise<AuthResult> {
	const resolvedHeaders = await resolveHeadersOrThrow(
		cfg.headers,
		`provider "${providerId}"`,
		lookupEnv,
		signal,
		commandEnv,
	);
	let headers = mergeHeadersCaseInsensitive(result.auth.headers, resolvedHeaders);
	if (cfg.authHeader === true) {
		const apiKey = result.auth.apiKey;
		if (!apiKey) {
			throw new Error(`Provider "${providerId}" has authHeader enabled, which requires a resolved API key`);
		}
		headers = mergeHeadersCaseInsensitive(headers, { Authorization: `Bearer ${apiKey}` });
	}
	return {
		...result,
		auth: {
			...result.auth,
			...(headers ? { headers } : {}),
		},
	};
}

export function composeProviderAuth(
	providerId: string,
	cfg: PiProviderConfig,
	sourceLabel: string,
	base: Provider | undefined,
	env: NodeJS.ProcessEnv | undefined,
): ProviderAuth {
	const configuredApiKey = cfg.apiKey?.trim() || undefined;
	const inheritedApiKey = base?.auth.apiKey;
	const inheritedOAuth = base?.auth.oauth;

	const apiKeyAuth: ProviderAuth["apiKey"] = {
		name: inheritedApiKey?.name ?? `${providerId} API key`,
		login:
			inheritedApiKey?.login ??
			(async (interaction) => {
				interaction.signal.throwIfAborted();
				const key = await interaction.prompt({ type: "secret", message: `Enter ${providerId} API key` });
				return { type: "api_key", key };
			}),
		check: async ({ ctx, credential, signal }) => {
			signal.throwIfAborted();
			if (credential) {
				if (inheritedApiKey?.check) {
					return inheritedApiKey.check({ ctx, credential, signal });
				}
				if (credential.key) {
					return { type: "api_key", source: "stored credential" };
				}
				if (inheritedApiKey) {
					const resolved = await inheritedApiKey.resolve({ ctx, credential, signal });
					return resolved ? { type: "api_key", source: resolved.source } : undefined;
				}
				return undefined;
			}
			if (configuredApiKey) {
				if (isCommandConfigValue(configuredApiKey)) {
					return { type: "api_key", source: "configured API key" };
				}
				const envVars = getConfigValueEnvVarNames(configuredApiKey);
				if (envVars.length > 0) {
					for (const name of envVars) {
						const value = await ctx.env(name);
						signal.throwIfAborted();
						if (!value) return undefined;
					}
					return {
						type: "api_key",
						source: envVars.length === 1 ? `env:${envVars[0]}` : "configured API key",
					};
				}
				return { type: "api_key", source: sourceLabel };
			}
			if (inheritedApiKey) {
				if (inheritedApiKey.check) {
					return inheritedApiKey.check({ ctx, credential, signal });
				}
				const resolved = await inheritedApiKey.resolve({ ctx, credential, signal });
				return resolved ? { type: "api_key", source: resolved.source } : undefined;
			}
			return { type: "api_key", source: `${sourceLabel} (keyless)` };
		},
		resolve: async ({ ctx, credential, signal }) => {
			signal.throwIfAborted();
			const lookupEnv: EnvLookup = async (name) => nonEmptyEnvValue(credential?.env, name) ?? (await ctx.env(name));
			const commandEnv = combineCommandEnv(env, credential?.env);

			let resolution: AuthResult | undefined;
			if (credential) {
				if (inheritedApiKey) {
					resolution = await inheritedApiKey.resolve({ ctx, credential, signal });
				} else if (credential.key) {
					resolution = {
						auth: { apiKey: credential.key },
						...(credential.env ? { env: credential.env } : {}),
						source: "stored credential",
					};
				}
			} else if (configuredApiKey) {
				const resolved = await resolveConfigValueOrThrow(
					configuredApiKey,
					`API key for provider "${providerId}"`,
					lookupEnv,
					signal,
					{
						allowBareEnvName: true,
						literalSource: sourceLabel,
						commandEnv,
					},
				);
				if (inheritedApiKey) {
					const inherited = await inheritedApiKey.resolve({
						ctx,
						credential: { type: "api_key", key: resolved.value },
						signal,
					});
					resolution = inherited
						? { ...inherited, source: resolved.source }
						: { auth: { apiKey: resolved.value }, source: resolved.source };
				} else {
					resolution = { auth: { apiKey: resolved.value }, source: resolved.source };
				}
			} else if (inheritedApiKey) {
				resolution = await inheritedApiKey.resolve({ ctx, credential, signal });
			} else {
				resolution = { auth: { apiKey: "dummy" }, source: `${sourceLabel} (keyless)` };
			}

			if (!resolution) return undefined;

			const headerLookupEnv: EnvLookup = async (name) =>
				nonEmptyEnvValue(resolution.env, name) ?? nonEmptyEnvValue(credential?.env, name) ?? (await ctx.env(name));
			const headerCommandEnv = combineCommandEnv(commandEnv, resolution.env);

			return applyProviderHeadersAndAuthHeader(resolution, providerId, cfg, headerLookupEnv, signal, headerCommandEnv);
		},
	};

	const oauthAuth: ProviderAuth["oauth"] =
		inheritedOAuth && (cfg.headers || cfg.authHeader === true)
			? {
					...inheritedOAuth,
					toAuth: async (credential) => {
						const baseAuth = await inheritedOAuth.toAuth(credential);
						const lookupEnv: EnvLookup = async (name) => nonEmptyEnvValue(env ?? process.env, name);
						const wrapped = await applyProviderHeadersAndAuthHeader(
							{ auth: baseAuth, source: "OAuth" },
							providerId,
							cfg,
							lookupEnv,
							undefined,
							env,
						);
						return wrapped.auth;
					},
				}
			: inheritedOAuth;

	return {
		apiKey: apiKeyAuth,
		...(oauthAuth ? { oauth: oauthAuth } : {}),
	};
}
