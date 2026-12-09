import fs from "node:fs/promises";
import path from "node:path";
import { runCmd, runTrustedGit } from "./exec.ts";
import type { CreatePrFromWorktreeResult, EnsureRepoWorktreeResult, GitHubAdapter } from "./types.ts";
import { commitExists, pathExists, resolvePreferredCommit } from "./worktree.ts";

export function createWorktreeMethods(): Pick<
	GitHubAdapter,
	| "ensureWorktree"
	| "resolveDefaultBranch"
	| "ensureRepoWorktree"
	| "createPrFromWorktree"
	| "resetWorktree"
	| "removeWorktree"
> &
	ThisType<GitHubAdapter> {
	return {
		async ensureWorktree({
			localRepoPath,
			ownerRepo,
			prNumber,
			headSha,
			baseRef,
			worktreesDir,
			signal,
		}): Promise<string> {
			await fs.mkdir(worktreesDir, { recursive: true });
			const safeRepo = ownerRepo.replace(/[^a-zA-Z0-9._-]/g, "_");
			const worktreePath = path.join(worktreesDir, `${safeRepo}-pr-${prNumber}`);

			// Fetch the PR head and base branch without touching the user's checked-out branch.
			// Use `+` / `--force` so force-pushed or rebased PR branches update cleanly.
			const prRef = `refs/remotes/pr-shepherd/pr-${prNumber}`;
			await runCmd(
				"git",
				["fetch", "--no-tags", "--force", "origin", `+pull/${prNumber}/head:${prRef}`],
				localRepoPath,
				{
					signal,
				},
			);
			await runCmd("git", ["fetch", "--no-tags", "origin", baseRef], localRepoPath, {
				allowExitCodes: [0, 128],
				signal,
			});

			const targetCommit = await resolvePreferredCommit(localRepoPath, headSha, prRef);

			const exists = await pathExists(path.join(worktreePath, ".git"));
			if (!exists) {
				await fs.rm(worktreePath, { recursive: true, force: true });
				await runCmd("git", ["worktree", "add", "--detach", worktreePath, targetCommit], localRepoPath);
			} else {
				// Preserve any unpushed local worktree edits in a safety stash before switching commits.
				const dirty = await runCmd("git", ["status", "--porcelain"], worktreePath, { allowExitCodes: [0, 128] });
				if (dirty.stdout.trim().length > 0) {
					await runCmd(
						"git",
						["stash", "push", "-u", "-m", `pr-shepherd-backup-pr-${prNumber}-${Date.now()}`],
						worktreePath,
						{ allowExitCodes: [0, 1] },
					);
				}
				await runCmd("git", ["checkout", "--detach", "--force", targetCommit], worktreePath);
				await runCmd("git", ["clean", "-fd"], worktreePath);
			}

			return worktreePath;
		},

		async resolveDefaultBranch(localRepoPath: string, options?: { readonly signal?: AbortSignal }): Promise<string> {
			const sym = await runCmd("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], localRepoPath, {
				allowExitCodes: [0, 1, 128],
				signal: options?.signal,
			});
			if (sym.exitCode === 0 && sym.stdout.trim()) {
				return sym.stdout.trim().replace(/^origin\//, "");
			}
			for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
				const check = await runCmd("git", ["rev-parse", "--verify", "--quiet", candidate], localRepoPath, {
					allowExitCodes: [0, 1, 128],
					signal: options?.signal,
				});
				if (check.exitCode === 0) return candidate.replace(/^origin\//, "");
			}
			const head = await runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], localRepoPath, {
				allowExitCodes: [0, 1, 128],
				signal: options?.signal,
			});
			const branch = head.stdout.trim();
			return branch && branch !== "HEAD" ? branch : "main";
		},

		async ensureRepoWorktree({
			localRepoPath,
			ownerRepo,
			runId,
			baseBranch,
			worktreesDir,
			signal,
		}): Promise<EnsureRepoWorktreeResult> {
			await fs.mkdir(worktreesDir, { recursive: true });
			const safeRepo = ownerRepo.replace(/[^a-zA-Z0-9._-]/g, "_");
			const safeRun = runId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32);
			const worktreePath = path.join(worktreesDir, `${safeRepo}-run-${safeRun}`);

			// Best-effort fetch of baseBranch so the run starts on fresh origin/<baseBranch> without touching local checkout.
			await runCmd("git", ["fetch", "--no-tags", "origin", baseBranch], localRepoPath, {
				allowExitCodes: [0, 128],
				signal,
			});

			let targetRef = "HEAD";
			for (const candidate of [`origin/${baseBranch}`, baseBranch, "HEAD"]) {
				if (await commitExists(localRepoPath, candidate)) {
					targetRef = candidate;
					break;
				}
			}
			const baseSha = (
				await runCmd("git", ["rev-parse", `${targetRef}^{commit}`], localRepoPath, { signal })
			).stdout.trim();

			const exists = await pathExists(path.join(worktreePath, ".git"));
			if (!exists) {
				await fs.rm(worktreePath, { recursive: true, force: true });
				await runCmd("git", ["worktree", "add", "--detach", worktreePath, baseSha], localRepoPath, { signal });
			} else {
				await runCmd("git", ["checkout", "--detach", "--force", baseSha], worktreePath, { signal });
				await runCmd("git", ["clean", "-fd"], worktreePath, { signal });
			}

			return { worktreePath, baseSha };
		},

		async createPrFromWorktree({
			worktreePath,
			baseBranch,
			baseSha,
			branchName,
			commitMessage,
			title,
			body,
			draft = false,
		}): Promise<CreatePrFromWorktreeResult> {
			const cleanBranch = branchName.trim().replace(/^refs\/heads\//, "");
			if (!cleanBranch || /[\s~^:?*[\]\\]/.test(cleanBranch) || cleanBranch.includes("..")) {
				throw new Error(`Invalid target branch name: "${branchName}"`);
			}
			const lowerBranch = cleanBranch.toLowerCase();
			if (lowerBranch === "main" || lowerBranch === "master" || lowerBranch === baseBranch.trim().toLowerCase()) {
				throw new Error(
					`Refusing to push repo agent changes directly to protected/base branch "${cleanBranch}". Choose a new feature branch name.`,
				);
			}

			const statusRes = await runCmd("git", ["status", "--porcelain"], worktreePath);
			let committed = false;
			if (statusRes.stdout.trim().length > 0) {
				await runTrustedGit(["add", "-A"], worktreePath);
				await runTrustedGit(["commit", "--no-verify", "-m", commitMessage.trim() || title.trim()], worktreePath);
				committed = true;
			}

			const pushedSha = (await runCmd("git", ["rev-parse", "HEAD"], worktreePath)).stdout.trim();
			if (!committed && pushedSha === baseSha) {
				throw new Error("No local file changes or new commits found in the repo worktree to create a PR.");
			}

			await runTrustedGit(["push", "-u", "origin", `HEAD:refs/heads/${cleanBranch}`], worktreePath);

			const prArgs = [
				"pr",
				"create",
				"--base",
				baseBranch,
				"--head",
				cleanBranch,
				"--title",
				title.trim(),
				"--body",
				body,
			];
			if (draft) prArgs.push("--draft");
			const prRes = await runCmd("gh", prArgs, worktreePath);
			const combinedOut = [prRes.stdout.trim(), prRes.stderr.trim()].filter(Boolean).join("\n");
			const urlMatch = combinedOut.match(/https?:\/\/\S+\/pull\/(\d+)/i) ?? combinedOut.match(/https?:\/\/\S+/i);
			const url = urlMatch?.[0] ?? "";
			const number = urlMatch?.[1] ? Number.parseInt(urlMatch[1], 10) : undefined;
			return {
				branch: cleanBranch,
				pushedSha,
				committed,
				url,
				...(number !== undefined && Number.isFinite(number) ? { number } : {}),
				title: title.trim(),
				draft: Boolean(draft),
				output: combinedOut || `Created PR on branch ${cleanBranch}`,
			};
		},

		async resetWorktree({ worktreePath, targetSha }): Promise<void> {
			if (!(await pathExists(worktreePath))) {
				throw new Error(`Worktree not found at ${worktreePath}`);
			}
			await runCmd("git", ["rebase", "--abort"], worktreePath, { allowExitCodes: [0, 1, 128] });
			await runCmd("git", ["checkout", "--detach", "--force", targetSha], worktreePath);
			await runCmd("git", ["clean", "-fd"], worktreePath);
		},

		async removeWorktree({ localRepoPath, worktreePath }): Promise<void> {
			if (!worktreePath) return;
			// Only remove paths that look like dedicated worktrees (never delete the main local repo!)
			if (path.resolve(localRepoPath) === path.resolve(worktreePath)) return;
			await runCmd("git", ["worktree", "remove", "--force", worktreePath], localRepoPath, {
				allowExitCodes: [0, 1, 128],
			}).catch(() => {});
			await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
			await runCmd("git", ["worktree", "prune"], localRepoPath, { allowExitCodes: [0, 1, 128] }).catch(() => {});
		},
	};
}
