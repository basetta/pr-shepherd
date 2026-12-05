import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { trustedGitArgs } from "./git-flags.ts";
import { redactErrorText } from "./redact.ts";

export const MAX_EXPORT_DIFF_BYTES = 8 * 1024 * 1024;

export class DiffRejectedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DiffRejectedError";
	}
}

function parseQuotedOrPlain(input: string, prefix: "a/" | "b/"): { readonly path: string; readonly rest: string } {
	let token = "";
	let restStart = 0;
	if (input.startsWith('"')) {
		let i = 1;
		while (i < input.length) {
			const ch = input[i]!;
			if (ch === '"') {
				restStart = i + 1;
				break;
			}
			if (ch === "\\" && i + 1 < input.length) {
				const next = input[i + 1]!;
				if (next === "n") token += "\n";
				else if (next === "t") token += "\t";
				else if (next === "\\" || next === '"') token += next;
				else if (/[0-7]/.test(next)) {
					const oct = input.slice(i + 1, i + 4);
					if (/^[0-7]{3}$/.test(oct)) {
						token += String.fromCharCode(Number.parseInt(oct, 8));
						i += 4;
						continue;
					}
					token += next;
				} else {
					token += next;
				}
				i += 2;
				continue;
			}
			token += ch;
			i++;
		}
		if (restStart === 0) throw new DiffRejectedError("Diff header has an unterminated quoted path.");
	} else {
		const space = input.indexOf(" ");
		token = space === -1 ? input : input.slice(0, space);
		restStart = space === -1 ? input.length : space + 1;
	}
	if (!token.startsWith(prefix)) throw new DiffRejectedError("Diff header path is not a git a/ or b/ path.");
	return { path: token.slice(prefix.length), rest: input.slice(restStart).trimStart() };
}

export function assertSafeRepoPath(rel: string): void {
	if (!rel || rel.includes("\0") || rel.includes("\\")) {
		throw new DiffRejectedError("Diff path is not a safe relative path.");
	}
	if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
		throw new DiffRejectedError("Diff path is absolute.");
	}
	for (const part of rel.split("/")) {
		if (part === "" || part === "." || part === "..") {
			throw new DiffRejectedError("Diff path escapes the repository.");
		}
		if (part.toLowerCase() === ".git") {
			throw new DiffRejectedError("Diff path touches git metadata.");
		}
	}
}

const LINK_OR_GITLINK = /(?:^| )(120000|160000)\b/;

/**
 * Reject diffs that escape the repo, touch `.git`, or introduce a symlink or gitlink.
 * Returns the repo-relative paths the diff writes.
 */
export function validateAgentDiff(diff: string): string[] {
	if (Buffer.byteLength(diff) > MAX_EXPORT_DIFF_BYTES) {
		throw new DiffRejectedError("Agent diff exceeds the size limit.");
	}
	const trimmed = diff.trim();
	if (!trimmed) return [];
	if (!trimmed.includes("diff --git ")) {
		throw new DiffRejectedError("Agent diff is not a git diff.");
	}
	const paths: string[] = [];
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			const a = parseQuotedOrPlain(line.slice("diff --git ".length), "a/");
			const b = parseQuotedOrPlain(a.rest, "b/");
			for (const candidate of [a.path, b.path]) {
				assertSafeRepoPath(candidate);
				paths.push(candidate);
			}
			continue;
		}
		if (line.startsWith("rename from ") || line.startsWith("rename to ")) {
			const rel = line.startsWith("rename from ") ? line.slice("rename from ".length) : line.slice("rename to ".length);
			assertSafeRepoPath(rel.trim());
			paths.push(rel.trim());
			continue;
		}
		if (line.startsWith("--- ") || line.startsWith("+++ ")) {
			const raw = line.slice(4).trim();
			if (raw === "/dev/null") continue;
			const rel = raw.startsWith("a/") || raw.startsWith("b/") ? raw.slice(2) : raw;
			assertSafeRepoPath(rel);
			paths.push(rel);
			continue;
		}
		if (/^(?:new file mode|deleted file mode|old mode|new mode|index )\b/.test(line) && LINK_OR_GITLINK.test(line)) {
			throw new DiffRejectedError("Diff contains a symlink or submodule change.");
		}
	}
	return [...new Set(paths)];
}

async function assertNoSymlinkEscape(root: string, relPath: string): Promise<void> {
	const rootResolved = path.resolve(root);
	const rootStat = await fs.lstat(rootResolved);
	if (rootStat.isSymbolicLink()) {
		throw new DiffRejectedError("Refusing to apply a diff into a symlinked worktree.");
	}
	let current = rootResolved;
	for (const part of relPath.split("/")) {
		current = path.resolve(current, part);
		if (current !== rootResolved && !current.startsWith(`${rootResolved}${path.sep}`)) {
			throw new DiffRejectedError("Diff path escapes the repository.");
		}
		try {
			const st = await fs.lstat(current);
			if (st.isSymbolicLink()) throw new DiffRejectedError("Diff path traverses a symlink.");
		} catch (err) {
			if (err instanceof DiffRejectedError) throw err;
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return;
			throw err;
		}
	}
}

export interface GitRunResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export async function runGit(
	args: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	options?: { readonly stdin?: string | Buffer; readonly trusted?: boolean; readonly timeoutMs?: number },
): Promise<GitRunResult> {
	const argv = options?.trusted === false ? [...args] : trustedGitArgs(args);
	const timeoutMs = options?.timeoutMs ?? 60_000;
	return await new Promise((resolve, reject) => {
		const child = spawn("git", argv, {
			cwd,
			env: { ...env, GIT_TERMINAL_PROMPT: "0" },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (err?: Error, result?: GitRunResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (err) reject(err);
			else resolve(result!);
		};
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			finish(new Error("git timed out"));
		}, timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (err) => finish(new Error(`git failed to start: ${err.message}`)));
		child.on("close", (code) => {
			finish(undefined, { stdout, stderr, exitCode: typeof code === "number" ? code : 1 });
		});
		if (options?.stdin !== undefined) child.stdin.end(options.stdin);
		else child.stdin.end();
	});
}

export interface ApplyTrustedDiffResult {
	readonly applied: boolean;
	readonly committed: boolean;
	readonly sha?: string;
}

/**
 * Apply an agent diff in the trusted checkout and optionally commit it.
 * Git never runs in the agent clone. Hooks and commit aliases are disabled.
 */
export async function applyTrustedDiff(options: {
	readonly worktreePath: string;
	readonly diff: string;
	readonly commitMessage?: string;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<ApplyTrustedDiffResult> {
	const diff = options.diff;
	if (!diff.trim()) return { applied: false, committed: false };
	const paths = validateAgentDiff(diff);
	const root = path.resolve(options.worktreePath);
	for (const rel of paths) await assertNoSymlinkEscape(root, rel);
	const env = options.env ?? process.env;
	const check = await runGit(["apply", "--check", "--binary", "--whitespace=nowarn"], root, env, {
		stdin: diff,
	});
	if (check.exitCode !== 0) {
		throw new DiffRejectedError(`git apply --check failed: ${redactErrorText(check.stderr || check.stdout)}`);
	}
	const applied = await runGit(["apply", "--binary", "--index", "--whitespace=nowarn"], root, env, {
		stdin: diff,
	});
	if (applied.exitCode !== 0) {
		throw new DiffRejectedError(`git apply failed: ${redactErrorText(applied.stderr || applied.stdout)}`);
	}
	const message = options.commitMessage?.trim();
	if (!message) return { applied: true, committed: false };
	const commit = await runGit(["commit", "--no-verify", "-m", message], root, env);
	if (commit.exitCode !== 0) {
		throw new DiffRejectedError(`git commit failed: ${redactErrorText(commit.stderr || commit.stdout)}`);
	}
	const head = await runGit(["rev-parse", "HEAD"], root, env);
	if (head.exitCode !== 0) {
		throw new DiffRejectedError("git rev-parse failed after commit.");
	}
	return { applied: true, committed: true, sha: head.stdout.trim() };
}
