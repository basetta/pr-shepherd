# PR Shepherd

A stateful, local AI pull-request review and fix shepherd built on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) and Node.js SQLite.

Each open pull request gets its own persistent conversation thread and isolated git worktree. Reviews, findings, Q&A, pending approvals, and model selections survive crashes and restarts locally in SQLite.

![PR Shepherd — PR Table & Live Activity](docs/screenshots/pr-table.png)

## Table of Contents

- [Highlights](#highlights)
- [Security model](#security-model)
- [Install & Quick Start](#install--quick-start)
- [Configuration](#configuration)
  - [Simple Configuration](#simple-configuration)
  - [Custom Review Prompts](#custom-review-prompts)
  - [Advanced Configuration](#advanced-configuration)
- [Repo Views & Skills](#repo-views--skills)
- [Interactive TUI](#interactive-tui)
  - [Keybindings](#keybindings)
  - [More Screenshots](#more-screenshots)
- [CLI & REPL](#cli--repl)
- [Development & Releasing](#development--releasing)

## Highlights

- **Local-only by default, human-gated actions**: Reviews stay local in `1:Findings` (`post_comments = false`). When posting a review (`P` on demand, or `post_comments = true`), pushing fixes/rebases (`push_pr_changes`), or opening a new PR from a repo run (`create_github_pr`), the agent always parks on a durable approval gate so you can approve (`a`), edit in `$EDITOR` (`e`), or reject with feedback (`x`). The bash guard blocks direct `git push`, `git pull`, `git commit --amend`, raw `git rebase`, destructive reset/clean/checkout/restore, `git branch -D`, `git stash drop`, `python -c` / `node -e`, and mutating `gh` commands (including `gh pr create`). Agent bash also runs with an isolated home and, when available, an OS sandbox so scripts cannot read credentials on disk — see [Security model](#security-model).
- **Durable per-PR conversations & worktrees**: Each PR runs in an isolated git worktree, reviews incremental diffs across new commits/force-pushes, avoids re-raising resolved findings, and cleans up worktrees when PRs merge or close.
- **Repo Views & `SKILL.md` repo agents**: Press `w` to open the **Repos Hub** and 6-tab **Repo Inspector**, launch durable repo-wide agent runs in isolated worktrees off `origin/<defaultBranch>` with auto-discovered `SKILL.md` skills (metadata-only discovery, lazy-loaded only when selected in the Fuzzy Skill Picker or `--skill`), inspect structured reports/findings, and open approval-gated PRs.
- **Structured findings, Q&A & editor jump**: Track `critical`/`major`/`minor`/`question` findings with inline `Your reply:` / `Agent reply:` threads, jump straight to `file:line` in Cursor/`$EDITOR` (`O`), or copy findings/reviews as GitHub-ready Markdown (`y` / `Y`).
- **Full PR diff, CI logs & GitHub comments**: Inspect the full PR diff (omitting noisy lockfiles) or local agent edits (`4:Changes`), fetch failing CI job logs and hand them to the agent (`5:CI`), and read GitHub comment threads with unread detection (`6:Comments`).
- **Fast filtering & live token search**: Filter PRs with pills (`1`–`7`, plus `8:Mine` & `9:Req` when signed in via `gh`), status (`t`), repo (`R`), sort (`S`), or live search (`/`) supporting `status:`, `repo:`, `@me`, `@author`, `ci:`, `label:`, `is:mine|requested|draft|bot|human|unread|approved|stalled`, and `-negation`.
- **Multi-provider models & cost tracking**: Works with standard provider env vars (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, etc.), `~/.pi/agent/` configs, or custom proxy providers in `config.toml`, with live model switching (`m`/`M`), reasoning effort cycling (`T`), and per-PR token/cost stats (`g`).

## Security model

PR Shepherd runs an LLM with shell access in an isolated git worktree. The controls are:

1. **Isolated worktree.** Reviews and repo runs check out a dedicated worktree. They do not commit on the user's current branch.
2. **Human approval gates.** Posting a review (`post_github_review`), pushing (`push_pr_changes`), and opening a PR (`create_github_pr`) park until you approve, edit, or reject. Those git and `gh` calls run in the shepherd process, which keeps GitHub and git credentials so the approved action can succeed. Agent bash never receives those credentials.
3. **Untrusted PR text.** Titles, authors, bodies, branch names, commit messages, diffs, review comments, and CI logs are marked as untrusted data in the prompts and tool output. Repository guidelines (`AGENTS.md`, `CLAUDE.md`, `.pr-shepherd.md`, `.github/AGENTS.md`) are loaded from the base branch (`origin/<base>`, or the local base ref when `origin/` is absent), not from the PR head.
4. **Stripped agent bash environment.** The agent's `bash` tool does not inherit LLM API keys, GitHub token env vars (`GH_TOKEN`, `GITHUB_TOKEN`, and similar), or other well-known secret variables. Git credential helpers are cleared and ssh-agent identities are not offered. `gh` inside bash gets an empty config directory. Read GitHub through `get_pr_diff` and `get_pr_checks`, which run in the shepherd process with the shepherd's credentials.
5. **Isolated HOME and OS sandbox.** Configured with `sandbox` in `config.toml`, `PR_SHEPHERD_SANDBOX`, or `--sandbox`. The default is `auto`.

   | Mode | What agent bash gets |
   |---|---|
   | `auto` | An OS sandbox when bubblewrap (Linux) or `sandbox-exec` (macOS) works. Otherwise an isolated HOME, plus a one-time warning. On macOS `sandbox-exec` is part of the OS; if it is present but fails to start, the warning names that failure. |
   | `strict` | The OS sandbox, or the agent does not start and bash is refused. On macOS this means a working `sandbox-exec` profile. There is no isolated-HOME fallback. |
   | `off` | The stripped environment from (4) only. `HOME` stays the real home. Escape hatch for a toolchain that cannot run any other way. |

   **Isolated HOME.** Each worktree gets its own temporary home. `HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `GNUPGHOME`, `GH_CONFIG_DIR`, `TMPDIR`, and npm/yarn/pnpm cache variables point there. A generated `.gitconfig` sets `user.name` / `user.email` (copied from your global git identity when one is set), an empty credential helper, `safe.directory`, and a locked-down `core.sshCommand`. Package caches live in a shepherd-owned directory (`$XDG_CACHE_HOME/pr-shepherd/pkg`, otherwise `~/.cache/pr-shepherd/pkg`). That directory is not your real home; it is mounted on its own when the OS sandbox is on.

   **OS sandbox.** Network access stays enabled so installs and tests can download dependencies. Shepherd's own approved pushes, reviews, and `gh pr create` do not enter the sandbox.

   On Linux, `bwrap` builds a mount namespace: the worktree and its git directory are read-write, the temporary home and package cache are read-write, system directories and toolchain directories from `PATH` are read-only, and the rest of the real home is not mounted.

   On macOS, `sandbox-exec` applies a seatbelt profile. Apple has deprecated `sandbox-exec`, and it is still the profile mechanism that ships with macOS and the one PR Shepherd uses. The profile:

   - Denies mach lookup of the login Keychain services (`com.apple.SecurityServer`, `com.apple.securityd`, `com.apple.secd`, `com.apple.ocspd`, and `com.apple.security.*`) so `security`, `gh auth token`, and `git-credential-osxkeychain` cannot read tokens. `com.apple.trustd` and `com.apple.trustd.agent` stay reachable so HTTPS certificate checks for `npm` and `git` still work; trustd does not serve Keychain items.
   - Denies reads of file contents under the real home, other `/Users/*` homes, `/Volumes`, `/Library/Keychains`, `~/Library/Keychains`, and other processes' `/var/folders` temp directories. Directory metadata on `/Users` and `/var/folders` stays allowed so Node and git can resolve paths; the files inside other homes and other temp directories stay unreadable.
   - Denies writes everywhere except the worktree, its git directory, the private home, the package cache, the private `TMPDIR`, and `/dev`.
   - Re-allows read-only access to toolchain directories on `PATH` that live under the home (nvm, fnm, volta, asdf) so `npm test` can run.
   - Denies executing `/usr/bin/security`, `osascript`, `open`, `pbcopy`, `pbpaste`, and `git-credential-osxkeychain`, and denies Apple Events and pasteboard lookups.

   If `sandbox-exec` fails to start, `auto` falls back to the isolated HOME and prints a one-time warning that includes the failure. `strict` refuses to start the agent instead of falling back.

   `read`, `edit`, and `write` run in the shepherd process, so the OS sandbox does not wrap them. In `auto` and `strict` they are limited to the conversation worktree.

The bash denylist stays **defense in depth**. It blocks direct `git push`, destructive git, mutating `gh`, and interpreter eval (`python -c`, `node -e`), including common wrappers (`if`/`then`, `sudo`, `xargs`, `git -c` aliases, flag prefixes such as `git commit --amen`). A command can still run a script (`bash script.sh`, `./run.sh`, `npm run …` with a script from the pull request). With an OS sandbox, that script cannot read your real home or use your GitHub, ssh, npm, or cloud credentials, including by absolute path. It can still change files in the worktree. Without an OS sandbox (`auto` fallback or `off`), a command can read the real home by absolute path or by setting `HOME` back to it.

### What is still not protected

- **Network exfiltration.** The sandbox allows outbound network. A script can send the repository, and anything else visible inside the sandbox, to a remote host.
- **The repository `.git` directory.** Git needs it, so it is mounted read-write. Remote URLs stored there are visible to the agent.
- **`/etc` on Linux** is mounted read-only (DNS, CA certificates, passwd). Do not keep secrets only in `/etc`.
- **macOS Keychain services we did not name.** The profile blocks the known SecurityServer, securityd, secd, and `com.apple.security.*` lookups. A future mach service that returns Keychain items under another name would not be covered until it is added. `trustd` remains available for TLS.
- **macOS system areas outside the denies.** Reads of `/usr`, `/opt`, `/Applications`, `/System`, and `/Library` (except `/Library/Keychains`) stay allowed so toolchains and TLS roots work. Writes there are denied.
- **`sandbox-exec` is deprecated** by Apple and still functional on current macOS. `strict` will not run the agent when a profile cannot be applied. `auto` warns and uses the isolated HOME only.
- **Toolchain directories on `PATH` under your home** (nvm, fnm, volta, asdf) are mounted read-only so `npm test` works. Other files under the home stay hidden. Do not store credentials inside a toolchain prefix.
- **The shared package cache** can be poisoned by a malicious install. It holds package contents, not your `~/.npmrc`.
- **Private registries.** Agent builds do not receive `NPM_TOKEN`, `GH_TOKEN`, or `~/.npmrc`. Fetches that need those credentials fail.
- **Script-level denylist bypass.** `bash script.sh` can still run local git mutations such as `git reset --hard`. Credentialed operations (`git push`, `gh pr merge`) fail closed without tokens.
- **`sandbox = "off"`** and the **`auto` fallback** when the OS sandbox cannot start (bubblewrap missing or user namespaces disabled on Linux; `sandbox-exec` failing on macOS). That fallback does not block absolute-path reads or, on macOS, the login Keychain. Install bubblewrap on Linux (`apt install bubblewrap`, `brew install bubblewrap`). On macOS the binary is already present; a start failure is reported by `doctor` and at startup. Set `sandbox = "strict"` to refuse unsandboxed runs.

## Install & Quick Start

### Prerequisites

- **Git** and authenticated **GitHub CLI** (`gh auth status`)
- **Node.js 24+** (installed automatically by Homebrew)
- **LLM credentials** via an env var (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`) or `~/.pi/agent/`
- **OS sandbox:** [bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`) on Linux. macOS uses `sandbox-exec`, which ships with the OS (Apple has deprecated it; it still applies the profile). If it cannot start, `sandbox = "auto"` isolates `HOME` and warns once.

### Install via Homebrew (macOS / Linux)

```bash
brew install basetta/tap/pr-shepherd
```

Upgrade later with `brew upgrade pr-shepherd`. On startup, PR Shepherd performs a cached daily background check against GitHub Releases and shows an update notice when a newer version is available (set `PR_SHEPHERD_NO_UPDATE_CHECK=1` to disable).

### First Run

```bash
# 1. Generate ~/.config/pr-shepherd/config.toml (optional)
pr-shepherd --init-config

# 2. Verify git, gh auth, and model connectivity
pr-shepherd doctor

# 3. Start the interactive TUI watching a local repository
pr-shepherd --repo /path/to/your/repo
```

Watched repositories are saved in SQLite — subsequent runs of `pr-shepherd` automatically resume watching them.

<details>
<summary>Run from source or install locally with <code>npm link</code></summary>

```bash
git clone https://github.com/basetta/pr-shepherd.git
cd pr-shepherd
npm install

# Run directly in dev mode (Node 24 native TypeScript)
npm start -- --repo /path/to/your/repo

# Or build & link globally as `pr-shepherd`
npm run build
npm link
pr-shepherd --version
```

</details>

## Configuration

PR Shepherd loads **`$XDG_CONFIG_HOME/pr-shepherd/config.toml`** (defaulting to `~/.config/pr-shepherd/config.toml`), or a custom path via `--config <path>` / `PR_SHEPHERD_CONFIG`.

Precedence is **CLI flags > Environment variables > `config.toml` > Defaults**.

### Simple Configuration

Most setups only need a few lines in `~/.config/pr-shepherd/config.toml`:

```toml
# Repositories to watch (local git checkouts)
repos = [
  "~/code/my-app",
  "~/code/my-api",
]

# Keep reviews local by default (use `P` in the TUI to draft a GitHub comment on demand)
post_comments = false

# Agent bash: auto | strict | off (default auto). See Security model.
# sandbox = "auto"

# Default model and reasoning effort (optional — auto-detected if omitted)
model = "anthropic/claude-sonnet-4-6"
thinking_level = "medium"   # off | minimal | low | medium | high | xhigh | max

# Skip noisy bot PRs and WIP drafts from auto-review
[filters]
ignore_authors = ["dependabot[bot]", "renovate[bot]"]
ignore_labels = ["wip", "do-not-review"]
```

You can toggle GitHub commenting live at any time via `C` in the TUI or `config comments on|off` in the REPL.

### Custom Review Prompts

- **Global instructions**: Drop Markdown guidelines in **`~/.config/pr-shepherd/prompt.md`** (auto-loaded when present).
- **Per-repo instructions**: Set `review_prompt` or `review_prompt_file` under `[repo."owner/repo"]` in `config.toml`.
- **In-repo guidelines**: `.pr-shepherd.md`, `AGENTS.md`, `CLAUDE.md`, and `.github/AGENTS.md` inside each PR's repo are also loaded automatically.

### Advanced Configuration

<details>
<summary>Full <code>config.toml</code> example (storage paths, per-repo overrides, custom proxy providers)</summary>

```toml
# SQLite database and isolated PR worktrees (defaults to .pr-shepherd/ or alongside db_path)
db_path = "~/.local/share/pr-shepherd/shepherd.sqlite"
worktrees_dir = "~/.local/share/pr-shepherd/worktrees"

post_comments = false
sandbox = "auto"   # auto | strict | off — OS sandbox for agent bash, else isolated HOME
poll_interval_ms = 60000
approval_ttl_ms = 86400000
include_drafts = false
max_concurrent_reviews = 3
notify = false

model = "my-proxy/anthropic--claude-4.6-sonnet"
thinking_level = "medium"
enabled_models = [
  "my-proxy/anthropic--claude-4.6-sonnet",
  "anthropic/claude-sonnet-4-6",
]
# pi_agent_dir = "~/.pi/agent"
# review_prompt_file = "~/.config/pr-shepherd/prompt.md"

repos = [
  "/path/to/local/git/repo",
]

[filters]
auto_review = true     # set false to track PRs as queued and review on demand (r)
skip_approved = true   # skip auto-reviewing PRs already approved on GitHub (set false to review anyway)
skip_own_prs = false   # set true to skip auto-reviewing PRs authored by your signed-in GitHub user (@me)
ignore_authors = ["dependabot[bot]", "renovate[bot]"]
# include_authors = []
# include_labels = []
ignore_labels = ["wip", "do-not-review"]

# Optional cost guardrails (USD) — skips auto-reviews & stops tool loops when reached
[budget]
max_cost_per_pr = 0.50
max_cost_per_run = 1.00
max_daily_cost = 2.50
max_session_cost = 5.00

# Optional: SKILL.md discovery sources and allow/deny filters (bodies are lazy-loaded only when selected)
[skills]
# skill_dirs = ["~/my-team-skills"]
# skill_sources = ["repo", "config", "user", "pi", "claude"]
# enabled_skills = []
# disabled_skills = []

# Optional: automatically steer the PR agent with failure logs when CI fails (default: false)
# auto_investigate_ci = false

# Per-repository overrides
[repo."acme/critical-api"]
model = "anthropic/claude-opus-4-6"
thinking_level = "high"
post_comments = false
default_branch = "main"
# enabled_skills = ["security-audit", "api-review"]
# default_skills = ["security-audit"]   # pre-checked in the TUI Skill Picker (toggleable before launch)
review_prompt_file = "~/.config/pr-shepherd/critical-api.md"
# review_prompt = "Focus on authz boundaries and backwards compatibility."

[repo."acme/critical-api".filters]
auto_review = true
include_labels = ["needs-review"]

# Custom OpenAI / Anthropic / Gemini-compatible proxy providers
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
# cost = { input = 3, output = 15, cache_read = 0.3, cache_write = 3.75 }
```

</details>

### Budget & Cost Calculation

When `[budget]` is configured (`max_cost_per_pr` / `max_cost_per_run` / `max_daily_cost` / `max_session_cost`, or `--max-cost-per-pr` / `--max-cost-per-run` / `--max-daily-cost` / `--max-session-cost`):

- **Scope**: `max_cost_per_pr` caps cumulative USD spend on a single PR conversation; `max_cost_per_run` caps spend on a single repo-level agent run (falling back to `max_cost_per_pr` if unset); `max_daily_cost` caps spend in the current UTC day (auto-rolling at UTC midnight); `max_session_cost` caps cumulative USD spend across all conversations stored in the SQLite database.
- **How USD cost is calculated**: Each model turn records input, output, cache-read, and cache-write token counts in SQLite (`UsageDoc`). Cost uses `pi-ai`'s configured provider/model pricing first (including any custom `cost = { input, output, cache_read, cache_write }` per 1M tokens under `[providers.*.models]`). For proxies that report `$0` cost, `pr-shepherd` automatically estimates USD spend from token counts using per-1M-token family defaults (Claude Opus `$15/$75`, Sonnet `$3/$15`, Haiku `$0.80/$4`, GPT `$2.50/$10`, GPT mini/nano `$0.40/$1.60`, Gemini `$1.25/$10`, Flash `$0.30/$2.50`, DeepSeek `$0.27/$1.10`). Unknown custom model names without configured `cost` report `$0`.
- **Enforcement & live override**: Checked before poller auto-reviews (excess PRs stay tracked as `queued`), before manual reviews and repo runs, and before each tool call (`beforeTool`, still allowing `record_findings` / `record_repo_report` so an in-flight agent can save findings and wrap up). In the TUI, pressing **`r`** on an over-budget PR (or starting an over-budget repo run) offers a `[y/N]` one-run override, and pressing **`B`** (or `budget` in the REPL) lets you adjust or clear limits live without restarting. Because checks run between turns/tool calls, spend can slightly overshoot a cap by up to one in-flight turn.

## Repo Views & Skills

PR Shepherd also supports repository-wide agent runs (audits, migrations, dependency upgrades, bug hunts, and refactors) powered by standard `SKILL.md` files, isolated git worktrees, and approval-gated pull request creation.

### `SKILL.md` Discovery vs. Lazy Loading

Skills use the standard `SKILL.md` format (YAML frontmatter `name` + `description` followed by Markdown instructions):

```markdown
---
name: security-audit
description: Audit authentication, authorization, and injection boundaries
---

Inspect all route handlers and middleware for missing auth checks...
```

- **Metadata-only discovery**: PR Shepherd scans configured sources in strict precedence order (higher overrides lower on case-insensitive `name` collision) and indexes only `name`, `description`, `source`, and file path — **zero skill bodies are auto-loaded into agent context**.
  1. `repo` — `<repo>/.agents/skills`, `<repo>/.claude/skills`, `<repo>/.pr-shepherd/skills`
  2. `config` — custom paths listed in `[skills].skill_dirs`
  3. `user` — `~/.config/pr-shepherd/skills`
  4. `pi` — `<pi_agent_dir>/skills` (`~/.pi/agent/skills`)
  5. `claude` — `~/.claude/skills`
- **Explicit lazy loading**: Full `SKILL.md` bodies are read from disk **only** for the 0, 1, or N skills you select when launching a run (via the TUI Fuzzy Skill Picker or `--skill` in the REPL).
- **Filtering & defaults**: Configure `[skills]` (`skill_dirs`, `skill_sources`, `enabled_skills`, `disabled_skills`) globally and `[repo."owner/repo"]` (`default_branch`, `enabled_skills`, `default_skills`) per repository in `config.toml`. Any `default_skills` appear pre-checked in the TUI Skill Picker and can be toggled before launching.

### Repos Hub (`w`), Skill Picker (`n`) & 6-Tab Repo Inspector

![PR Shepherd — Repos Hub & Live Repo Preview](docs/screenshots/repos-hub.png)

Press **`w`** from the PR table to open the **Repos Hub** (watched repos with open PR count, CI health, active repo runs, spend, and a wide-terminal live preview of open PRs, recent runs, and discovered skills):

1. Press **`n`** on a repository to open the **Fuzzy Skill Picker** — type to filter by `name`, `description`, or `[source]`, press `Space` to toggle skills (`c` to clear), press `Enter` to confirm, and type your task prompt.
2. Press **`Enter`** on a repository to open the **6-tab Repo Inspector**:
   - **`1:PRs`** — Open PRs for this repo (`Enter` opens the PR Inspector; `Esc` returns here)
   - **`2:Runs & Report`** — Durable repo runs, structured Markdown report, and `PrFinding[]` list (`Enter`/`w` inline Q&A, `D` jump to file in `5:Changes`, `O` open in editor, `y`/`Y` copy Markdown, `n` new run, `X` delete run & worktree)
   - **`3:Approval`** — Parked `create_github_pr` draft with branch, commit message, title, body, and inline diff preview (`a` approve, `e` edit in `$EDITOR`, `x` reject with feedback)
   - **`4:Live`** — Streaming agent thinking, active tools, and transcript (`s` steer, `K` abort, `M` per-run model)
   - **`5:Changes`** — Isolated worktree diff vs `origin/<baseBranch>` (`w` unified/side-by-side, `!` open worktree shell)
   - **`6:Skills`** — Discovered skills for this repo with source pills (`Enter` launches a run with the selected skill)

### Isolated Worktrees & Approval-Gated PR Creation

Every repo run executes inside an isolated detached git worktree off `origin/<defaultBranch>` (`<worktreesDir>/<repo>-run-<id>`), leaving your main local checkout untouched. Active repo-run worktrees are protected during `gc` and removed cleanly when you delete a run (`X` or `delete-run <runId>`).

- Repo runs report structured summaries, Markdown reports, and findings via `record_repo_report`.
- When a repo agent makes code edits and wants to open a pull request, it calls `create_github_pr`, which **always parks behind a durable human approval gate** (`CreatePrApproval`). Only after you approve (`a` in `3:Approval` or `approve <runId>` in the REPL) does PR Shepherd commit any dirty edits, push the feature branch (refusing default/protected branches), and run `gh pr create`.

## Interactive TUI

The TUI uses a dark-slate theme with rounded panels, keycap legends, and an automatic **side-by-side split-pane layout** on wide terminals (PR table + live preview, and PR queue sidebar + 6-tab inspector; press **`z`** anytime to zoom full-width). On `Enter`, switch into the 6-tab PR inspector (with styled ANSI Markdown in findings, drafts, transcripts, comments, and Fork modals, plus live in-tab search `/`, section jumping `{`/`}`, and cursor-editable inline prompts):

1. **`1:Findings`** — Structured findings & inline Q&A (`Enter`/`w` reply, `D` jump to file in `4:Changes`, `O` open `file:line` in editor, `y` copy Markdown, `P` draft focused GitHub comment, `d` cycle status)
2. **`2:Approval`** — Parked GitHub review or git push preview with inline push diff preview (`a` approve, `e` edit in `$EDITOR`, `x` reject, `y` copy draft)
3. **`3:Live`** — Streaming agent thinking, active tool calls, and conversation transcript (`{`/`}` jump messages)
4. **`4:Changes`** — Full colorized PR diff (`base..head`, omitting lockfiles) and local agent edits (`v` toggle **PR Diff** / **Agent Edits**, `w` toggle **Unified** / **Side-by-Side** diff, `!` open interactive worktree shell, `{`/`}` jump files)
5. **`5:CI`** — Check statuses and failing GitHub Actions logs (`i` refresh, `R` re-run failed Actions jobs, `w` ask agent to fix CI, `{`/`}` jump checks)
6. **`6:Comments`** — Selectable GitHub issue comments, reviews, and inline threads with resolved/outdated status (`↑`/`↓` select, `w` address with agent, `R` reply on GitHub, `d` resolve/unresolve thread, `D` jump to diff, `O` open in editor, `6` refresh)

Press **`?`** anywhere for the floating Help modal, or **`f`** to ask a forked side-question and read the full Markdown answer in a scrollable modal (`y` to copy).

### Keybindings

| Keys | Action |
|---|---|
| `↑` / `↓` (`j` / `k`), `Enter`, `Esc` | Navigate, inspect PR (or reply to finding), go back / clear filters |
| `Tab` / `Shift+Tab` / `1`–`6` | Switch inspector tabs (in PR table: `1`–`7` filter pills) |
| `[` / `]` | Switch to previous / next PR without leaving the inspector |
| `/` (`n` / `N`) / `{` / `}` | Search PR table or inside any inspector tab (`n`/`N` next/prev) · Jump prev/next file, CI check, or entry |
| `t` / `R` / `S` | Cycle status filter / Cycle repo filter / Cycle sort |
| `O` / `o` | Open finding `file:line` (or worktree) in editor / Open PR in browser |
| `y` / `Y` | Copy finding Markdown, draft, or PR URL / Copy full PR review Markdown |
| `P` | Draft an approval-gated GitHub review (for selected finding or whole PR) |
| `a` / `e` / `x` | Approve review, push, or PR / Edit parked draft in `$EDITOR` / Reject |
| `r` / `s` / `f` | Queue or retry review / Steer agent / Fork isolated side-question |
| `U` / `G` / `c` | Rebase onto base branch / Merge PR / Close PR |
| `w` / `n` | Open Repos Hub (`w`) / Launch Repo Agent via Fuzzy Skill Picker (`n` in Repos Hub & Repo Inspector) |
| `g` / `L` / `z` / `m` / `T` / `?` | Agents & Cost / Event log / Zoom split pane / Model picker / Thinking level / Help modal |

<details>
<summary>All keybindings & live search syntax</summary>

| Keys | Action |
|---|---|
| `PgUp` / `PgDn` (`Ctrl+U` / `Ctrl+D`, `Home` / `End`, `u` / `Space`) | Fast-scroll lists, finding replies, approval drafts, diffs, CI logs, comments, or logs |
| `Space` / `A` / `Esc` (PR table) | Multi-select PRs (`Space` toggles & advances, `A` selects all visible, `Esc` clears) for batch `r` review, `a` approve, `s` steer, `U` rebase, `K` abort, `y` copy URLs, `o` open |
| `D` / `v` / `i` | Jump to `4:Changes` (jumps directly to finding file from `1:Findings`; `v` toggles PR Diff vs Agent Edits) / Jump to `5:CI` |
| `d` | Cycle finding status (`open` → `dismissed` → `resolved`) |
| `K` / `X` | Abort active agent run or parked approval / Discard uncommitted worktree edits (both confirm `[y/N]`) |
| `M` / `C` / `N` | Pick model for selected PR only / Toggle GitHub comments / Toggle notifications |
| `+` / `-` / `p` | Add watched repo / Remove watched repo / Poll GitHub immediately |
| `:` / `Ctrl+C` | Switch to REPL / Quit cleanly (press twice within 2s while agents are working) |

**Live search tokens (`/`)**: supports plain text, negation (`-renovate`, `-is:bot`), `status:` / `st:` (`working`, `approval`, `reviewing`, `reviewed`, `approved`, `queued`), `repo:`, `author:` / `@username`, `ci:` (`pass`, `fail`, `pending`), `label:`, and `is:` (`draft`, `bot`, `human`, `unread`, `approved`, `stalled`, `open`, `findings`).

</details>

### More Screenshots

<details>
<summary>View Findings Q&A, Approval Gate, Repo Inspector, Skill Picker, Agents Dashboard, and Floating Help screenshots</summary>

#### Findings Inspector & Inline Q&A (`1:Findings`)
![PR Shepherd — Findings Inspector & Inline Q&A](docs/screenshots/pr-findings.png)

#### Human-Gated Review Approval (`2:Approval`)
![PR Shepherd — Human-Gated GitHub Review Approval](docs/screenshots/pr-approval.png)

#### Fuzzy Skill Picker (`n`)
![PR Shepherd — Fuzzy Skill Picker & Multi-Select](docs/screenshots/skill-picker.png)

#### Repo Inspector: Runs, Report & Findings (`2:Runs & Report`)
![PR Shepherd — Repo Inspector: Runs, Report & Findings](docs/screenshots/repo-inspector.png)

#### Approval-Gated PR Creation (`3:Approval`)
![PR Shepherd — Approval-Gated PR Creation](docs/screenshots/repo-approval.png)

#### Agents & Cost Dashboard (`g`)
![PR Shepherd — Agents & Cost Dashboard](docs/screenshots/agents-dashboard.png)

#### Floating Help Window (`?`)
![PR Shepherd — Floating Help Window](docs/screenshots/help-modal.png)

</details>

## CLI & REPL

### One-Shot Commands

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

## Development & Releasing

```bash
npm run check         # Run lint + typecheck + tests
npm run build         # Compile src/ -> dist/cli.js (used by npm pack & Homebrew)
npm run format        # Format code with Biome
npm run screenshots   # Regenerate docs/screenshots/*.png via headless Chrome/Chromium
```

### Releasing to Homebrew

Releases are automated on every push to `main` via `.github/workflows/release.yml` using Conventional Commits:

- **One-time setup**: create `basetta/homebrew-tap` and save a fine-grained PAT (`Contents: Read and write` on `basetta/homebrew-tap`) as `HOMEBREW_TAP_TOKEN` in `basetta/pr-shepherd`.
- **Automatic versioning** (`tools/compute-next-version.ts`):
  - `BREAKING CHANGE:` or `type!:` → **major** bump
  - `feat:` → **minor** bump
  - `fix:` / `perf:` / `revert:` → **patch** bump
  - `docs:` / `chore:` / `test:` / `ci:` / `refactor:` → skips release
- When releasable commits land on `main`, GitHub Actions runs `npm run check`, bumps `package.json` + `package-lock.json`, tags `vX.Y.Z`, packs & smoke-tests `pr-shepherd-X.Y.Z.tgz`, publishes the GitHub Release, and updates `Formula/pr-shepherd.rb` in `basetta/homebrew-tap`.
- Manual `v*` tag pushes and **Actions → Release → Run workflow** (`auto` / `patch` / `minor` / `major` or re-publish an existing tag) are also supported.

<details>
<summary>Project structure</summary>

```text
src/
  cli.ts           Executable entry point (`pr-shepherd`), CLI startup, and REPL
  tui/             Full-screen terminal UI (PR table, Repos Hub, 6-tab PR & Repo Inspectors, Skill Picker)
  shepherd.ts      Durable harness orchestration, PR & repo-run lifecycle actions, approvals, usage
  skills.ts        `SKILL.md` frontmatter discovery, precedence filtering, and lazy skill loading
  extension/       Pi Durable extension (bash guards, PR & repo prompts/tools, budget, poller)
  git.ts           Git & GitHub CLI adapter (PR & repo worktrees, diffs, CI logs, reviews, PR creation)
  state.ts         Durable document schemas (`PrStateDoc`, `RepoRunDoc`) and approval/poller signals
  config.ts        CLI/env/TOML parsing, filters, skills config, custom prompts, and model discovery
  preflight.ts     Startup & `doctor` checks
  update-check.ts  Cached daily GitHub Releases update checker (Homebrew/source hints)
  export.ts        Markdown PR review, repo-run report, finding, and approval formatters
  pi-models.ts     ~/.pi/agent/ loader and pricing fallback
  notify.ts        Desktop notifications, clipboard copy, and editor launcher
test/              Node test suite (unit + real git/SQLite integration tests)
tools/             Screenshot generator, Conventional Commits version bumper, and Homebrew formula renderer
```

</details>
