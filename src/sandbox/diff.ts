import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { trustedGitArgs } from "./git-flags.ts";
import { redactErrorText } from "./redact.ts";

export const MAX_EXPORT_DIFF_BYTES = 8 * 1024 * 1024;

export class DiffRejectedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DiffRejectedError";
	}
}

function scanQuotedToken(input: string): { readonly raw: string; readonly endIndex: number } {
	if (!input.startsWith('"')) {
		throw new DiffRejectedError("Expected a quoted diff path.");
	}
	let i = 1;
	while (i < input.length) {
		const ch = input[i]!;
		if (ch === '"') return { raw: input.slice(0, i + 1), endIndex: i + 1 };
		if (ch === "\\") {
			i += 2;
			continue;
		}
		i++;
	}
	throw new DiffRejectedError("Diff header has an unterminated quoted path.");
}

function decodeGitQuotedPath(quoted: string): string {
	if (!quoted.startsWith('"') || !quoted.endsWith('"') || quoted.length < 2) {
		throw new DiffRejectedError("Diff header has an invalid quoted path.");
	}
	const bytes: number[] = [];
	let i = 1;
	const end = quoted.length - 1;
	while (i < end) {
		const ch = quoted[i]!;
		if (ch === "\\" && i + 1 < end) {
			const next = quoted[i + 1]!;
			if (next === "a") bytes.push(0x07);
			else if (next === "b") bytes.push(0x08);
			else if (next === "f") bytes.push(0x0c);
			else if (next === "n") bytes.push(0x0a);
			else if (next === "r") bytes.push(0x0d);
			else if (next === "t") bytes.push(0x09);
			else if (next === "v") bytes.push(0x0b);
			else if (next === "\\" || next === '"') bytes.push(next.charCodeAt(0));
			else if (/[0-7]/.test(next)) {
				const oct = quoted.slice(i + 1, i + 4);
				if (/^[0-7]{3}$/.test(oct)) {
					bytes.push(Number.parseInt(oct, 8));
					i += 4;
					continue;
				}
				for (const b of Buffer.from(next, "utf8")) bytes.push(b);
			} else {
				for (const b of Buffer.from(next, "utf8")) bytes.push(b);
			}
			i += 2;
			continue;
		}
		for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
		i++;
	}
	return Buffer.from(bytes).toString("utf8");
}

function parseDiffGitHeader(rest: string): readonly [string, string] {
	let aRaw: string;
	let bRaw: string;
	if (rest.startsWith('"')) {
		const first = scanQuotedToken(rest);
		aRaw = decodeGitQuotedPath(first.raw);
		if (rest[first.endIndex] !== " ") {
			throw new DiffRejectedError("Diff header is missing the second path.");
		}
		const secondPart = rest.slice(first.endIndex + 1);
		if (secondPart.startsWith('"')) {
			const second = scanQuotedToken(secondPart);
			if (second.endIndex !== secondPart.length) {
				throw new DiffRejectedError("Diff header has unexpected trailing content.");
			}
			bRaw = decodeGitQuotedPath(second.raw);
		} else {
			bRaw = secondPart;
		}
	} else if (rest.endsWith('"')) {
		const split = rest.indexOf(' "b/');
		if (split < 0) {
			throw new DiffRejectedError("Diff header path is not a git a/ or b/ path.");
		}
		aRaw = rest.slice(0, split);
		const secondPart = rest.slice(split + 1);
		const second = scanQuotedToken(secondPart);
		if (second.endIndex !== secondPart.length) {
			throw new DiffRejectedError("Diff header has unexpected trailing content.");
		}
		bRaw = decodeGitQuotedPath(second.raw);
	} else {
		if (!rest.startsWith("a/")) {
			throw new DiffRejectedError("Diff header path is not a git a/ or b/ path.");
		}
		const splits: number[] = [];
		let searchFrom = 2;
		while (searchFrom < rest.length) {
			const idx = rest.indexOf(" b/", searchFrom);
			if (idx < 0) break;
			splits.push(idx);
			searchFrom = idx + 1;
		}
		if (splits.length === 0) {
			throw new DiffRejectedError("Diff header path is not a git a/ or b/ path.");
		}
		let chosen: number | undefined;
		if (splits.length === 1) {
			chosen = splits[0];
		} else {
			chosen = splits.find((idx) => rest.slice(2, idx) === rest.slice(idx + 3));
		}
		if (chosen === undefined) {
			throw new DiffRejectedError("Diff header path is ambiguous.");
		}
		aRaw = rest.slice(0, chosen);
		bRaw = rest.slice(chosen + 1);
	}
	if (!aRaw.startsWith("a/") || !bRaw.startsWith("b/")) {
		throw new DiffRejectedError("Diff header path is not a git a/ or b/ path.");
	}
	return [aRaw.slice(2), bRaw.slice(2)];
}

function parseUnifiedFileHeader(raw: string, prefix: "a/" | "b/"): string | undefined {
	if (raw === "/dev/null" || raw.startsWith("/dev/null\t")) return undefined;
	let decoded: string;
	if (raw.startsWith('"')) {
		const token = scanQuotedToken(raw);
		const trailing = raw.slice(token.endIndex);
		if (trailing.length > 0 && !trailing.startsWith("\t")) {
			throw new DiffRejectedError("Diff file header has unexpected trailing content.");
		}
		decoded = decodeGitQuotedPath(token.raw);
	} else {
		const tab = raw.indexOf("\t");
		decoded = tab >= 0 ? raw.slice(0, tab) : raw;
	}
	if (!decoded.startsWith(prefix)) {
		throw new DiffRejectedError("Diff file header path is not a git a/ or b/ path.");
	}
	return decoded.slice(prefix.length);
}

function parsePlainOrQuotedHeaderPath(raw: string): string {
	if (raw.startsWith('"')) {
		const token = scanQuotedToken(raw);
		if (token.endIndex !== raw.length) {
			throw new DiffRejectedError("Diff header path has unexpected trailing content.");
		}
		return decodeGitQuotedPath(token.raw);
	}
	return raw;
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
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const BINARY_PAYLOAD = /^[A-Za-z][0-9A-Za-z!#$%&()*+\-;<=>?@^_`{|}~]*$/;

/**
 * Reject diffs that escape the repo, touch `.git`, or introduce a symlink or gitlink.
 * Tracks header vs. hunk/binary state so hunk lines starting with `--- ` or `+++ `
 * are not misparsed as file headers. Returns the repo-relative paths the diff writes.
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
	const lines = diff.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

	const paths: string[] = [];
	let state: "none" | "header" | "hunk" | "binary" = "none";
	let oldRemaining = 0;
	let newRemaining = 0;
	let sawGitHeader = false;

	for (const rawLine of lines) {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

		if (state === "hunk") {
			if (line.startsWith(" ")) {
				oldRemaining--;
				newRemaining--;
			} else if (line.startsWith("-")) {
				oldRemaining--;
			} else if (line.startsWith("+")) {
				newRemaining--;
			} else if (line === "\\ No newline at end of file") {
				continue;
			} else {
				throw new DiffRejectedError("Malformed diff hunk.");
			}
			if (oldRemaining < 0 || newRemaining < 0) {
				throw new DiffRejectedError("Malformed diff hunk line count.");
			}
			if (oldRemaining === 0 && newRemaining === 0) {
				state = "header";
			}
			continue;
		}

		if (state === "binary") {
			if (line.startsWith("diff --git ")) {
				state = "header";
			} else if (line === "" || /^(?:literal|delta) \d+$/.test(line) || BINARY_PAYLOAD.test(line)) {
				continue;
			} else {
				throw new DiffRejectedError("Malformed binary patch.");
			}
		}

		if (line.startsWith("diff --git ")) {
			sawGitHeader = true;
			state = "header";
			const [aPath, bPath] = parseDiffGitHeader(line.slice("diff --git ".length));
			assertSafeRepoPath(aPath);
			assertSafeRepoPath(bPath);
			paths.push(aPath, bPath);
			continue;
		}

		if (state === "none") {
			if (line === "") continue;
			throw new DiffRejectedError("Agent diff is not a git diff.");
		}

		if (line === "\\ No newline at end of file" || line === "") {
			continue;
		}

		if (line.startsWith("@@ ")) {
			const match = HUNK_HEADER.exec(line);
			if (!match) {
				throw new DiffRejectedError("Malformed diff hunk header.");
			}
			oldRemaining = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
			newRemaining = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
			state = oldRemaining === 0 && newRemaining === 0 ? "header" : "hunk";
			continue;
		}

		if (line === "GIT binary patch") {
			state = "binary";
			continue;
		}

		for (const prefix of ["rename from ", "rename to ", "copy from ", "copy to "] as const) {
			if (line.startsWith(prefix)) {
				const rel = parsePlainOrQuotedHeaderPath(line.slice(prefix.length));
				assertSafeRepoPath(rel);
				paths.push(rel);
				state = "header";
				break;
			}
		}
		if (
			line.startsWith("rename from ") ||
			line.startsWith("rename to ") ||
			line.startsWith("copy from ") ||
			line.startsWith("copy to ")
		) {
			continue;
		}

		if (line.startsWith("--- ")) {
			const rel = parseUnifiedFileHeader(line.slice(4), "a/");
			if (rel !== undefined) {
				assertSafeRepoPath(rel);
				paths.push(rel);
			}
			continue;
		}
		if (line.startsWith("+++ ")) {
			const rel = parseUnifiedFileHeader(line.slice(4), "b/");
			if (rel !== undefined) {
				assertSafeRepoPath(rel);
				paths.push(rel);
			}
			continue;
		}

		if (/^(?:new file mode|deleted file mode|old mode|new mode|index )\b/.test(line)) {
			if (LINK_OR_GITLINK.test(line)) {
				throw new DiffRejectedError("Diff contains a symlink or submodule change.");
			}
			continue;
		}

		if (/^(?:similarity index|dissimilarity index) \d+%$/.test(line)) {
			continue;
		}

		throw new DiffRejectedError("Diff contains an unrecognized header line.");
	}

	if (!sawGitHeader) {
		throw new DiffRejectedError("Agent diff is not a git diff.");
	}
	if (state === "hunk" && (oldRemaining > 0 || newRemaining > 0)) {
		throw new DiffRejectedError("Diff hunk is truncated.");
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
		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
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

/**
 * Roll back the trusted checkout to `baseSha` and remove untracked files left behind
 * when a push or PR creation fails after a frozen patch was applied.
 */
export async function rollbackTrustedWorktree(
	worktreePath: string,
	baseSha: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	const root = path.resolve(worktreePath);
	await runGit(["reset", "--hard", baseSha], root, env).catch(() => {});
	await runGit(["clean", "-fd"], root, env).catch(() => {});
}
