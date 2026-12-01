import fs from "node:fs/promises";
import net from "node:net";
import { runCmd } from "./git.ts";
import type { WatchedRepo } from "./state.ts";

export type PreflightStatus = "ok" | "warn" | "fail";

export interface PreflightCheck {
	readonly id: string;
	readonly label: string;
	readonly status: PreflightStatus;
	readonly detail: string;
	readonly hint?: string;
}

export interface PreflightReport {
	readonly ok: boolean;
	readonly hasWarnings: boolean;
	readonly checks: readonly PreflightCheck[];
}

export type PreflightCmdRunner = (
	file: string,
	args: readonly string[],
	cwd: string,
	options?: { readonly allowExitCodes?: readonly number[]; readonly timeoutMs?: number },
) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;

export interface ParsedGitRemote {
	readonly protocol: "ssh" | "https" | "other";
	readonly host?: string;
	readonly sshTarget?: string;
}

export function parseGitRemoteUrl(rawUrl: string): ParsedGitRemote {
	const url = rawUrl.trim();
	// SCP-like SSH: git@github.com:org/repo.git
	const scp = url.match(/^([^@\s/]+)@([^:\s/]+):(.+)$/);
	if (scp) {
		const user = scp[1]!;
		const host = scp[2]!;
		return { protocol: "ssh", host, sshTarget: `${user}@${host}` };
	}
	// Explicit ssh:// URL: ssh://git@github.com/org/repo.git or ssh://git@github.com:22/org/repo.git
	if (/^ssh:\/\//i.test(url)) {
		try {
			const parsed = new URL(url);
			const user = parsed.username || "git";
			const host = parsed.hostname;
			return { protocol: "ssh", host, sshTarget: `${user}@${host}` };
		} catch {
			return { protocol: "ssh" };
		}
	}
	if (/^https?:\/\//i.test(url)) {
		try {
			const parsed = new URL(url);
			return { protocol: "https", host: parsed.hostname };
		} catch {
			return { protocol: "https" };
		}
	}
	return { protocol: "other" };
}

export type PreflightEndpointProbe = (
	url: string,
	timeoutMs?: number,
) => Promise<{ readonly ok: true } | { readonly ok: false; readonly code?: string; readonly error: string }>;

function extractSocketError(err: unknown): { readonly code?: string; readonly error: string } {
	if (err instanceof AggregateError && err.errors.length > 0) {
		const first = err.errors[0] as NodeJS.ErrnoException | undefined;
		const code = first?.code;
		const msg = first?.message || code || err.message || "Connection failed";
		return { ...(code ? { code } : {}), error: code && !msg.includes(code) ? `${code}: ${msg}` : msg };
	}
	const e = err as NodeJS.ErrnoException | undefined;
	const code = e?.code;
	const msg = e?.message || String(err);
	return { ...(code ? { code } : {}), error: code && !msg.includes(code) ? `${code}: ${msg}` : msg };
}

export async function probeTcpEndpoint(
	rawUrl: string,
	timeoutMs = 4_000,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly code?: string; readonly error: string }> {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return { ok: false, error: `Invalid URL: ${rawUrl}` };
	}
	const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
	const host = parsed.hostname.replace(/^\[|\]$/g, "");
	return await new Promise((resolve) => {
		let settled = false;
		const finish = (
			result: { readonly ok: true } | { readonly ok: false; readonly code?: string; readonly error: string },
		) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};
		const socket = net.createConnection({ host, port, autoSelectFamily: true });
		const timer = setTimeout(() => {
			finish({ ok: false, code: "ETIMEDOUT", error: `Connection timed out after ${timeoutMs}ms` });
		}, timeoutMs);
		socket.once("connect", () => finish({ ok: true }));
		socket.once("error", (err) => finish({ ok: false, ...extractSocketError(err) }));
	});
}

function isLocalHostname(hostname: string): boolean {
	const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
	return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0";
}

export async function runStartupPreflight(options: {
	readonly repos: readonly Pick<WatchedRepo, "ownerRepo" | "localPath">[];
	readonly modelConfigured?: boolean;
	readonly modelLabel?: string;
	readonly modelBaseUrl?: string;
	readonly runner?: PreflightCmdRunner;
	readonly pathExists?: (p: string) => Promise<boolean>;
	readonly probeEndpoint?: PreflightEndpointProbe;
}): Promise<PreflightReport> {
	const runner: PreflightCmdRunner =
		options.runner ??
		((file, args, cwd, opts) =>
			runCmd(file, args, cwd, {
				...(opts?.allowExitCodes ? { allowExitCodes: opts.allowExitCodes } : {}),
				...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
			}));
	const pathExists =
		options.pathExists ??
		(async (p: string) => {
			try {
				await fs.access(p);
				return true;
			} catch {
				return false;
			}
		});

	const checks: PreflightCheck[] = [];

	// 1. Inspect watched repo paths & origin remote URLs in parallel
	const repoResults = await Promise.all(
		options.repos.map(async (repo) => {
			const exists = await pathExists(repo.localPath);
			if (!exists) {
				return { repo, exists: false as const, remote: undefined as ParsedGitRemote | undefined };
			}
			try {
				const res = await runner("git", ["remote", "get-url", "origin"], repo.localPath, {
					allowExitCodes: [0, 2, 128],
					timeoutMs: 4_000,
				});
				const remoteUrl = res.exitCode === 0 ? res.stdout.trim() : "";
				return {
					repo,
					exists: true as const,
					remote: remoteUrl ? parseGitRemoteUrl(remoteUrl) : undefined,
				};
			} catch {
				return { repo, exists: true as const, remote: undefined };
			}
		}),
	);

	const missingRepos = repoResults.filter((r) => !r.exists);
	if (options.repos.length === 0) {
		checks.push({
			id: "repos",
			label: "Watched repos",
			status: "warn",
			detail: "No repositories configured yet.",
			hint: "Press '+' in the TUI or run `add-repo /path/to/repo` to watch a repository.",
		});
	} else if (missingRepos.length > 0) {
		checks.push({
			id: "repos",
			label: "Watched repos",
			status: "fail",
			detail: `Missing local path(s): ${missingRepos.map((r) => `${r.repo.ownerRepo} (${r.repo.localPath})`).join(", ")}`,
			hint: "Verify the repo paths exist or remove stale repos with `remove-repo`.",
		});
	} else {
		checks.push({
			id: "repos",
			label: "Watched repos",
			status: "ok",
			detail: `${options.repos.length} repo(s) ready`,
		});
	}

	// Collect unique hosts for gh auth and unique SSH targets for ssh connectivity checks
	const ghHosts = new Set<string>();
	const sshTargets = new Map<string, string[]>();
	for (const r of repoResults) {
		if (!r.exists) continue;
		if (r.remote?.host) ghHosts.add(r.remote.host);
		if (r.remote?.protocol === "ssh" && r.remote.sshTarget) {
			const list = sshTargets.get(r.remote.sshTarget) ?? [];
			list.push(r.repo.ownerRepo);
			sshTargets.set(r.remote.sshTarget, list);
		}
	}
	if (ghHosts.size === 0) ghHosts.add("github.com");

	// 2. Check GitHub CLI authentication for each host & SSH auth for each SSH target in parallel
	const ghChecksPromise = Promise.all(
		[...ghHosts].map(async (host): Promise<PreflightCheck> => {
			try {
				const res = await runner("gh", ["auth", "token", "--hostname", host], process.cwd(), {
					allowExitCodes: [0, 1],
					timeoutMs: 5_000,
				});
				if (res.exitCode === 0 && res.stdout.trim().length > 0) {
					return {
						id: `gh:${host}`,
						label: `GitHub CLI (${host})`,
						status: "ok",
						detail: "authenticated",
					};
				}
				return {
					id: `gh:${host}`,
					label: `GitHub CLI (${host})`,
					status: "fail",
					detail: res.stderr.trim() || `not authenticated for ${host}`,
					hint: host === "github.com" ? "Run: gh auth login" : `Run: gh auth login --hostname ${host}`,
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return {
					id: `gh:${host}`,
					label: `GitHub CLI (${host})`,
					status: "fail",
					detail: msg,
					hint: "Install GitHub CLI (`gh`) and run `gh auth login`.",
				};
			}
		}),
	);

	const sshChecksPromise = Promise.all(
		[...sshTargets.entries()].map(async ([target, repoNames]): Promise<PreflightCheck> => {
			try {
				const res = await runner(
					"ssh",
					["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-T", target],
					process.cwd(),
					{
						// GitHub / GHE returns exit code 1 with "successfully authenticated"
						allowExitCodes: [0, 1, 255],
						timeoutMs: 7_000,
					},
				);
				const combined = `${res.stdout}\n${res.stderr}`.trim();
				const authed =
					res.exitCode === 0 ||
					/successfully authenticated|welcome to gitlab/i.test(combined);
				if (authed) {
					return {
						id: `ssh:${target}`,
						label: `SSH git auth (${target})`,
						status: "ok",
						detail: `authenticated (${repoNames.length} repo${repoNames.length === 1 ? "" : "s"})`,
					};
				}

				// Inspect ssh-agent to give a tailored fix command
				let agentHint = `Verify SSH key access with: ssh -T ${target}`;
				try {
					const agentRes = await runner("ssh-add", ["-l"], process.cwd(), {
						allowExitCodes: [0, 1, 2],
						timeoutMs: 3_000,
					});
					const agentOut = `${agentRes.stdout}\n${agentRes.stderr}`;
					if (agentRes.exitCode === 1 || /no identities/i.test(agentOut)) {
						agentHint =
							process.platform === "darwin"
								? "No SSH keys loaded in ssh-agent. Run: ssh-add --apple-use-keychain (or ssh-add ~/.ssh/<key>)"
								: "No SSH keys loaded in ssh-agent. Run: ssh-add ~/.ssh/<key>";
					} else if (agentRes.exitCode === 2 || /could not open a connection/i.test(agentOut)) {
						agentHint = "ssh-agent is not running. Start it (`eval \"$(ssh-agent -s)\"`) and run `ssh-add`.";
					}
				} catch {
					// keep default hint
				}

				const firstLine = combined.split(/\r?\n/).find((l) => l.trim().length > 0) ?? `exit ${res.exitCode}`;
				return {
					id: `ssh:${target}`,
					label: `SSH git auth (${target})`,
					status: "fail",
					detail: `${firstLine} (affects ${repoNames.join(", ")})`,
					hint: agentHint,
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return {
					id: `ssh:${target}`,
					label: `SSH git auth (${target})`,
					status: "fail",
					detail: msg,
					hint: `Check SSH connectivity with: ssh -T ${target}`,
				};
			}
		}),
	);

	const probeEndpoint = options.probeEndpoint ?? probeTcpEndpoint;

	const modelEndpointPromise: Promise<PreflightCheck | undefined> = (async () => {
		const rawUrl = options.modelBaseUrl?.trim();
		if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return undefined;
		let origin = rawUrl;
		let isLocal = false;
		try {
			const parsed = new URL(rawUrl);
			origin = parsed.origin;
			isLocal = isLocalHostname(parsed.hostname);
		} catch {
			// handled by probeEndpoint
		}
		const providerName = options.modelLabel?.split("/")[0] || "model";
		const res = await probeEndpoint(rawUrl, 4_000);
		if (res.ok) {
			return {
				id: "model-endpoint",
				label: `AI model endpoint (${providerName})`,
				status: "ok",
				detail: `reachable (${origin})`,
			};
		}
		const isRefused = res.code === "ECONNREFUSED" || /ECONNREFUSED/i.test(res.error);
		return {
			id: "model-endpoint",
			label: `AI model endpoint (${providerName})`,
			status: "fail",
			detail: `cannot connect to ${origin} (${res.code ?? res.error})`,
			hint:
				isLocal && isRefused
					? `Local proxy at ${origin} is not running. Start your ${providerName} service first, or switch models with --model / Ctrl+M.`
					: `Check network/VPN access to ${origin}, or switch models with --model / Ctrl+M.`,
		};
	})();

	const [ghChecks, sshChecks, modelEndpointCheck] = await Promise.all([
		ghChecksPromise,
		sshChecksPromise,
		modelEndpointPromise,
	]);
	checks.push(...ghChecks, ...sshChecks);

	// 3. Model / provider configuration & endpoint reachability check
	if (options.modelConfigured !== undefined) {
		checks.push(
			options.modelConfigured
				? {
						id: "model",
						label: "AI model config",
						status: "ok",
						detail: options.modelLabel ?? "configured",
					}
				: {
						id: "model",
						label: "AI model config",
						status: "warn",
						detail: "No provider API key or ~/.pi/agent/models.json detected.",
						hint: "Set an API key (e.g. ANTHROPIC_API_KEY / OPENAI_API_KEY) or configure ~/.pi/agent/models.json.",
					},
		);
	}
	if (modelEndpointCheck) {
		checks.push(modelEndpointCheck);
	}

	const ok = checks.every((c) => c.status !== "fail");
	const hasWarnings = checks.some((c) => c.status === "warn");
	return { ok, hasWarnings, checks };
}

export function formatPreflightReport(report: PreflightReport, useColor = true): string {
	const green = useColor ? "\x1b[32m" : "";
	const yellow = useColor ? "\x1b[33m" : "";
	const red = useColor ? "\x1b[31m" : "";
	const bold = useColor ? "\x1b[1m" : "";
	const dim = useColor ? "\x1b[2m" : "";
	const reset = useColor ? "\x1b[0m" : "";

	const lines: string[] = [`${bold}PR Shepherd — Preflight Check${reset}`];
	for (const c of report.checks) {
		const icon =
			c.status === "ok"
				? `${green}✓${reset}`
				: c.status === "warn"
					? `${yellow}!${reset}`
					: `${red}✗${reset}`;
		lines.push(`  ${icon} ${bold}${c.label}${reset}: ${c.detail}`);
		if (c.hint && c.status !== "ok") {
			lines.push(`    ${dim}→ ${c.hint}${reset}`);
		}
	}
	return lines.join("\n");
}
