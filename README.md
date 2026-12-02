# PR Shepherd

A stateful, local AI pull-request review and fix shepherd built on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) and Node.js SQLite.

Each open pull request gets its own persistent conversation thread and isolated git worktree. Conversations, findings, pending approvals, and model selections survive crashes and restarts in `.pr-shepherd/shepherd.sqlite`.

![PR Shepherd — PR Table & Live Activity](docs/screenshots/pr-table.png)

## Features

- **Durable per-PR conversations**: Reviews persist across force-pushes and new commits — the agent reviews incremental diffs, avoids re-raising resolved findings, and resumes cleanly after restarts.
- **Local-only by default & human-gated external actions**: By default (`post_comments = false`), reviews stay strictly local in `1:Findings` and agents never draft or post GitHub comments. When enabled (`--comment`, `post_comments = true`, or `C` in the TUI), posting GitHub reviews (`post_github_review`, including inline line-level comments) and pushing commits (`push_pr_changes`, including `--force-with-lease` after rebases) always park on durable approval gates until you approve, edit in `$EDITOR`, or reject with feedback. Direct `git push` and mutating `gh` commands via `bash` are blocked.
- **Structured Findings & Q&A**: Track findings (`critical`, `major`, `minor`, `question`) with inline `Your reply:` / `Agent reply:` threads directly in the Findings pane. Answering one finding evaluates all open findings/questions on the PR and can resolve/dismiss any addressed item.
- **Interactive filtering, status & live token search**: Filter PRs via numbered pills (`1`–`7`), cycle exact review status (`t`) or repository (`R`), sort by age/activity/findings/status (`S`), and live-filter as you type (`/`) with tokens (`status:`, `repo:`, `@author`, `ci:`, `label:`, `is:draft|bot|human|unread|stalled`, `-negate`).
- **GitHub comments & unread detection**: Polls comment and review counts even when the HEAD SHA hasn't changed, flags unread `[💬 new]` PRs in the table & Attention filter, and displays issue comments, reviews, and inline threads in the `6:Comments` tab.
- **Isolated PR worktrees**: Each tracked PR runs in its own worktree under `.pr-shepherd/worktrees/`, automatically stashing dirty edits before checkout updates and cleaning up worktrees when PRs close or merge.
- **CI inspection & fixing**: Polls PR check rollups, fetches failing GitHub Actions job logs, and lets you hand failing CI logs directly to the PR agent.
- **Rebase & merge lifecycle**: Rebase PRs onto `main`/`master` (or any target branch) with `--force-with-lease`, hand merge conflicts to the agent (`rebase_pr` + `push_pr_changes`), merge (`squash` / `rebase` / `merge`, `--auto`, `--delete-branch`), or close PRs directly from the TUI or REPL.
- **Startup preflight & `doctor`**: Verifies watched repo paths/remotes, `gh` CLI auth, SSH git access, AI model credentials, proxy endpoint reachability, and a live completion check before startup (`pr-shepherd doctor [--json]`).
- **Repo guidelines injection**: Automatically loads `.pr-shepherd.md`, `AGENTS.md`, `CLAUDE.md`, and `.github/AGENTS.md` from each PR's worktree into the reviewer context.
- **Multi-provider models, reasoning & cost tracking**: Loads custom proxy providers and OAuth/API credentials from `~/.pi/agent/` (`models.json`, `settings.json`, `auth.json`) as well as standard provider env vars, with per-PR and global model switching, live thinking-level cycling (`T`), native desktop notifications (`N`), and usage/cost tracking.

## Prerequisites

- **Node.js 24+** (uses native TypeScript execution and `node:sqlite`)
- **Git** and authenticated **GitHub CLI (`gh`)** (`gh auth status`)
- **LLM credentials** via `~/.pi/agent/` (`settings.json` / `models.json` / `auth.json`) or an environment variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`)

## Quick Start

### Install via Homebrew (macOS / Linux)

```bash
brew tap basetta/tap
brew install pr-shepherd

# Or in a single command:
brew install basetta/tap/pr-shepherd
```

Homebrew automatically installs Node.js and the GitHub CLI (`gh`) and pins `pr-shepherd` to Homebrew's Node runtime so it works even if your shell uses an older Node version via `nvm`/`fnm`.

Upgrade later with:

```bash
brew upgrade pr-shepherd
```

### Run from Source

```bash
npm install

# Start interactive TUI watching one or more local git repositories
npm start -- --repo /path/to/your/repo

# Watch multiple repos with a custom concurrency limit and bell notifications
npm start -- --repo /path/to/repo-a --repo /path/to/repo-b --max-concurrency 3 --notify

# Start directly in line-based command REPL instead of TUI
npm start -- --repl
```

### Global CLI Install (from Source)

To run `pr-shepherd` from any directory using your local checkout:

```bash
npm run build
npm link
pr-shepherd --version
pr-shepherd --help
pr-shepherd --repo /path/to/your/repo

# One-shot scriptable commands (no TUI/poller startup)
pr-shepherd doctor [--json]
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

# Local-only reviews by default (disables post_github_review). Set to true to enable approval-gated GitHub comments.
post_comments = false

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

# Optional: per-repository overrides (model, thinking_level, post_comments, review_prompt, filters)
[repo."acme/critical-api"]
model = "anthropic/claude-opus-4-6"
thinking_level = "high"
post_comments = false
# review_prompt_file = "~/.config/pr-shepherd/critical-api.md"
# review_prompt = "Focus on authz boundaries and backwards compatibility."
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

You can also drop custom review instructions in **`~/.config/pr-shepherd/prompt.md`** (auto-loaded when present) or set top-level / per-repo `review_prompt` or `review_prompt_file` in `config.toml` — these are appended as a `custom_review_instructions` section in the reviewer's system prompt.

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
| `--comment` / `--no-comment` | `PR_SHEPHERD_POST_COMMENTS` (`0`/`1`) | `false` | Enable or disable approval-gated GitHub PR review commenting (`post_github_review`) |
| `--poll-ms <ms>` | `PR_SHEPHERD_POLL_MS` | `60000` | GitHub PR polling interval in ms |
| `--max-concurrency <n>` | `PR_SHEPHERD_MAX_CONCURRENCY` | `3` | Max concurrent active PR reviews |
| `--include-drafts` | `PR_SHEPHERD_INCLUDE_DRAFTS=1` | `false` | Also track and review draft PRs |
| `--no-auto-review` / `--auto-review` | `PR_SHEPHERD_AUTO_REVIEW` (`0`/`1`) | `true` | Track PRs as queued without auto-submitting reviews until requested |
| `--notify` | `PR_SHEPHERD_NOTIFY=1` | `false` | Ring terminal bell when new approvals arrive |
| `--model <provider>/<id>` | `PR_SHEPHERD_PROVIDER` / `PR_SHEPHERD_MODEL` | auto-detected | Override default model |
| `--thinking <level>` | `PR_SHEPHERD_THINKING_LEVEL` | — | Set reasoning effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) |
| `--pi-agent-dir <dir>` | `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Directory containing Pi `settings.json` / `models.json` / `auth.json` |
| `--skip-preflight` | — | `false` | Skip interactive startup preflight prompt on auth/repo/model errors |
| `--repl` | — | `false` | Launch in text REPL mode instead of TUI |
| — | `PR_SHEPHERD_EDITOR` | `$VISUAL` / `$EDITOR` / `cursor` / `code` / `vi` | Editor used when opening a finding's `file:line` (`O` in TUI) |
| — | `PR_SHEPHERD_APPROVAL_TTL_MS` | `86400000` (24h) | Timeout for parked review/push approvals |

## Interactive TUI

The TUI opens to a live, responsive PR table (with color-coded PR `AGE`, `[DRAFT]`/`[💬 new]` badges, and an interactive filter bar) and switches into a 6-tab PR inspector (`Enter`):

1. **`1:Findings`** — Structured findings list + scrollable detail box with `Your reply:` and `Agent reply:` (`O` opens `file:line` in your editor, `y` copies Markdown, `P` drafts a focused GitHub comment)
2. **`2:Approval`** — Parked GitHub review (including inline comments) or git push / force-push preview (`e` edits in `$EDITOR`, `y` copies draft)
3. **`3:Live`** — Streaming agent thinking, active tool calls, and compact conversation transcript
4. **`4:Changes`** — Full colorized PR diff (`base..head`, omitting noisy lockfiles) and local unpushed agent edits — press `v` to toggle between **PR Diff** and **Agent Edits**
5. **`5:CI`** — Check statuses and failing GitHub Actions job logs (`w` sends failures to the agent)
6. **`6:Comments`** — GitHub issue comments, reviews, and inline review threads (`6` refreshes)

Press `?` from any screen to open the **floating Help window** with grouped shortcuts, search syntax, and scrolling.

### Filtering, Status, Sorting & Live Search

Above the PR table sits an always-visible filter bar with live counts and active chips:

- **Quick filter pills (`1`–`7`, or `Tab` / `Shift+Tab` / `v`)**: `1:All`, `2:Attn` (approvals, CI failures, open findings, unread comments, stalled reviews), `3:Active`, `4:CI-Fail`, `5:Ready`, `6:Human` (hides Renovate/Dependabot), `7:Bots`.
- **Status filter (`t`)**: Cycle exact review status (`all` → `working` → `approval` → `reviewing` → `reviewed` → `approved` → `queued`), shown as a color-coded `[t:<status>]` chip.
- **Repository filter (`R`) & Sorting (`S`)**: Filter by watched repo (`[R:<repo>]`) and cycle sort order (`default` → `updated` → `oldest` → `newest` → `findings` → `status`).
- **Live token search (`/`)**: Filters as you type (`Ctrl+U` clears, `Esc` restores prior query). Supports negation (`-renovate`, `-is:bot`) and structured tokens:
  - `status:` / `st:` (`working`, `approval`, `reviewing`, `reviewed`, `approved`, `queued`)
  - `repo:` and `author:` / `@username`
  - `ci:` (`pass`, `fail`, `pending`) and `label:`
  - `is:` (`draft`, `bot`, `human`, `unread`, `approved`, `stalled`, `open`, `findings`)
- **`Esc` cascade**: First `Esc` clears search; next `Esc` resets filter pill, status, and repo filters back to `all`.

### Screenshots

#### Findings Inspector & Inline Q&A (`1:Findings`)

Answer a finding or ask a clarifying question directly from the Findings tab — the agent's reply renders right at the top of the finding card and scrolls with `Space` / `u`.

![PR Shepherd — Findings Inspector & Inline Q&A](docs/screenshots/pr-findings.png)

#### Human-Gated Review Approval (`2:Approval`)

Every `post_github_review` (including inline file/line comments) and `push_pr_changes` (including `--force-with-lease` after rebases) pauses on a durable approval gate. Press `a` to approve, `e` to edit in `$EDITOR`, or `x` to reject with feedback.

![PR Shepherd — Human-Gated GitHub Review Approval](docs/screenshots/pr-approval.png)

#### Agents & Cost Dashboard (`g`)

Monitor concurrent active agents, concurrency slots (`Slots:N/max`), parked approvals, stalled/retrying runs, turn counts, live step activity, elapsed time, and per-PR / session token and cost totals in real time. Cycle `Tab` / `v` between `running`, `attention`, and `all`, and press `Enter` on a stalled agent to jump in and restart its review.

![PR Shepherd — Agents & Cost Dashboard](docs/screenshots/agents-dashboard.png)

#### Floating Help Window (`?`)

Press `?` from any screen to open the centered, context-aware Help overlay with grouped shortcuts, live search syntax, and scrolling on compact terminals.

![PR Shepherd — Floating Help Window](docs/screenshots/help-modal.png)

### Keybindings

| Keys | Action |
|---|---|
| `↑` / `↓` (or `j` / `k`) | Navigate PR table, findings list, or scroll views (including floating help) |
| `Enter` / `→` | Inspect selected PR (`Enter` also starts review on idle `REVIEWING` / stalled PRs; in Findings tab: reply / ask question) |
| `Esc` / `←` / `b` / `q` | Back to previous view (in PR table, `Esc` clears search first, then resets all filters) |
| `Tab` / `1`–`6` | Switch inspector tabs (`Findings` / `Approval` / `Live` / `Changes` / `CI` / `Comments`) |
| `PgUp` / `PgDn` (`u` / `Space`, `[` / `]`) | Scroll finding detail/reply, approval draft, diff, CI logs, comments, events, or transcript |
| `1`–`7` / `Tab` / `Shift+Tab` / `v` | Filter PR table (`All` / `Attn` / `Active` / `CI-Fail` / `Ready` / `Human` / `Bots`) |
| `t` / `R` / `S` / `/` | Cycle status filter / Cycle repo filter / Cycle sort / Live token search |
| `d` / `O` | Cycle finding status (`open` → `dismissed` → `resolved`) / Open finding `file:line` (or PR worktree) in `$EDITOR` / Cursor |
| `y` / `Y` | Copy selected finding Markdown, approval draft, or PR URL / Copy full PR review Markdown to clipboard |
| `P` | Draft an approval-gated GitHub review (for selected finding in `1:Findings`, or the whole PR) even when `post_comments = false` |
| `a` / `e` / `x` | Approve parked review/push (or approve PR on GitHub) / Edit parked approval in `$EDITOR` / Reject with feedback |
| `U` / `G` / `c` | Rebase PR onto `main`/`master` (with confirmation prompt) / Merge PR / Close PR |
| `K` / `X` | Abort active agent run or parked approval / Discard uncommitted worktree edits |
| `D` / `v` / `i` | Jump directly to Changes diff (`v` toggles PR Diff vs Agent Edits) / Refresh & view CI checks (`w` in CI tab fixes CI) |
| `s` / `f` / `r` / `o` | Steer agent / Fork isolated question / Re-run review / Open PR in browser |
| `g` / `L` / `N` / `C` / `T` | Agents & Cost dashboard / Event log / Toggle desktop & bell notifications / Toggle GitHub comments / Cycle thinking level |
| `+` / `-` / `p` | Add watched repo / Remove watched repo / Poll now |
| `m` / `M` | Pick model (`m`: global default, `M`: selected PR only) |
| `:` / `?` / `Ctrl+C` | Switch to REPL / Floating Help window / Quit cleanly (press twice within 2s while agents are working) |

## REPL Commands

Press `:` in the TUI or start with `--repl` to run commands directly:

```text
ui / tui                                    Open interactive TUI
doctor [--json]                             Run startup preflight checks (repos, gh, SSH, model)
repos | add-repo <path> | remove-repo <id>  Manage watched local repos
list | show <pr> | watch <pr> | open <pr>   Inspect tracked PRs
poll | review <pr> | abort <pr> | reset <pr> Control polling, runs, and worktrees
answer <pr> <findingId> <reply>             Answer/ask about a finding
steer <pr> <msg> | fork <pr> <question>     Guide agent or run side investigation
diff <pr> | ci <pr> | fix-ci <pr>           Inspect agent changes & CI logs
comments <pr> | export <pr> [file.md]       View GitHub comments or export review Markdown
approvals | approve <id> | reject <id> [fb] Decide parked review/push approvals
approve-pr <pr> [comment]                   Directly approve PR on GitHub
draft-review <pr> [f-N] [instruction]       Draft an approval-gated GitHub review (even with post_comments=false)
rebase <pr> [branch] [--agent-on-conflict]  Rebase PR onto base/main/master & force-push with lease
merge <pr> [--squash|--rebase|--merge] [--auto] [--delete-branch]
close <pr> [comment] [--delete-branch]      Close PR on GitHub
models [filter] | model [pr] <prov>/<id>    View or switch models
thinking [off|minimal|low|medium|high|xhigh|max|default]  View or switch reasoning effort
config [comments on|off|init]               Show config & sources, toggle PR commenting, or write config.toml
gc | agents | events [n] | tasks | usage | quit  Worktree GC, diagnostics & session summary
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
  preflight.ts   Startup & `doctor` checks (repos, gh auth, SSH git auth, AI endpoint/live probe)
  export.ts      Markdown PR review & findings Q&A exporter
  pi-models.ts   Loader for ~/.pi/agent/models.json, settings.json, auth.json, and pricing fallback
  notify.ts      Native macOS (osascript) & Linux (notify-send) desktop notifications
test/
  helpers.ts     Shared git repo and async polling fixtures
  cli.test.ts    One-shot CLI commands (`doctor`, `status`, `approvals`, `gc`, `export`) & preflight tests
  config.test.ts Config TOML, filter rules, thinking level, and Pi models.json tests
  git.test.ts    Subprocess timeouts, CI log helpers, bash guards, and desktop notifications
  findings.test.ts Finding Q&A, cross-resolution, and fix/push gating tests
  rebase-push.test.ts Real git rebase and force-with-lease push approval tests
  poller.test.ts Poller eviction protection, comment delta detection, filters, and worktree GC
  shepherd.test.ts Core durable workflow, crash/restart, approvals, and local-only mode tests
  tui.test.ts    Deterministic ANSI and pure TUI view renderer tests
tools/
  generate-screenshots.ts    Captures Retina PNG screenshots of the live TUI with demo data
  render-homebrew-formula.ts Renders Formula/pr-shepherd.rb for GitHub Release tarballs
```

## Development

```bash
npm run check         # Run lint + typecheck + tests
npm run build         # Compile src/ -> dist/cli.js (used by npm pack & Homebrew)
npm run lint          # Run Biome linter
npm run format        # Format code with Biome
npm run typecheck
npm test
npm run screenshots   # Regenerate docs/screenshots/*.png via headless Chrome/Chromium
```

## Releasing (Homebrew Tap)

Releases are automated via `.github/workflows/release.yml`:

1. **One-time tap setup**:
   - Create a public GitHub repo `basetta/homebrew-tap` (can be empty or have a `README.md`).
   - Create a fine-grained GitHub Personal Access Token with **Contents: Read and write** access to `basetta/homebrew-tap` and save it as the `HOMEBREW_TAP_TOKEN` repository secret in `basetta/pr-shepherd`.
2. **Cut a release**:
   ```bash
   npm version patch   # or minor / major — updates package.json and creates a vX.Y.Z tag
   git push origin main --follow-tags
   ```
   GitHub Actions verifies `npm run check`, builds & smoke-tests `pr-shepherd-X.Y.Z.tgz`, publishes the GitHub Release (with `SHA256SUMS.txt` and rendered `pr-shepherd.rb`), and pushes `Formula/pr-shepherd.rb` to `basetta/homebrew-tap`.
