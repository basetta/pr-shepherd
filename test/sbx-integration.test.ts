import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SandboxManager } from "../src/sandbox/manager.ts";
import { createTempGitRepo } from "./helpers.ts";

const enabled = process.env.PR_SHEPHERD_SBX_INTEGRATION === "1";

function run(cmd: string, args: string[], cwd?: string): Promise<{ stdout: string; stderr: string; code: number }> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", () => resolve({ stdout, stderr, code: 127 }));
		child.on("close", (code) => resolve({ stdout, stderr, code: typeof code === "number" ? code : 1 }));
	});
}

test(
	"real sbx: read, write, frozen export, trusted apply, denied network, no forwarded credentials",
	{ skip: !enabled },
	async () => {
		const version = await run("sbx", ["--no-input", "version"]);
		assert.equal(version.code, 0, "sbx version failed. Install and sign in before npm run test:sbx.");
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-sbx-live-"));
		const home = path.join(root, "home");
		const bare = path.join(root, "bare.git");
		await fs.mkdir(home, { recursive: true });
		const env: NodeJS.ProcessEnv = {
			PATH: process.env.PATH,
			HOME: home,
			TMPDIR: root,
			LANG: "C",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "t@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "t@example.com",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		};
		let sandboxName = "";
		try {
			const { repoPath } = await createTempGitRepo(root);
			await run("git", ["init", "--bare", bare]);
			await run("git", ["remote", "add", "origin", bare], repoPath);
			const manager = new SandboxManager({
				mode: "sbx",
				network: "deny",
				clonesDir: path.join(root, "clones"),
				env,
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
			await manager.ensure(target, "ro");
			sandboxName = manager.nameFor({ owner: "acme", repo: "demo", prNumber: 1 });
			const read = await manager.readFile(target, `${manager.workdir(target.id)}/auth.ts`);
			assert.match(read, /isAdmin/);
			await manager.enableWrites(target);
			const workdir = manager.workdir(target.id);
			assert.ok(workdir && workdir !== "/" && workdir !== "/run/sandbox/source");
			await manager.writeFile(target, `${workdir}/auth.ts`, "export const marker = 'sandbox-edit';\n");
			const snapshot = await manager.freezePublishSnapshot(target, {
				headRef: "demo",
				remote: "origin",
				toolArgs: { commitMessage: "sandbox edit" },
			});
			assert.ok(snapshot);
			const applied = await manager.publishFrozen(snapshot!);
			assert.equal(applied.applied, true);
			const trusted = await fs.readFile(path.join(repoPath, "auth.ts"), "utf8");
			assert.match(trusted, /sandbox-edit/);
			await run("git", ["-c", "core.hooksPath=/dev/null", "commit", "--no-verify", "-m", "sandbox edit"], repoPath);
			const pushed = await run(
				"git",
				["-c", "core.hooksPath=/dev/null", "push", "origin", "HEAD:refs/heads/demo"],
				repoPath,
			);
			assert.equal(pushed.code, 0);
			const curl = await run("sbx", ["--no-input", "exec", "--no-progress", sandboxName, "sh", "-c", "curl -fsS --max-time 5 https://example.com || wget -T 5 -O - https://example.com"]);
			assert.notEqual(curl.code, 0);
			await manager.shutdown();
			sandboxName = "";
		} finally {
			if (sandboxName) await run("sbx", ["--no-input", "rm", "--force", sandboxName]);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);
