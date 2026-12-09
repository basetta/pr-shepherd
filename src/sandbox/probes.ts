import { sbxExecArgv } from "./argv.ts";
import { CLONE_SOURCE_MOUNT, SANDBOX_REPO_MOUNT } from "./names.ts";
import { formatSbxFailure, runSbx, secretKeysInEnvMap } from "./sbx-cli.ts";
import { type LiveSession, type SandboxExecResult, SandboxUnavailableError } from "./types.ts";

/** What the sandbox probes need from the manager: the sbx binary, its env, and guest exec. */
export interface ProbeHost {
	bin(): string;
	env(): NodeJS.ProcessEnv;
	exec(
		session: LiveSession,
		command: readonly string[],
		options?: {
			readonly stdin?: string;
			readonly timeoutMs?: number;
			readonly maxStdoutBytes?: number;
			readonly interactive?: boolean;
		},
	): Promise<SandboxExecResult>;
}

export function lastLine(text: string): string {
	return (
		text
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0)
			.pop() ?? ""
	);
}

export function uniquePaths(paths: readonly (string | undefined)[]): string[] {
	const out: string[] = [];
	for (const candidate of paths) {
		if (!candidate || out.includes(candidate)) continue;
		out.push(candidate);
	}
	return out;
}

export function isUsableGuestRepo(candidate: string): boolean {
	return candidate.startsWith("/") && candidate !== "/" && candidate !== CLONE_SOURCE_MOUNT;
}

export function parseEnvOutput(
	stdout: string,
): { ok: true; env: Record<string, string> } | { ok: false; reason: string } {
	const env: Record<string, string> = {};
	const delimiter = stdout.includes("\0") ? "\0" : "\n";
	const entries = stdout.split(delimiter).filter((entry) => entry.length > 0);
	if (entries.length === 0) return { ok: false, reason: "empty output" };
	for (const entry of entries) {
		const eq = entry.indexOf("=");
		if (eq <= 0) return { ok: false, reason: "line is not KEY=VALUE" };
		env[entry.slice(0, eq)] = entry.slice(eq + 1);
	}
	return { ok: true, env };
}

export function hasNonEmptyGitConfigValue(stdout: string): boolean {
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		// `--show-origin --get-regexp` prints `<origin>\t<key> <value>` (or `<origin>\t<key>` when empty).
		const tab = trimmed.indexOf("\t");
		const keyAndVal = tab >= 0 ? trimmed.slice(tab + 1).trim() : trimmed;
		const space = keyAndVal.indexOf(" ");
		if (space < 0) continue;
		const value = keyAndVal.slice(space + 1).trim();
		if (value.length > 0) return true;
	}
	return false;
}

export function isSandboxInjectableSecret(entry: unknown): boolean {
	if (!entry || typeof entry !== "object") return true;
	const rec = entry as Record<string, unknown>;
	// Registry secrets are host-only by default unless explicitly injected into sandboxes.
	if (rec.type === "registry" || rec.kind === "registry") {
		const allSandboxes = rec.allSandboxes === true || rec.all_sandboxes === true;
		const sandboxes = Array.isArray(rec.sandboxes) ? rec.sandboxes : [];
		return allSandboxes || sandboxes.length > 0;
	}
	return true;
}

export function globalSecretsHaveEntries(stdout: string): boolean {
	const trimmed = stdout.trim();
	if (!trimmed) return true;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (parsed === null) return false;
		if (Array.isArray(parsed)) {
			return parsed.some((entry) => isSandboxInjectableSecret(entry));
		}
		if (typeof parsed === "object") {
			const record = parsed as Record<string, unknown>;
			if ("secrets" in record) {
				if (record.secrets === null) return false;
				if (Array.isArray(record.secrets)) {
					return record.secrets.some((entry) => isSandboxInjectableSecret(entry));
				}
				return true;
			}
			return Object.keys(record).length > 0;
		}
		return true;
	} catch {
		return true;
	}
}

/**
 * Clone-mode `sbx exec` with no `--workdir` starts in the private clone (the primary workspace).
 * `/run/sandbox/source` is only the read-only host mount. A path is accepted only after
 * `git rev-parse --show-toplevel` and `HEAD` match that path and the disposable clone.
 * https://docs.docker.com/ai/sandboxes/usage/
 * https://docs.docker.com/reference/cli/sbx/inspect/
 */
export async function discoverCloneWorkdir(host: ProbeHost, name: string, expectedSha: string): Promise<string> {
	const inspected = await inspectWorkingDir(host, name);
	const pwd = await runSbx(host.bin(), sbxExecArgv(name, undefined, ["pwd"]), {
		env: host.env(),
		timeoutMs: 30_000,
	});
	if (pwd.exitCode !== 0) {
		throw new SandboxUnavailableError(
			`Refusing sandbox ${name}: could not read the guest working directory (${formatSbxFailure(pwd.stderr, pwd.stdout)}).`,
		);
	}
	const pwdPath = lastLine(pwd.stdout);
	const candidates = uniquePaths([inspected, pwdPath]);
	let reason = "no guest path was a git checkout of the disposable clone";
	for (const candidate of candidates) {
		if (!isUsableGuestRepo(candidate)) {
			reason = `refusing guest path ${candidate || "(empty)"}`;
			continue;
		}
		const verified = await verifyGuestGit(host, name, candidate, expectedSha);
		if (verified === true) return candidate;
		reason = verified;
	}
	throw new SandboxUnavailableError(`Refusing sandbox ${name}: ${reason}.`);
}

export async function verifyReadonlyWorkdir(host: ProbeHost, name: string, expectedSha: string): Promise<string> {
	const verified = await verifyGuestGit(host, name, SANDBOX_REPO_MOUNT, expectedSha);
	if (verified !== true) {
		throw new SandboxUnavailableError(`Refusing read-only sandbox ${name}: ${verified}.`);
	}
	return SANDBOX_REPO_MOUNT;
}

export async function verifyGuestGit(
	host: ProbeHost,
	name: string,
	workdir: string,
	expectedSha: string,
): Promise<true | string> {
	const top = await runSbx(host.bin(), sbxExecArgv(name, workdir, ["git", "rev-parse", "--show-toplevel"]), {
		env: host.env(),
		timeoutMs: 30_000,
	});
	const head = await runSbx(host.bin(), sbxExecArgv(name, workdir, ["git", "rev-parse", "HEAD"]), {
		env: host.env(),
		timeoutMs: 30_000,
	});
	if (top.exitCode !== 0 || head.exitCode !== 0) return "git rev-parse failed in the guest";
	const toplevel = lastLine(top.stdout);
	const headSha = lastLine(head.stdout);
	if (toplevel !== workdir) return `git toplevel ${toplevel || "(empty)"} is not ${workdir}`;
	if (headSha !== expectedSha) return "guest HEAD does not match the disposable clone";
	return true;
}

export async function inspectWorkingDir(host: ProbeHost, name: string): Promise<string | undefined> {
	const inspected = await runSbx(host.bin(), ["--no-input", "inspect", name, "--format", "json"], {
		env: host.env(),
		timeoutMs: 20_000,
	});
	if (inspected.exitCode !== 0) return undefined;
	try {
		const parsed = JSON.parse(inspected.stdout) as { workingDir?: unknown };
		return typeof parsed.workingDir === "string" ? parsed.workingDir : undefined;
	} catch {
		return undefined;
	}
}

export async function assertHostCredentialPolicy(host: ProbeHost): Promise<void> {
	const forwarding = await runSbx(host.bin(), ["--no-input", "settings", "get", "ssh.agentForwardingEnabled"], {
		env: host.env(),
		timeoutMs: 20_000,
	});
	if (forwarding.exitCode !== 0) {
		throw new Error(
			`Cannot read sbx setting ssh.agentForwardingEnabled (${formatSbxFailure(forwarding.stderr, forwarding.stdout)}). Refusing to run.`,
		);
	}
	const forwardingValue = lastLine(forwarding.stdout).toLowerCase();
	if (forwardingValue !== "false") {
		throw new Error(
			"sbx ssh.agentForwardingEnabled is not false. Refusing to run. Set it with: sbx settings set ssh.agentForwardingEnabled false && sbx daemon restart",
		);
	}
	const socket = await runSbx(host.bin(), ["--no-input", "settings", "get", "ssh.agentSocketPath"], {
		env: host.env(),
		timeoutMs: 20_000,
	});
	if (socket.exitCode !== 0) {
		throw new Error(
			`Cannot read sbx setting ssh.agentSocketPath (${formatSbxFailure(socket.stderr, socket.stdout)}). Refusing to run.`,
		);
	}
	if (lastLine(socket.stdout) !== "") {
		throw new Error(
			"sbx ssh.agentSocketPath is set, so a host SSH agent can be forwarded. Refusing to run. Unset it with: sbx settings unset ssh.agentSocketPath && sbx daemon restart",
		);
	}
	const secrets = await runSbx(host.bin(), ["--no-input", "secret", "ls", "--global", "--json"], {
		env: host.env(),
		timeoutMs: 20_000,
	});
	if (secrets.exitCode !== 0) {
		throw new Error(`Cannot list sbx secrets (${formatSbxFailure(secrets.stderr, secrets.stdout)}). Refusing to run.`);
	}
	if (globalSecretsHaveEntries(secrets.stdout)) {
		throw new Error(
			"sbx has stored global secrets. The host proxy can inject them into sandbox HTTPS calls. Refusing to run. Scope secrets to specific sandboxes or remove them with sbx secret ls --global and sbx secret rm.",
		);
	}
}

export async function assertCleanEnv(host: ProbeHost, session: LiveSession): Promise<void> {
	let printed: SandboxExecResult;
	try {
		printed = await host.exec(session, ["env", "-0"]);
		if (printed.exitCode !== 0 && /(invalid option|unrecognized option|illegal option|usage:)/i.test(printed.stderr)) {
			printed = await host.exec(session, ["printenv"]);
		}
	} catch (err) {
		throw new SandboxUnavailableError(
			`Credential check failed inside the sandbox (${err instanceof Error ? err.message : "printenv failed"}). Refusing to run.`,
		);
	}
	if (printed.exitCode !== 0) {
		throw new SandboxUnavailableError(
			`printenv inside the sandbox failed (exit ${printed.exitCode}). Refusing to run.`,
		);
	}
	const parsed = parseEnvOutput(printed.stdout);
	if (!parsed.ok) {
		throw new SandboxUnavailableError(
			`Sandbox environment output is not parseable (${parsed.reason}). Refusing to run.`,
		);
	}
	if (parsed.env.SSH_AUTH_SOCK) {
		throw new SandboxUnavailableError("SSH_AUTH_SOCK is set inside the sandbox. Refusing to run.");
	}
	const keys = secretKeysInEnvMap(parsed.env).filter((key) => key !== "SSH_AUTH_SOCK" && key !== "SSH_AGENT_PID");
	if (keys.length > 0) {
		throw new SandboxUnavailableError(
			`Sandbox environment contains credential variables (${keys.join(", ")}). Refusing to run the agent inside it. PR Shepherd does not call sbx secret set.`,
		);
	}
}

export async function assertNoForwardedCredentials(host: ProbeHost, session: LiveSession): Promise<void> {
	const sshAdd = await host.exec(session, ["ssh-add", "-l"]);
	if (sshAdd.exitCode === 0) {
		throw new SandboxUnavailableError("ssh-add listed keys inside the sandbox. Refusing to run.");
	}
	if (sshAdd.exitCode !== 1 && sshAdd.exitCode !== 2 && sshAdd.exitCode !== 127) {
		throw new SandboxUnavailableError(
			`ssh-add inside the sandbox exited ${sshAdd.exitCode}. Refusing to run because the SSH agent state is unknown.`,
		);
	}
	const sockets = await host.exec(session, [
		"sh",
		"-c",
		"found=$(find /tmp /run /var/run /home /root -type s \\( -name 'agent.*' -o -name 'ssh-agent.sock' \\) 2>/dev/null | head -n 1); if [ -n \"$found\" ]; then echo \"$found\"; exit 4; fi",
	]);
	if (sockets.exitCode !== 0) {
		throw new SandboxUnavailableError("An SSH agent socket is reachable inside the sandbox. Refusing to run.");
	}
	const helper = await host.exec(session, ["git", "config", "--show-origin", "--get-regexp", "credential"]);
	if (helper.exitCode === 0 && hasNonEmptyGitConfigValue(helper.stdout)) {
		throw new SandboxUnavailableError("Git credential configuration is visible inside the sandbox. Refusing to run.");
	}
	if (helper.exitCode !== 0 && helper.exitCode !== 1) {
		throw new SandboxUnavailableError(
			`Could not check git credential configuration inside the sandbox (exit ${helper.exitCode}). Refusing to run.`,
		);
	}
	const dockerCreds = await host.exec(session, [
		"sh",
		"-c",
		'if [ -f "$HOME/.docker/config.json" ] && grep -E \'credsStore|credHelpers\' "$HOME/.docker/config.json" >/dev/null; then exit 5; fi',
	]);
	if (dockerCreds.exitCode !== 0) {
		throw new SandboxUnavailableError("A Docker credential helper is configured inside the sandbox. Refusing to run.");
	}
}
