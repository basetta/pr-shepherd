# Phase 1 — Reliability & Safety

Goal: Eliminate data-loss hazards, hung subprocesses, approval-gate bypasses, and disk leaks from orphaned worktrees.

---

## Task 1.1: Safe `listOpenPrs` Pagination & Limit Protection

### Problem
`createCliGitHubAdapter().listOpenPrs()` runs `gh pr list --state open --limit 50`. In repositories with >50 open PRs, PRs beyond #50 are omitted from the list, causing the poller (`src/extension.ts`) to assume they were closed/merged — aborting parked approvals and removing their worktrees.

### Design
1. Increase `gh pr list --limit` default to a configurable value (default `200`, configurable via `maxOpenPrs` / `PR_SHEPHERD_MAX_OPEN_PRS` / `config.toml` `max_open_prs`), OR return `{ prs, truncated }` metadata when `prs.length >= limit`.
2. In the poller (`src/extension.ts`):
   - When `listOpenPrs` hits the configured limit (potentially truncated), **do not** blindly mark missing tracked PRs as closed/merged! Instead verify each missing PR via `adapter.getPrState?.(localRepoPath, prNumber)` (or skip auto-removal with a warning event when truncation is detected and no verification helper exists).
   - Add optional `getPrState?(localRepoPath: string, prNumber: number): Promise<"OPEN" | "CLOSED" | "MERGED" | "UNKNOWN">` on `GitHubAdapter` backed by `gh pr view <n> --json state` so even in repos with hundreds of open PRs, tracked PRs are never falsely evicted.

### Files
- `src/git.ts`
- `src/extension.ts`
- `src/config.ts`
- `test/shepherd.test.ts`

### Acceptance Criteria
- [x] `GitHubAdapter.listOpenPrs` uses a higher limit (default `200`, configurable) and `getPrState` verifies missing PRs whenever the open PR list hits the limit.
- [x] Unit/integration test proves a tracked PR omitted due to pagination limit is NOT removed when `getPrState` reports `"OPEN"`, and IS removed when `"CLOSED"` or `"MERGED"`.
- [x] `npm run typecheck && npm test` passes.

---

## Task 1.2: Subprocess Timeouts & AbortSignal Propagation

### Problem
`runCmd()` in `src/git.ts` has no `timeout` and does not accept an `AbortSignal`. A stalled `gh` API call or hanging `git fetch` can freeze the poller task or user action indefinitely.

### Design
1. Update `runCmd()` in `src/git.ts` to accept `timeoutMs?: number` and `signal?: AbortSignal`, passing them to `execFileAsync`.
2. Apply sensible defaults:
   - `gh` read/write commands: `30_000` ms (`DEFAULT_GH_TIMEOUT_MS`)
   - `git` local commands: `30_000` ms (`DEFAULT_GIT_LOCAL_TIMEOUT_MS`)
   - `git fetch` / `git push` / `git rebase` / `git worktree`: `120_000` ms (`DEFAULT_GIT_NETWORK_TIMEOUT_MS`)
3. Normalize timeout/abort errors into clear, actionable error messages (`"... timed out after 30s"` / `"... aborted"`).
4. Propagate `runtime.signal` from the poller to `listOpenPrs` and `ensureWorktree` (via optional `signal?: AbortSignal` parameter on adapter methods so existing mocks remain backwards-compatible).

### Files
- `src/git.ts`
- `src/extension.ts`
- `test/shepherd.test.ts`

### Acceptance Criteria
- [x] `runCmd` enforces timeouts and honors `AbortSignal`, formatting clear timeout errors.
- [x] All `git` and `gh` calls in `createCliGitHubAdapter` have explicit timeouts.
- [x] Unit test verifies timeout and abort handling on `runCmd` (exported for testability).
- [x] `npm run typecheck && npm test` passes.

---

## Task 1.3: Harden `bash` Tool Guard Against Mutating `gh` & Wrapped `git push`

### Problem
`isDirectGitPushCommand()` in `src/extension.ts` blocks top-level `git push`, but an agent can bypass approval gates or `post_comments = false` by:
- Running mutating `gh` CLI commands (`gh pr review`, `gh pr comment`, `gh pr merge`, `gh pr close`, `gh pr edit`, `gh issue comment`, `gh api -X POST/PUT/PATCH/DELETE` or `gh api ... -f/-F/--field/--raw-field`).
- Wrapping `git push` inside subshells (`sh -c "git push ..."`, `bash -c 'git push'`, `env git push`).

### Design
1. Extract a dedicated `checkBlockedBashCommand(command: string): string | undefined` helper (keeping `isDirectGitPushCommand` exported for backwards compatibility).
2. Block:
   - Direct or subshell-wrapped `git push` (`git push`, `env git push`, `sh -c "... git push ..."`, `bash -c "... git push ..."`, `$(git push ...)`).
   - Mutating `gh` commands: `gh pr review`, `gh pr comment`, `gh pr merge`, `gh pr close`, `gh pr edit`, `gh pr ready`, `gh issue comment`, `gh api` with write flags (`-X POST|PUT|PATCH|DELETE`, `--method POST|PUT|PATCH|DELETE`, `-f`, `-F`, `--field`, `--raw-field`, `--input`).
   - Allow read-only `gh` commands (`gh pr view`, `gh pr checks`, `gh pr diff`, `gh run view`, `gh api` GET).
3. Return helpful block messages directing the agent to the approved shepherd tools (`push_pr_changes`, `post_github_review`).

### Files
- `src/extension.ts`
- `test/shepherd.test.ts`

### Acceptance Criteria
- [x] `checkBlockedBashCommand` catches direct & wrapped `git push` and mutating `gh` commands while allowing read-only `git`/`gh` commands and `git commit`/`git status` strings containing "push" in commit messages.
- [x] `beforeTool` hook uses `checkBlockedBashCommand`.
- [x] Comprehensive unit tests cover allowlist & blocklist cases.
- [x] `npm run typecheck && npm test` passes.

---

## Task 1.4: Orphaned Worktree Garbage Collection

### Problem
When `removeWorktree()` fails transiently, a watched repo is removed, or the process crashes mid-cleanup, stale git worktree directories accumulate in `worktreesDir` and remain registered in the repo's `.git/worktrees`.

### Design
1. Add `pruneOrphanWorktrees(context)` on `PrShepherd`:
   - Scans `config.worktreesDir` for existing directories.
   - Compares against all `worktreePath` values currently referenced by tracked PRs in `ShepherdRegistryDoc`.
   - For each orphan directory: removes it safely (via `git worktree remove --force` if its `.git` file points back to a valid repo, falling back to `fs.rm(..., { recursive: true, force: true })`), and runs `git worktree prune` on all watched repos.
   - Returns `{ removedPaths: string[], prunedRepos: string[], errors: string[] }`.
2. Run best-effort `pruneOrphanWorktrees()` at startup (non-blocking / warning-only on failure, configurable or skipped when `worktreesDir` doesn't exist yet) and expose a `gc` command in REPL (`src/cli.ts`) and `pruneOrphanWorktrees` on `PrShepherd`.

### Files
- `src/git.ts`
- `src/shepherd.ts`
- `src/cli.ts`
- `test/shepherd.test.ts`

### Acceptance Criteria
- [ ] `PrShepherd.pruneOrphanWorktrees()` removes untracked worktrees while preserving active tracked PR worktrees.
- [ ] `git worktree prune` cleans stale git administrative entries on watched repos.
- [ ] REPL `gc` command invokes it and prints a concise summary.
- [ ] Integration test verifies active worktree is kept and orphan worktree is deleted.
- [ ] `npm run typecheck && npm test` passes.
