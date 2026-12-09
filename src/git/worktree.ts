import fs from "node:fs/promises";
import path from "node:path";
import { runCmd } from "./exec.ts";
import type { WorktreeChangesResult } from "./types.ts";

export const NOISY_DIFF_BASENAMES = new Set([
	"package-lock.json",
	"npm-shrinkwrap.json",
	"yarn.lock",
	"pnpm-lock.yaml",
	"bun.lock",
	"bun.lockb",
	"cargo.lock",
	"go.sum",
	"gemfile.lock",
	"poetry.lock",
	"uv.lock",
	"composer.lock",
	"podfile.lock",
	"flake.lock",
]);

export function isNoisyDiffFile(filePath: string): boolean {
	const normalized = filePath.replace(/\\/g, "/").trim();
	if (!normalized) return false;
	const base = path.posix.basename(normalized).toLowerCase();
	if (NOISY_DIFF_BASENAMES.has(base)) return true;
	return (
		base.endsWith(".min.js") ||
		base.endsWith(".min.css") ||
		base.endsWith(".js.map") ||
		base.endsWith(".css.map") ||
		base.endsWith(".snap")
	);
}

export async function inspectWorktreeChanges(options: {
	readonly worktreePath: string;
	readonly baseHeadSha: string;
	readonly lastPushedSha?: string;
	readonly maxBytes?: number;
}): Promise<WorktreeChangesResult> {
	const { worktreePath, baseHeadSha, lastPushedSha, maxBytes = 120_000 } = options;

	if (!(await pathExists(worktreePath))) {
		return {
			worktreePath,
			baseHeadSha,
			currentHeadSha: "",
			hasChanges: false,
			localCommits: [],
			statusShort: "",
			diffStat: "",
			diff: "",
			untrackedFiles: [],
			truncated: false,
			source: "none",
			note: `Worktree directory not found at ${worktreePath}.`,
		};
	}

	const [headRes, statusRes, untrackedRes, hasBaseCommit] = await Promise.all([
		runCmd("git", ["rev-parse", "HEAD"], worktreePath, { allowExitCodes: [0, 128] }),
		runCmd("git", ["status", "--short"], worktreePath, { allowExitCodes: [0, 128] }),
		runCmd("git", ["ls-files", "--others", "--exclude-standard"], worktreePath, { allowExitCodes: [0, 128] }),
		commitExists(worktreePath, baseHeadSha),
	]);

	const currentHeadSha = headRes.stdout.trim();
	const statusShort = statusRes.stdout.trimEnd();
	const untrackedFiles = untrackedRes.stdout
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);

	const localCommits: Array<{ sha: string; subject: string }> = [];
	if (hasBaseCommit && currentHeadSha && currentHeadSha !== baseHeadSha) {
		const logRes = await runCmd("git", ["log", "--format=%H%x09%s", `${baseHeadSha}..HEAD`], worktreePath, {
			allowExitCodes: [0, 128],
		});
		if (logRes.exitCode === 0) {
			for (const line of logRes.stdout.split(/\r?\n/)) {
				if (!line.trim()) continue;
				const tab = line.indexOf("\t");
				if (tab >= 0) {
					localCommits.push({ sha: line.slice(0, tab), subject: line.slice(tab + 1) });
				}
			}
		}
	}

	const compareBase = hasBaseCommit ? baseHeadSha : "HEAD";
	const [statRes, diffRes] = await Promise.all([
		runCmd("git", ["diff", "--stat", compareBase], worktreePath, { allowExitCodes: [0, 128] }),
		runCmd("git", ["diff", "--unified=3", compareBase], worktreePath, { allowExitCodes: [0, 128] }),
	]);

	let diffStat = statRes.exitCode === 0 ? statRes.stdout.trimEnd() : "";
	let combinedDiff = diffRes.exitCode === 0 ? diffRes.stdout : "";

	if (untrackedFiles.length > 0) {
		const untrackedDiffParts: string[] = [];
		const untrackedStatLines: string[] = [];
		for (const relPath of untrackedFiles.slice(0, 20)) {
			const fullPath = path.join(worktreePath, relPath);
			try {
				const buf = await fs.readFile(fullPath);
				if (buf.includes(0)) {
					untrackedStatLines.push(` ${relPath} | Bin (new untracked file)`);
					untrackedDiffParts.push(
						`diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary file ${relPath} added\n`,
					);
				} else {
					const text = buf.toString("utf8");
					const fileLines = text.length === 0 ? [] : text.replace(/\n$/, "").split("\n");
					untrackedStatLines.push(
						` ${relPath} | ${fileLines.length} ${"+".repeat(Math.min(20, fileLines.length))} (new file)`,
					);
					const body = fileLines.map((l) => `+${l}`).join("\n");
					untrackedDiffParts.push(
						`diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${fileLines.length} @@\n${body}\n`,
					);
				}
			} catch {
				untrackedStatLines.push(` ${relPath} | (unreadable new file)`);
			}
		}
		if (untrackedFiles.length > 20) {
			untrackedStatLines.push(` ... and ${untrackedFiles.length - 20} more untracked file(s)`);
		}
		if (untrackedStatLines.length > 0) {
			diffStat = [diffStat, ...untrackedStatLines].filter(Boolean).join("\n");
		}
		if (untrackedDiffParts.length > 0) {
			combinedDiff = [combinedDiff.trimEnd(), ...untrackedDiffParts].filter(Boolean).join("\n");
		}
	}

	const hasLocalChanges =
		localCommits.length > 0 || combinedDiff.trim().length > 0 || statusShort.length > 0 || untrackedFiles.length > 0;

	if (hasLocalChanges) {
		const truncated = Buffer.byteLength(combinedDiff, "utf8") > maxBytes;
		const diff = truncated
			? `${combinedDiff.slice(0, maxBytes)}\n\n... [diff truncated at ${maxBytes} bytes]`
			: combinedDiff;
		return {
			worktreePath,
			baseHeadSha,
			currentHeadSha,
			hasChanges: true,
			localCommits,
			statusShort,
			diffStat,
			diff,
			untrackedFiles,
			truncated,
			source: "worktree",
		};
	}

	if (lastPushedSha && (await commitExists(worktreePath, lastPushedSha))) {
		const [showStat, showPatch] = await Promise.all([
			runCmd("git", ["show", "--stat", "--format=commit %h %s", "--no-patch", lastPushedSha], worktreePath, {
				allowExitCodes: [0, 128],
			}),
			runCmd("git", ["show", "--unified=3", "--format=", lastPushedSha], worktreePath, {
				allowExitCodes: [0, 128],
			}),
		]);
		const patch = showPatch.exitCode === 0 ? showPatch.stdout : "";
		const truncated = Buffer.byteLength(patch, "utf8") > maxBytes;
		const diff = truncated ? `${patch.slice(0, maxBytes)}\n\n... [diff truncated at ${maxBytes} bytes]` : patch;
		return {
			worktreePath,
			baseHeadSha,
			currentHeadSha,
			hasChanges: patch.trim().length > 0,
			localCommits: [],
			statusShort: "",
			diffStat: showStat.exitCode === 0 ? showStat.stdout.trimEnd() : "",
			diff,
			untrackedFiles: [],
			truncated,
			source: patch.trim().length > 0 ? "pushed_commit" : "none",
			note: `Working tree is clean. Showing latest commit pushed by agent (${lastPushedSha.slice(0, 8)}).`,
		};
	}

	return {
		worktreePath,
		baseHeadSha,
		currentHeadSha,
		hasChanges: false,
		localCommits: [],
		statusShort: "",
		diffStat: "",
		diff: "",
		untrackedFiles: [],
		truncated: false,
		source: "none",
		note: "No local edits or agent commits in this PR worktree.",
	};
}

export async function resolvePreferredCommit(
	localRepoPath: string,
	headSha: string,
	fallbackRef: string,
): Promise<string> {
	if (await commitExists(localRepoPath, headSha)) return headSha;
	return fallbackRef;
}

export async function commitExists(cwd: string, ref: string): Promise<boolean> {
	const res = await runCmd("git", ["cat-file", "-e", `${ref}^{commit}`], cwd, { allowExitCodes: [0, 1, 128] });
	return res.exitCode === 0;
}

export interface WorktreeGcResult {
	readonly removedPaths: readonly string[];
	readonly prunedRepos: readonly string[];
	readonly errors: readonly string[];
}

export async function pruneOrphanWorktreesOnDisk(options: {
	readonly worktreesDir: string;
	readonly activeWorktreePaths: ReadonlySet<string>;
	readonly watchedRepoPaths: readonly string[];
}): Promise<WorktreeGcResult> {
	const removedPaths: string[] = [];
	const prunedRepos: string[] = [];
	const errors: string[] = [];

	const activeResolved = new Set<string>();
	for (const p of options.activeWorktreePaths) {
		if (!p) continue;
		activeResolved.add(path.resolve(p));
		try {
			activeResolved.add(await fs.realpath(p));
		} catch {
			// path may not exist on disk
		}
	}

	const repoPathsToPrune = new Set<string>();
	for (const r of options.watchedRepoPaths) {
		if (r) repoPathsToPrune.add(path.resolve(r));
	}

	const rootDir = path.resolve(options.worktreesDir);
	if (await pathExists(rootDir)) {
		let entries: import("node:fs").Dirent[];
		try {
			entries = await fs.readdir(rootDir, { withFileTypes: true });
		} catch (err) {
			errors.push(`readdir(${rootDir}): ${err instanceof Error ? err.message : String(err)}`);
			entries = [];
		}

		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const fullPath = path.resolve(rootDir, entry.name);
			let realFullPath = fullPath;
			try {
				realFullPath = await fs.realpath(fullPath);
			} catch {
				// ignore
			}
			if (activeResolved.has(fullPath) || activeResolved.has(realFullPath)) continue;

			// Safety guard: only remove directories that look like a PR shepherd worktree
			// (either match `*-pr-<number>` or contain a `.git` file pointing into `.git/worktrees/`).
			let linkedRepoRoot: string | undefined;
			const dotGitPath = path.join(fullPath, ".git");
			try {
				const st = await fs.stat(dotGitPath);
				if (st.isFile()) {
					const content = await fs.readFile(dotGitPath, "utf8");
					const m = content.match(/^gitdir:\s*(.+)$/m);
					if (m?.[1]) {
						const gitDirResolved = path.resolve(fullPath, m[1].trim());
						const worktreesMarker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
						const idx = gitDirResolved.indexOf(worktreesMarker);
						if (idx > 0) {
							linkedRepoRoot = gitDirResolved.slice(0, idx);
						}
					}
				}
			} catch {
				// No .git file — check naming convention below
			}

			const matchesPrNaming = /-(pr-\d+|run-[a-zA-Z0-9._-]+)$/.test(entry.name);
			if (!linkedRepoRoot && !matchesPrNaming) {
				continue;
			}

			try {
				if (linkedRepoRoot && (await pathExists(linkedRepoRoot))) {
					repoPathsToPrune.add(linkedRepoRoot);
					await runCmd("git", ["worktree", "remove", "--force", fullPath], linkedRepoRoot, {
						allowExitCodes: [0, 1, 128],
					}).catch(() => {});
				}
				await fs.rm(fullPath, { recursive: true, force: true });
				removedPaths.push(fullPath);
			} catch (err) {
				errors.push(`remove(${fullPath}): ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	}

	for (const repoPath of repoPathsToPrune) {
		if (!(await pathExists(repoPath))) continue;
		try {
			await runCmd("git", ["worktree", "prune"], repoPath, { allowExitCodes: [0, 1, 128] });
			prunedRepos.push(repoPath);
		} catch (err) {
			errors.push(`prune(${repoPath}): ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	return { removedPaths, prunedRepos, errors };
}

export async function pathExists(target: string): Promise<boolean> {
	try {
		await fs.access(target);
		return true;
	} catch {
		return false;
	}
}
