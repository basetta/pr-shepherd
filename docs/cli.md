# CLI & REPL

[← Back to the README](../README.md) · [All documentation](README.md)

## One-Shot Commands

Run scriptable commands without launching the TUI or background poller:

```bash
pr-shepherd doctor [--json]               # Check repos, gh auth, SSH, and model probe
pr-shepherd status --json                 # Watched repos, PRs, findings, and approvals
pr-shepherd approvals --json              # Pending review, git push, and PR creation approvals
pr-shepherd gc --json                     # Prune orphaned PR & repo-run worktrees
pr-shepherd export 42 review-42.md        # Export PR findings & Q&A as Markdown
pr-shepherd skills [repo] [--json]        # List discovered SKILL.md skills (metadata-only)
pr-shepherd runs [repo] [--json]          # List repo-level agent runs, findings, and spend
pr-shepherd export-run run-abc123 out.md  # Export repo run report & findings as Markdown
```

<details>
<summary>All CLI flags & environment variables</summary>

| Flag | Environment Variable | Default | Description |
|---|---|---|---|
| `-h, --help` | — | — | Print CLI usage and options |
| `-v, --version` | — | — | Print version number |
| `-c, --config <path>` | `PR_SHEPHERD_CONFIG` | `$XDG_CONFIG_HOME/pr-shepherd/config.toml` | Path to TOML config file |
| `--init-config [path]` | — | `$XDG_CONFIG_HOME/pr-shepherd/config.toml` | Write a starter config file (`--force` to overwrite) |
| `-r, --repo <path>` | — | — | Local git repo path to watch (repeatable) |
| `--db <path>` | `PR_SHEPHERD_DB` | `.pr-shepherd/shepherd.sqlite` | SQLite database path |
| `--worktrees <dir>` | `PR_SHEPHERD_WORKTREES_DIR` | `.pr-shepherd/worktrees` | Directory for isolated PR & repo-run worktrees |
| `--comment` / `--no-comment` | `PR_SHEPHERD_POST_COMMENTS` (`0`/`1`) | `false` | Enable/disable approval-gated GitHub commenting |
| `--auto-review` / `--no-auto-review` | `PR_SHEPHERD_AUTO_REVIEW` (`0`/`1`) | `true` | Auto-review new PRs or track them as queued |
| `--poll-ms <ms>` | `PR_SHEPHERD_POLL_MS` | `60000` | GitHub PR polling interval in ms |
| `--max-concurrency <n>` | `PR_SHEPHERD_MAX_CONCURRENCY` | `3` | Max concurrent active PR reviews |
| `--include-drafts` | `PR_SHEPHERD_INCLUDE_DRAFTS=1` | `false` | Also track and review draft PRs |
| `--notify` | `PR_SHEPHERD_NOTIFY=1` | `false` | Enable desktop + bell notifications |
| `--model <provider>/<id>` | `PR_SHEPHERD_PROVIDER` / `PR_SHEPHERD_MODEL` | auto-detected | Override default model |
| `--thinking <level>` | `PR_SHEPHERD_THINKING_LEVEL` | — | Reasoning effort (`off`..`max`) |
| `--max-cost-per-pr <usd>` | `PR_SHEPHERD_MAX_COST_PER_PR` | — | Cap cumulative USD spend per PR conversation |
| `--max-cost-per-run <usd>` | `PR_SHEPHERD_MAX_COST_PER_RUN` | — | Cap cumulative USD spend per repo-level agent run |
| `--max-daily-cost <usd>` | `PR_SHEPHERD_MAX_DAILY_COST` | — | Cap cumulative USD spend per UTC day |
| `--max-session-cost <usd>` | `PR_SHEPHERD_MAX_SESSION_COST` | — | Cap cumulative USD spend across the session |
| `--pi-agent-dir <dir>` | `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi config/auth directory |
| `--skill-dir <dir>` | `PR_SHEPHERD_SKILL_DIRS` | — | Additional `SKILL.md` directories to scan (repeatable / colon-separated) |
| `--skip-preflight` | — | `false` | Skip interactive startup preflight prompt |
| `--repl` | — | `false` | Launch in line-based REPL instead of TUI |
| — | `PR_SHEPHERD_EDITOR` | `$VISUAL` / `$EDITOR` / `cursor` / `code` / `vi` | Editor used for `O` (open finding `file:line`) |
| — | `PR_SHEPHERD_NO_UPDATE_CHECK` | `0` | Set to `1` to disable the daily background update check on startup |
| — | `PR_SHEPHERD_APPROVAL_TTL_MS` | `86400000` (24h) | Timeout for parked approvals |

</details>

<details>
<summary>REPL commands (<code>:</code> in TUI or <code>--repl</code>) &amp; finding repos to watch</summary>

```text
ui / tui                                    Open interactive TUI
doctor [--json]                             Run startup preflight checks
repos | add-repo <path> | remove-repo <id>  Manage watched local repos
skills [repo]                               List discovered SKILL.md skills with source & description
run <repo> [--skill <n>]... [prompt]        Start an isolated repo-level agent run
runs [repo] | show-run <runId>              List repo runs or inspect summary, findings & approval
steer-run <runId> <msg> | answer-run <runId> <id> <reply> | abort-run <runId>
export-run <runId> [file.md]                Export repo run report & findings as Markdown
delete-run <runId>                          Abort and delete a repo run + its isolated worktree
list | show <pr> | watch <pr> | open <pr>   Inspect tracked PRs
poll | review <pr> | abort <pr> | reset <pr> Control polling, runs, and worktrees
answer <pr> <findingId> <reply>             Answer/ask about a finding
steer <pr> <msg> | fork <pr> <question>     Guide agent or run side investigation
diff <pr> | ci <pr> | fix-ci <pr>           Inspect changes & CI logs
comments <pr> | export <pr> [file.md]       View GitHub comments or export Markdown
approvals | approve <id> | reject <id> [fb] Decide parked review/push/PR-creation approvals
approve-pr <pr> [comment]                   Directly approve PR on GitHub
draft-review <pr> [f-N] [instruction]       Draft an approval-gated GitHub review
rebase <pr> [branch] [--agent-on-conflict]  Rebase PR & force-push with lease
merge <pr> [--squash|--rebase|--merge] [--auto] [--delete-branch]
close <pr> [comment] [--delete-branch]      Close PR on GitHub
models [filter] | model [pr] <prov>/<id>    View or switch models
thinking [off|minimal|low|medium|high|xhigh|max|default]
budget [session=N daily=N pr=N run=N|clear] Show or live-update USD spend caps
config [comments on|off|init]               Show config, toggle comments, or init config.toml
gc | agents | events [n] | tasks | usage | quit
```

Find repos with open PRs waiting for your review using `gh`:

```bash
gh search prs --state=open --review-requested=@me --limit 100 --json repository \
  --jq 'group_by(.repository.nameWithOwner) | map({repo: .[0].repository.nameWithOwner, count: length}) | sort_by(-.count)'
```

</details>
