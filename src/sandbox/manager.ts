import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";
import {
	REGISTRY_ALLOW_HOSTS,
	type SandboxAccess,
	type SandboxNetwork,
	sanitizeAllowHosts,
	sbxAllowArgv,
	sbxCreateArgv,
	sbxExecArgv,
	validateAgentName,
	validateTemplate,
} from "./argv.ts";
import { createDisposableClone } from "./clone.ts";
import { type ApplyTrustedDiffResult, applyTrustedDiff, rollbackTrustedWorktree, runGit } from "./diff.ts";
import {
	CLONE_SOURCE_MOUNT,
	isShepherdSandboxName,
	SANDBOX_REPO_MOUNT,
	type SandboxNameInput,
	sandboxName,
} from "./names.ts";
import { formatSbxFailure, parseSbxLs, runSbx, secretKeysInEnvMap } from "./sbx-cli.ts";
import { assertFrozenPatchBytes, type FrozenPatch, formatPatchApproval, writeFrozenPatch } from "./snapshot.ts";

export const SBX_INSTALL_MESSAGE = [
	"Docker Sandboxes (sbx) is not available, so this agent will not run commands or read the repository from disk.",
	"Reviews use the pull request diff and text PR Shepherd already fetched.",
	"Install sbx and sign in: https://docs.docker.com/ai/sandboxes/get-started",
	"Requirements: macOS 14 or newer on Apple silicon, or Linux with KVM, plus a Docker sign-in.",
	'To keep unsandboxed bash and file tools, set sandbox = "off" (or pass --sandbox off). That is an explicit opt-out and prints a warning. There is no silent unsandboxed fallback.',
].join(" ");

export const SANDBOX_OFF_WARNING =
	'WARNING: sandbox = "off". Agent bash, read, edit, and write run on this machine without Docker Sandboxes and can read credential files in your home directory. This is an explicit opt-out, not a fallback.';

export const NETWORK_OPT_IN_WARNING = [
	"WARNING: sandbox network opt-in is on.",
	"A per-sandbox deny of ** outranks allows in that same scope, and `sbx policy init` is global and one-time, so it would change every sandbox on this machine.",
	"PR Shepherd does not change the global policy.",
	"This sandbox inherits your existing global sbx policy and adds per-sandbox allows for the selected hosts.",
	"If that global policy is balanced or allow-all, the sandbox can reach more than the registry list.",
	"PR Shepherd never runs `sbx secret set`. A secret you already stored can still be injected by the sbx proxy into an allowed HTTPS call.",
].join(" ");

export class SandboxUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SandboxUnavailableError";
	}
}

export interface SandboxTarget {
	readonly id: string;
	readonly owner: string;
	readonly repo: string;
	readonly prNumber?: number;
	readonly runId?: string;
	readonly forkKey?: string;
	readonly trustedWorktree: string;
	readonly network: SandboxNetwork;
	readonly extraAllow: readonly string[];
}

export interface SandboxExecResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

interface LiveSession {
	readonly id: string;
	readonly name: string;
	readonly clonePath: string;
	readonly scratchPath: string;
	readonly trustedWorktree: string;
	access: SandboxAccess;
	workdir: string;
	baseSha: string;
	network: SandboxNetwork;
}

export interface SandboxManagerOptions {
	readonly mode: "sbx" | "off";
	readonly network: SandboxNetwork;
	readonly extraAllow?: readonly string[];
	readonly agent?: string;
	readonly template?: string;
	readonly clonesDir: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly sbxBin?: string;
	readonly onEvent?: (message: string) => void;
	readonly networkForRepo?: (ownerRepo: string) => {
		readonly network: SandboxNetwork;
		readonly extraAllow: readonly string[];
	};
}

export class SandboxManager {
	readonly mode: "sbx" | "off";
	#availability: "unknown" | "ready" | "unavailable" = "unknown";
	#notice: string | undefined;
	#noticeEmitted = false;
	#networkNoticeEmitted = false;
	#preparePromise?: Promise<void>;
	readonly #sessions = new Map<string, LiveSession>();
	readonly #targetLocks = new Map<string, Promise<void>>();
	readonly #snapshots = new Map<string, FrozenPatch>();
	readonly #opts: SandboxManagerOptions;

	constructor(options: SandboxManagerOptions) {
		this.mode = options.mode;
		this.#opts = options;
		if (options.mode === "off") this.#notice = SANDBOX_OFF_WARNING;
	}

	get startupNotice(): string | undefined {
		return this.#notice;
	}

	executionKind(): "sbx" | "off" | "unavailable" {
		if (this.mode === "off") return "off";
		if (this.#availability === "unavailable") return "unavailable";
		return "sbx";
	}

	networkFor(ownerRepo: string): { readonly network: SandboxNetwork; readonly extraAllow: readonly string[] } {
		return (
			this.#opts.networkForRepo?.(ownerRepo) ?? {
				network: this.#opts.network,
				extraAllow: this.#opts.extraAllow ?? [],
			}
		);
	}

	async prepare(): Promise<void> {
		if (!this.#preparePromise) {
			this.#preparePromise = this.#runPrepare();
		}
		return await this.#preparePromise;
	}

	async #runPrepare(): Promise<void> {
		if (this.mode === "off") {
			this.#emit(SANDBOX_OFF_WARNING);
			return;
		}
		try {
			await this.#probe();
			await this.#assertHostCredentialPolicy();
			await this.#reapStale();
			this.#availability = "ready";
		} catch (err) {
			this.#availability = "unavailable";
			const detail = err instanceof Error ? err.message : "sbx could not be started";
			this.#notice = `${SBX_INSTALL_MESSAGE} (${detail})`;
			this.#emit(this.#notice);
		}
	}

	async ensure(target: SandboxTarget, access: SandboxAccess): Promise<void> {
		await this.prepare();
		if (this.mode === "off") return;
		if (this.#availability !== "ready") {
			throw new SandboxUnavailableError(this.#notice ?? SBX_INSTALL_MESSAGE);
		}
		await this.#withTargetLock(target.id, async () => {
			if (this.#availability !== "ready") {
				throw new SandboxUnavailableError(this.#notice ?? SBX_INSTALL_MESSAGE);
			}
			const existing = this.#sessions.get(target.id);
			if (existing && (existing.access === access || existing.access === "rw")) {
				if (existing.access === "ro") {
					const sha = await this.#trustedHead(target.trustedWorktree);
					if (sha !== existing.baseSha) {
						await this.#destroy(existing);
					} else {
						return;
					}
				} else {
					return;
				}
			}
			if (existing && access === "rw" && existing.access === "ro") {
				await this.#destroy(existing);
			}
			await this.#create(target, access);
		});
	}

	async enableWrites(target: SandboxTarget): Promise<void> {
		await this.ensure(target, "rw");
	}

	async runBash(target: SandboxTarget, command: string, timeoutMs?: number): Promise<SandboxExecResult> {
		await this.ensure(target, "ro");
		const session = this.#must(target.id);
		return await this.#exec(session, ["bash", "-lc", command], { timeoutMs: timeoutMs ?? 120_000 });
	}

	async readFile(target: SandboxTarget, sandboxPath: string): Promise<string> {
		await this.ensure(target, "ro");
		const session = this.#must(target.id);
		const result = await this.#exec(session, ["cat", "--", sandboxPath], { maxStdoutBytes: 2 * 1024 * 1024 });
		if (result.exitCode !== 0) {
			throw new Error(`Could not read ${sandboxPath} inside the sandbox.`);
		}
		return result.stdout;
	}

	async writeFile(target: SandboxTarget, sandboxPath: string, content: string): Promise<void> {
		await this.ensure(target, "rw");
		const session = this.#must(target.id);
		const parent = path.posix.dirname(sandboxPath);
		if (parent && parent !== "." && parent !== "/") {
			const made = await this.#exec(session, ["mkdir", "-p", "--", parent]);
			if (made.exitCode !== 0) throw new Error(`Could not create a directory inside the sandbox.`);
		}
		const written = await this.#exec(session, ["sh", "-c", 'cat > "$1"', "sh", sandboxPath], {
			stdin: content,
			interactive: true,
		});
		if (written.exitCode !== 0) throw new Error(`Could not write ${sandboxPath} inside the sandbox.`);
	}

	async git(target: SandboxTarget, args: readonly string[], access: SandboxAccess = "ro"): Promise<SandboxExecResult> {
		await this.ensure(target, access);
		const session = this.#must(target.id);
		return await this.#exec(session, ["git", ...args]);
	}

	workdir(targetId: string): string | undefined {
		return this.#sessions.get(targetId)?.workdir;
	}

	async exportDiff(target: SandboxTarget): Promise<string> {
		const session = this.#sessions.get(target.id);
		if (session?.access !== "rw") return "";
		const add = await this.#exec(session, [
			"git",
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"core.fsmonitor=false",
			"add",
			"-A",
			"--",
			".",
		]);
		if (add.exitCode !== 0) {
			throw new Error("Could not stage sandbox changes for export.");
		}
		const diff = await this.#exec(
			session,
			[
				"git",
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"core.fsmonitor=false",
				"-c",
				"diff.noprefix=false",
				"-c",
				"diff.mnemonicPrefix=false",
				"-c",
				"core.quotePath=true",
				"diff",
				"--cached",
				"--binary",
				"--no-ext-diff",
				"--no-textconv",
				"--src-prefix=a/",
				"--dst-prefix=b/",
				session.baseSha,
			],
			{ maxStdoutBytes: 8 * 1024 * 1024 + 65_536, timeoutMs: 60_000 },
		);
		if (diff.exitCode !== 0) throw new Error("Could not export a diff from the sandbox.");
		return diff.stdout;
	}

	snapshotDescription(approvalKey: string): string | undefined {
		const snapshot = this.#snapshots.get(approvalKey);
		if (!snapshot) return undefined;
		let diff = "";
		try {
			diff = readFileSync(snapshot.patchPath, "utf8");
		} catch {
			diff = "";
		}
		return formatPatchApproval(snapshot, diff);
	}

	/**
	 * Export the live sandbox diff, validate it, and store those exact bytes on the host.
	 * Returns undefined when the sandbox has no diff. The returned approval key binds the
	 * tool arguments to the patch digest, base SHA, branch, and remote.
	 */
	async freezePublishSnapshot(
		target: SandboxTarget,
		binding: { readonly headRef: string; readonly remote: string; readonly toolArgs: JsonObject },
	): Promise<FrozenPatch | undefined> {
		await this.prepare();
		if (this.mode !== "sbx" || this.#availability !== "ready") return undefined;
		const session = this.#sessions.get(target.id);
		if (session?.access !== "rw") return undefined;
		const diff = await this.exportDiff(target);
		if (!diff.trim() || !diff.includes("diff --git ")) return undefined;
		const baseSha = await this.#trustedHead(session.trustedWorktree);
		const snapshot = await writeFrozenPatch({
			directory: path.join(this.#opts.clonesDir, "..", "publish-snapshots"),
			diff,
			baseSha,
			headRef: binding.headRef,
			remote: binding.remote,
			worktreePath: session.trustedWorktree,
			toolArgs: binding.toolArgs,
		});
		this.#snapshots.set(snapshot.approvalKey, snapshot);
		return snapshot;
	}

	/** Apply the frozen patch only. Does not read the sandbox again. */
	async publishFrozen(snapshot: FrozenPatch): Promise<ApplyTrustedDiffResult> {
		const diff = await fs.readFile(snapshot.patchPath, "utf8");
		assertFrozenPatchBytes(diff, snapshot);
		const head = await this.#trustedHead(snapshot.worktreePath);
		if (head !== snapshot.baseSha) {
			throw new Error(
				`Trusted checkout HEAD ${head.slice(0, 12)} moved from approved base ${snapshot.baseSha.slice(0, 12)}. Refusing to publish. Request approval again.`,
			);
		}
		return await applyTrustedDiff({
			worktreePath: snapshot.worktreePath,
			diff,
			env: this.#env(),
		});
	}

	/** Roll back the trusted checkout to the snapshot's base SHA if push or PR creation fails after apply. */
	async rollbackPublish(snapshot: FrozenPatch): Promise<void> {
		await rollbackTrustedWorktree(snapshot.worktreePath, snapshot.baseSha, this.#env());
	}

	/** Remove a consumed snapshot from memory and disk once publish completes. */
	async cleanupSnapshot(snapshot: FrozenPatch): Promise<void> {
		this.#snapshots.delete(snapshot.approvalKey);
		const stillReferenced = [...this.#snapshots.values()].some((item) => item.patchPath === snapshot.patchPath);
		if (!stillReferenced) {
			await fs.rm(snapshot.patchPath, { force: true }).catch(() => {});
		}
	}

	async hasUnexportedWrites(target: SandboxTarget): Promise<boolean> {
		const session = this.#sessions.get(target.id);
		if (session?.access !== "rw") return false;
		try {
			const diff = await this.exportDiff(target);
			return diff.includes("diff --git ");
		} catch {
			return true;
		}
	}

	async releaseId(id: string): Promise<void> {
		await this.#withTargetLock(id, async () => {
			const session = this.#sessions.get(id);
			if (!session) return;
			await this.#destroy(session);
		});
	}

	async releasePr(prKey: string): Promise<void> {
		const prefix = `pr:${prKey}`;
		const ids = [...this.#sessions.keys()].filter((id) => id === prefix || id.startsWith(`${prefix}:`));
		for (const id of ids) await this.releaseId(id);
	}

	async releaseRun(runId: string): Promise<void> {
		await this.releaseId(`run:${runId}`);
	}

	async shutdown(): Promise<void> {
		const ids = [...this.#sessions.keys()];
		for (const id of ids) await this.releaseId(id);
		if (this.mode === "sbx" && this.#availability === "ready") {
			await this.#reapStale().catch(() => {});
		}
	}

	nameFor(input: SandboxNameInput): string {
		return sandboxName(input);
	}

	async #withTargetLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.#targetLocks.get(id) ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		const chained = prev.then(() => next);
		this.#targetLocks.set(id, chained);
		await prev;
		try {
			return await fn();
		} finally {
			release();
			if (this.#targetLocks.get(id) === chained) {
				this.#targetLocks.delete(id);
			}
		}
	}

	async #create(target: SandboxTarget, access: SandboxAccess): Promise<void> {
		const name = sandboxName(target);
		const clonePath = path.join(this.#opts.clonesDir, name);
		const scratchPath = path.join(this.#opts.clonesDir, `${name}-scratch`);
		const sha = await this.#trustedHead(target.trustedWorktree);
		await fs.mkdir(scratchPath, { recursive: true });
		try {
			await createDisposableClone({
				sourcePath: target.trustedWorktree,
				commitSha: sha,
				destPath: clonePath,
				env: this.#env(),
			});
		} catch (err) {
			await fs.rm(clonePath, { recursive: true, force: true });
			await fs.rm(scratchPath, { recursive: true, force: true });
			throw err;
		}
		const argv = sbxCreateArgv({
			name,
			agent: validateAgentName(this.#opts.agent),
			template: validateTemplate(this.#opts.template),
			access,
			network: target.network,
			clonePath,
			scratchPath,
		});
		const created = await runSbx(this.#bin(), argv, { env: this.#env(), timeoutMs: 180_000 });
		if (created.exitCode !== 0) {
			await fs.rm(clonePath, { recursive: true, force: true });
			await fs.rm(scratchPath, { recursive: true, force: true });
			throw new SandboxUnavailableError(
				`Could not create sandbox ${name}: ${formatSbxFailure(created.stderr, created.stdout)}`,
			);
		}
		try {
			const workdir =
				access === "ro" ? await this.#verifyReadonlyWorkdir(name, sha) : await this.#discoverCloneWorkdir(name, sha);
			const session: LiveSession = {
				id: target.id,
				name,
				clonePath,
				scratchPath,
				trustedWorktree: target.trustedWorktree,
				access,
				workdir,
				baseSha: sha,
				network: target.network,
			};
			await this.#assertCleanEnv(session);
			await this.#assertNoForwardedCredentials(session);
			if (target.network === "registries") await this.#allowNetwork(session, target);
			this.#sessions.set(target.id, session);
		} catch (err) {
			await this.#rmSbx(name);
			await fs.rm(clonePath, { recursive: true, force: true });
			await fs.rm(scratchPath, { recursive: true, force: true });
			if (err instanceof SandboxUnavailableError && err.message.includes("credential variables")) {
				this.#availability = "unavailable";
				this.#notice = err.message;
			}
			throw err;
		}
	}

	/**
	 * Clone-mode `sbx exec` with no `--workdir` starts in the private clone (the primary workspace).
	 * `/run/sandbox/source` is only the read-only host mount. A path is accepted only after
	 * `git rev-parse --show-toplevel` and `HEAD` match that path and the disposable clone.
	 * https://docs.docker.com/ai/sandboxes/usage/
	 * https://docs.docker.com/reference/cli/sbx/inspect/
	 */
	async #discoverCloneWorkdir(name: string, expectedSha: string): Promise<string> {
		const inspected = await this.#inspectWorkingDir(name);
		const pwd = await runSbx(this.#bin(), sbxExecArgv(name, undefined, ["pwd"]), {
			env: this.#env(),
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
			const verified = await this.#verifyGuestGit(name, candidate, expectedSha);
			if (verified === true) return candidate;
			reason = verified;
		}
		throw new SandboxUnavailableError(`Refusing sandbox ${name}: ${reason}.`);
	}

	async #verifyReadonlyWorkdir(name: string, expectedSha: string): Promise<string> {
		const verified = await this.#verifyGuestGit(name, SANDBOX_REPO_MOUNT, expectedSha);
		if (verified !== true) {
			throw new SandboxUnavailableError(`Refusing read-only sandbox ${name}: ${verified}.`);
		}
		return SANDBOX_REPO_MOUNT;
	}

	async #verifyGuestGit(name: string, workdir: string, expectedSha: string): Promise<true | string> {
		const top = await runSbx(this.#bin(), sbxExecArgv(name, workdir, ["git", "rev-parse", "--show-toplevel"]), {
			env: this.#env(),
			timeoutMs: 30_000,
		});
		const head = await runSbx(this.#bin(), sbxExecArgv(name, workdir, ["git", "rev-parse", "HEAD"]), {
			env: this.#env(),
			timeoutMs: 30_000,
		});
		if (top.exitCode !== 0 || head.exitCode !== 0) return "git rev-parse failed in the guest";
		const toplevel = lastLine(top.stdout);
		const headSha = lastLine(head.stdout);
		if (toplevel !== workdir) return `git toplevel ${toplevel || "(empty)"} is not ${workdir}`;
		if (headSha !== expectedSha) return "guest HEAD does not match the disposable clone";
		return true;
	}

	async #inspectWorkingDir(name: string): Promise<string | undefined> {
		const inspected = await runSbx(this.#bin(), ["--no-input", "inspect", name, "--format", "json"], {
			env: this.#env(),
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

	async #assertHostCredentialPolicy(): Promise<void> {
		const forwarding = await runSbx(this.#bin(), ["--no-input", "settings", "get", "ssh.agentForwardingEnabled"], {
			env: this.#env(),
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
		const socket = await runSbx(this.#bin(), ["--no-input", "settings", "get", "ssh.agentSocketPath"], {
			env: this.#env(),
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
		const secrets = await runSbx(this.#bin(), ["--no-input", "secret", "ls", "--global", "--json"], {
			env: this.#env(),
			timeoutMs: 20_000,
		});
		if (secrets.exitCode !== 0) {
			throw new Error(
				`Cannot list sbx secrets (${formatSbxFailure(secrets.stderr, secrets.stdout)}). Refusing to run.`,
			);
		}
		if (globalSecretsHaveEntries(secrets.stdout)) {
			throw new Error(
				"sbx has stored global secrets. The host proxy can inject them into sandbox HTTPS calls. Refusing to run. Scope secrets to specific sandboxes or remove them with sbx secret ls --global and sbx secret rm.",
			);
		}
	}

	async #assertCleanEnv(session: LiveSession): Promise<void> {
		let printed: SandboxExecResult;
		try {
			printed = await this.#exec(session, ["env", "-0"]);
			if (
				printed.exitCode !== 0 &&
				/(invalid option|unrecognized option|illegal option|usage:)/i.test(printed.stderr)
			) {
				printed = await this.#exec(session, ["printenv"]);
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

	async #assertNoForwardedCredentials(session: LiveSession): Promise<void> {
		const sshAdd = await this.#exec(session, ["ssh-add", "-l"]);
		if (sshAdd.exitCode === 0) {
			throw new SandboxUnavailableError("ssh-add listed keys inside the sandbox. Refusing to run.");
		}
		if (sshAdd.exitCode !== 1 && sshAdd.exitCode !== 2 && sshAdd.exitCode !== 127) {
			throw new SandboxUnavailableError(
				`ssh-add inside the sandbox exited ${sshAdd.exitCode}. Refusing to run because the SSH agent state is unknown.`,
			);
		}
		const sockets = await this.#exec(session, [
			"sh",
			"-c",
			"found=$(find /tmp /run /var/run /home /root -type s \\( -name 'agent.*' -o -name 'ssh-agent.sock' \\) 2>/dev/null | head -n 1); if [ -n \"$found\" ]; then echo \"$found\"; exit 4; fi",
		]);
		if (sockets.exitCode !== 0) {
			throw new SandboxUnavailableError("An SSH agent socket is reachable inside the sandbox. Refusing to run.");
		}
		const helper = await this.#exec(session, ["git", "config", "--show-origin", "--get-regexp", "credential"]);
		if (helper.exitCode === 0 && hasNonEmptyGitConfigValue(helper.stdout)) {
			throw new SandboxUnavailableError("Git credential configuration is visible inside the sandbox. Refusing to run.");
		}
		if (helper.exitCode !== 0 && helper.exitCode !== 1) {
			throw new SandboxUnavailableError(
				`Could not check git credential configuration inside the sandbox (exit ${helper.exitCode}). Refusing to run.`,
			);
		}
		const dockerCreds = await this.#exec(session, [
			"sh",
			"-c",
			'if [ -f "$HOME/.docker/config.json" ] && grep -E \'credsStore|credHelpers\' "$HOME/.docker/config.json" >/dev/null; then exit 5; fi',
		]);
		if (dockerCreds.exitCode !== 0) {
			throw new SandboxUnavailableError(
				"A Docker credential helper is configured inside the sandbox. Refusing to run.",
			);
		}
	}

	async #allowNetwork(session: LiveSession, target: SandboxTarget): Promise<void> {
		const hosts = sanitizeAllowHosts([...REGISTRY_ALLOW_HOSTS, ...target.extraAllow]);
		if (hosts.length === 0) return;
		const allowed = await runSbx(this.#bin(), sbxAllowArgv(session.name, hosts), {
			env: this.#env(),
			timeoutMs: 30_000,
		});
		if (allowed.exitCode !== 0) {
			throw new SandboxUnavailableError(
				`Could not set the per-sandbox network allow list: ${formatSbxFailure(allowed.stderr, allowed.stdout)}`,
			);
		}
		if (!this.#networkNoticeEmitted) {
			this.#networkNoticeEmitted = true;
			this.#emit(NETWORK_OPT_IN_WARNING);
		}
	}

	async #exec(
		session: LiveSession,
		command: readonly string[],
		options?: {
			readonly stdin?: string;
			readonly timeoutMs?: number;
			readonly maxStdoutBytes?: number;
			readonly interactive?: boolean;
		},
	): Promise<SandboxExecResult> {
		const argv = sbxExecArgv(session.name, session.workdir, command, options?.interactive === true);
		try {
			const result = await runSbx(this.#bin(), argv, {
				env: this.#env(),
				timeoutMs: options?.timeoutMs ?? 60_000,
				maxStdoutBytes: options?.maxStdoutBytes ?? 1024 * 1024,
				...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
			});
			return result;
		} catch (err) {
			const message = err instanceof Error ? err.message : "sbx exec failed";
			throw new SandboxUnavailableError(message);
		}
	}

	async #destroy(session: LiveSession): Promise<void> {
		this.#sessions.delete(session.id);
		await this.#rmSbx(session.name);
		await fs.rm(session.clonePath, { recursive: true, force: true });
		await fs.rm(session.scratchPath, { recursive: true, force: true });
	}

	async #rmSbx(name: string): Promise<void> {
		await runSbx(this.#bin(), ["--no-input", "rm", "--force", name], { env: this.#env(), timeoutMs: 60_000 }).catch(
			() => {},
		);
	}

	async #probe(): Promise<void> {
		let version: { stdout: string; stderr: string; exitCode: number };
		try {
			version = await runSbx(this.#bin(), ["--no-input", "version"], { env: this.#env(), timeoutMs: 20_000 });
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOENT") throw new Error("sbx is not on PATH");
			throw new Error(err instanceof Error ? err.message : "sbx version failed");
		}
		if (version.exitCode !== 0) {
			throw new Error(formatSbxFailure(version.stderr, version.stdout) || "sbx version failed");
		}
		const listed = await runSbx(this.#bin(), ["--no-input", "ls"], { env: this.#env(), timeoutMs: 20_000 });
		if (listed.exitCode !== 0) {
			const detail = formatSbxFailure(listed.stderr, listed.stdout);
			if (/sign in|log in|login|unauthori[sz]ed|not authenticated/i.test(detail)) {
				throw new Error("sbx is not signed in. Run sbx login");
			}
			throw new Error(detail || "sbx ls failed");
		}
	}

	async #reapStale(): Promise<void> {
		const listed = await runSbx(this.#bin(), ["--no-input", "ls"], { env: this.#env(), timeoutMs: 20_000 });
		if (listed.exitCode !== 0) return;
		for (const name of parseSbxLs(listed.stdout)) {
			if (!isShepherdSandboxName(name)) continue;
			const removed = await runSbx(this.#bin(), ["--no-input", "rm", "--force", name], {
				env: this.#env(),
				timeoutMs: 60_000,
			});
			if (removed.exitCode !== 0) continue;
			await fs.rm(path.join(this.#opts.clonesDir, name), { recursive: true, force: true });
			await fs.rm(path.join(this.#opts.clonesDir, `${name}-scratch`), { recursive: true, force: true });
		}
	}

	async #trustedHead(worktree: string): Promise<string> {
		const head = await runGit(["rev-parse", "HEAD"], worktree, this.#env());
		const sha = head.stdout.trim();
		if (head.exitCode !== 0 || !/^[0-9a-f]{7,64}$/i.test(sha)) {
			throw new Error("Could not read the trusted checkout HEAD.");
		}
		return sha;
	}

	#must(id: string): LiveSession {
		const session = this.#sessions.get(id);
		if (!session) throw new SandboxUnavailableError("Sandbox session is not running.");
		return session;
	}

	#env(): NodeJS.ProcessEnv {
		return this.#opts.env ?? process.env;
	}

	#bin(): string {
		return this.#opts.sbxBin ?? "sbx";
	}

	#emit(message: string): void {
		if (this.#noticeEmitted && message === this.#notice) return;
		if (message === this.#notice) this.#noticeEmitted = true;
		this.#opts.onEvent?.(message);
	}
}

function lastLine(text: string): string {
	return (
		text
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0)
			.pop() ?? ""
	);
}

function uniquePaths(paths: readonly (string | undefined)[]): string[] {
	const out: string[] = [];
	for (const candidate of paths) {
		if (!candidate || out.includes(candidate)) continue;
		out.push(candidate);
	}
	return out;
}

function isUsableGuestRepo(candidate: string): boolean {
	return candidate.startsWith("/") && candidate !== "/" && candidate !== CLONE_SOURCE_MOUNT;
}

function parseEnvOutput(stdout: string): { ok: true; env: Record<string, string> } | { ok: false; reason: string } {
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

function hasNonEmptyGitConfigValue(stdout: string): boolean {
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

function isSandboxInjectableSecret(entry: unknown): boolean {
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
