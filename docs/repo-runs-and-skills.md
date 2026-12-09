# Repo Views & Skills

[← Back to the README](../README.md) · [All documentation](README.md)

PR Shepherd also supports repository-wide agent runs (audits, migrations, dependency upgrades, bug hunts, and refactors) powered by standard `SKILL.md` files, isolated git worktrees, and approval-gated pull request creation.

## `SKILL.md` Discovery vs. Lazy Loading

Skills use the standard `SKILL.md` format (YAML frontmatter `name` + `description` followed by Markdown instructions):

```markdown
---
name: security-audit
description: Audit authentication, authorization, and injection boundaries
---

Inspect all route handlers and middleware for missing auth checks...
```

- **Metadata-only discovery**: PR Shepherd scans configured sources in strict precedence order (higher overrides lower on case-insensitive `name` collision) and indexes only `name`, `description`, `source`, and file path — **zero skill bodies are auto-loaded into agent context**.
  1. `repo` — `<repo>/.agents/skills`, `<repo>/.claude/skills`, `<repo>/.pi/skills`, `<repo>/.pr-shepherd/skills`
  2. `config` — custom paths listed in `[skills].skill_dirs` (or `--skill-dir` / `PR_SHEPHERD_SKILL_DIRS`)
  3. `user` — `~/.config/pr-shepherd/skills`
  4. `pi` — `<pi_agent_dir>/skills`, installed Pi `packages` (`git:` / `npm:` / local in `settings.json`, honoring `package.json` `pi.skills` and `<pkg>/skills`), and `<pi_agent_dir>/extensions/*/skills`
  5. `claude` — `~/.claude/skills` and enabled Claude Code plugins from `~/.claude/plugins/installed_plugins.json` (honoring `enabledPlugins` and `user`/`project` scopes)
- **Explicit lazy loading**: Full `SKILL.md` bodies are read from disk **only** for the 0, 1, or N skills you select when launching a run (via the TUI Fuzzy Skill Picker or `--skill` in the REPL).
- **Filtering & defaults**: Configure `[skills]` (`skill_dirs`, `skill_sources`, `enabled_skills`, `disabled_skills`) globally and `[repo."owner/repo"]` (`default_branch`, `enabled_skills`, `default_skills`) per repository in `config.toml`. Any `default_skills` appear pre-checked in the TUI Skill Picker and can be toggled before launching.

## Repos Hub (`w`), Skill Picker (`n`) & 6-Tab Repo Inspector

![PR Shepherd — Repos Hub & Live Repo Preview](screenshots/repos-hub.png)

Press **`w`** from the PR table to open the **Repos Hub** (watched repos with open PR count, CI health, active repo runs, spend, and a wide-terminal live preview of open PRs, recent runs, and discovered skills):

1. Press **`n`** on a repository to open the **Fuzzy Skill Picker** — type to filter by `name`, `description`, or `[source]`, press `Space` to toggle skills (`c` to clear), press `Enter` to confirm, and type your task prompt.
2. Press **`Enter`** on a repository to open the **6-tab Repo Inspector**:
   - **`1:PRs`** — Open PRs for this repo (`Enter` opens the PR Inspector; `Esc` returns here)
   - **`2:Runs & Report`** — Durable repo runs, structured Markdown report, and `PrFinding[]` list (`Enter`/`w` inline Q&A, `D` jump to file in `5:Changes`, `O` open in editor, `y`/`Y` copy Markdown, `n` new run, `X` delete run & worktree)
   - **`3:Approval`** — Parked `create_github_pr` draft with branch, commit message, title, body, and inline diff preview (`a` approve, `e` edit in `$EDITOR`, `x` reject with feedback)
   - **`4:Live`** — Streaming agent thinking, active tools, and transcript (`s` steer, `K` abort, `M` per-run model)
   - **`5:Changes`** — Isolated worktree diff vs `origin/<baseBranch>` (`w` unified/side-by-side, `!` open worktree shell)
   - **`6:Skills`** — Discovered skills for this repo with source pills (`Enter` launches a run with the selected skill)

## Isolated Worktrees & Approval-Gated PR Creation

Every repo run executes inside an isolated detached git worktree off `origin/<defaultBranch>` (`<worktreesDir>/<repo>-run-<id>`), leaving your main local checkout untouched. Active repo-run worktrees are protected during `gc` and removed cleanly when you delete a run (`X` or `delete-run <runId>`).

- Repo runs report structured summaries, Markdown reports, and findings via `record_repo_report`.
- When a repo agent makes code edits and wants to open a pull request, it calls `create_github_pr`, which **always parks behind a durable human approval gate** (`CreatePrApproval`). Only after you approve (`a` in `3:Approval` or `approve <runId>` in the REPL) does PR Shepherd commit any dirty edits, push the feature branch (refusing default/protected branches), and run `gh pr create`.
