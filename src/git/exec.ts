import { type ChildProcess, execFile, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { trustedGitArgs } from "../sandbox/git-flags.ts";

export const execFileAsync = promisify(execFile);

export async function openExternalUrl(url: string): Promise<void> {
	if (!/^https?:\/\//i.test(url)) {
		throw new Error(`Refusing to open non-HTTP(S) URL: ${url}`);
	}
	if (process.platform === "darwin") {
		await execFileAsync("open", [url]);
	} else if (process.platform === "win32") {
		await execFileAsync("cmd", ["/c", "start", "", url]);
	} else {
		await execFileAsync("xdg-open", [url]);
	}
}

export const DEFAULT_MAX_OPEN_PRS = 200;

export const DEFAULT_GH_TIMEOUT_MS = 30_000;

export const DEFAULT_GIT_LOCAL_TIMEOUT_MS = 30_000;

export const DEFAULT_GIT_NETWORK_TIMEOUT_MS = 120_000;

export function defaultTimeoutForCommand(file: string, args: readonly string[]): number {
	if (file === "gh") return DEFAULT_GH_TIMEOUT_MS;
	if (file === "git") {
		const sub = args.find((a) => !a.startsWith("-"));
		if (sub && ["fetch", "push", "pull", "clone", "rebase", "worktree"].includes(sub)) {
			return DEFAULT_GIT_NETWORK_TIMEOUT_MS;
		}
		return DEFAULT_GIT_LOCAL_TIMEOUT_MS;
	}
	return DEFAULT_GIT_LOCAL_TIMEOUT_MS;
}

export const NON_INTERACTIVE_ENV_OVERRIDES: Record<string, string> = {
	GIT_TERMINAL_PROMPT: "0",
	GCM_INTERACTIVE: "never",
	GH_PROMPT_DISABLED: "1",
	SSH_ASKPASS_REQUIRE: "never",
};

export /**
 * Environment for shepherd-owned git and gh subprocesses (fetch, approved push, review post, PR create).
 * These keep the operator's credentials so approval-gated tools keep working.
 * The per-PR agent's bash tool does not use this helper; it receives a stripped environment.
 */
function nonInteractiveChildEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		...NON_INTERACTIVE_ENV_OVERRIDES,
	};
}

export function killProcessTree(child: ChildProcess, detached: boolean): void {
	if (detached && child.pid !== undefined && process.platform !== "win32") {
		try {
			process.kill(-child.pid, "SIGTERM");
			return;
		} catch {
			// Fall back to direct child kill if process group already exited
		}
	}
	try {
		child.kill("SIGTERM");
	} catch {
		// ignore
	}
}

export function runTrustedGit(
	args: readonly string[],
	cwd: string,
	options?: {
		readonly maxBuffer?: number;
		readonly allowExitCodes?: readonly number[];
		readonly timeoutMs?: number;
		readonly signal?: AbortSignal;
	},
) {
	return runCmd("git", trustedGitArgs(args), cwd, options);
}

export function isGitRemoteAuthError(message: string): boolean {
	return /(Permission denied \(publickey\)|Could not read from remote repository|Authentication failed|Host key verification failed|terminal prompts disabled)/i.test(
		message,
	);
}

export async function runCmd(
	file: string,
	args: readonly string[],
	cwd: string,
	options?: {
		readonly maxBuffer?: number;
		readonly allowExitCodes?: readonly number[];
		readonly timeoutMs?: number;
		readonly signal?: AbortSignal;
	},
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
	const timeoutMs = options?.timeoutMs ?? defaultTimeoutForCommand(file, args);
	const maxBuffer = options?.maxBuffer ?? 16 * 1024 * 1024;
	if (options?.signal?.aborted) {
		throw new Error(`${file} ${args.join(" ")} aborted`);
	}
	const detached = process.platform !== "win32";
	return await new Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>(
		(resolve, reject) => {
			// Detach from the controlling terminal (/dev/tty) via setsid() on POSIX and disable
			// interactive prompts so background git/ssh/gh calls can NEVER steal keystrokes from the TUI.
			const child = spawn(file, [...args], {
				cwd,
				env: nonInteractiveChildEnv(),
				detached,
				stdio: ["ignore", "pipe", "pipe"],
			});

			let stdout = "";
			let stderr = "";
			let stdoutBytes = 0;
			let stderrBytes = 0;
			let settled = false;
			let timedOut = false;
			let aborted = false;
			let overflowed = false;
			// Decode incrementally so a code point split across two `data` chunks
			// is not replaced with U+FFFD. Byte accounting stays on the raw buffers.
			const stdoutDecoder = new StringDecoder("utf8");
			const stderrDecoder = new StringDecoder("utf8");

			const cleanup = () => {
				clearTimeout(timer);
				if (options?.signal) {
					options.signal.removeEventListener("abort", onAbort);
				}
			};
			const finish = (
				err?: Error,
				result?: { readonly stdout: string; readonly stderr: string; readonly exitCode: number },
			) => {
				if (settled) return;
				settled = true;
				cleanup();
				if (err) reject(err);
				else resolve(result!);
			};
			const onAbort = () => {
				aborted = true;
				killProcessTree(child, detached);
				finish(new Error(`${file} ${args.join(" ")} aborted`));
			};
			if (options?.signal) {
				options.signal.addEventListener("abort", onAbort, { once: true });
			}
			const timer = setTimeout(() => {
				timedOut = true;
				killProcessTree(child, detached);
				const secs = Math.max(1, Math.round(timeoutMs / 1000));
				finish(new Error(`${file} ${args.join(" ")} timed out after ${secs}s`));
			}, timeoutMs);

			child.stdout.on("data", (chunk: Buffer) => {
				stdoutBytes += chunk.length;
				if (stdoutBytes > maxBuffer) {
					overflowed = true;
					killProcessTree(child, detached);
					finish(new Error(`${file} ${args.join(" ")} exceeded maxBuffer (${maxBuffer} bytes)`));
					return;
				}
				stdout += stdoutDecoder.write(chunk);
			});
			child.stderr.on("data", (chunk: Buffer) => {
				stderrBytes += chunk.length;
				if (stderrBytes > maxBuffer) {
					overflowed = true;
					killProcessTree(child, detached);
					finish(new Error(`${file} ${args.join(" ")} exceeded maxBuffer (${maxBuffer} bytes)`));
					return;
				}
				stderr += stderrDecoder.write(chunk);
			});
			child.on("error", (err) => {
				finish(new Error(`${file} ${args.join(" ")} failed: ${err.message}`));
			});
			child.on("close", (code) => {
				if (timedOut || aborted || overflowed) return;
				stdout += stdoutDecoder.end();
				stderr += stderrDecoder.end();
				const exitCode = typeof code === "number" ? code : 1;
				if (exitCode === 0 || options?.allowExitCodes?.includes(exitCode)) {
					finish(undefined, { stdout, stderr, exitCode });
					return;
				}
				const details = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
				finish(new Error(`${file} ${args.join(" ")} failed (exit ${exitCode}): ${details}`));
			});
		},
	);
}

export async function runCmdWithStdin(
	file: string,
	args: readonly string[],
	cwd: string,
	stdinText: string,
	options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<string> {
	const timeoutMs = options?.timeoutMs ?? defaultTimeoutForCommand(file, args);
	if (options?.signal?.aborted) {
		throw new Error(`${file} ${args.join(" ")} aborted`);
	}
	const detached = process.platform !== "win32";
	return await new Promise<string>((resolve, reject) => {
		const child = spawn(file, [...args], {
			cwd,
			env: nonInteractiveChildEnv(),
			detached,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timedOut = false;
		let aborted = false;

		const cleanup = () => {
			clearTimeout(timer);
			if (options?.signal) {
				options.signal.removeEventListener("abort", onAbort);
			}
		};
		const finish = (err?: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (err) reject(err);
			else resolve(stdout);
		};
		const onAbort = () => {
			aborted = true;
			killProcessTree(child, detached);
			finish(new Error(`${file} ${args.join(" ")} aborted`));
		};
		if (options?.signal) {
			options.signal.addEventListener("abort", onAbort, { once: true });
		}
		const timer = setTimeout(() => {
			timedOut = true;
			killProcessTree(child, detached);
			const secs = Math.max(1, Math.round(timeoutMs / 1000));
			finish(new Error(`${file} ${args.join(" ")} timed out after ${secs}s`));
		}, timeoutMs);

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		child.on("error", (err) => finish(err));
		child.on("close", (code) => {
			if (timedOut || aborted) return;
			if (code === 0) {
				finish();
			} else {
				const details = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
				finish(new Error(`${file} ${args.join(" ")} failed (exit ${code ?? 1}): ${details}`));
			}
		});
		child.stdin.end(stdinText);
	});
}
