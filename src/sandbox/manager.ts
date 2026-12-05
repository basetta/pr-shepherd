import fs from "node:fs/promises";
import path from "node:path";
import {
	REGISTRY_ALLOW_HOSTS,
	sanitizeAllowHosts,
	sbxAllowArgv,
	sbxCreateArgv,
	sbxExecArgv,
	validateAgentName,
	validateTemplate,
	type SandboxAccess,
	type SandboxNetwork,
} from "./argv.ts";
import { createDisposableClone } from "./clone.ts";
import { applyTrustedDiff, runGit, type ApplyTrustedDiffResult } from "./diff.ts";
import { isShepherdSandboxName, sandboxName, SANDBOX_REPO_MOUNT, type SandboxNameInput } from "./names.ts";
import { formatSbxFailure, parseSbxLs, runSbx, secretKeysInEnvOutput } from "./sbx-cli.ts";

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
	exported: boolean;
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
	#prepared = false;
	readonly #sessions = new Map<string, LiveSession>();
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
		if (this.#prepared) return;
		this.#prepared = true;
		if (this.mode === "off") {
			this.#emit(SANDBOX_OFF_WARNING);
			return;
		}
		try {
			await this.#probe();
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
	}

	async enableWrites(target: SandboxTarget): Promise<void> {
		await this.ensure(target, "rw");
	}

	async runBash(target: SandboxTarget, command: string, timeoutMs?: number): Promise<SandboxExecResult> {
		await this.ensure(target, "ro");
		const session = this.#must(target.id);
		session.exported = false;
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
		session.exported = false;
		const parent = path.posix.dirname(sandboxPath);
		if (parent && parent !== "." && parent !== "/") {
			const made = await this.#exec(session, ["mkdir", "-p", "--", parent]);
			if (made.exitCode !== 0) throw new Error(`Could not create a directory inside the sandbox.`);
		}
		const written = await this.#exec(session, ["tee", "--", sandboxPath], { stdin: content, interactive: true });
		if (written.exitCode !== 0) throw new Error(`Could not write ${sandboxPath} inside the sandbox.`);
	}

	async git(target: SandboxTarget, args: readonly string[], access: SandboxAccess = "ro"): Promise<SandboxExecResult> {
		await this.ensure(target, access);
		const session = this.#must(target.id);
		if (access === "rw") session.exported = false;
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
				"diff",
				"--cached",
				"--binary",
				session.baseSha,
			],
			{ maxStdoutBytes: 8 * 1024 * 1024 + 65_536, timeoutMs: 60_000 },
		);
		if (diff.exitCode !== 0) throw new Error("Could not export a diff from the sandbox.");
		return diff.stdout;
	}

	async materializeTrusted(target: SandboxTarget): Promise<ApplyTrustedDiffResult> {
		const session = this.#sessions.get(target.id);
		if (session?.access !== "rw" || session.exported) return { applied: false, committed: false };
		const diff = await this.exportDiff(target);
		if (!diff.trim()) {
			session.exported = true;
			return { applied: false, committed: false };
		}
		const result = await applyTrustedDiff({
			worktreePath: session.trustedWorktree,
			diff,
			env: this.#env(),
		});
		session.exported = true;
		return result;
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
		const session = this.#sessions.get(id);
		if (!session) return;
		await this.#destroy(session);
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

	async #create(target: SandboxTarget, access: SandboxAccess): Promise<void> {
		const name = sandboxName(target);
		const clonePath = path.join(this.#opts.clonesDir, name);
		const scratchPath = path.join(this.#opts.clonesDir, `${name}-scratch`);
		const sha = await this.#trustedHead(target.trustedWorktree);
		await fs.mkdir(scratchPath, { recursive: true });
		await createDisposableClone({
			sourcePath: target.trustedWorktree,
			commitSha: sha,
			destPath: clonePath,
			env: this.#env(),
		});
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
			throw new SandboxUnavailableError(
				`Could not create sandbox ${name}: ${formatSbxFailure(created.stderr, created.stdout)}`,
			);
		}
		const workdir = access === "ro" ? SANDBOX_REPO_MOUNT : await this.#discoverWorkdir(name, clonePath);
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
			exported: false,
		};
		try {
			await this.#assertCleanEnv(session);
			if (target.network === "registries") await this.#allowNetwork(session, target);
		} catch (err) {
			await this.#rmSbx(name);
			await fs.rm(clonePath, { recursive: true, force: true });
			if (err instanceof SandboxUnavailableError && err.message.includes("credential variables")) {
				this.#availability = "unavailable";
				this.#notice = err.message;
			}
			throw err;
		}
		this.#sessions.set(target.id, session);
	}

	async #discoverWorkdir(name: string, clonePath: string): Promise<string> {
		const pwd = await runSbx(this.#bin(), sbxExecArgv(name, "/", ["pwd"]), { env: this.#env(), timeoutMs: 30_000 });
		const line = pwd.stdout.trim().split("\n").pop()?.trim();
		if (pwd.exitCode === 0 && line && line.startsWith("/")) return line;
		return clonePath;
	}

	async #assertCleanEnv(session: LiveSession): Promise<void> {
		const printed = await this.#exec(session, ["printenv"]);
		if (printed.exitCode !== 0) return;
		const keys = secretKeysInEnvOutput(printed.stdout);
		if (keys.length === 0) return;
		throw new SandboxUnavailableError(
			`Sandbox environment contains credential variables (${keys.join(", ")}). Refusing to run the agent inside it. PR Shepherd does not call sbx secret set.`,
		);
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
