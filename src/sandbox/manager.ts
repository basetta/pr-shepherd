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
import { isShepherdSandboxName, type SandboxNameInput, sandboxName } from "./names.ts";
import {
	assertCleanEnv,
	assertHostCredentialPolicy,
	assertNoForwardedCredentials,
	discoverCloneWorkdir,
	type ProbeHost,
	verifyReadonlyWorkdir,
} from "./probes.ts";
import { formatSbxFailure, parseSbxLs, runSbx } from "./sbx-cli.ts";
import { assertFrozenPatchBytes, type FrozenPatch, formatPatchApproval, writeFrozenPatch } from "./snapshot.ts";
import { type LiveSession, type SandboxExecResult, type SandboxTarget, SandboxUnavailableError } from "./types.ts";

export { globalSecretsHaveEntries } from "./probes.ts";
export { type SandboxExecResult, type SandboxTarget, SandboxUnavailableError } from "./types.ts";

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
			await assertHostCredentialPolicy(this.#host());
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
				access === "ro"
					? await verifyReadonlyWorkdir(this.#host(), name, sha)
					: await discoverCloneWorkdir(this.#host(), name, sha);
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
			await assertCleanEnv(this.#host(), session);
			await assertNoForwardedCredentials(this.#host(), session);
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

	#host(): ProbeHost {
		return {
			bin: () => this.#bin(),
			env: () => this.#env(),
			exec: (session, command, options) => this.#exec(session, command, options),
		};
	}

	#emit(message: string): void {
		if (this.#noticeEmitted && message === this.#notice) return;
		if (message === this.#notice) this.#noticeEmitted = true;
		this.#opts.onEvent?.(message);
	}
}
