import { exec } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AuthContext, ProviderHeaders } from "@earendil-works/pi-ai";

const ENV_VAR_NAME_START = /[A-Za-z_]/;
const ENV_VAR_NAME_CONTINUE = /[A-Za-z0-9_]/;
const BARE_ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const COMMAND_TIMEOUT_MS = 10_000;

export type ConfigTemplatePart =
	| { readonly type: "literal"; readonly value: string }
	| { readonly type: "env"; readonly name: string };

export type ParsedConfigValueReference =
	| { readonly type: "command"; readonly command: string }
	| { readonly type: "template"; readonly parts: readonly ConfigTemplatePart[] };

export type EnvLookup = (name: string) => Promise<string | undefined>;

export interface ResolveConfigValueOptions {
	readonly allowBareEnvName?: boolean;
	readonly literalSource?: string;
	readonly commandEnv?: NodeJS.ProcessEnv;
}

export interface ResolvedConfigValue {
	readonly value: string;
	readonly source: string;
}

function appendLiteral(parts: ConfigTemplatePart[], value: string): void {
	if (value.length === 0) return;
	const last = parts[parts.length - 1];
	if (last?.type === "literal") {
		parts[parts.length - 1] = { type: "literal", value: last.value + value };
	} else {
		parts.push({ type: "literal", value });
	}
}

/**
 * Parse a Pi `models.json` string value (`apiKey` or header value).
 *
 * Supported syntax:
 * - `!command`: shell command whose trimmed stdout is used
 * - `$NAME` / `${NAME}`: environment variable reference (standalone or embedded)
 * - `$$`: literal `$`
 * - `$!`: literal `!`
 */
export function parseConfigValueReference(config: string): ParsedConfigValueReference {
	if (config.startsWith("!")) {
		return { type: "command", command: config.slice(1) };
	}

	const parts: ConfigTemplatePart[] = [];
	let i = 0;

	while (i < config.length) {
		const ch = config[i]!;
		if (ch !== "$") {
			appendLiteral(parts, ch);
			i += 1;
			continue;
		}

		const next = config[i + 1];
		if (next === "$") {
			appendLiteral(parts, "$");
			i += 2;
			continue;
		}
		if (next === "!") {
			appendLiteral(parts, "!");
			i += 2;
			continue;
		}
		if (next === "{") {
			const closeIdx = config.indexOf("}", i + 2);
			if (closeIdx > i + 2) {
				const name = config.slice(i + 2, closeIdx);
				if (BARE_ENV_VAR_RE.test(name)) {
					parts.push({ type: "env", name });
					i = closeIdx + 1;
					continue;
				}
			}
			appendLiteral(parts, "$");
			i += 1;
			continue;
		}
		if (next && ENV_VAR_NAME_START.test(next)) {
			let end = i + 2;
			while (end < config.length && ENV_VAR_NAME_CONTINUE.test(config[end]!)) {
				end += 1;
			}
			parts.push({ type: "env", name: config.slice(i + 1, end) });
			i = end;
			continue;
		}

		appendLiteral(parts, "$");
		i += 1;
	}

	return { type: "template", parts };
}

export function isCommandConfigValue(config: string): boolean {
	return config.startsWith("!");
}

export function getConfigValueEnvVarNames(config: string): string[] {
	const parsed = parseConfigValueReference(config);
	if (parsed.type !== "template") return [];
	const names: string[] = [];
	const seen = new Set<string>();
	for (const part of parsed.parts) {
		if (part.type !== "env" || seen.has(part.name)) continue;
		seen.add(part.name);
		names.push(part.name);
	}
	return names;
}

async function executeConfigCommand(
	command: string,
	signal?: AbortSignal,
	commandEnv?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
	signal?.throwIfAborted();
	if (!command.trim()) return undefined;

	return await new Promise<string | undefined>((resolve, reject) => {
		exec(
			command,
			{
				timeout: COMMAND_TIMEOUT_MS,
				maxBuffer: 1024 * 1024,
				encoding: "utf8",
				signal,
				...(commandEnv !== undefined ? { env: commandEnv } : {}),
				windowsHide: true,
			},
			(error, stdout) => {
				if (signal?.aborted) {
					reject(signal.reason ?? error);
					return;
				}
				if (error) {
					resolve(undefined);
					return;
				}
				const trimmed = stdout.trim();
				resolve(trimmed.length > 0 ? trimmed : undefined);
			},
		);
	});
}

/**
 * Resolve a configured string value (`apiKey` or header value), throwing a clear
 * error when a referenced environment variable is unset or a `!command` fails.
 */
export async function resolveConfigValueOrThrow(
	config: string,
	description: string,
	lookupEnv: EnvLookup,
	signal?: AbortSignal,
	options?: ResolveConfigValueOptions,
): Promise<ResolvedConfigValue> {
	signal?.throwIfAborted();
	const parsed = parseConfigValueReference(config);

	if (parsed.type === "command") {
		const output = await executeConfigCommand(parsed.command, signal, options?.commandEnv);
		signal?.throwIfAborted();
		if (output === undefined) {
			throw new Error(`Failed to resolve ${description} from shell command: ${parsed.command}`);
		}
		return { value: output, source: `command:!${parsed.command}` };
	}

	const envParts = parsed.parts.filter((part) => part.type === "env");
	if (envParts.length > 0) {
		const missing: string[] = [];
		const missingSeen = new Set<string>();
		const resolvedParts: string[] = [];

		for (const part of parsed.parts) {
			if (part.type === "literal") {
				resolvedParts.push(part.value);
				continue;
			}
			const fromEnv = await lookupEnv(part.name);
			signal?.throwIfAborted();
			if (!fromEnv) {
				if (!missingSeen.has(part.name)) {
					missingSeen.add(part.name);
					missing.push(part.name);
				}
				continue;
			}
			resolvedParts.push(fromEnv);
		}

		if (missing.length === 1) {
			throw new Error(`Failed to resolve ${description} from environment variable: ${missing[0]}`);
		}
		if (missing.length > 1) {
			throw new Error(`Failed to resolve ${description} from environment variables: ${missing.join(", ")}`);
		}

		const source = envParts.length === 1 ? `env:${envParts[0]!.name}` : (options?.literalSource ?? "configured value");
		return { value: resolvedParts.join(""), source };
	}

	const literalValue = parsed.parts.map((part) => (part.type === "literal" ? part.value : "")).join("");

	// Backwards compatibility for bare env var names in apiKey (e.g. `apiKey: "PROXY_KEY"`).
	if (options?.allowBareEnvName && BARE_ENV_VAR_RE.test(config) && literalValue === config) {
		const fromEnv = await lookupEnv(config);
		signal?.throwIfAborted();
		if (fromEnv) {
			return { value: fromEnv, source: `env:${config}` };
		}
	}

	return { value: literalValue, source: options?.literalSource ?? "configured value" };
}

export async function resolveHeadersOrThrow(
	headers: Record<string, string> | undefined,
	description: string,
	lookupEnv: EnvLookup,
	signal?: AbortSignal,
	commandEnv?: NodeJS.ProcessEnv,
): Promise<Record<string, string> | undefined> {
	if (!headers) return undefined;
	const entries = Object.entries(headers);
	if (entries.length === 0) return undefined;

	const resolved: Record<string, string> = {};
	for (const [key, rawValue] of entries) {
		const result = await resolveConfigValueOrThrow(rawValue, `${description} header "${key}"`, lookupEnv, signal, {
			allowBareEnvName: false,
			commandEnv,
		});
		resolved[key] = result.value;
	}
	return resolved;
}

/**
 * Merge header records left-to-right using case-insensitive key replacement.
 */
export function mergeHeadersCaseInsensitive(...maps: (ProviderHeaders | undefined)[]): ProviderHeaders | undefined {
	let merged: ProviderHeaders | undefined;
	const keyByLower = new Map<string, string>();

	for (const map of maps) {
		if (!map) continue;
		for (const [key, value] of Object.entries(map)) {
			merged ??= {};
			const lower = key.toLowerCase();
			const existing = keyByLower.get(lower);
			if (existing !== undefined && existing !== key) {
				delete merged[existing];
			}
			keyByLower.set(lower, key);
			merged[key] = value;
		}
	}

	return merged;
}

function expandHomePath(filePath: string, env: NodeJS.ProcessEnv): string {
	const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
	if (filePath === "~") return home;
	if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
		return path.join(home, filePath.slice(2));
	}
	return filePath;
}

/**
 * Create a pi-ai `AuthContext` backed by an explicit environment map instead of
 * reading global `process.env`.
 */
export function createEnvAuthContext(env: NodeJS.ProcessEnv): AuthContext {
	return {
		async env(name: string): Promise<string | undefined> {
			const value = env[name];
			return typeof value === "string" && value.trim().length > 0 ? value : undefined;
		},
		async fileExists(filePath: string): Promise<boolean> {
			try {
				await fsp.access(expandHomePath(filePath, env));
				return true;
			} catch {
				return false;
			}
		},
	};
}
