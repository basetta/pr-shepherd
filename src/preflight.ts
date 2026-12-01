import fs from "node:fs/promises";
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

export async function runStartupPreflight(options: {
	readonly repos: readonly Pick<WatchedRepo, "ownerRepo" | "localPath">[];
	readonly modelConfigured?: boolean;
	readonly modelLabel?: string;
	readonly runner?: PreflightCmdRunner;
	readonly pathExists?: (p: string) => Promise<boolean>;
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

	const [ghChecks, sshChecks] = await Promise.all([ghChecksPromise, sshChecksPromise]);
	checks.push(...ghChecks, ...sshChecks);

	// 3. Model / provider configuration check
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
