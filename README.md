# PR Shepherd

A stateful, local AI pull-request review and fix shepherd built on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) and Node.js SQLite.

Each open pull request gets its own persistent conversation thread and isolated git worktree. Conversations, findings, pending approvals, and model selections survive crashes and restarts in `.pr-shepherd/shepherd.sqlite`.

![PR Shepherd — PR Table & Live Activity](docs/screenshots/pr-table.png)

## Features

- **Durable per-PR conversations**: Reviews persist across force-pushes and new commits — the agent reviews incremental diffs, avoids re-raising resolved findings, and resumes cleanly after restarts.
- **Human-gated external actions**: Posting GitHub reviews (`post_github_review`, including inline line-level comments) and pushing commits (`push_pr_changes`, including `--force-with-lease` after rebases) park on durable approval gates until you approve, edit in `$EDITOR`, or reject with feedback. Direct `git push` via `bash` is blocked.
- **Structured Findings & Q&A**: Track findings (`critical`, `major`, `minor`, `question`) with inline `Your reply:` / `Agent reply:` threads directly in the Findings pane. Answering one finding evaluates all open findings/questions on the PR and can resolve/dismiss any addressed item.
- **Isolated PR worktrees**: Each tracked PR runs in its own worktree under `.pr-shepherd/worktrees/`, automatically stashing dirty edits before checkout updates and cleaning up worktrees when PRs close or merge.
- **CI inspection & fixing**: Polls PR check rollups, fetches failing GitHub Actions job logs, and lets you hand failing CI logs directly to the PR agent.
- **Rebase & merge lifecycle**: Rebase PRs onto `main`/`master` (or any target branch) with `--force-with-lease`, hand merge conflicts to the agent (`rebase_pr` + `push_pr_changes`), merge (`squash` / `rebase` / `merge`, `--auto`, `--delete-branch`), or close PRs directly from the TUI or REPL.
- **Repo guidelines injection**: Automatically loads `.pr-shepherd.md`, `AGENTS.md`, `CLAUDE.md`, and `.github/AGENTS.md` from each PR's worktree into the reviewer context.
- **Multi-provider models & cost tracking**: Loads custom proxy providers and OAuth/API credentials from `~/.pi/agent/` (`models.json`, `settings.json`, `auth.json`) as well as standard provider env vars, with per-PR and global model switching plus usage/cost tracking.

## Prerequisites

- **Node.js 24+** (uses native TypeScript execution and `node:sqlite`)
- **Git** and authenticated **GitHub CLI (`gh`)** (`gh auth status`)
- **LLM credentials** via `~/.pi/agent/` (`settings.json` / `models.json` / `auth.json`) or an environment variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`)

## Quick Start

```bash
npm install

# Start interactive TUI watching one or more local git repositories
npm start -- --repo /path/to/your/repo

# Watch multiple repos with a custom concurrency limit and bell notifications
npm start -- --repo /path/to/repo-a --repo /path/to/repo-b --max-concurrency 3 --notify

# Start directly in line-based command REPL instead of TUI
npm start -- --repl
```

### Global CLI Install

To run `pr-shepherd` from any directory without `cd`ing into this repo:

```bash
npm link
pr-shepherd --help
pr-shepherd --repo /path/to/your/repo

# One-shot scriptable commands (no TUI/poller startup)
pr-shepherd status --json
pr-shepherd approvals --json
pr-shepherd gc --json
pr-shepherd export 42 review-42.md
```

Once running, watched repositories are stored durably in `.pr-shepherd/shepherd.sqlite` — subsequent runs (`npm start`) automatically resume watching them.

## Configuration (`config.toml`)

PR Shepherd automatically loads a TOML configuration file from **`$XDG_CONFIG_HOME/pr-shepherd/config.toml`** (defaulting to `~/.config/pr-shepherd/config.toml` when `XDG_CONFIG_HOME` is unset), or from an explicit `--config <path>` / `PR_SHEPHERD_CONFIG`.

Generate a starter config file at `$XDG_CONFIG_HOME/pr-shepherd/config.toml`:

```bash
npm start -- --init-config
```

Example `config.toml`:

```toml
# SQLite database and isolated PR worktrees location (supports ~/ and relative paths)
db_path = "~/.local/share/pr-shepherd/shepherd.sqlite"
worktrees_dir = "~/.local/share/pr-shepherd/worktrees"

# Set to false for local-only reviews (disables post_github_review drafts/comments)
post_comments = true

poll_interval_ms = 60000
approval_ttl_ms = 86400000
include_drafts = false
max_concurrent_reviews = 3
notify = false

# Default model, reasoning effort, and curated models pinned to the top of the `m` picker
model = "my-proxy/anthropic--claude-4.6-sonnet"
thinking_level = "medium"   # off | minimal | low | medium | high | xhigh | max
enabled_models = [
  "my-proxy/anthropic--claude-4.6-sonnet",
  "anthropic/claude-sonnet-5-5",
]
# pi_agent_dir = "~/.pi/agent"

repos = [
  "/path/to/local/git/repo",
]

# Optional: selective PR watching & auto-review filters
[filters]
auto_review = true   # set false to track PRs as queued and review on demand (r / review <pr>)
ignore_authors = ["dependabot[bot]", "renovate[bot]"]
# include_authors = []
# include_labels = []
ignore_labels = ["wip", "do-not-review"]

# Optional: per-repository overrides (model, thinking_level, post_comments, filters)
[repo."acme/critical-api"]
model = "anthropic/claude-opus-4-6"
thinking_level = "high"
post_comments = false
[repo."acme/critical-api".filters]
auto_review = true
include_labels = ["needs-review"]

# Optional: define custom OpenAI/Anthropic/Gemini-compatible providers directly in config.toml
[providers.my-proxy]
base_url = "https://llm-proxy.example.com/v1"
api_key = "MY_PROXY_API_KEY"   # env var name (checked first) or literal key
api = "openai-completions"     # openai-completions | openai-responses | anthropic-messages | google-generative-ai

[[providers.my-proxy.models]]
id = "anthropic--claude-4.6-sonnet"
name = "Claude 4.6 Sonnet"
api = "anthropic-messages"     # optional per-model API override
reasoning = true
context_window = 200000
max_tokens = 16384
# cost = { input = 3, output = 15, cache_read = 0.3, cache_write = 3.75 }  # optional; auto-inferred if omitted
```

You can also toggle GitHub PR commenting live at any time via `C` in the TUI or `config comments on|off` in the REPL (persisted in SQLite). Precedence is **CLI flags > Environment variables > `config.toml` > Defaults**. If you customize `db_path` without setting `worktrees_dir`, worktrees are placed in a `worktrees/` folder next to your SQLite DB.

## CLI Options & Environment Variables

| Flag | Environment Variable | Default | Description |
|---|---|---|---|
| `--help, -h` | — | — | Print CLI usage and options |
| `--config, -c <path>` | `PR_SHEPHERD_CONFIG` | `$XDG_CONFIG_HOME/pr-shepherd/config.toml` | Path to TOML config file |
| `--init-config [path]` | — | `$XDG_CONFIG_HOME/pr-shepherd/config.toml` | Write a starter TOML config file (add `--force` to overwrite) |
| `--repo, -r <path>` | — | — | Local git repo path to watch (repeatable) |
| `--db <path>` | `PR_SHEPHERD_DB` | `.pr-shepherd/shepherd.sqlite` | SQLite database path |
| `--worktrees <dir>` | `PR_SHEPHERD_WORKTREES_DIR` | `.pr-shepherd/worktrees` | Directory for isolated PR git worktrees |
| `--no-comment` / `--comment` | `PR_SHEPHERD_POST_COMMENTS` (`0`/`1`) | `true` | Disable or enable GitHub PR review commenting (`post_github_review`) |
| `--poll-ms <ms>` | `PR_SHEPHERD_POLL_MS` | `60000` | GitHub PR polling interval in ms |
| `--max-concurrency <n>` | `PR_SHEPHERD_MAX_CONCURRENCY` | `3` | Max concurrent active PR reviews |
| `--include-drafts` | `PR_SHEPHERD_INCLUDE_DRAFTS=1` | `false` | Also track and review draft PRs |
| `--no-auto-review` / `--auto-review` | `PR_SHEPHERD_AUTO_REVIEW` (`0`/`1`) | `true` | Track PRs as queued without auto-submitting reviews until requested |
| `--notify` | `PR_SHEPHERD_NOTIFY=1` | `false` | Ring terminal bell when new approvals arrive |
| `--model <provider>/<id>` | `PR_SHEPHERD_PROVIDER` / `PR_SHEPHERD_MODEL` | auto-detected | Override default model |
| `--thinking <level>` | `PR_SHEPHERD_THINKING_LEVEL` | — | Set reasoning effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) |
| `--pi-agent-dir <dir>` | `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Directory containing Pi `settings.json` / `models.json` / `auth.json` |
| `--repl` | — | `false` | Launch in text REPL mode instead of TUI |
| — | `PR_SHEPHERD_APPROVAL_TTL_MS` | `86400000` (24h) | Timeout for parked review/push approvals |

## Interactive TUI

The TUI opens to a live PR table and switches into a 5-tab PR inspector (`Enter`):

1. **`1:Findings`** — Structured findings list + scrollable detail box with `Your reply:` and `Agent reply:`
2. **`2:Approval`** — Parked GitHub review (including inline comments) or git push / force-push preview (`e` edits in `$EDITOR`)
3. **`3:Live`** — Streaming agent thinking, active tool calls, and compact conversation transcript
4. **`4:Changes`** — Unpushed agent commits and colorized worktree `git diff`
5. **`5:CI`** — Check statuses and failing GitHub Actions job logs (`w` sends failures to the agent)

### Screenshots

#### Findings Inspector & Inline Q&A (`1:Findings`)

Answer a finding or ask a clarifying question directly from the Findings tab — the agent's reply renders right at the top of the finding card and scrolls with `Space` / `u`.

![PR Shepherd — Findings Inspector & Inline Q&A](docs/screenshots/pr-findings.png)

#### Human-Gated Review Approval (`2:Approval`)

Every `post_github_review` (including inline file/line comments) and `push_pr_changes` (including `--force-with-lease` after rebases) pauses on a durable approval gate. Press `a` to approve, `e` to edit in `$EDITOR`, or `x` to reject with feedback.

![PR Shepherd — Human-Gated GitHub Review Approval](docs/screenshots/pr-approval.png)

#### Agents & Cost Dashboard (`g`)

Monitor concurrent active agents, parked approvals, elapsed time, and per-PR / session token and cost totals in real time.

![PR Shepherd — Agents & Cost Dashboard](docs/screenshots/agents-dashboard.png)

### Keybindings

| Keys | Action |
|---|---|
| `↑` / `↓` (or `j` / `k`) | Navigate PR table, findings list, or scroll views |
| `Enter` / `→` | Inspect selected PR (in Findings tab: reply / ask question on selected finding) |
| `Esc` / `←` / `b` | Back to PR table (or clear search / close modal) |
| `Tab` / `1`–`5` | Switch inspector tabs (`Findings` / `Approval` / `Live` / `Changes` / `CI`) |
| `PgUp` / `PgDn` (`u` / `Space`, `[` / `]`) | Scroll finding detail/reply, approval draft, diff, CI logs, events, or transcript |
| `d` | Cycle finding status (`open` → `dismissed` → `resolved`) |
| `a` / `e` / `x` | Approve parked review/push (or approve PR on GitHub) / Edit parked approval in `$EDITOR` / Reject with feedback |
| `U` / `G` / `c` | Rebase PR onto `main`/`master` (with confirmation prompt) / Merge PR / Close PR |
| `K` / `X` | Abort active agent run or parked approval / Discard uncommitted worktree edits |
| `D` / `i` | Jump directly to Changes diff / Refresh & view CI checks |
| `s` / `f` / `r` / `o` | Steer agent / Fork isolated question / Re-run review / Open PR in browser |
| `g` / `L` / `N` / `C` | Agents & Cost dashboard / Event log drawer / Toggle bell / Toggle GitHub PR commenting |
| `v` / `/` | Cycle filter (`all` → `attention` → `active` → `ci-fail` → `ready` → `bots`) / Live search |
| `+` / `-` / `p` | Add watched repo / Remove watched repo / Poll now |
| `m` / `M` | Pick model (`m`: global default, `M`: selected PR only) |
| `:` / `?` / `q` | Switch to REPL / Help overlay / Quit cleanly |

## REPL Commands

Press `:` in the TUI or start with `--repl` to run commands directly:

```text
ui / tui                                    Open interactive TUI
repos | add-repo <path> | remove-repo <id>  Manage watched local repos
list | show <pr> | watch <pr> | open <pr>   Inspect tracked PRs
poll | review <pr> | abort <pr> | reset <pr> Control polling, runs, and worktrees
answer <pr> <findingId> <reply>             Answer/ask about a finding
steer <pr> <msg> | fork <pr> <question>     Guide agent or run side investigation
diff <pr> | ci <pr> | fix-ci <pr>           Inspect agent changes & CI logs
approvals | approve <id> | reject <id> [fb] Decide parked review/push approvals
approve-pr <pr> [comment]                   Directly approve PR on GitHub
rebase <pr> [branch] [--agent-on-conflict]  Rebase PR onto base/main/master & force-push with lease
merge <pr> [--squash|--rebase|--merge] [--auto] [--delete-branch]
close <pr> [comment] [--delete-branch]      Close PR on GitHub
models [filter] | model [pr] <prov>/<id>    View or switch models
config [comments on|off|init]               Show config, toggle PR commenting, or write config.toml
agents | events [n] | tasks | usage | quit  Diagnostics & session summary
```

## Discovering Which Repos to Monitor

Use `gh search prs` to find repositories with open PRs needing your attention:

```bash
# Repos with open PRs waiting for your review
gh search prs --state=open --review-requested=@me --limit 100 --json repository \
  --jq 'group_by(.repository.nameWithOwner) | map({repo: .[0].repository.nameWithOwner, count: length}) | sort_by(-.count)'

# Exclude bot PRs (human PRs only)
gh search prs --state=open --review-requested=@me --limit 100 --json repository,author \
  --jq '[.[] | select(.author.is_bot == false)] | group_by(.repository.nameWithOwner) | map({repo: .[0].repository.nameWithOwner, count: length}) | sort_by(-.count)'

# Open PRs authored by you
gh search prs --state=open --author=@me --limit 50 --json repository,number,title \
  --jq '.[] | "\(.repository.nameWithOwner)#\(.number)  \(.title)"'
```

## Project Structure

```text
src/
  cli.ts         Executable entry point (`pr-shepherd`), CLI startup, and command REPL
  tui.ts         Public barrel re-exporting `src/tui/`
  tui/           Full-screen terminal UI (ANSI utils, pure view renderers, terminal controller)
  shepherd.ts    Durable harness orchestration, PR lifecycle actions, approvals, usage stats
  extension.ts   Public barrel re-exporting `src/extension/`
  extension/     Pi Durable extension (bash guards, prompts, reviewer tools, PR poller)
  git.ts         Git & GitHub CLI adapter (worktrees, diffs, CI logs, reviews, rebase, merge)
  state.ts       Durable document schemas and approval/poller signal tokens
  config.ts      CLI/env/TOML parsing, filter rules, and multi-provider model discovery
  pi-models.ts   Loader for ~/.pi/agent/models.json, settings.json, auth.json, and pricing fallback
  notify.ts      Native macOS (osascript) & Linux (notify-send) desktop notifications
test/
  helpers.ts     Shared git repo and async polling fixtures
  config.test.ts Config TOML, filter rules, thinking level, and Pi models.json tests
  git.test.ts    Subprocess timeouts, CI log helpers, bash guards, and desktop notifications
  findings.test.ts Finding Q&A, cross-resolution, and fix/push gating tests
  rebase-push.test.ts Real git rebase and force-with-lease push approval tests
  poller.test.ts Poller eviction protection, comment delta detection, filters, and worktree GC
  shepherd.test.ts Core durable workflow, crash/restart, approvals, and local-only mode tests
  tui.test.ts    Deterministic ANSI and pure TUI view renderer tests
tools/
  generate-screenshots.ts  Captures Retina PNG screenshots of the live TUI with demo data
```

## Development

```bash
npm run check         # Run lint + typecheck + tests
npm run lint          # Run Biome linter
npm run format        # Format code with Biome
npm run typecheck
npm test
npm run screenshots   # Regenerate docs/screenshots/*.png via headless Chrome/Chromium
```
