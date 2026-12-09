import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { parseCliConfig } from "../src/config.ts";
import { buildReviewRubric } from "../src/extension/prompts.ts";
import { buildRepoAgentRubric } from "../src/extension/repo-prompts.ts";
import type { GitHubAdapter } from "../src/git.ts";
import { createDisposableClone } from "../src/sandbox/clone.ts";
import { applyTrustedDiff, DiffRejectedError, runGit, validateAgentDiff } from "../src/sandbox/diff.ts";
import { trustedGitArgs } from "../src/sandbox/git-flags.ts";
import { SandboxManager, SandboxUnavailableError } from "../src/sandbox/manager.ts";
import { sandboxName } from "../src/sandbox/names.ts";
import { resolveSandboxPath } from "../src/sandbox/tools.ts";
import { PrShepherd } from "../src/shepherd.ts";
import { createTempGitRepo, execFileAsync, waitUntil } from "./helpers.ts";

const CREDENTIAL_MARKER = "synthetic-gh-token-not-real";
const fakeSbx = fileURLToPath(new URL("./fixtures/fake-sbx.mjs", import.meta.url));

function assertNoMarker(haystack: string, label: string): void {
	if (haystack.includes(CREDENTIAL_MARKER)) {
		throw new Error(`${label} contained a credential marker`);
	}
}

async function makeFakeSbx(root: string): Promise<{ binDir: string; logPath: string; stateDir: string }> {
	const binDir = path.join(root, "bin");
	const stateDir = path.join(root, "sbx-state");
	const logPath = path.join(root, "sbx-log.jsonl");
	await fs.mkdir(binDir, { recursive: true });
	await fs.mkdir(stateDir, { recursive: true });
	const wrapper = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeSbx)} "$@"\n`;
	await fs.writeFile(path.join(binDir, "sbx"), wrapper, { mode: 0o755 });
	return { binDir, logPath, stateDir };
}

function childEnv(root: string, binDir: string, logPath: string, stateDir: string): NodeJS.ProcessEnv {
	return {
		PATH: `${binDir}:/usr/bin:/bin`,
		HOME: path.join(root, "home"),
		TMPDIR: path.join(root, "tmp"),
		LANG: "C",
		GH_TOKEN: CREDENTIAL_MARKER,
		ANTHROPIC_API_KEY: "synthetic-anthropic-not-real",
		SBX_LOG: logPath,
		SBX_STATE: stateDir,
	};
}

async function readLog(logPath: string): Promise<{ argv: string[]; sawSecret: boolean }[]> {
	try {
		const text = await fs.readFile(logPath, "utf8");
		return text
			.split("\n")
			.filter((line) => line.trim().length > 0)
			.map((line) => JSON.parse(line) as { argv: string[]; sawSecret: boolean });
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return [];
		throw err;
	}
}

function assertLogClean(records: { argv: string[]; sawSecret: boolean }[]): void {
	if (records.some((record) => record.sawSecret)) {
		throw new Error("sbx process environment contained a credential variable");
	}
	for (const record of records) {
		const secretAt = record.argv.indexOf("secret");
		const secretSub = secretAt >= 0 ? record.argv[secretAt + 1] : undefined;
		if ((secretAt >= 0 && secretSub !== "ls") || record.argv.some((arg) => arg.includes(CREDENTIAL_MARKER))) {
			throw new Error("sbx argv contained a secret command or credential marker");
		}
	}
}

test("sandbox names stay within sbx limits", () => {
	assert.equal(sandboxName({ owner: "Acme", repo: "Demo", prNumber: 3 }), "pr-shepherd-acme-demo-3");
	const long = sandboxName({ owner: "a".repeat(40), repo: "b".repeat(40), prNumber: 99 });
	assert.ok(long.startsWith("pr-shepherd-"));
	assert.ok(long.length <= 63);
	assert.match(long, /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/);
});

test("agent diffs reject escapes, git metadata, symlinks, and gitlinks", () => {
	const ok = [
		"diff --git a/src/a.ts b/src/a.ts",
		"--- a/src/a.ts",
		"+++ b/src/a.ts",
		"@@ -1 +1 @@",
		"-a",
		"+b",
		"",
	].join("\n");
	assert.deepEqual(validateAgentDiff(ok), ["src/a.ts"]);

	// Deleting SQL/Markdown lines starting with `-- ` or adding `++ ` inside hunks must not be misparsed as headers.
	const hunkWithDashes = [
		"diff --git a/db/query.sql b/db/query.sql",
		"--- a/db/query.sql",
		"+++ b/db/query.sql",
		"@@ -1,3 +1,3 @@",
		"--- ../secret",
		"--- ",
		" SELECT 1;",
		"+++ /etc/passwd",
		"+++ a\\b",
		"\\ No newline at end of file",
		"",
	].join("\n");
	assert.deepEqual(validateAgentDiff(hunkWithDashes), ["db/query.sql"]);

	// Paths with spaces and git-quoted UTF-8 paths are accepted and decoded accurately.
	const spacesAndUtf8 = [
		"diff --git a/docs/my file.md b/docs/my file.md",
		"--- a/docs/my file.md\t",
		"+++ b/docs/my file.md\t",
		"@@ -1 +1 @@",
		"-old",
		"+new",
		'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
		'--- "a/src/caf\\303\\251.ts"',
		'+++ "b/src/caf\\303\\251.ts"',
		"@@ -1 +1 @@",
		"-1",
		"+2",
		"",
	].join("\n");
	assert.deepEqual(validateAgentDiff(spacesAndUtf8), ["docs/my file.md", "src/café.ts"]);

	assert.throws(() => validateAgentDiff("diff --git a/.git/config b/.git/config\n"), DiffRejectedError);
	assert.throws(() => validateAgentDiff("diff --git a/../etc/passwd b/../etc/passwd\n"), DiffRejectedError);
	assert.throws(
		() => validateAgentDiff("diff --git a/safe.txt b/safe.txt\ncopy from safe.txt\ncopy to .git/hooks/evil\n"),
		/git metadata/,
	);
	assert.throws(
		() => validateAgentDiff("diff --git a/safe.txt b/safe.txt\ncopy from safe.txt\ncopy to ../escape.txt\n"),
		/escapes/,
	);
	assert.throws(() => validateAgentDiff("diff --git a/link b/link\nnew file mode 120000\n"), /symlink or submodule/);
	assert.throws(() => validateAgentDiff("diff --git a/sub b/sub\nnew file mode 160000\n"), /symlink or submodule/);
	assert.throws(() => validateAgentDiff("not a diff"), /not a git diff/);
	assert.throws(() => validateAgentDiff(`diff --git a/a b/a\n${"x".repeat(9 * 1024 * 1024)}`), /size limit/);
});

test("sandbox paths stay inside the workspace", () => {
	const trusted = "/trusted/repo";
	const workdir = "/workspace/repo";
	assert.equal(resolveSandboxPath(trusted, workdir, "src/a.ts"), "/workspace/repo/src/a.ts");
	assert.equal(resolveSandboxPath(trusted, workdir, "./src//./a.ts"), "/workspace/repo/src/a.ts");
	assert.equal(resolveSandboxPath(trusted, workdir, "/trusted/repo/src/a.ts"), "/workspace/repo/src/a.ts");
	assert.equal(resolveSandboxPath(trusted, workdir, "/trusted/repo/./src//a.ts"), "/workspace/repo/src/a.ts");
	assert.throws(() => resolveSandboxPath(trusted, workdir, "/etc/passwd"), /outside/);
	assert.throws(() => resolveSandboxPath(trusted, workdir, "../secret"), DiffRejectedError);
	assert.throws(() => resolveSandboxPath(trusted, workdir, ".git/config"), DiffRejectedError);
});

test("trusted git flags disable hooks and commit aliases", () => {
	const args = trustedGitArgs(["commit", "--no-verify", "-m", "x"]);
	assert.ok(args.includes("core.hooksPath=/dev/null"));
	assert.ok(args.includes("core.fsmonitor=false"));
	assert.ok(args.includes("alias.commit="));
});

test("disposable clone does not share objects or keep credential URLs", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-clone-"));
	try {
		const home = path.join(root, "home");
		await fs.mkdir(path.join(home, ".config", "gh"), { recursive: true });
		await fs.writeFile(path.join(home, ".config", "gh", "hosts.yml"), `oauth_token: ${CREDENTIAL_MARKER}\n`);
		const { repoPath, prSha } = await createTempGitRepo(root);
		await fs.mkdir(path.join(repoPath, ".git", "hooks"), { recursive: true });
		await fs.writeFile(path.join(repoPath, ".git", "hooks", "post-checkout"), "#!/bin/sh\necho hooked\n", {
			mode: 0o755,
		});
		spawnSync(
			"git",
			["remote", "add", "origin", `https://x-access-token:${CREDENTIAL_MARKER}@github.com/acme/demo.git`],
			{
				cwd: repoPath,
			},
		);
		const worktree = path.join(root, "wt");
		spawnSync("git", ["worktree", "add", "--detach", worktree, prSha], { cwd: repoPath });
		const dest = path.join(root, "clone");
		const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: root, LANG: "C" };
		await createDisposableClone({ sourcePath: worktree, commitSha: prSha, destPath: dest, env });
		const gitPath = path.join(dest, ".git");
		const gitStat = await fs.lstat(gitPath);
		assert.equal(gitStat.isDirectory(), true);
		await assert.rejects(fs.access(path.join(gitPath, "objects", "info", "alternates")));
		const config = await fs.readFile(path.join(gitPath, "config"), "utf8");
		assertNoMarker(config, "disposable clone config");
		const head = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "rev-parse", "HEAD"], {
			cwd: dest,
			env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
			encoding: "utf8",
		});
		assert.equal(head.stdout.trim(), prSha);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("fake sbx routes lifecycle, exec, network opt-in, and refuses a leaked env", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-sbx-"));
	try {
		const { repoPath } = await createTempGitRepo(root);
		const { binDir, logPath, stateDir } = await makeFakeSbx(root);
		const home = path.join(root, "home");
		const tmp = path.join(root, "tmp");
		await fs.mkdir(path.join(home, ".config", "gh"), { recursive: true });
		await fs.mkdir(tmp, { recursive: true });
		await fs.writeFile(path.join(home, ".config", "gh", "hosts.yml"), `oauth_token: ${CREDENTIAL_MARKER}\n`);
		await fs.mkdir(path.join(stateDir, "pr-shepherd-stale"), { recursive: true });
		await fs.mkdir(path.join(stateDir, "user-sandbox"), { recursive: true });
		const notices: string[] = [];
		const env = childEnv(root, binDir, logPath, stateDir);
		const manager = new SandboxManager({
			mode: "sbx",
			network: "deny",
			clonesDir: path.join(root, "clones"),
			env,
			onEvent: (message) => notices.push(message),
		});
		const target = {
			id: "pr:acme/demo#3",
			owner: "acme",
			repo: "demo",
			prNumber: 3,
			trustedWorktree: repoPath,
			network: "deny" as const,
			extraAllow: [],
		};
		await manager.ensure(target, "ro");
		const bash = await manager.runBash(target, "echo hi");
		assert.equal(bash.exitCode, 0);
		await manager.enableWrites(target);
		await manager.writeFile(target, "/home/agent/workspace/note.txt", "hello-from-sandbox\n");
		const read = await manager.readFile(target, "/home/agent/workspace/note.txt");
		assert.equal(read, "hello-from-sandbox\n");
		const records = await readLog(logPath);
		assertLogClean(records);
		const flat = records.map((record) => record.argv.join(" ")).join("\n");
		assert.match(flat, /create/);
		assert.match(flat, /--deny-network \*\*/);
		assert.match(flat, /:\/workspace\/repo:ro/);
		assert.match(flat, /--skills off/);
		assert.match(flat, /--static-mcp none/);
		assert.match(flat, /exec .* bash -lc echo hi/);
		assert.match(flat, /--clone/);
		assert.match(flat, /cat > "\$1"/);
		assert.match(flat, /secret ls --global --json/);
		assert.equal(manager.workdir(target.id), "/home/agent/workspace");
		const pwdArgv = records.filter((record) => record.argv.includes("pwd"));
		assert.ok(pwdArgv.length > 0);
		for (const record of pwdArgv) {
			const workdirFlag = record.argv.indexOf("-w");
			assert.equal(workdirFlag, -1, "pwd must use sbx's default workspace, not --workdir /");
		}
		assert.ok(
			records.some(
				(record) =>
					record.argv.includes("--show-toplevel") &&
					record.argv[record.argv.indexOf("-w") + 1] === "/home/agent/workspace",
			),
		);
		assert.equal(notices.length, 0);
		assert.equal(
			await fs.access(path.join(stateDir, "pr-shepherd-stale")).then(
				() => true,
				() => false,
			),
			false,
		);
		assert.equal(
			await fs.access(path.join(stateDir, "user-sandbox")).then(
				() => true,
				() => false,
			),
			true,
		);

		const registriesRoot = path.join(root, "registries");
		await fs.mkdir(registriesRoot, { recursive: true });
		const regFake = await makeFakeSbx(registriesRoot);
		const regNotices: string[] = [];
		const reg = new SandboxManager({
			mode: "sbx",
			network: "registries",
			clonesDir: path.join(registriesRoot, "clones"),
			env: childEnv(registriesRoot, regFake.binDir, regFake.logPath, regFake.stateDir),
			onEvent: (message) => regNotices.push(message),
		});
		await reg.ensure(
			{ ...target, id: "pr:acme/demo#9", prNumber: 9, network: "registries", trustedWorktree: repoPath },
			"ro",
		);
		const regLog = await readLog(regFake.logPath);
		assertLogClean(regLog);
		const regFlat = regLog.map((record) => record.argv.join(" ")).join("\n");
		assert.doesNotMatch(regFlat, /--deny-network/);
		assert.match(regFlat, /policy allow network/);
		assert.match(regFlat, /--protocol tcp /);
		assert.match(regFlat, /registry\.npmjs\.org/);
		assert.ok(regNotices.some((notice) => notice.includes("WARNING") && notice.includes("global")));
		await reg.shutdown();

		const leakFile = path.join(root, "printenv.txt");
		await fs.writeFile(leakFile, `GH_TOKEN=${CREDENTIAL_MARKER}\n`);
		const leakFake = await makeFakeSbx(path.join(root, "leak"));
		const leak = new SandboxManager({
			mode: "sbx",
			network: "deny",
			clonesDir: path.join(root, "leak-clones"),
			env: { ...childEnv(root, leakFake.binDir, leakFake.logPath, leakFake.stateDir), SBX_PRINTENV_FILE: leakFile },
		});
		await assert.rejects(
			() => leak.ensure({ ...target, id: "pr:acme/demo#4", prNumber: 4 }, "ro"),
			(err: unknown) => {
				const message = err instanceof Error ? err.message : String(err);
				assertNoMarker(message, "sandbox error");
				assert.match(message, /GH_TOKEN/);
				assert.equal(err instanceof SandboxUnavailableError, true);
				return true;
			},
		);
		await manager.shutdown();
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("guest HEAD mismatch and credential checks fail closed", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-failclosed-"));
	try {
		const { repoPath } = await createTempGitRepo(root);
		const cases: { env: Record<string, string>; pattern: RegExp }[] = [
			{ env: { SBX_HEAD_MISMATCH: "1" }, pattern: /HEAD does not match/ },
			{ env: { SBX_SSH_FORWARDING: "true" }, pattern: /ssh.agentForwardingEnabled is not false/ },
			{ env: { SBX_SETTINGS_FAIL: "1" }, pattern: /Cannot read sbx setting/ },
			{ env: { SBX_SSH_SOCKET: "/tmp/ssh-agent.sock" }, pattern: /ssh.agentSocketPath is set/ },
			{ env: { SBX_LIST_NONEMPTY: "1" }, pattern: /stored global secrets/ },
			{ env: { SBX_LIST_INVALID_JSON: "1" }, pattern: /stored global secrets/ },
			{ env: { SBX_LIST_FAIL: "1" }, pattern: /Cannot list sbx secrets/ },
			{ env: { SBX_PRINTENV_EXIT: "1" }, pattern: /printenv inside the sandbox failed/ },
			{ env: { SBX_PRINTENV_RAW: "this is not an env\n" }, pattern: /not parseable/ },
			{ env: { SBX_VM_SSH_SOCK: "1" }, pattern: /SSH_AUTH_SOCK is set/ },
			{ env: { SBX_SSH_ADD_OK: "1" }, pattern: /ssh-add listed keys/ },
			{ env: { SBX_AGENT_SOCKET: "1" }, pattern: /SSH agent socket/ },
			{ env: { SBX_GIT_HELPER: "1" }, pattern: /Git credential configuration/ },
			{ env: { SBX_DOCKER_CREDS: "1" }, pattern: /Docker credential helper/ },
		];
		for (const [index, item] of cases.entries()) {
			const dir = path.join(root, `case-${index}`);
			await fs.mkdir(dir, { recursive: true });
			const fake = await makeFakeSbx(dir);
			const manager = new SandboxManager({
				mode: "sbx",
				network: "deny",
				clonesDir: path.join(dir, "clones"),
				env: { ...childEnv(dir, fake.binDir, fake.logPath, fake.stateDir), ...item.env },
			});
			let rejected = false;
			try {
				await manager.ensure(
					{
						id: `pr:acme/demo#${index}`,
						owner: "acme",
						repo: "demo",
						prNumber: index + 20,
						trustedWorktree: repoPath,
						network: "deny",
						extraAllow: [],
					},
					"rw",
				);
			} catch (err) {
				rejected = true;
				const message = err instanceof Error ? err.message : String(err);
				assertNoMarker(message, "fail-closed error");
				if (!item.pattern.test(message)) {
					throw new Error(`case ${index} (${item.pattern}) rejected with an unexpected message`);
				}
			}
			if (!rejected) throw new Error(`case ${index} (${item.pattern}) did not fail closed`);
		}
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("approved patch bytes stay frozen when the sandbox diff changes or the base moves", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-freeze-"));
	try {
		const { repoPath } = await createTempGitRepo(root);
		const { binDir, logPath, stateDir } = await makeFakeSbx(root);
		const home = path.join(root, "home");
		await fs.mkdir(home, { recursive: true });
		const authPath = path.join(repoPath, "auth.ts");
		const original = await fs.readFile(authPath, "utf8");
		await fs.writeFile(authPath, original.replace(" || role === 'debug'", ""));
		const diffA = spawnSync("git", ["diff", "--binary"], { cwd: repoPath, encoding: "utf8" }).stdout;
		spawnSync("git", ["checkout", "--", "auth.ts"], { cwd: repoPath });
		const diffFile = path.join(root, "canned.diff");
		await fs.writeFile(diffFile, diffA);
		const env = {
			...childEnv(root, binDir, logPath, stateDir),
			SBX_CANNED_DIFF: diffFile,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "t@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "t@example.com",
		};
		const manager = new SandboxManager({
			mode: "sbx",
			network: "deny",
			clonesDir: path.join(root, "clones"),
			env,
		});
		const target = {
			id: "pr:acme/demo#11",
			owner: "acme",
			repo: "demo",
			prNumber: 11,
			trustedWorktree: repoPath,
			network: "deny" as const,
			extraAllow: [],
		};
		await manager.enableWrites(target);
		const snapshot = await manager.freezePublishSnapshot(target, {
			headRef: "feat/fix-auth",
			remote: "origin",
			toolArgs: { commitMessage: "drop debug" },
		});
		assert.ok(snapshot);
		await fs.writeFile(diffFile, "diff --git a/other b/other\n--- a/other\n+++ b/other\n@@ -1 +1 @@\n-a\n+b\n");
		const published = await manager.publishFrozen(snapshot!);
		assert.equal(published.applied, true);
		const body = await fs.readFile(authPath, "utf8");
		assert.equal(body.includes("debug"), false);
		assert.equal(body.includes("other"), false);
		const description = manager.snapshotDescription(snapshot!.approvalKey) ?? "";
		assert.match(description, new RegExp(snapshot!.digest));
		assert.match(description, /feat\/fix-auth/);
		await fs.writeFile(snapshot!.patchPath, `${diffA}\n# tampered\n`);
		await assert.rejects(() => manager.publishFrozen(snapshot!), /digest mismatch/);
		await fs.writeFile(snapshot!.patchPath, diffA);
		await fs.writeFile(path.join(repoPath, "note.txt"), "later\n");
		spawnSync("git", ["add", "note.txt"], { cwd: repoPath });
		spawnSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "--no-verify", "-m", "move base"], {
			cwd: repoPath,
			env,
		});
		await assert.rejects(() => manager.publishFrozen(snapshot!), /HEAD .* moved/);
		await manager.shutdown();
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("missing sbx refuses code execution once, and sandbox off does not spawn sbx", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-nosbx-"));
	try {
		const { repoPath } = await createTempGitRepo(root);
		const notices: string[] = [];
		const env: NodeJS.ProcessEnv = {
			PATH: "/usr/bin:/bin",
			HOME: path.join(root, "home"),
			TMPDIR: root,
			GH_TOKEN: CREDENTIAL_MARKER,
		};
		await fs.mkdir(env.HOME!, { recursive: true });
		const missing = new SandboxManager({
			mode: "sbx",
			network: "deny",
			clonesDir: path.join(root, "clones"),
			env,
			onEvent: (message) => notices.push(message),
		});
		const target = {
			id: "pr:acme/demo#1",
			owner: "acme",
			repo: "demo",
			prNumber: 1,
			trustedWorktree: repoPath,
			network: "deny" as const,
			extraAllow: [],
		};
		await assert.rejects(missing.runBash(target, "ls"), (err: unknown) => {
			const message = err instanceof Error ? err.message : String(err);
			assertNoMarker(message, "unavailable error");
			assert.match(message, /docs\.docker\.com\/ai\/sandboxes\/get-started/);
			assert.match(message, /sandbox = "off"/);
			return true;
		});
		await missing.prepare();
		assert.equal(notices.length, 1);
		assert.equal(missing.executionKind(), "unavailable");

		const offNotices: string[] = [];
		const off = new SandboxManager({
			mode: "off",
			network: "deny",
			clonesDir: path.join(root, "off-clones"),
			env: { ...env, SBX_LOG: path.join(root, "should-not-exist.log"), SBX_STATE: path.join(root, "no-state") },
			onEvent: (message) => offNotices.push(message),
		});
		await off.prepare();
		await off.prepare();
		assert.equal(off.executionKind(), "off");
		assert.equal(offNotices.length, 1);
		assert.match(offNotices[0]!, /WARNING/);
		await assert.rejects(fs.access(path.join(root, "should-not-exist.log")));
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("planted hooks and aliases are not executed when the trusted checkout applies and pushes", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-hooks-"));
	try {
		const home = path.join(root, "home");
		await fs.mkdir(home, { recursive: true });
		const { repoPath } = await createTempGitRepo(root);
		const sentinel = path.join(root, "sentinel");
		const hook = `#!/bin/sh\necho planted > ${JSON.stringify(sentinel)}\n`;
		await fs.writeFile(path.join(repoPath, ".git", "hooks", "pre-commit"), hook, { mode: 0o755 });
		await fs.writeFile(path.join(repoPath, ".git", "hooks", "pre-push"), hook, { mode: 0o755 });
		spawnSync("git", ["config", "alias.commit", `!echo planted > ${JSON.stringify(sentinel)}`], { cwd: repoPath });
		const agentClone = path.join(root, "agent-clone");
		spawnSync("git", ["clone", "--no-local", "--no-hardlinks", repoPath, agentClone], {
			env: { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
		});
		await fs.writeFile(path.join(agentClone, ".git", "hooks", "pre-commit"), hook, { mode: 0o755 });
		spawnSync("git", ["config", "core.sshCommand", `touch ${JSON.stringify(path.join(root, "ssh-sentinel"))}`], {
			cwd: agentClone,
			env: { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null" },
		});
		const authPath = path.join(repoPath, "auth.ts");
		const original = await fs.readFile(authPath, "utf8");
		await fs.writeFile(authPath, original.replace(" || role === 'debug'", ""));
		const diff = spawnSync("git", ["diff", "--binary"], { cwd: repoPath, encoding: "utf8" }).stdout;
		spawnSync("git", ["checkout", "--", "auth.ts"], { cwd: repoPath });
		const env: NodeJS.ProcessEnv = {
			PATH: "/usr/bin:/bin",
			HOME: home,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "t@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "t@example.com",
		};
		const applied = await applyTrustedDiff({ worktreePath: repoPath, diff, commitMessage: "drop debug role", env });
		assert.equal(applied.committed, true);
		const bare = path.join(root, "bare.git");
		spawnSync("git", ["init", "--bare", bare]);
		spawnSync("git", ["remote", "add", "origin", bare], { cwd: repoPath });
		const pushed = await runGit(["push", "origin", "HEAD:refs/heads/demo"], repoPath, env);
		assert.equal(pushed.exitCode, 0);
		await assert.rejects(fs.access(sentinel));
		await assert.rejects(fs.access(path.join(root, "ssh-sentinel")));
		const updated = await fs.readFile(authPath, "utf8");
		assert.equal(updated.includes("debug"), false);
		const trustedConfig = await fs.readFile(path.join(repoPath, ".git", "config"), "utf8");
		assert.equal(trustedConfig.includes("sshCommand"), false);
		const agentConfig = await fs.readFile(path.join(agentClone, ".git", "config"), "utf8");
		assert.equal(agentConfig.includes("sshCommand"), true);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("sandbox export applies inside the trusted checkout and does not run the clone hook", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-export-"));
	try {
		const { repoPath } = await createTempGitRepo(root);
		const { binDir, logPath, stateDir } = await makeFakeSbx(root);
		const home = path.join(root, "home");
		await fs.mkdir(home, { recursive: true });
		const authPath = path.join(repoPath, "auth.ts");
		const original = await fs.readFile(authPath, "utf8");
		await fs.writeFile(authPath, original.replace(" || role === 'debug'", ""));
		const diff = spawnSync("git", ["diff", "--binary"], { cwd: repoPath, encoding: "utf8" }).stdout;
		spawnSync("git", ["checkout", "--", "auth.ts"], { cwd: repoPath });
		const diffFile = path.join(root, "canned.diff");
		await fs.writeFile(diffFile, diff);
		const sentinel = path.join(root, "clone-hook");
		const env = {
			...childEnv(root, binDir, logPath, stateDir),
			SBX_CANNED_DIFF: diffFile,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "t@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "t@example.com",
		};
		const manager = new SandboxManager({
			mode: "sbx",
			network: "deny",
			clonesDir: path.join(root, "clones"),
			env,
		});
		const target = {
			id: "pr:acme/demo#8",
			owner: "acme",
			repo: "demo",
			prNumber: 8,
			trustedWorktree: repoPath,
			network: "deny" as const,
			extraAllow: [],
		};
		await manager.enableWrites(target);
		const cloneDir = path.join(root, "clones", sandboxName({ owner: "acme", repo: "demo", prNumber: 8 }));
		await fs.mkdir(path.join(cloneDir, ".git", "hooks"), { recursive: true });
		await fs.writeFile(
			path.join(cloneDir, ".git", "hooks", "pre-commit"),
			`#!/bin/sh\necho planted > ${JSON.stringify(sentinel)}\n`,
			{ mode: 0o755 },
		);
		await fs.writeFile(
			path.join(repoPath, ".git", "hooks", "pre-commit"),
			`#!/bin/sh\necho planted > ${JSON.stringify(sentinel)}\n`,
			{
				mode: 0o755,
			},
		);
		const result = await applyTrustedDiff({
			worktreePath: repoPath,
			diff: await manager.exportDiff(target),
			commitMessage: "from sandbox",
			env,
		});
		assert.equal(result.committed, true);
		await assert.rejects(fs.access(sentinel));
		const records = await readLog(logPath);
		assertLogClean(records);
		assert.ok(records.some((record) => record.argv.includes("diff") && record.argv.includes("--binary")));
		const body = await fs.readFile(authPath, "utf8");
		assert.equal(body.includes("debug"), false);
		await manager.shutdown();
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("SandboxManager serializes parallel ensure, cleans up on workdir failure, handles large writes/stderr, multiline env, empty git helper, and host-only registry secrets", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-sbx-hardening-"));
	try {
		const { repoPath } = await createTempGitRepo(root);
		const { binDir, logPath, stateDir } = await makeFakeSbx(root);
		const home = path.join(root, "home");
		await fs.mkdir(home, { recursive: true });
		const env = {
			...childEnv(root, binDir, logPath, stateDir),
			SBX_ENV_MULTILINE: "1",
			SBX_GIT_HELPER: "empty",
			SBX_LIST_REGISTRY_HOST_ONLY: "1",
			SBX_BIG_STDERR: "1",
		};
		const manager = new SandboxManager({
			mode: "sbx",
			network: "deny",
			clonesDir: path.join(root, "clones"),
			env,
		});
		const target = {
			id: "pr:acme/demo#42",
			owner: "acme",
			repo: "demo",
			prNumber: 42,
			trustedWorktree: repoPath,
			network: "deny" as const,
			extraAllow: [],
		};

		// Parallel ensure() calls must serialize so sbx create is called exactly once.
		await Promise.all([manager.ensure(target, "ro"), manager.ensure(target, "ro"), manager.ensure(target, "ro")]);
		const records = await readLog(logPath);
		const creates = records.filter((r) => r.argv.includes("create"));
		assert.equal(creates.length, 1);

		// Writing > 1MB must not fail on stdout echo limit.
		await manager.enableWrites(target);
		const bigPayload = "a".repeat(1200 * 1024);
		await manager.writeFile(target, "/home/agent/workspace/big.txt", bigPayload);
		const readBack = await manager.readFile(target, "/home/agent/workspace/big.txt");
		assert.equal(readBack.length, bigPayload.length);

		// Large stderr is capped rather than unbounded.
		const noisy = await manager.runBash(target, "noisy");
		assert.equal(noisy.exitCode, 0);
		assert.ok(noisy.stderr.includes("stderr truncated"));
		assert.ok(noisy.stderr.length < 600 * 1024);
		await manager.shutdown();

		// Workdir verification failure must clean up the sandbox, clone, and scratch dirs.
		const failDir = path.join(root, "fail-workdir");
		await fs.mkdir(failDir, { recursive: true });
		const failFake = await makeFakeSbx(failDir);
		const failClones = path.join(failDir, "clones");
		const failManager = new SandboxManager({
			mode: "sbx",
			network: "deny",
			clonesDir: failClones,
			env: { ...childEnv(failDir, failFake.binDir, failFake.logPath, failFake.stateDir), SBX_HEAD_MISMATCH: "1" },
		});
		const failTarget = { ...target, id: "pr:acme/demo#43", prNumber: 43 };
		await assert.rejects(() => failManager.ensure(failTarget, "rw"), /HEAD does not match/);
		const sbxName = sandboxName({ owner: "acme", repo: "demo", prNumber: 43 });
		await assert.rejects(fs.access(path.join(failFake.stateDir, sbxName)));
		await assert.rejects(fs.access(path.join(failClones, sbxName)));
		await assert.rejects(fs.access(path.join(failClones, `${sbxName}-scratch`)));
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("rubrics condition sandbox instructions on sandboxed mode and CLI config validates sandbox flags", () => {
	assert.doesNotMatch(buildReviewRubric(false), /enable_writes/);
	assert.doesNotMatch(buildReviewRubric(false), /## Sandbox/);
	assert.match(buildReviewRubric(false, { sandboxed: true }), /## Sandbox/);
	assert.match(buildReviewRubric(false, { sandboxed: true }), /enable_writes/);

	assert.doesNotMatch(buildRepoAgentRubric(), /enable_writes/);
	assert.doesNotMatch(buildRepoAgentRubric(), /## Sandbox/);
	assert.match(buildRepoAgentRubric({ sandboxed: true }), /## Sandbox/);
	assert.match(buildRepoAgentRubric({ sandboxed: true }), /enable_writes/);

	const parsed = parseCliConfig(
		["--sandbox", "off", "--sandbox-network", "registries", "--sandbox-agent", "codex", "--sandbox-template", "img:1"],
		{},
		undefined,
		undefined,
		{ cwd: process.cwd(), preloadedFile: { data: {} } },
	);
	assert.equal(parsed.config.sandbox, "off");
	assert.equal(parsed.config.sandboxNetwork, "registries");
	assert.equal(parsed.config.sandboxAgent, "codex");
	assert.equal(parsed.config.sandboxTemplate, "img:1");

	assert.throws(
		() => parseCliConfig(["--sandbox"], {}, undefined, undefined, { cwd: process.cwd(), preloadedFile: { data: {} } }),
		/Missing value for --sandbox/,
	);
	assert.throws(
		() =>
			parseCliConfig(["--sandbox-network"], {}, undefined, undefined, {
				cwd: process.cwd(),
				preloadedFile: { data: {} },
			}),
		/Missing value for --sandbox-network/,
	);
});

test("sandboxed create_github_pr honors human overrideBranch and rolls back trusted worktree on publish failure", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-sbx-e2e-"));
	try {
		const { repoPath, prSha } = await createTempGitRepo(root);
		const { binDir, logPath, stateDir } = await makeFakeSbx(root);
		const home = path.join(root, "home");
		await fs.mkdir(home, { recursive: true });
		const authPath = path.join(repoPath, "auth.ts");
		const original = await fs.readFile(authPath, "utf8");
		await fs.writeFile(authPath, original.replace(" || role === 'debug'", ""));
		const diff = spawnSync("git", ["diff", "--binary"], { cwd: repoPath, encoding: "utf8" }).stdout;
		spawnSync("git", ["checkout", "--", "auth.ts"], { cwd: repoPath });
		const diffFile = path.join(root, "canned.diff");
		await fs.writeFile(diffFile, diff);

		const oldPath = process.env.PATH;
		const oldLog = process.env.SBX_LOG;
		const oldState = process.env.SBX_STATE;
		const oldCanned = process.env.SBX_CANNED_DIFF;
		process.env.PATH = `${binDir}:${oldPath ?? "/usr/bin:/bin"}`;
		process.env.SBX_LOG = logPath;
		process.env.SBX_STATE = stateDir;
		process.env.SBX_CANNED_DIFF = diffFile;

		try {
			const dbPath = path.join(root, "shepherd.sqlite");
			const worktreesDir = path.join(root, "worktrees");
			let createdBranch = "";
			let createAttempts = 0;
			let failNextCreate = true;
			let lastRunWorktree = "";

			const adapter: GitHubAdapter = {
				async resolveOwnerRepo() {
					return "acme/demo";
				},
				async listOpenPrs() {
					return [];
				},
				async ensureWorktree() {
					return repoPath;
				},
				async resolveDefaultBranch() {
					return "main";
				},
				async ensureRepoWorktree({ ownerRepo, runId, worktreesDir: wtDir }) {
					const wtPath = path.join(wtDir, `${ownerRepo.replace("/", "-")}-${runId}`);
					await fs.mkdir(wtDir, { recursive: true });
					await execFileAsync("git", ["worktree", "add", "--detach", wtPath, prSha], { cwd: repoPath });
					lastRunWorktree = wtPath;
					return { worktreePath: wtPath, baseSha: prSha };
				},
				async removeWorktree({ localRepoPath, worktreePath }) {
					await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], { cwd: localRepoPath }).catch(
						() => fs.rm(worktreePath, { recursive: true, force: true }),
					);
				},
				async getPrDiff() {
					return { mode: "full", range: "HEAD~1..HEAD", changedFiles: "auth.ts", diff, truncated: false };
				},
				async getPrChecksAndComments() {
					return "";
				},
				async postReview() {
					return "posted";
				},
				async pushPrChanges({ baseHeadSha }) {
					return { pushedSha: baseHeadSha, committed: false, output: "noop" };
				},
				async createPrFromWorktree({ branchName, worktreePath, baseSha }) {
					createAttempts++;
					const content = await fs.readFile(path.join(worktreePath, "auth.ts"), "utf8");
					assert.equal(content.includes("debug"), false);
					if (failNextCreate) {
						failNextCreate = false;
						throw new Error("remote rejected push");
					}
					createdBranch = branchName;
					return {
						branch: branchName,
						title: "Fix auth",
						url: "https://github.com/acme/demo/pull/99",
						pushedSha: baseSha,
						committed: true,
						draft: false,
						output: "ok",
					};
				},
			};

			const faux = fauxProvider({ provider: "faux", models: [{ id: "sbx-model" }] });
			const models = createModels();
			models.setProvider(faux.provider);

			const shepherd = await PrShepherd.open(
				{
					config: {
						dbPath,
						worktreesDir,
						pollIntervalMs: 60_000,
						approvalTtlMs: 60_000,
						includeDrafts: false,
						initialRepos: [],
						model: { provider: "faux", modelId: "sbx-model" },
						sandbox: "sbx",
						sandboxNetwork: "deny",
					},
					adapter,
					models,
				},
				BACKGROUND_CONTEXT,
			);

			try {
				await shepherd.addRepo(repoPath, BACKGROUND_CONTEXT);
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("enable_writes", {})], { stopReason: "toolUse" }),
					fauxAssistantMessage(
						[
							fauxToolCall("create_github_pr", {
								branchName: "agent/original-branch",
								commitMessage: "fix auth",
								title: "Fix auth",
								body: "Remove debug role",
							}),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage(
						[
							fauxToolCall("create_github_pr", {
								branchName: "agent/retry-branch",
								commitMessage: "fix auth",
								title: "Fix auth",
								body: "Remove debug role",
							}),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Created the PR.", { stopReason: "stop" }),
				]);

				const run = await shepherd.startRepoRun(
					"acme/demo",
					{ skills: [], prompt: "Fix auth and open PR" },
					BACKGROUND_CONTEXT,
				);
				await waitUntil(async () => {
					const approvals = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
					return approvals.some((a) => a.kind === "create_pr" && a.runId === run.ref.id);
				});

				// First attempt fails after publishFrozen applied the patch; worktree must roll back cleanly.
				await shepherd.decideApproval(run.ref.id, { allow: true }, BACKGROUND_CONTEXT);
				await waitUntil(async () => {
					const approvals = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
					return createAttempts === 1 && approvals.some((a) => a.kind === "create_pr" && a.runId === run.ref.id);
				});
				const afterRollback = await fs.readFile(path.join(lastRunWorktree, "auth.ts"), "utf8");
				assert.equal(afterRollback.includes("debug"), true, "failed publish must roll back applied diff");

				// Retry succeeds and honors human overrideBranchName.
				await shepherd.decideApproval(
					run.ref.id,
					{ allow: true, overrideBranchName: "human/renamed-branch" },
					BACKGROUND_CONTEXT,
				);
				await waitUntil(async () => createdBranch === "human/renamed-branch");
				assert.equal(createdBranch, "human/renamed-branch");
				assert.equal(createAttempts, 2);
			} finally {
				await shepherd.close(BACKGROUND_CONTEXT);
			}
		} finally {
			if (oldPath === undefined) delete process.env.PATH;
			else process.env.PATH = oldPath;
			if (oldLog === undefined) delete process.env.SBX_LOG;
			else process.env.SBX_LOG = oldLog;
			if (oldState === undefined) delete process.env.SBX_STATE;
			else process.env.SBX_STATE = oldState;
			if (oldCanned === undefined) delete process.env.SBX_CANNED_DIFF;
			else process.env.SBX_CANNED_DIFF = oldCanned;
		}
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
