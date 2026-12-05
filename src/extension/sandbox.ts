import { type SpawnSyncOptions, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SandboxMode } from "../config.ts";
import { type AgentBashEnvOptions, buildAgentBashEnv } from "./bash-env.ts";
import { pathIsInside } from "./workspace-path.ts";

/**
 * Agent bash isolation.
 *
 * `auto` / `strict` give every worktree a private HOME so `~/.config/gh`, `~/.ssh`,
 * `~/.npmrc`, and similar paths are not the user's. When bubblewrap (Linux) or
 * sandbox-exec (macOS) works, the command also runs where the real home is not
 * readable by absolute path. Network stays enabled. `runCmd` (approved push, review,
 * `gh pr create`) does not use this module.
 *
 * Linux bubblewrap is a mount namespace: only the worktree, its git dir, the private
 * home, the package cache, system dirs, and PATH toolchain dirs are mounted. macOS
 * sandbox-exec (deprecated by Apple, still the profile mechanism on macOS) denies the
 * login Keychain, other users' homes, foreign temp dirs, and writes outside the
 * worktree, git dir, private home, package cache, and private TMPDIR. trustd stays
 * reachable so HTTPS certificate checks keep working.
 */

export interface SandboxBackend {
	readonly name: "bwrap" | "sandbox-exec" | "none";
	readonly command?: string;
}

export interface SandboxProbe {
	readonly ok: boolean;
	readonly detail: string;
}

export interface SandboxDecision {
	readonly mode: SandboxMode;
	readonly backend: SandboxBackend;
	readonly probe: SandboxProbe;
	readonly useOsSandbox: boolean;
	readonly isolateHome: boolean;
	readonly warning?: string;
	readonly refusal?: string;
}

export interface AgentHome {
	readonly homeDir: string;
	readonly cacheDir: string;
	readonly gitconfigPath: string;
	readonly ghConfigDir: string;
	readonly tmpDir: string;
	readonly userNpmrc: string;
	readonly globalNpmrc: string;
	readonly worktreePath: string;
}

export interface PlannedCommand {
	readonly command: string;
	readonly argv?: readonly string[];
	readonly env: Record<string, string>;
	readonly cwd: string;
	readonly sandboxed: boolean;
	readonly warning?: string;
	readonly refusal?: string;
	readonly homeDir?: string;
	readonly scriptPath?: string;
}

interface PathStat {
	readonly symbolicLink: boolean;
	readonly directory: boolean;
}

export interface FsProbe {
	exists(target: string): boolean;
	lstat(target: string): PathStat | undefined;
	readlink(target: string): string;
	realpath(target: string): string;
}

export interface MountSpec {
	readonly kind: "ro" | "rw" | "tmpfs" | "symlink" | "proc" | "dev";
	readonly source?: string;
	readonly dest: string;
	readonly target?: string;
}

interface GitIdentity {
	readonly name: string;
	readonly email: string;
}

const LINUX_RO_ROOTS = ["/usr", "/etc", "/opt", "/nix", "/snap"];
const LINUX_LINK_ROOTS = ["/bin", "/lib", "/lib64", "/sbin"];
const FOLLOW_OUTSIDE_ETC = ["/etc/resolv.conf", "/etc/hosts", "/etc/ssl", "/etc/pki", "/etc/ca-certificates"];

let warningShown = false;
let gitIdentityCache: GitIdentity | undefined;
const probeCache = new Map<string, SandboxProbe>();

export function resetSandboxStateForTests(): void {
	warningShown = false;
	gitIdentityCache = undefined;
	probeCache.clear();
}

export function consumeSandboxWarning(warning: string | undefined): string | undefined {
	if (!warning || warningShown) return undefined;
	warningShown = true;
	return warning;
}

export function detectSandboxBackend(options?: {
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly pathExists?: (target: string) => boolean;
}): SandboxBackend {
	const platform = options?.platform ?? process.platform;
	const env = options?.env ?? process.env;
	const pathExists =
		options?.pathExists ??
		((target: string) => {
			try {
				fs.accessSync(target, fs.constants.X_OK);
				return true;
			} catch {
				return false;
			}
		});
	if (platform === "linux") {
		const command = lookupExecutable("bwrap", env.PATH, pathExists);
		return command ? { name: "bwrap", command } : { name: "none" };
	}
	if (platform === "darwin") {
		if (pathExists("/usr/bin/sandbox-exec")) return { name: "sandbox-exec", command: "/usr/bin/sandbox-exec" };
		const command = lookupExecutable("sandbox-exec", env.PATH, pathExists);
		return command ? { name: "sandbox-exec", command } : { name: "none" };
	}
	return { name: "none" };
}

export function probeSandboxBackend(
	backend: SandboxBackend,
	options?: { readonly spawn?: typeof spawnSync },
): SandboxProbe {
	if (backend.name === "none" || !backend.command) {
		return { ok: false, detail: "no OS sandbox backend on this platform" };
	}
	const key = `${backend.name}:${backend.command}`;
	const cached = probeCache.get(key);
	if (cached && !options?.spawn) return cached;
	const spawn = options?.spawn ?? spawnSync;
	const probe =
		backend.name === "bwrap" ? probeBwrap(backend.command, spawn) : probeSandboxExec(backend.command, spawn);
	if (!options?.spawn) probeCache.set(key, probe);
	return probe;
}

export function decideSandbox(
	mode: SandboxMode,
	options?: {
		readonly backend?: SandboxBackend;
		readonly probe?: SandboxProbe;
		readonly platform?: NodeJS.Platform;
		readonly env?: NodeJS.ProcessEnv;
	},
): SandboxDecision {
	if (mode === "off") {
		return {
			mode,
			backend: options?.backend ?? { name: "none" },
			probe: options?.probe ?? { ok: false, detail: "sandbox is off" },
			useOsSandbox: false,
			isolateHome: false,
		};
	}
	const backend = options?.backend ?? detectSandboxBackend({ platform: options?.platform, env: options?.env });
	const probe =
		options?.probe ??
		(backend.name === "none"
			? { ok: false, detail: missingBackendDetail(options?.platform ?? process.platform) }
			: probeSandboxBackend(backend));
	if (probe.ok && backend.command && backend.name !== "none") {
		return { mode, backend, probe, useOsSandbox: true, isolateHome: true };
	}
	if (mode === "strict") {
		return {
			mode,
			backend,
			probe,
			useOsSandbox: false,
			isolateHome: true,
			refusal: strictRefusal(backend, probe, options?.platform ?? process.platform),
		};
	}
	return {
		mode,
		backend,
		probe,
		useOsSandbox: false,
		isolateHome: true,
		warning: autoWarning(backend, probe, options?.platform ?? process.platform),
	};
}

export function formatSandboxDetail(decision: SandboxDecision): string {
	if (decision.mode === "off") return "off (real HOME is visible to agent bash)";
	if (decision.useOsSandbox) {
		const tool = decision.backend.name === "bwrap" ? "bubblewrap" : "sandbox-exec";
		return `${decision.mode}: ${tool} (${decision.backend.command}); network enabled`;
	}
	if (decision.refusal) return `${decision.mode}: refused (${decision.probe.detail})`;
	return `${decision.mode}: isolated HOME only (${decision.probe.detail})`;
}

export function defaultPackageCacheRoot(env: NodeJS.ProcessEnv = process.env, realHome = os.homedir()): string {
	const xdg = env.XDG_CACHE_HOME?.trim();
	let base: string;
	if (!xdg) base = path.join(realHome, ".cache");
	else if (xdg === "~") base = realHome;
	else if (xdg.startsWith("~/") || xdg.startsWith("~\\")) base = path.join(realHome, xdg.slice(2));
	else base = path.resolve(xdg);
	return path.join(base, "pr-shepherd", "pkg");
}

export function ensureAgentHome(
	worktreePath: string,
	options?: {
		readonly homesRoot?: string;
		readonly cacheRoot?: string;
		readonly identity?: GitIdentity;
		readonly realHome?: string;
		readonly env?: NodeJS.ProcessEnv;
	},
): AgentHome {
	const worktree = existingRealpath(worktreePath);
	const id = createHash("sha256").update(worktree).digest("hex").slice(0, 24);
	const homesRoot = options?.homesRoot ?? path.join(os.tmpdir(), "pr-shepherd", "homes");
	const homeDir = path.join(homesRoot, id);
	const realHome = options?.realHome ?? os.homedir();
	const cacheDir = options?.cacheRoot ?? defaultPackageCacheRoot(options?.env ?? process.env, realHome);
	mkdirPrivate(homeDir);
	mkdirPrivate(cacheDir);
	const ghConfigDir = path.join(homeDir, ".config", "gh");
	const tmpDir = path.join(homeDir, "tmp");
	const userNpmrc = path.join(homeDir, ".npmrc");
	const globalNpmrc = path.join(homeDir, ".shepherd", "npmrc-global");
	for (const dir of [
		ghConfigDir,
		path.join(homeDir, ".cache"),
		path.join(homeDir, ".local", "share"),
		path.join(homeDir, ".local", "state"),
		path.join(homeDir, ".gnupg"),
		tmpDir,
		path.join(homeDir, ".shepherd"),
		path.join(homeDir, ".docker"),
		path.join(homeDir, ".cargo"),
		path.join(cacheDir, "npm"),
		path.join(cacheDir, "yarn"),
		path.join(cacheDir, "pnpm"),
	]) {
		mkdirPrivate(dir);
	}
	const gitconfigPath = path.join(homeDir, ".gitconfig");
	if (!fs.existsSync(gitconfigPath)) {
		const identity = options?.identity ?? readHostGitIdentity();
		fs.writeFileSync(gitconfigPath, renderGitConfig(identity, worktree), { mode: 0o600 });
	}
	if (!fs.existsSync(userNpmrc)) fs.writeFileSync(userNpmrc, "\n", { mode: 0o600 });
	if (!fs.existsSync(globalNpmrc)) fs.writeFileSync(globalNpmrc, "\n", { mode: 0o600 });
	return { homeDir, cacheDir, gitconfigPath, ghConfigDir, tmpDir, userNpmrc, globalNpmrc, worktreePath: worktree };
}

export interface PlanInput {
	readonly cwd: string;
	readonly mode: SandboxMode;
	readonly sourceEnv?: NodeJS.ProcessEnv;
	readonly decision?: SandboxDecision;
	readonly homesRoot?: string;
	readonly cacheRoot?: string;
	readonly identity?: GitIdentity;
	readonly realHome?: string;
	readonly fsProbe?: FsProbe;
}

export function planAgentShell(options: PlanInput & { readonly command: string }): PlannedCommand {
	return planAgent(options, { command: options.command });
}

export function planAgentArgv(options: PlanInput & { readonly argv: readonly string[] }): PlannedCommand {
	return planAgent(options, { argv: options.argv });
}

export function linuxSandboxMounts(input: {
	readonly worktree: string;
	readonly realHome: string;
	readonly homeDir: string;
	readonly cacheDir: string;
	readonly gitDirs: readonly string[];
	readonly pathEnv: string;
	readonly fsProbe?: FsProbe;
}): MountSpec[] {
	const probe = input.fsProbe ?? hostFs();
	const realHome = existingRealpath(input.realHome, probe);
	const mounts: MountSpec[] = [];
	const seen = new Set<string>();
	const add = (mount: MountSpec) => {
		const key = `${mount.kind}\0${mount.source ?? ""}\0${mount.dest}\0${mount.target ?? ""}`;
		if (seen.has(key)) return;
		seen.add(key);
		mounts.push(mount);
	};
	const covered: string[] = [];

	for (const root of LINUX_RO_ROOTS) {
		const stat = probe.lstat(root);
		if (!stat?.directory || stat.symbolicLink) continue;
		const real = safeRealpath(root, probe);
		if (pathIsInside(real, realHome) || pathIsInside(realHome, real)) continue;
		add({ kind: "ro", source: root, dest: root });
		covered.push(real);
	}
	for (const linkPath of LINUX_LINK_ROOTS) {
		const stat = probe.lstat(linkPath);
		if (!stat) continue;
		if (stat.symbolicLink) {
			add({ kind: "symlink", dest: linkPath, target: probe.readlink(linkPath) });
			continue;
		}
		if (!stat.directory) continue;
		const real = safeRealpath(linkPath, probe);
		if (covered.some((root) => pathIsInside(root, real))) continue;
		if (pathIsInside(real, realHome)) continue;
		add({ kind: "ro", source: linkPath, dest: linkPath });
		covered.push(real);
	}

	add({ kind: "proc", dest: "/proc" });
	add({ kind: "dev", dest: "/dev" });
	add({ kind: "tmpfs", dest: "/tmp" });
	add({ kind: "tmpfs", dest: "/var/tmp" });
	add({ kind: "tmpfs", dest: "/dev/shm" });
	// bubblewrap's pid 1 keeps the spawning environment. Hide it so /proc/1/environ cannot leak it.
	add({ kind: "tmpfs", dest: "/proc/1" });

	for (const candidate of FOLLOW_OUTSIDE_ETC) {
		if (!probe.exists(candidate)) continue;
		const real = safeRealpath(candidate, probe);
		if (pathIsInside("/etc", real) || pathIsInside(real, realHome)) continue;
		if (!probe.exists(real)) continue;
		add({ kind: "ro", source: real, dest: real });
	}

	for (const entry of toolchainDirs(input.pathEnv, realHome, covered, probe)) {
		add({ kind: "ro", source: entry, dest: entry });
	}

	for (const rw of [input.cacheDir, input.homeDir, ...input.gitDirs, input.worktree]) {
		if (!rw || isSamePath(rw, realHome)) continue;
		if (!probe.exists(rw)) continue;
		add({ kind: "rw", source: rw, dest: rw });
	}
	return mounts;
}

export function bwrapArgv(
	bwrapPath: string,
	cwd: string,
	mounts: readonly MountSpec[],
	command: readonly string[],
): string[] {
	const args = [bwrapPath, "--die-with-parent", "--unshare-pid"];
	for (const mount of mounts) {
		switch (mount.kind) {
			case "ro":
				args.push("--ro-bind", mount.source ?? mount.dest, mount.dest);
				break;
			case "rw":
				args.push("--bind", mount.source ?? mount.dest, mount.dest);
				break;
			case "tmpfs":
				args.push("--tmpfs", mount.dest);
				break;
			case "symlink":
				args.push("--symlink", mount.target ?? mount.dest, mount.dest);
				break;
			case "proc":
				args.push("--proc", mount.dest);
				break;
			case "dev":
				args.push("--dev", mount.dest);
				break;
		}
	}
	args.push("--chdir", cwd, "--", ...command);
	return args;
}

const KEYCHAIN_MACH_SERVICES = [
	"com.apple.SecurityServer",
	"com.apple.securityd",
	"com.apple.securityd.xpc",
	"com.apple.secd",
	"com.apple.secinitd",
	"com.apple.ocspd",
] as const;

const BLOCKED_EXECUTABLES = [
	"/usr/bin/security",
	"/bin/security",
	"/usr/bin/osascript",
	"/usr/bin/open",
	"/bin/open",
	"/usr/bin/pbcopy",
	"/usr/bin/pbpaste",
] as const;

/**
 * macOS seatbelt profile. Last matching rule wins, so broad denies come first and
 * the worktree / private-home allows come last. trustd is intentionally not denied:
 * npm and git HTTPS need it for certificate checks, and it does not serve Keychain items.
 */
export function seatbeltProfile(input: {
	readonly realHome: string;
	readonly writable: readonly string[];
	readonly readable: readonly string[];
}): string {
	const lines = ["(version 1)", "(allow default)", "(deny mach-lookup"];
	for (const name of KEYCHAIN_MACH_SERVICES) {
		lines.push(`  (global-name ${seatbeltString(name)})`);
	}
	lines.push('  (global-name-regex #"^com\\.apple\\.security\\.")');
	lines.push(")");
	lines.push(
		"(deny mach-lookup",
		'  (global-name "com.apple.pasteboard.1")',
		'  (global-name "com.apple.pboard")',
		'  (global-name "com.apple.coreservices.appleevents")',
		")",
		"(deny appleevent-send)",
	);
	for (const executable of BLOCKED_EXECUTABLES) {
		lines.push("(deny process-exec", `  (literal ${seatbeltString(executable)}))`);
	}
	lines.push('(deny process-exec', '  (regex #"/git-credential-osxkeychain$"))');

	const readDenies = [
		"/Users",
		"/Volumes",
		"/Library/Keychains",
		"/var/folders",
		"/private/var/folders",
		input.realHome,
		path.join(input.realHome, "Library", "Keychains"),
	];
	for (const dir of readDenies) {
		for (const variant of pathVariants(dir)) {
			lines.push("(deny file-read*", `  (subpath ${seatbeltString(variant)}))`);
		}
	}
	// Node and git stat each ancestor while resolving a toolchain or worktree path.
	// Metadata on these parents stays allowed; file contents stay denied by the rules above.
	const metadataAllows = ["/Users", "/Volumes", "/var/folders", "/private/var/folders", input.realHome];
	for (const dir of metadataAllows) {
		for (const variant of pathVariants(dir)) {
			lines.push("(allow file-read-metadata", `  (subpath ${seatbeltString(variant)}))`);
		}
	}
	lines.push('(deny file-write*', '  (subpath "/"))');
	lines.push('(allow file-write*', '  (subpath "/dev"))');

	for (const dir of input.writable) {
		if (!dir || isUnsafeSeatbeltAllow(dir, input.realHome)) continue;
		for (const variant of pathVariants(dir)) {
			if (isUnsafeSeatbeltAllow(variant, input.realHome)) continue;
			lines.push("(allow file-read* file-write*", `  (subpath ${seatbeltString(variant)}))`);
		}
	}
	for (const dir of input.readable) {
		if (!dir || isUnsafeSeatbeltAllow(dir, input.realHome)) continue;
		for (const variant of pathVariants(dir)) {
			if (isUnsafeSeatbeltAllow(variant, input.realHome)) continue;
			lines.push("(allow file-read*", `  (subpath ${seatbeltString(variant)}))`);
		}
	}
	return `${lines.join("\n")}\n`;
}

function isUnsafeSeatbeltAllow(target: string, realHome: string): boolean {
	const resolved = path.resolve(target);
	const home = path.resolve(realHome);
	if (resolved === "/" || resolved === home) return true;
	return pathIsInside(resolved, home);
}

export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function argvToShell(argv: readonly string[]): string {
	return argv.map(shellQuote).join(" ");
}

function planAgent(
	options: PlanInput,
	exec: { readonly command?: string; readonly argv?: readonly string[] },
): PlannedCommand {
	const cwd = options.cwd;
	const source = options.sourceEnv ?? process.env;
	const decision = options.decision ?? decideSandbox(options.mode);
	const base = {
		cwd,
		warning: decision.warning,
		refusal: decision.refusal,
	};
	if (decision.refusal || !decision.isolateHome) {
		const command = exec.command ?? argvToShell(exec.argv ?? []);
		return {
			...base,
			command,
			...(exec.argv ? { argv: exec.argv } : {}),
			env: buildAgentBashEnv(source),
			sandboxed: false,
		};
	}

	const realHome = options.realHome ?? source.HOME ?? os.homedir();
	const home = ensureAgentHome(cwd, {
		homesRoot: options.homesRoot,
		cacheRoot: options.cacheRoot,
		identity: options.identity,
		realHome,
		env: source,
	});
	const envOptions: AgentBashEnvOptions = {
		homeDir: home.homeDir,
		cacheDir: home.cacheDir,
		ghConfigDir: home.ghConfigDir,
		gitconfigPath: home.gitconfigPath,
		tmpDir: home.tmpDir,
		userNpmrc: home.userNpmrc,
		globalNpmrc: home.globalNpmrc,
	};
	const env = buildAgentBashEnv(source, envOptions);
	if (!decision.useOsSandbox || !decision.backend.command || decision.backend.name === "none") {
		const command = exec.command ?? argvToShell(exec.argv ?? []);
		return {
			...base,
			command,
			...(exec.argv ? { argv: exec.argv } : {}),
			env,
			sandboxed: false,
			homeDir: home.homeDir,
		};
	}

	const bash = bashProgram();
	if (decision.backend.name === "sandbox-exec") {
		const scriptPath = exec.command ? writeCommandScript(home.homeDir, exec.command) : undefined;
		const inner = scriptPath ? [bash, "--noprofile", "--norc", scriptPath] : [...(exec.argv ?? [])];
		const readable = toolchainDirs(env.PATH ?? "", realHome, [], options.fsProbe ?? hostFs()).filter((dir) =>
			pathIsInside(realHome, dir),
		);
		const gitDirs = resolveGitDirs(cwd);
		const profilePath = writeSeatbeltProfile(home.homeDir, {
			realHome,
			writable: [home.worktreePath, home.homeDir, home.cacheDir, home.tmpDir, ...gitDirs],
			readable,
		});
		const argv = [decision.backend.command, "-f", profilePath, ...inner];
		return {
			...base,
			command: argvToShell(argv),
			argv,
			env,
			sandboxed: true,
			homeDir: home.homeDir,
			...(scriptPath ? { scriptPath } : {}),
		};
	}

	const scriptPath = exec.command ? writeCommandScript(home.homeDir, exec.command) : undefined;
	const inner = scriptPath ? [bash, "--noprofile", "--norc", scriptPath] : [...(exec.argv ?? [])];
	const gitDirs = resolveGitDirs(cwd);
	const mounts = linuxSandboxMounts({
		worktree: home.worktreePath,
		realHome,
		homeDir: home.homeDir,
		cacheDir: home.cacheDir,
		gitDirs,
		pathEnv: env.PATH ?? "",
		fsProbe: options.fsProbe,
	});
	const argv = bwrapArgv(decision.backend.command, home.worktreePath, mounts, inner);
	return {
		...base,
		command: argvToShell(argv),
		argv,
		env,
		sandboxed: true,
		homeDir: home.homeDir,
		...(scriptPath ? { scriptPath } : {}),
	};
}

function writeCommandScript(homeDir: string, command: string): string {
	const dir = path.join(homeDir, ".shepherd");
	mkdirPrivate(dir);
	const scriptPath = path.join(dir, `cmd-${process.pid}-${randomBytes(6).toString("hex")}.sh`);
	const body = command.endsWith("\n") ? command : `${command}\n`;
	fs.writeFileSync(scriptPath, body, { mode: 0o700 });
	return scriptPath;
}

function writeSeatbeltProfile(
	homeDir: string,
	input: { readonly realHome: string; readonly writable: readonly string[]; readonly readable: readonly string[] },
): string {
	const dir = path.join(homeDir, ".shepherd");
	mkdirPrivate(dir);
	const profilePath = path.join(dir, `profile-${process.pid}-${randomBytes(6).toString("hex")}.sb`);
	fs.writeFileSync(profilePath, seatbeltProfile(input), { mode: 0o600 });
	return profilePath;
}

function toolchainDirs(pathEnv: string, realHome: string, covered: readonly string[], probe: FsProbe): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (dir: string) => {
		const resolved = safeRealpath(dir, probe);
		if (!resolved || seen.has(resolved)) return;
		if (isSamePath(resolved, realHome) || pathIsInside(resolved, realHome)) return;
		if (covered.some((root) => pathIsInside(root, resolved))) return;
		const stat = probe.lstat(resolved);
		if (!stat?.directory) return;
		seen.add(resolved);
		out.push(resolved);
	};
	for (const entry of pathEnv.split(path.delimiter)) {
		if (!entry) continue;
		const stat = probe.lstat(entry);
		if (!stat) continue;
		const resolved = safeRealpath(entry, probe);
		add(resolved);
		if (path.basename(resolved) !== "bin") continue;
		const parent = path.dirname(resolved);
		if (isSamePath(parent, realHome)) continue;
		for (const name of ["lib", "lib64", "libexec"]) {
			const sibling = path.join(parent, name);
			if (probe.lstat(sibling)?.directory || probe.lstat(sibling)?.symbolicLink) add(sibling);
		}
	}
	return out;
}

function resolveGitDirs(cwd: string): string[] {
	const found: string[] = [];
	for (const args of [
		["rev-parse", "--path-format=absolute", "--git-common-dir"],
		["rev-parse", "--absolute-git-dir"],
	]) {
		try {
			const res = spawnSync("git", ["-C", cwd, ...args], {
				encoding: "utf8",
				timeout: 2_000,
				stdio: ["ignore", "pipe", "ignore"],
			});
			if (res.status !== 0) continue;
			const dir = res.stdout.trim();
			if (!dir || !fs.existsSync(dir)) continue;
			found.push(fs.realpathSync(dir));
		} catch {
			// not a git checkout, or git is unavailable
		}
	}
	return [...new Set(found)];
}

function readHostGitIdentity(): GitIdentity {
	if (gitIdentityCache) return gitIdentityCache;
	const name = oneLine(gitGlobal("user.name")) || "pr-shepherd agent";
	const email = oneLine(gitGlobal("user.email")) || "pr-shepherd@localhost";
	gitIdentityCache = { name, email };
	return gitIdentityCache;
}

function gitGlobal(key: string): string | undefined {
	try {
		const res = spawnSync("git", ["config", "--global", "--get", key], {
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		if (res.status !== 0) return undefined;
		const value = res.stdout.trim();
		return value || undefined;
	} catch {
		return undefined;
	}
}

function renderGitConfig(identity: GitIdentity, worktree: string): string {
	const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
	return [
		"[user]",
		`\tname = ${gitConfigValue(identity.name)}`,
		`\temail = ${gitConfigValue(identity.email)}`,
		"[credential]",
		"\thelper =",
		"[core]",
		`\tsshCommand = ssh -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o IdentityFile=${nullDevice}`,
		"[safe]",
		"\tdirectory = *",
		`\tdirectory = ${gitConfigValue(worktree)}`,
		"",
	].join("\n");
}

function gitConfigValue(value: string): string {
	const cleaned = oneLine(value);
	if (!cleaned) return '""';
	if (/^[\w.@+:/*-]+$/.test(cleaned)) return cleaned;
	return `"${cleaned.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function oneLine(value: string | undefined): string {
	return (value ?? "")
		.split("\0")
		.join("")
		.replaceAll(/[\r\n]/g, "")
		.trim();
}

function seatbeltString(value: string): string {
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function bashProgram(): string {
	if (fs.existsSync("/bin/bash")) return "/bin/bash";
	if (fs.existsSync("/usr/bin/bash")) return "/usr/bin/bash";
	return "bash";
}

function mkdirPrivate(dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(dir, 0o700);
	} catch {
		// some filesystems ignore mode bits
	}
}

function hostFs(): FsProbe {
	return {
		exists: (target) => {
			try {
				fs.lstatSync(target);
				return true;
			} catch {
				return false;
			}
		},
		lstat: (target) => {
			try {
				const stat = fs.lstatSync(target);
				return { symbolicLink: stat.isSymbolicLink(), directory: stat.isDirectory() };
			} catch {
				return undefined;
			}
		},
		readlink: (target) => fs.readlinkSync(target),
		realpath: (target) => fs.realpathSync(target),
	};
}

function existingRealpath(target: string, probe?: FsProbe): string {
	try {
		return probe ? probe.realpath(target) : fs.realpathSync(target);
	} catch {
		return path.resolve(target);
	}
}

function safeRealpath(target: string, probe: FsProbe): string {
	try {
		return probe.realpath(target);
	} catch {
		return path.resolve(target);
	}
}

function isSamePath(left: string, right: string): boolean {
	return path.resolve(left) === path.resolve(right);
}

function lookupExecutable(
	name: string,
	pathEnv: string | undefined,
	pathExists: (target: string) => boolean,
): string | undefined {
	const segments = (
		pathEnv && pathEnv.length > 0 ? pathEnv : "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	)
		.split(path.delimiter)
		.filter(Boolean);
	for (const segment of segments) {
		const candidate = path.join(segment, name);
		if (pathExists(candidate)) return candidate;
	}
	return undefined;
}

function probeBwrap(command: string, spawn: typeof spawnSync): SandboxProbe {
	const args = ["--die-with-parent", "--unshare-pid", "--ro-bind", "/usr", "/usr"];
	for (const linkPath of LINUX_LINK_ROOTS) {
		try {
			const stat = fs.lstatSync(linkPath);
			if (stat.isSymbolicLink()) args.push("--symlink", fs.readlinkSync(linkPath), linkPath);
			else if (stat.isDirectory()) args.push("--ro-bind", linkPath, linkPath);
		} catch {
			// optional system path
		}
	}
	const trueBin = fs.existsSync("/bin/true") ? "/bin/true" : "/usr/bin/true";
	args.push("--proc", "/proc", "--dev", "/dev", "--", trueBin);
	return runProbe(command, args, spawn, "bubblewrap");
}

function probeSandboxExec(command: string, spawn: typeof spawnSync): SandboxProbe {
	const trueBin = fs.existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true";
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-shepherd-sb-probe-"));
	const profilePath = path.join(dir, "probe.sb");
	try {
		fs.writeFileSync(
			profilePath,
			seatbeltProfile({
				realHome: os.homedir(),
				writable: [dir],
				readable: [],
			}),
		);
		return runProbe(command, ["-f", profilePath, trueBin], spawn, "sandbox-exec");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function runProbe(command: string, args: readonly string[], spawn: typeof spawnSync, label: string): SandboxProbe {
	const options: SpawnSyncOptions = { encoding: "utf8", timeout: 4_000, stdio: ["ignore", "pipe", "pipe"] };
	let result: ReturnType<typeof spawnSync>;
	try {
		result = spawn(command, [...args], options);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, detail: `${label} failed to start: ${message}` };
	}
	if (result.status === 0) return { ok: true, detail: `${label} is available` };
	const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
	const first = stderr.split(/\r?\n/).find((line) => line.trim().length > 0);
	const detail = first || (result.error ? result.error.message : `exit ${result.status ?? "unknown"}`);
	return { ok: false, detail: `${label} failed to start: ${detail}` };
}

function missingBackendDetail(platform: NodeJS.Platform): string {
	if (platform === "linux") return "bubblewrap (bwrap) is not installed";
	if (platform === "darwin") return "sandbox-exec is not available";
	return `no OS sandbox is implemented for ${platform}`;
}

function strictRefusal(backend: SandboxBackend, probe: SandboxProbe, platform: NodeJS.Platform): string {
	if (platform === "darwin") {
		return `PR Shepherd sandbox = "strict" and sandbox-exec did not start (${probe.detail}). sandbox-exec is deprecated by Apple and is still required on macOS. The agent will not run until a profile applies, or set sandbox = "auto" to fall back to an isolated HOME.`;
	}
	const where =
		backend.name === "bwrap"
			? `bubblewrap is installed but failed (${probe.detail})`
			: backend.name === "sandbox-exec"
				? `sandbox-exec is installed but failed (${probe.detail})`
				: probe.detail;
	return `PR Shepherd sandbox = "strict" but no usable OS sandbox is available (${where}). Agent commands will not run. Install bubblewrap on Linux, or set sandbox = "auto" to fall back to an isolated HOME.`;
}

function autoWarning(backend: SandboxBackend, probe: SandboxProbe, platform: NodeJS.Platform): string {
	if (platform === "darwin" && backend.name === "sandbox-exec") {
		return `PR Shepherd sandbox: sandbox-exec is installed but failed to start (${probe.detail}). sandbox-exec is deprecated by Apple and is still the macOS sandbox; a start failure is unexpected. Agent bash is using an isolated HOME only, so absolute paths into the real home and the login Keychain may still be readable. Set sandbox = "strict" to refuse unsandboxed commands. Network access stays enabled.`;
	}
	const install =
		platform === "darwin"
			? "sandbox-exec should be present on macOS; a missing binary is unexpected."
			: "Install bubblewrap on Linux, or set sandbox = \"strict\" to refuse unsandboxed commands.";
	return `PR Shepherd sandbox: OS sandbox is unavailable (${probe.detail}). Agent bash is using an isolated HOME only. ~/ and XDG paths will not see your real credentials, but a command can still read the real home by absolute path or by setting HOME. ${install} Network access stays enabled.`;
}

function pathVariants(input: string): string[] {
	const variants = new Set<string>();
	const add = (value: string) => {
		if (value && value !== "/") variants.add(value);
	};
	add(input);
	try {
		add(fs.realpathSync(input));
	} catch {
		add(path.resolve(input));
	}
	for (const value of [...variants]) {
		if (value.startsWith("/private/var/")) add(value.slice("/private".length));
		else if (value.startsWith("/var/")) add(`/private${value}`);
		if (value.startsWith("/private/tmp/")) add(value.slice("/private".length));
		else if (value.startsWith("/tmp/")) add(`/private${value}`);
	}
	return [...variants];
}
