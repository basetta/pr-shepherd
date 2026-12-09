export const GIT_PUSH_BLOCK_MSG =
	"Direct `git push` via `bash` is blocked. Commit or leave your edits in the worktree and call `push_pr_changes` so the human can review and approve before pushing.";

export const GIT_AMEND_BLOCK_MSG =
	"Amending commits (`git commit --amend`) via `bash` is blocked by default to avoid rewriting PR history. Create a new commit (or leave your edits uncommitted in the worktree) and call `push_pr_changes`.";

export const GIT_RESET_BLOCK_MSG =
	"Destructive `git reset --hard` (or `--merge`) via `bash` is blocked to avoid discarding worktree changes or rewriting PR history. Make targeted file edits or let the human reset the worktree (X).";

export const GIT_CLEAN_BLOCK_MSG =
	"Destructive `git clean -f` via `bash` is blocked to prevent deleting untracked files in the worktree.";

export const GIT_DISCARD_BLOCK_MSG =
	"Discarding worktree edits via `git checkout` / `git restore` is blocked. Make explicit file edits or ask the human to reset the worktree (X).";

export const GIT_REBASE_BLOCK_MSG =
	"Direct `git rebase` via `bash` is blocked to avoid uncoordinated history rewrites. Use the `rebase_pr` tool (which handles conflict reporting and approval-gated `--force-with-lease` pushing).";

export const GIT_HISTORY_REWRITE_BLOCK_MSG =
	"Destructive git history rewriting (`git filter-branch` / `git filter-repo`) via `bash` is blocked.";

export const GIT_PULL_BLOCK_MSG =
	"Direct `git pull` (including `git pull --rebase`) via `bash` is blocked. It merges or rebases remote history into the worktree. Use `rebase_pr` for an approval-gated rebase.";

export const GIT_BRANCH_DELETE_BLOCK_MSG =
	"Deleting branches via `git branch -d` / `-D` / `--delete` through `bash` is blocked.";

export const GIT_STASH_DROP_BLOCK_MSG =
	"Destructive stash commands (`git stash drop` / `git stash clear`) via `bash` are blocked.";

export const GIT_CONFIG_OVERRIDE_BLOCK_MSG =
	"Overriding git config from `bash` (`git -c` credential/ssh/pager/protocol settings, `--config-env`, or `git config` writes) is blocked so the agent cannot install credential helpers, aliases that escape this guard, or shell overrides. Read-only `git config --get` / `--list` is still allowed.";

export const GIT_SHELL_ALIAS_BLOCK_MSG =
	"Git shell aliases (`git -c alias.<name>='!...'`) via `bash` are blocked because they run arbitrary shell commands.";

export const GH_WRITE_BLOCK_MSG =
	"Mutating GitHub CLI (`gh`) commands via `bash` are blocked. Use `post_github_review` for PR reviews and `create_github_pr` to open a PR (both respect human approval), or let the human perform merge, close, edit, delete, workflow, and release actions.";

export const INTERPRETER_EVAL_BLOCK_MSG =
	"Executing dynamic code via `python -c`, `node -e` / `node --eval`, or similar interpreter eval flags is blocked because it can bypass this guard. Run repository scripts and tests directly (for example `python -m pytest` or `node --test`).";
