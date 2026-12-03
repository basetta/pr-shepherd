import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type InstallMethod = "homebrew" | "source";

export interface UpdateCheckResult {
	readonly currentVersion: string;
	readonly latestVersion: string;
	readonly releaseUrl: string;
	readonly installMethod: InstallMethod;
	readonly upgradeHint: string;
	readonly fromCache: boolean;
}

interface UpdateCachePayload {
	readonly checkedAt: number;
	readonly latestVersion?: string;
	readonly releaseUrl?: string;
}

export interface CheckForUpdateOptions {
	readonly currentVersion: string;
	readonly repo?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly cachePath?: string;
	readonly scriptPath?: string;
	readonly now?: () => number;
	readonly ttlMs?: number;
	readonly timeoutMs?: number;
	readonly fetchFn?: typeof fetch;
}

const DEFAULT_REPO = "basetta/pr-shepherd";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const ERROR_BACKOFF_MS = 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 2_500;

export function defaultUpdateCachePath(env: NodeJS.ProcessEnv = process.env): string {
	const xdgCache = env.XDG_CACHE_HOME?.trim();
	const baseDir = xdgCache ? path.resolve(xdgCache) : path.join(os.homedir(), ".cache");
	return path.join(baseDir, "pr-shepherd", "update-check.json");
}

export function detectInstallMethod(scriptPath: string = import.meta.filename ?? ""): InstallMethod {
	const normalized = scriptPath.replace(/\\/g, "/").toLowerCase();
	if (
		normalized.includes("/cellar/pr-shepherd/") ||
		normalized.includes("/homebrew/") ||
		normalized.includes("/linuxbrew/")
	) {
		return "homebrew";
	}
	return "source";
}

function parseSemver(raw: string): { readonly major: number; readonly minor: number; readonly patch: number; readonly prerelease: string } | undefined {
	const cleaned = raw.trim().replace(/^v/i, "");
	const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
	if (!match) return undefined;
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		prerelease: match[4] ?? "",
	};
}

/**
 * Compares two semantic version strings (`a` vs `b`).
 * Returns >0 if `a > b`, <0 if `a < b`, and 0 if equal or unparseable.
 */
export function compareSemver(a: string, b: string): number {
	const pa = parseSemver(a);
	const pb = parseSemver(b);
	if (!pa || !pb) return 0;
	if (pa.major !== pb.major) return pa.major - pb.major;
	if (pa.minor !== pb.minor) return pa.minor - pb.minor;
	if (pa.patch !== pb.patch) return pa.patch - pb.patch;
	if (pa.prerelease === pb.prerelease) return 0;
	if (!pa.prerelease) return 1;
	if (!pb.prerelease) return -1;
	return pa.prerelease.localeCompare(pb.prerelease);
}

function buildUpdateResult(
	currentVersion: string,
	latestVersion: string,
	releaseUrl: string,
	installMethod: InstallMethod,
	fromCache: boolean,
): UpdateCheckResult | undefined {
	const cleanCurrent = currentVersion.trim().replace(/^v/i, "");
	const cleanLatest = latestVersion.trim().replace(/^v/i, "");
	if (compareSemver(cleanLatest, cleanCurrent) <= 0) return undefined;
	const upgradeHint =
		installMethod === "homebrew" ? "brew upgrade pr-shepherd" : `git pull && npm run build (${releaseUrl})`;
	return {
		currentVersion: cleanCurrent,
		latestVersion: cleanLatest,
		releaseUrl,
		installMethod,
		upgradeHint,
		fromCache,
	};
}

async function readCache(cachePath: string): Promise<UpdateCachePayload | undefined> {
	try {
		const raw = await fs.readFile(cachePath, "utf8");
		const parsed = JSON.parse(raw) as Partial<UpdateCachePayload>;
		if (typeof parsed.checkedAt !== "number" || !Number.isFinite(parsed.checkedAt)) return undefined;
		return {
			checkedAt: parsed.checkedAt,
			...(typeof parsed.latestVersion === "string" ? { latestVersion: parsed.latestVersion } : {}),
			...(typeof parsed.releaseUrl === "string" ? { releaseUrl: parsed.releaseUrl } : {}),
		};
	} catch {
		return undefined;
	}
}

async function writeCache(cachePath: string, payload: UpdateCachePayload): Promise<void> {
	try {
		await fs.mkdir(path.dirname(cachePath), { recursive: true });
		await fs.writeFile(cachePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	} catch {
		// Best-effort cache write; never fail startup.
	}
}

/**
 * Best-effort, cached check against GitHub Releases for a newer version of `pr-shepherd`.
 * Never throws; returns `undefined` if up to date, offline, disabled, or on error.
 */
export async function checkForUpdate(options: CheckForUpdateOptions): Promise<UpdateCheckResult | undefined> {
	const env = options.env ?? process.env;
	if (
		env.PR_SHEPHERD_NO_UPDATE_CHECK === "1" ||
		env.PR_SHEPHERD_NO_UPDATE_CHECK?.toLowerCase() === "true" ||
		env.CI === "true"
	) {
		return undefined;
	}

	const repo = options.repo ?? DEFAULT_REPO;
	const nowMs = (options.now ?? Date.now)();
	const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const cachePath = options.cachePath ?? defaultUpdateCachePath(env);
	const installMethod = detectInstallMethod(options.scriptPath);
	const fallbackUrl = `https://github.com/${repo}/releases/latest`;

	const cached = await readCache(cachePath);
	if (cached && nowMs - cached.checkedAt >= 0 && nowMs - cached.checkedAt < ttlMs) {
		if (!cached.latestVersion) return undefined;
		return buildUpdateResult(
			options.currentVersion,
			cached.latestVersion,
			cached.releaseUrl || fallbackUrl,
			installMethod,
			true,
		);
	}

	const fetchFn = options.fetchFn ?? globalThis.fetch;
	if (typeof fetchFn !== "function") return undefined;

	try {
		const res = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
			headers: {
				Accept: "application/vnd.github+json",
				"User-Agent": `pr-shepherd/${options.currentVersion}`,
			},
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) {
			await writeCache(cachePath, {
				checkedAt: nowMs - Math.max(0, ttlMs - ERROR_BACKOFF_MS),
				...(cached?.latestVersion ? { latestVersion: cached.latestVersion } : {}),
				...(cached?.releaseUrl ? { releaseUrl: cached.releaseUrl } : {}),
			});
			return undefined;
		}
		const body = (await res.json()) as { tag_name?: unknown; html_url?: unknown };
		const tag = typeof body.tag_name === "string" ? body.tag_name.trim() : "";
		const releaseUrl = typeof body.html_url === "string" && body.html_url.trim() ? body.html_url.trim() : fallbackUrl;
		if (!tag) return undefined;

		const latestVersion = tag.replace(/^v/i, "");
		await writeCache(cachePath, {
			checkedAt: nowMs,
			latestVersion,
			releaseUrl,
		});
		return buildUpdateResult(options.currentVersion, latestVersion, releaseUrl, installMethod, false);
	} catch {
		// Offline / timeout / DNS error — never disturb the user.
		return undefined;
	}
}
