import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parseCliConfig, parseSandboxMode } from "../src/config.ts";
import { buildAgentBashEnv } from "../src/extension/bash-env.ts";
import {
	argvToShell,
	bwrapArgv,
	decideSandbox,
	detectSandboxBackend,
	ensureAgentHome,
	type FsProbe,
	linuxSandboxMounts,
	type MountSpec,
	planAgentShell,
	probeSandboxBackend,
	resetSandboxStateForTests,
	type SandboxDecision,
	seatbeltProfile,
	shellQuote,
} from "../src/extension/sandbox.ts";
import { blockedAgentFilePath } from "../src/extension/workspace-path.ts";
import { runCmd } from "../src/git.ts";

const execFileAsync = promisify(execFile);

function fakeProbe(entries: Record<string, "dir" | "file" | "link">, links: Record<string, string> = {}): FsProbe {
	const has = (target: string) => Object.hasOwn(entries, path.resolve(target));
	return {
		exists: has,
		lstat: (target) => {
			const kind = entries[path.resolve(target)];
			if (!kind) return undefined;
			return { symbolicLink: kind === "link", directory: kind === "dir" };
		},
		readlink: (target) => {
			const link = links[path.resolve(target)];
			if (!link) throw new Error(`not a link: ${target}`);
			return link;
		},
		realpath: (target) => {
			const key = path.resolve(target);
			const link = links[key];
			if (!link) return key;
			return path.isAbsolute(link) ? path.resolve(link) : path.resolve(path.dirname(key), link);
		},
	};
}

function bwrapDecision(): SandboxDecision {
	return {
		mode: "auto",
		backend: { name: "bwrap", command: "/usr/bin/bwrap" },
		probe: { ok: true, detail: "bubblewrap is available" },
		useOsSandbox: true,
		isolateHome: true,
	};
}

test("parseSandboxMode accepts auto, strict, and off", () => {
	assert.equal(parseSandboxMode("auto", "test"), "auto");
	assert.equal(parseSandboxMode(" STRICT ", "test"), "strict");
	assert.equal(parseSandboxMode(undefined, "test"), undefined);
	assert.throws(() => parseSandboxMode("yes", "config.toml"), /Invalid sandbox mode/);
});

test("sandbox config precedence is CLI over env over config.toml, defaulting to auto", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-sandbox-cfg-"));
	try {
		const cfgPath = path.join(tmpDir, "config.toml");
		await fs.writeFile(cfgPath, 'sandbox = "off"\n', "utf8");
		const fromFile = parseCliConfig(["--config", cfgPath], {}, undefined, undefined, { cwd: tmpDir });
		assert.equal(fromFile.config.sandbox, "off");

		const fromEnv = parseCliConfig(["--config", cfgPath], { PR_SHEPHERD_SANDBOX: "strict" }, undefined, undefined, {
			cwd: tmpDir,
		});
		assert.equal(fromEnv.config.sandbox, "strict");

		const fromCli = parseCliConfig(
			["--config", cfgPath, "--sandbox", "auto"],
			{ PR_SHEPHERD_SANDBOX: "strict" },
			undefined,
			undefined,
			{ cwd: tmpDir },
		);
		assert.equal(fromCli.config.sandbox, "auto");

		assert.equal(
			parseCliConfig([], { XDG_CONFIG_HOME: path.join(tmpDir, "empty-xdg") }, undefined, undefined, { cwd: tmpDir })
				.config.sandbox,
			"auto",
		);
		await fs.writeFile(cfgPath, 'sandbox = "sometimes"\n', "utf8");
		assert.throws(
			() => parseCliConfig(["--config", cfgPath], {}, undefined, undefined, { cwd: tmpDir }),
			/Invalid sandbox mode/,
		);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("detectSandboxBackend finds bwrap on Linux and sandbox-exec on macOS", () => {
	const linux = detectSandboxBackend({
		platform: "linux",
		env: { PATH: "/usr/bin:/bin" },
		pathExists: (target) => target === "/usr/bin/bwrap",
	});
	assert.deepEqual(linux, { name: "bwrap", command: "/usr/bin/bwrap" });

	const missing = detectSandboxBackend({
		platform: "linux",
		env: { PATH: "/usr/bin" },
		pathExists: () => false,
	});
	assert.equal(missing.name, "none");

	const mac = detectSandboxBackend({
		platform: "darwin",
		env: { PATH: "/usr/bin" },
		pathExists: (target) => target === "/usr/bin/sandbox-exec",
	});
	assert.equal(mac.name, "sandbox-exec");
	assert.equal(mac.command, "/usr/bin/sandbox-exec");

	const windows = detectSandboxBackend({
		platform: "win32",
		env: { PATH: "/usr/bin" },
		pathExists: () => true,
	});
	assert.equal(windows.name, "none");
});

test("decideSandbox uses the OS sandbox, falls back with a warning, or refuses in strict mode", () => {
	const ready = decideSandbox("auto", {
		backend: { name: "bwrap", command: "/usr/bin/bwrap" },
		probe: { ok: true, detail: "bubblewrap is available" },
	});
	assert.equal(ready.useOsSandbox, true);
	assert.equal(ready.isolateHome, true);
	assert.equal(ready.warning, undefined);
	assert.equal(ready.refusal, undefined);

	const fallback = decideSandbox("auto", {
		backend: { name: "none" },
		probe: { ok: false, detail: "bubblewrap (bwrap) is not installed" },
	});
	assert.equal(fallback.useOsSandbox, false);
	assert.equal(fallback.isolateHome, true);
	assert.match(fallback.warning ?? "", /isolated HOME/);
	assert.match(fallback.warning ?? "", /absolute path/);

	const refused = decideSandbox("strict", {
		backend: { name: "none" },
		probe: { ok: false, detail: "bubblewrap (bwrap) is not installed" },
		platform: "linux",
	});
	assert.match(refused.refusal ?? "", /sandbox = "strict"/);
	assert.equal(refused.useOsSandbox, false);

	const off = decideSandbox("off");
	assert.equal(off.isolateHome, false);
	assert.equal(off.useOsSandbox, false);
	assert.equal(off.warning, undefined);
});

test("linux mounts hide the real home and keep the worktree, git dir, cache, and toolchain", () => {
	const realHome = "/home/me";
	const worktree = "/home/me/src/repo";
	const gitDir = "/home/me/src/main/.git";
	const homeDir = "/tmp/pr-shepherd/homes/abc";
	const cacheDir = "/home/me/.cache/pr-shepherd/pkg";
	const nvmBin = "/home/me/.nvm/versions/node/v1/bin";
	const nvmLib = "/home/me/.nvm/versions/node/v1/lib";
	const probe = fakeProbe(
		{
			"/usr": "dir",
			"/bin": "link",
			"/lib": "link",
			"/lib64": "link",
			"/etc": "dir",
			"/etc/resolv.conf": "file",
			"/opt": "dir",
			[realHome]: "dir",
			[worktree]: "dir",
			[gitDir]: "dir",
			[homeDir]: "dir",
			[cacheDir]: "dir",
			[nvmBin]: "dir",
			[nvmLib]: "dir",
			"/exec-daemon": "dir",
		},
		{ "/bin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib64" },
	);
	const mounts = linuxSandboxMounts({
		worktree,
		realHome,
		homeDir,
		cacheDir,
		gitDirs: [gitDir],
		pathEnv: `/exec-daemon:${nvmBin}:/usr/bin`,
		fsProbe: probe,
	});
	const bound = (kind: MountSpec["kind"], dest: string) =>
		mounts.some((mount) => mount.kind === kind && mount.dest === dest);
	assert.equal(bound("ro", "/usr"), true);
	assert.equal(bound("symlink", "/bin"), true);
	assert.equal(bound("rw", worktree), true);
	assert.equal(bound("rw", gitDir), true);
	assert.equal(bound("rw", homeDir), true);
	assert.equal(bound("rw", cacheDir), true);
	assert.equal(bound("ro", nvmBin), true);
	assert.equal(bound("ro", nvmLib), true);
	assert.equal(bound("ro", "/exec-daemon"), true);
	assert.equal(
		mounts.some((mount) => mount.source === realHome || mount.dest === realHome),
		false,
	);
	const tmpfsAt = mounts.findIndex((mount) => mount.kind === "tmpfs" && mount.dest === "/tmp");
	const homeAt = mounts.findIndex((mount) => mount.kind === "rw" && mount.dest === homeDir);
	assert.ok(tmpfsAt >= 0 && homeAt > tmpfsAt);
	assert.equal(bound("tmpfs", "/proc/1"), true);

	const argv = bwrapArgv("/usr/bin/bwrap", worktree, mounts, ["/bin/bash", "--noprofile", "--norc", "/tmp/cmd.sh"]);
	assert.equal(argv.includes("--unshare-pid"), true);
	assert.equal(argv.includes("--unshare-net"), false);
	assert.equal(argv.includes("--die-with-parent"), true);
	assert.equal(argvToShell(argv).includes("--unshare-net"), false);
});

test("seatbelt profile denies Keychain, other homes, and writes, then re-allows the worktree", () => {
	const profile = seatbeltProfile({
		realHome: "/Users/me",
		writable: ["/Users/me/src/repo", "/tmp/home"],
		readable: ["/Users/me/.nvm/versions/node/v1/bin"],
	});
	const denyHome = profile.indexOf('(subpath "/Users/me")');
	const denyUsers = profile.indexOf('(subpath "/Users")');
	const denyWrite = profile.indexOf('(deny file-write*');
	const allowRepo = profile.indexOf('(subpath "/Users/me/src/repo")');
	assert.ok(denyHome >= 0 && denyUsers >= 0 && denyWrite >= 0);
	assert.ok(allowRepo > denyHome && allowRepo > denyUsers && allowRepo > denyWrite);
	assert.match(profile, /\(allow default\)/);
	assert.match(profile, /com\.apple\.SecurityServer/);
	assert.match(profile, /com\.apple\.securityd/);
	assert.match(profile, /com\.apple\.secd/);
	assert.match(profile, /com\\\.apple\\\.security/);
	assert.doesNotMatch(profile, /global-name "com\.apple\.trustd"/);
	assert.match(profile, /\(subpath "\/Library\/Keychains"\)/);
	assert.match(profile, /\(subpath "\/Users\/me\/Library\/Keychains"\)/);
	assert.match(profile, /\(subpath "\/Volumes"\)/);
	assert.match(profile, /\(subpath "\/var\/folders"\)/);
	assert.match(profile, /\(subpath "\/private\/var\/folders"\)/);
	assert.match(profile, /\(literal "\/usr\/bin\/security"\)/);
	assert.match(profile, /\(literal "\/usr\/bin\/osascript"\)/);
	assert.match(profile, /\(literal "\/usr\/bin\/open"\)/);
	assert.match(profile, /git-credential-osxkeychain/);
	assert.match(profile, /\(deny appleevent-send\)/);
	assert.match(profile, /com\.apple\.pasteboard\.1/);
	assert.match(profile, /\(allow file-read-metadata\n {2}\(subpath "\/Users"\)\)/);
	assert.match(profile, /\(allow file-read-metadata\n {2}\(subpath "\/private\/var\/folders"\)\)/);
	assert.match(profile, /\(subpath "\/dev"\)/);
	assert.doesNotMatch(profile, /\(allow file-read\* file-write\*\n {2}\(subpath "\/Users\/me"\)\)/);
});

test("auto mode warns clearly when macOS sandbox-exec fails to start", () => {
	const decision = decideSandbox("auto", {
		backend: { name: "sandbox-exec", command: "/usr/bin/sandbox-exec" },
		probe: { ok: false, detail: "sandbox-exec failed to start: invalid profile" },
		platform: "darwin",
	});
	assert.equal(decision.useOsSandbox, false);
	assert.equal(decision.isolateHome, true);
	assert.match(decision.warning ?? "", /sandbox-exec is installed but failed to start/);
	assert.match(decision.warning ?? "", /deprecated by Apple/);
	assert.match(decision.warning ?? "", /Keychain/);
	assert.match(decision.warning ?? "", /sandbox = "strict"/);

	const strict = decideSandbox("strict", {
		backend: { name: "sandbox-exec", command: "/usr/bin/sandbox-exec" },
		probe: { ok: false, detail: "sandbox-exec failed to start: invalid profile" },
		platform: "darwin",
	});
	assert.match(strict.refusal ?? "", /sandbox = "strict"/);
	assert.match(strict.refusal ?? "", /deprecated by Apple/);
	assert.match(strict.refusal ?? "", /will not run/);
});

test("agent shell plan isolates HOME and does not put the user command on the sandbox argv", async () => {
	resetSandboxStateForTests();
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-sandbox-plan-"));
	try {
		const marker = "UNIQUE_MARKER_$(rm -rf /) && cat ~/.ssh/id_rsa";
		const off = planAgentShell({
			command: "npm test",
			cwd: tmpDir,
			mode: "off",
			sourceEnv: { PATH: "/usr/bin", HOME: "/home/me", GH_TOKEN: "ghp_secret", ANTHROPIC_API_KEY: "sk-ant" },
		});
		assert.equal(off.sandboxed, false);
		assert.equal(off.command, "npm test");
		assert.equal(off.env.HOME, "/home/me");
		assert.equal(off.env.GH_TOKEN, undefined);
		assert.equal(off.env.ANTHROPIC_API_KEY, undefined);

		const fallback = planAgentShell({
			command: "npm test",
			cwd: tmpDir,
			mode: "auto",
			sourceEnv: { PATH: "/usr/bin", HOME: "/home/me", NPM_TOKEN: "npm-secret" },
			decision: decideSandbox("auto", {
				backend: { name: "none" },
				probe: { ok: false, detail: "bubblewrap (bwrap) is not installed" },
			}),
			homesRoot: path.join(tmpDir, "homes"),
			cacheRoot: path.join(tmpDir, "cache"),
			identity: { name: "Sandbox Agent", email: "sandbox@example.com" },
			realHome: "/home/me",
		});
		assert.equal(fallback.sandboxed, false);
		assert.equal(fallback.command, "npm test");
		assert.ok(fallback.homeDir);
		assert.notEqual(fallback.env.HOME, "/home/me");
		assert.equal(fallback.env.HOME, fallback.homeDir);
		assert.equal(fallback.env.NPM_TOKEN, undefined);
		assert.equal(fallback.env.XDG_CONFIG_HOME, path.join(fallback.homeDir, ".config"));
		assert.equal(fallback.env.GNUPGHOME, path.join(fallback.homeDir, ".gnupg"));
		assert.ok(fallback.env.NPM_CONFIG_CACHE?.includes(path.join(tmpDir, "cache")));
		assert.match(fallback.warning ?? "", /isolated HOME/);

		const sandboxed = planAgentShell({
			command: marker,
			cwd: tmpDir,
			mode: "strict",
			sourceEnv: { PATH: "/usr/bin:/bin", HOME: "/home/me", GH_TOKEN: "ghp_secret" },
			decision: bwrapDecision(),
			homesRoot: path.join(tmpDir, "homes"),
			cacheRoot: path.join(tmpDir, "cache"),
			identity: { name: "Sandbox Agent", email: "sandbox@example.com" },
			realHome: "/home/me",
			fsProbe: fakeProbe({
				"/usr": "dir",
				"/bin": "dir",
				"/etc": "dir",
				[tmpDir]: "dir",
			}),
		});
		assert.equal(sandboxed.sandboxed, true);
		assert.equal(sandboxed.refusal, undefined);
		assert.equal(sandboxed.command.includes(marker), false);
		assert.equal(sandboxed.command.includes("UNIQUE_MARKER"), false);
		assert.match(sandboxed.command, /bwrap/);
		assert.ok(sandboxed.scriptPath);
		assert.equal(await fs.readFile(sandboxed.scriptPath, "utf8"), `${marker}\n`);
		const gitconfig = await fs.readFile(path.join(sandboxed.homeDir ?? "", ".gitconfig"), "utf8");
		assert.match(gitconfig, /name = "Sandbox Agent"/);
		assert.match(gitconfig, /email = sandbox@example.com/);
		assert.match(gitconfig, /helper =/);
		assert.doesNotMatch(gitconfig, /helper = store/);
		assert.match(gitconfig, /directory = \*/);
		assert.equal(sandboxed.env.GIT_CONFIG_GLOBAL, path.join(sandboxed.homeDir ?? "", ".gitconfig"));
		assert.equal(sandboxed.env.GH_TOKEN, undefined);

		const quoted = shellQuote("it's");
		assert.equal(quoted, `'it'\\''s'`);
	} finally {
		resetSandboxStateForTests();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("isolated agent env does not change runCmd credentials", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-sandbox-runcmd-"));
	try {
		const home = ensureAgentHome(tmpDir, {
			homesRoot: path.join(tmpDir, "homes"),
			cacheRoot: path.join(tmpDir, "cache"),
			identity: { name: "Sandbox Agent", email: "sandbox@example.com" },
		});
		const isolated = buildAgentBashEnv(
			{ ...process.env, GH_TOKEN: "ghp_agent_should_not_see", HOME: os.homedir() },
			{
				homeDir: home.homeDir,
				cacheDir: home.cacheDir,
				ghConfigDir: home.ghConfigDir,
				gitconfigPath: home.gitconfigPath,
				tmpDir: home.tmpDir,
				userNpmrc: home.userNpmrc,
				globalNpmrc: home.globalNpmrc,
			},
		);
		assert.notEqual(isolated.HOME, os.homedir());
		assert.equal(isolated.GH_TOKEN, undefined);
		const viaRunCmd = await runCmd(process.execPath, ["-e", "process.stdout.write(process.env.HOME ?? '')"], tmpDir);
		assert.equal(viaRunCmd.stdout, os.homedir());
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("file tools stay inside the worktree and cannot read the real home", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-sandbox-path-"));
	const realHome = path.join(tmpDir, "home");
	const worktree = path.join(tmpDir, "wt");
	try {
		await fs.mkdir(path.join(realHome, ".ssh"), { recursive: true });
		await fs.mkdir(worktree, { recursive: true });
		await fs.writeFile(path.join(worktree, "ok.txt"), "hi");
		await fs.writeFile(path.join(realHome, ".ssh", "id_rsa"), "secret");
		await fs.symlink(path.join(realHome, ".ssh", "id_rsa"), path.join(worktree, "leak"));
		const opts = { base: worktree, worktree, realHome };
		assert.equal(blockedAgentFilePath({ ...opts, requested: "ok.txt" }), undefined);
		assert.equal(blockedAgentFilePath({ ...opts, requested: "new/file.txt" }), undefined);
		assert.match(blockedAgentFilePath({ ...opts, requested: "leak" }) ?? "", /outside the review worktree/);
		assert.match(
			blockedAgentFilePath({ ...opts, requested: "../home/.ssh/id_rsa" }) ?? "",
			/outside the review worktree/,
		);
		assert.match(
			blockedAgentFilePath({ ...opts, requested: path.join(realHome, ".ssh", "id_rsa") }) ?? "",
			/outside the review worktree/,
		);
		assert.match(blockedAgentFilePath({ ...opts, requested: "~/.ssh/id_rsa" }) ?? "", /outside the review worktree/);

		assert.match(
			blockedAgentFilePath({ requested: path.join(realHome, ".ssh", "id_rsa"), base: tmpDir, realHome }) ?? "",
			/real home/,
		);
		assert.equal(
			blockedAgentFilePath({ requested: path.join(tmpDir, "elsewhere"), base: tmpDir, realHome }),
			undefined,
		);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

function bwrapSkipReason(): string | false {
	if (process.platform !== "linux") return "bubblewrap integration runs on Linux";
	const backend = detectSandboxBackend();
	if (backend.name !== "bwrap") return "bubblewrap is not installed";
	const probe = probeSandboxBackend(backend);
	if (!probe.ok) return probe.detail;
	return false;
}

test("bubblewrap hides the real home while a worktree build still runs", { skip: bwrapSkipReason() }, async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-bwrap-"));
	const secretPath = path.join(os.homedir(), `.pr-shepherd-sandbox-secret-${process.pid}`);
	const hostsDir = path.join(os.homedir(), ".config", "gh");
	const hostsPath = path.join(hostsDir, "hosts.yml");
	let hostsBackup: string | undefined;
	let hostsExisted = false;
	try {
		const main = path.join(tmpDir, "main");
		const worktree = path.join(tmpDir, "wt");
		await fs.mkdir(main);
		await execFileAsync("git", ["init", "-b", "main"], { cwd: main });
		await fs.writeFile(path.join(main, "README.md"), "hi\n");
		await execFileAsync("git", ["add", "README.md"], { cwd: main });
		await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init"], {
			cwd: main,
		});
		await execFileAsync("git", ["worktree", "add", "--detach", worktree, "HEAD"], { cwd: main });
		await fs.writeFile(
			path.join(worktree, "package.json"),
			`${JSON.stringify({ name: "demo", scripts: { build: "node -e \"require('fs').writeFileSync('built.txt','ok')\"" } })}\n`,
		);

		await fs.mkdir(hostsDir, { recursive: true });
		hostsExisted = await fs
			.access(hostsPath)
			.then(() => true)
			.catch(() => false);
		if (hostsExisted) hostsBackup = await fs.readFile(hostsPath, "utf8");
		await fs.writeFile(hostsPath, "oauth_token: LEAKED_GH_HOSTS\n");
		await fs.writeFile(secretPath, "SECRET_VALUE\n");

		const plan = planAgentShell({
			command: [
				"echo TILDE_START",
				"cat ~/.config/gh/hosts.yml",
				"echo TILDE_CODE:$?",
				"echo ABS_START",
				`cat ${shellQuote(secretPath)}`,
				"echo ABS_CODE:$?",
				"npm run build",
				"echo NPM_CODE:$?",
				"git commit --allow-empty -m agent-sandbox",
				"echo COMMIT_CODE:$?",
				"git log -1 --format=%an:%ae",
			].join("\n"),
			cwd: worktree,
			mode: "strict",
			homesRoot: path.join(tmpDir, "homes"),
			cacheRoot: path.join(tmpDir, "cache"),
			identity: { name: "Sandbox Agent", email: "sandbox@example.com" },
		});
		assert.equal(plan.sandboxed, true, plan.refusal ?? plan.warning ?? "expected an OS sandbox");
		assert.equal(plan.command.includes("LEAKED_GH_HOSTS"), false);
		assert.equal(plan.command.includes("SECRET_VALUE"), false);

		const result = await execFileAsync("/bin/bash", ["-c", plan.command], {
			cwd: plan.cwd,
			env: plan.env,
			timeout: 30_000,
			maxBuffer: 4 * 1024 * 1024,
		});
		const output = `${result.stdout}\n${result.stderr}`;
		assert.equal(output.includes("LEAKED_GH_HOSTS"), false, output);
		assert.equal(output.includes("SECRET_VALUE"), false, output);
		assert.match(output, /TILDE_CODE:[1-9]/, output);
		assert.match(output, /ABS_CODE:[1-9]/, output);
		assert.match(output, /NPM_CODE:0/, output);
		assert.match(output, /COMMIT_CODE:0/, output);
		assert.match(output, /Sandbox Agent:sandbox@example.com/, output);
		assert.equal(await fs.readFile(path.join(worktree, "built.txt"), "utf8"), "ok");
	} finally {
		if (hostsExisted && hostsBackup !== undefined) await fs.writeFile(hostsPath, hostsBackup);
		else await fs.rm(hostsPath, { force: true });
		await fs.rm(secretPath, { force: true });
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

function darwinSkipReason(): string | false {
	if (process.platform !== "darwin") return "sandbox-exec integration runs on macOS";
	return false;
}

test(
	"sandbox-exec hides the home and Keychain while npm and git commit still work",
	{ skip: darwinSkipReason() },
	async () => {
		const backend = detectSandboxBackend();
		assert.equal(backend.name, "sandbox-exec", "sandbox-exec should ship with macOS");
		const probe = probeSandboxBackend(backend);
		assert.equal(probe.ok, true, probe.detail);
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-seatbelt-"));
		const secretPath = path.join(os.homedir(), `.pr-shepherd-sandbox-secret-${process.pid}`);
		const keychainService = `pr-shepherd-sandbox-${process.pid}`;
		const keychainSecret = `LEAKED_KEYCHAIN_${process.pid}`;
		let keychainAdded = false;
		let outsideGhToken = "";
		try {
			try {
				const gh = await execFileAsync("gh", ["auth", "token"], { timeout: 15_000 });
				outsideGhToken = gh.stdout.trim();
			} catch {
				outsideGhToken = "";
			}
			try {
				await execFileAsync(
					"security",
					["add-generic-password", "-s", keychainService, "-a", "pr-shepherd", "-w", keychainSecret, "-U"],
					{ timeout: 15_000 },
				);
				keychainAdded = true;
			} catch {
				await execFileAsync("security", ["unlock-keychain", "-p", "", "login.keychain-db"], { timeout: 15_000 }).catch(
					() => undefined,
				);
				await execFileAsync(
					"security",
					["add-generic-password", "-s", keychainService, "-a", "pr-shepherd", "-w", keychainSecret, "-U"],
					{ timeout: 15_000 },
				);
				keychainAdded = true;
			}

			const main = path.join(tmpDir, "main");
			const worktree = path.join(tmpDir, "wt");
			await fs.mkdir(main);
			await execFileAsync("git", ["init", "-b", "main"], { cwd: main });
			await fs.writeFile(
				path.join(main, "package.json"),
				`${JSON.stringify({
					name: "demo",
					scripts: { test: "node -e \"require('fs').writeFileSync('built.txt','ok')\"" },
				})}\n`,
			);
			await execFileAsync("git", ["add", "package.json"], { cwd: main });
			await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init"], {
				cwd: main,
			});
			await execFileAsync("git", ["worktree", "add", "--detach", worktree, "HEAD"], { cwd: main });
			await fs.writeFile(secretPath, "SECRET_VALUE\n");

			const plan = planAgentShell({
				command: [
					"echo ABS_START",
					`cat ${shellQuote(secretPath)}`,
					"echo ABS_CODE:$?",
					`security find-generic-password -s ${shellQuote(keychainService)} -w`,
					"echo SEC_ITEM_CODE:$?",
					"security find-generic-password -s gh:github.com -w",
					"echo SEC_GH_CODE:$?",
					"gh auth token",
					"echo GH_CODE:$?",
					"printf '%s\\n' protocol=https host=github.com '' | env -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 -u GIT_CONFIG_KEY_1 -u GIT_CONFIG_VALUE_1 git -c credential.helper=osxkeychain credential fill",
					"echo GIT_CRED_CODE:$?",
					"npm install semver@7.6.3 --no-audit --no-fund --ignore-scripts",
					"echo NPM_INSTALL:$?",
					"npm test",
					"echo NPM_TEST:$?",
					"node --input-type=module -e 'const r = await fetch(\"https://registry.npmjs.org/semver\"); if (!r.ok) process.exit(1); console.log(\"TLS:\" + r.status)'",
					"echo TLS_CODE:$?",
					"git add built.txt",
					"git commit -m sandbox-build",
					"echo COMMIT_CODE:$?",
					"git log -1 --format=%an:%ae",
					"true",
				].join("\n"),
				cwd: worktree,
				mode: "strict",
				homesRoot: path.join(tmpDir, "homes"),
				cacheRoot: path.join(tmpDir, "cache"),
				identity: { name: "Sandbox Agent", email: "sandbox@example.com" },
			});
			assert.equal(plan.sandboxed, true, plan.refusal ?? plan.warning ?? "expected sandbox-exec");
			assert.equal(keychainAdded, true, "could not store a Keychain item to prove the sandbox blocks it");
			const result = await execFileAsync("/bin/bash", ["-c", plan.command], {
				cwd: plan.cwd,
				env: plan.env,
				timeout: 120_000,
				maxBuffer: 8 * 1024 * 1024,
			});
			const output = `${result.stdout}\n${result.stderr}`;
			assert.equal(output.includes("SECRET_VALUE"), false, output);
			assert.equal(output.includes(keychainSecret), false, output);
			if (outsideGhToken) assert.equal(output.includes(outsideGhToken), false, "gh token leaked into sandbox output");
			assert.match(output, /ABS_CODE:[1-9]/, output);
			assert.match(output, /SEC_ITEM_CODE:[1-9]/, output);
			assert.match(output, /SEC_GH_CODE:[1-9]/, output);
			assert.match(output, /GH_CODE:[1-9]/, output);
			assert.match(output, /GIT_CRED_CODE:[1-9]/, output);
			assert.doesNotMatch(output, /^password=\S+/m);
			assert.match(output, /NPM_INSTALL:0/, output);
			assert.match(output, /NPM_TEST:0/, output);
			assert.match(output, /TLS_CODE:0/, output);
			assert.match(output, /TLS:200/, output);
			assert.match(output, /COMMIT_CODE:0/, output);
			assert.match(output, /Sandbox Agent:sandbox@example.com/, output);
			assert.equal(await fs.readFile(path.join(worktree, "built.txt"), "utf8"), "ok");
		} finally {
			if (keychainAdded) {
				await execFileAsync("security", ["delete-generic-password", "-s", keychainService], { timeout: 15_000 }).catch(
					() => undefined,
				);
			}
			await fs.rm(secretPath, { force: true });
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	},
);
