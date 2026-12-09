import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { redactErrorText } from "./redact.ts";

export interface DisposableCloneInput {
	readonly sourcePath: string;
	readonly commitSha: string;
	readonly destPath: string;
	readonly env: NodeJS.ProcessEnv;
}

async function runCloneGit(
	args: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
	const childEnv: NodeJS.ProcessEnv = {
		PATH: env.PATH,
		HOME: env.HOME,
		TMPDIR: env.TMPDIR ?? env.TMP,
		LANG: env.LANG ?? "C",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_COUNT: "2",
		GIT_CONFIG_KEY_0: "credential.helper",
		GIT_CONFIG_VALUE_0: "",
		GIT_CONFIG_KEY_1: "core.hooksPath",
		GIT_CONFIG_VALUE_1: "/dev/null",
	};
	return await new Promise((resolve, reject) => {
		const child = spawn(
			"git",
			["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "credential.helper=", ...args],
			{
				cwd,
				env: childEnv,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (
			err?: Error,
			result?: { readonly stdout: string; readonly stderr: string; readonly exitCode: number },
		) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (err) reject(err);
			else resolve(result!);
		};
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			finish(new Error("git clone timed out"));
		}, 120_000);
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += stdoutDecoder.write(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += stderrDecoder.write(chunk);
		});
		child.on("error", (err) => finish(new Error(`git failed to start: ${err.message}`)));
		child.on("close", (code) => {
			stdout += stdoutDecoder.end();
			stderr += stderrDecoder.end();
			finish(undefined, { stdout, stderr, exitCode: typeof code === "number" ? code : 1 });
		});
	});
}

/**
 * Full clone of `commitSha` with no alternates, hardlinks, or copied credentials.
 * The source may be a linked worktree. The result is a normal repo (a `.git` directory),
 * which is what `sbx create --clone` can mount. The trusted worktree is not the mount.
 */
export async function createDisposableClone(input: DisposableCloneInput): Promise<void> {
	await fs.rm(input.destPath, { recursive: true, force: true });
	await fs.mkdir(path.dirname(input.destPath), { recursive: true });
	const cloned = await runCloneGit(
		["clone", "--no-local", "--no-hardlinks", "--no-checkout", input.sourcePath, input.destPath],
		path.dirname(input.destPath),
		input.env,
	);
	if (cloned.exitCode !== 0) {
		await fs.rm(input.destPath, { recursive: true, force: true });
		throw new Error(`Disposable clone failed: ${redactErrorText(cloned.stderr || cloned.stdout)}`);
	}
	const alternates = path.join(input.destPath, ".git", "objects", "info", "alternates");
	try {
		await fs.access(alternates);
		await fs.rm(input.destPath, { recursive: true, force: true });
		throw new Error("Disposable clone created object alternates. Refusing to share git objects with the trusted repo.");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") throw err;
	}
	const gitFile = path.join(input.destPath, ".git");
	const gitStat = await fs.lstat(gitFile);
	if (!gitStat.isDirectory()) {
		await fs.rm(input.destPath, { recursive: true, force: true });
		throw new Error("Disposable clone is a linked worktree. Refusing to share git metadata with the trusted repo.");
	}
	const checkout = await runCloneGit(["checkout", "--detach", input.commitSha], input.destPath, input.env);
	if (checkout.exitCode !== 0) {
		await fs.rm(input.destPath, { recursive: true, force: true });
		throw new Error(`Disposable clone checkout failed: ${redactErrorText(checkout.stderr || checkout.stdout)}`);
	}
	await runCloneGit(["remote", "remove", "origin"], input.destPath, input.env);
	await fs.rm(path.join(input.destPath, ".git", "hooks"), { recursive: true, force: true });
	await fs.mkdir(path.join(input.destPath, ".git", "hooks"), { mode: 0o700 });
	const configText = await fs.readFile(path.join(input.destPath, ".git", "config"), "utf8");
	if (/:\/\/[^/\s]*@/.test(configText)) {
		await fs.rm(input.destPath, { recursive: true, force: true });
		throw new Error("Disposable clone git config still contained a credential. Refusing to mount it.");
	}
}
