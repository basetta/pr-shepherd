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

- **Local-only by default, human-gated actions**: Reviews stay local in `1:Findings` (`post_comments = false`). When posting a review (`P` on demand, or `post_comments = true`), pushing fixes/rebases (`push_pr_changes`), or opening a new PR from a repo run (`create_github_pr`), the agent always parks on a durable approval gate so you can approve (`a`), edit in `$EDITOR` (`e`), or reject with feedback (`x`). The bash guard blocks direct `git push`, `git pull`, `git commit --amend`, raw `git rebase`, destructive reset/clean/checkout/restore, `git branch -D`, `git stash drop`, `python -c` / `node -e`, and mutating `gh` commands (including `gh pr create`). It is defense in depth, not a security boundary — see [Security model](#security-model).
- **Durable per-PR conversations & worktrees**: Each PR runs in an isolated git worktree, reviews incremental diffs across new commits/force-pushes, avoids re-raising resolved findings, and cleans up worktrees when PRs merge or close.
- **Repo Views & `SKILL.md` repo agents**: Press `w` to open the **Repos Hub** and 6-tab **Repo Inspector**, launch durable repo-wide agent runs in isolated worktrees off `origin/<defaultBranch>` with auto-discovered `SKILL.md` skills (metadata-only discovery, lazy-loaded only when selected in the Fuzzy Skill Picker or `--skill`), inspect structured reports/findings, and open approval-gated PRs.
- **Structured findings, Q&A & editor jump**: Track `critical`/`major`/`minor`/`question` findings with inline `Your reply:` / `Agent reply:` threads, jump straight to `file:line` in Cursor/`$EDITOR` (`O`), or copy findings/reviews as GitHub-ready Markdown (`y` / `Y`).
- **Full PR diff, CI logs & GitHub comments**: Inspect the full PR diff (omitting noisy lockfiles) or local agent edits (`4:Changes`), fetch failing CI job logs and hand them to the agent (`5:CI`), and read GitHub comment threads with unread detection (`6:Comments`).
- **Fast filtering & live token search**: Filter PRs with pills (`1`–`7`, plus `8:Mine` & `9:Req` when signed in via `gh`), status (`t`), repo (`R`), sort (`S`), or live search (`/`) supporting `status:`, `repo:`, `@me`, `@author`, `ci:`, `label:`, `is:mine|requested|draft|bot|human|unread|approved|stalled`, and `-negation`.
- **Command palette (`Ctrl+K`)**: Forgot a hotkey? Press `Ctrl+K` in any main view, type a few letters (`merge`, `agents`, `re-run`), and run the action. The palette lists only what works in the current view and state, and shows each action's hotkey.
- **Multi-provider models & cost tracking**: Works with standard provider env vars (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, etc.), `~/.pi/agent/` configs, or custom proxy providers in `config.toml`, with live model switching (`m`/`M`), reasoning effort cycling (`T`), and per-PR token/cost stats (`g`).

## Security model

PR Shepherd runs an LLM that can execute commands and read files for each PR. Those operations run inside a [Docker Sandboxes](https://docs.docker.com/ai/sandboxes) microVM (`sbx`), not on the host. The real controls are:

1. **One sandbox per conversation.** The sandbox is created lazily from a disposable clone of the PR head (or the repo-run checkout). That clone is a full git repository with no object alternates and no copied credentials. It is not the trusted worktree and not your working tree. Review mode mounts it read-only. A fix or a test run that needs writes calls `enable_writes`, which recreates the sandbox with [`sbx create --clone`](https://docs.docker.com/reference/cli/sbx/create/) so the agent edits a private clone inside the VM. The host copy stays read-only. Sandboxes are removed when the PR closes or merges, when the conversation ends, and when shepherd shuts down. Startup removes leftover `pr-shepherd-*` sandboxes.
2. **No credentials in the sandbox.** PR Shepherd never runs [`sbx secret set`](https://docs.docker.com/reference/cli/sbx/secret/). Model calls stay in the shepherd process. Shepherd refuses to start unless `sbx settings get ssh.agentForwardingEnabled` is `false`, `ssh.agentSocketPath` is empty, and `sbx secret ls --global --json` shows no stored global secrets (per-sandbox secrets scoped to other sandboxes and host-only registry credentials are allowed). Those settings are global. Before using the default mode, run `sbx settings set ssh.agentForwardingEnabled false` and `sbx daemon restart`. Inside each sandbox, `env -0` (or `printenv`) must succeed and be parseable, `SSH_AUTH_SOCK` must be unset, `ssh-add -l` must not list keys, no SSH agent socket may be reachable, and git or Docker credential helpers must not be configured. A failed or unparsable check refuses execution.
3. **Network off by default.** Create passes `--deny-network '**'`, a per-sandbox deny that only narrows egress ([`sbx policy deny network`](https://docs.docker.com/reference/cli/sbx/policy/deny/network/)). [`sbx policy init`](https://docs.docker.com/reference/cli/sbx/policy/init/) is global and one-time, so shepherd never calls it. A per-sandbox deny of `**` outranks allows in that same scope, so "deny all except these registries" cannot be expressed without either blocking the allows or changing every sandbox on the machine. `sandbox_network = "registries"` (or `--sandbox-network registries`) therefore does **not** install the deny-all rule. It inherits your existing global policy and adds per-sandbox allows for common package registries. If that global policy is balanced or allow-all, the sandbox can reach more than the registry list. Shepherd prints a warning when this opt-in is used. Per-repo overrides live under `[repo."owner/name"]` as `sandbox_network`.
4. **Trusted publishing.** The shepherd checkout is never mounted into the sandbox. Before the approval prompt, shepherd exports the sandbox diff, validates it, and stores those exact bytes in a shepherd-owned file. The approval is bound to that file's sha256, the trusted HEAD, and the target branch. After you approve, only that frozen patch is applied with git apply under core.hooksPath=/dev/null, core.fsmonitor=false, and cleared commit/push/add aliases. If the sandbox changes in between, or the trusted HEAD moves, shepherd refuses and the approval has to be requested again. A hook or config the agent plants is not executed on the host.
5. **Strict by default.** If `sbx` is missing, not signed in, or cannot start, the agent gets no bash and no on-disk reads beyond the diff and check text shepherd already fetched. Shepherd prints install steps once ([get started](https://docs.docker.com/ai/sandboxes/get-started)). There is no silent unsandboxed fallback. `sandbox = "off"` or `--sandbox off` keeps the previous host tools and prints a loud warning.
6. **Human approval gates and untrusted PR text.** Posting a review, pushing, and opening a PR still park until you approve. Titles, bodies, diffs, and CI logs stay untrusted. Repository guidelines are loaded from `origin/<base>`, not from the PR head.
7. **Bash guard inside the VM.** The command denylist still blocks direct `git push`, destructive git, and mutating `gh`. It is defense in depth over a shell tokenizer, not the isolation boundary. The microVM is the boundary.

### Requirements and limitations

- macOS 14 or newer on Apple silicon, or Linux with KVM. Install the `sbx` CLI and sign in to Docker. See the [CLI reference](https://docs.docker.com/reference/cli/sbx/).
- The guest is Linux. macOS-only toolchains (Xcode, `swift` from the host, Homebrew formulas that are not in the image) do not run inside the sandbox.
- The sandbox agent defaults to `shell` (`sandbox_agent`). An optional `sandbox_template` is passed as `sbx create --template`. `--skills off` and `--static-mcp none` keep host skill stores and MCP servers out of the VM.
- Agent edits are not in the trusted worktree until an approved push or PR creation exports them. A crash drops the microVM; startup deletes stale `pr-shepherd-*` sandboxes rather than resuming them.
- Two shepherd processes on one machine share the `pr-shepherd-*` name prefix and will remove each other's sandboxes on startup and shutdown.

```toml
# ~/.config/pr-shepherd/config.toml
sandbox = "sbx"                 # or "off"
sandbox_network = "deny"        # or "registries"
# sandbox_network_allow = []    # extra allowed hosts when sandbox_network = "registries"
# sandbox_agent = "shell"
# sandbox_template = ""
```

Environment overrides: `PR_SHEPHERD_SANDBOX`, `PR_SHEPHERD_SANDBOX_NETWORK`, `PR_SHEPHERD_SBX_AGENT`, `PR_SHEPHERD_SBX_TEMPLATE`.

## Install & Quick Start

### Prerequisites

- **Git** and authenticated **GitHub CLI** (`gh auth status`)
- **Node.js 24+** (installed automatically by Homebrew)
- **Docker Sandboxes** (`sbx`) for agent code execution: macOS 14+ on Apple silicon, or Linux with KVM, and a Docker sign-in. Without `sbx`, reviews use the fetched diff only. See [Security model](#security-model).
- **LLM credentials** via an env var (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`) or `~/.pi/agent/`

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
api_key = "MY_PROXY_API_KEY"   # env var name, $NAME or ${NAME} (checked first), or a literal key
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
  1. `repo` — `<repo>/.agents/skills`, `<repo>/.claude/skills`, `<repo>/.pi/skills`, `<repo>/.pr-shepherd/skills`
  2. `config` — custom paths listed in `[skills].skill_dirs` (or `--skill-dir` / `PR_SHEPHERD_SKILL_DIRS`)
  3. `user` — `~/.config/pr-shepherd/skills`
  4. `pi` — `<pi_agent_dir>/skills`, installed Pi `packages` (`git:` / `npm:` / local in `settings.json`, honoring `package.json` `pi.skills` and `<pkg>/skills`), and `<pi_agent_dir>/extensions/*/skills`
  5. `claude` — `~/.claude/skills` and enabled Claude Code plugins from `~/.claude/plugins/installed_plugins.json` (honoring `enabledPlugins` and `user`/`project` scopes)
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

Press **`Ctrl+K`** in any main view for the **command palette**. Type to fuzzy-search every action that works in the current view and state (for example `merge`, `agents`, or `re-run`), move with `↑`/`↓`, and press `Enter` to run it. Each row shows its hotkey, and running an action does exactly what pressing that hotkey does.

![PR Shepherd — Command Palette (Ctrl+K)](docs/screenshots/command-palette.png)

- The palette opens in the PR table, PR inspector, Repos Hub, Repo Inspector, Agents view, and event log. It is not available in the Model and Skill pickers, where typing already filters the list.
- Inside an input prompt (search, steer, reply, and so on), `Ctrl+K` stays a text edit (delete to end of line).
- `:` still switches to the REPL. The palette uses only `Ctrl+K`.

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
| `Ctrl+K` | Command palette: search and run any action available in the current view |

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
<summary>View Findings Q&A, Approval Gate, Repo Inspector, Skill Picker, Agents Dashboard, Command Palette, and Floating Help screenshots</summary>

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

#### Command Palette (`Ctrl+K`)
![PR Shepherd — Command Palette](docs/screenshots/command-palette.png)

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
npm run test:sbx      # Real sbx end-to-end test. Skipped in CI. Requires a signed-in local sbx,
                      # ssh.agentForwardingEnabled=false, an empty `sbx secret ls`, and KVM or Apple silicon.
npm run build         # Compile src/ -> dist/cli.js (used by npm pack & Homebrew)
npm run format        # Format code with Biome
npm run screenshots   # Regenerate docs/screenshots/*.png via headless Chrome/Chromium

# Golden tests: regenerate ONLY after an intended change, and review the diff
UPDATE_GOLDEN=1 node --test test/tui-render-golden.test.ts   # Detail / Repo Inspector render hashes
UPDATE_GOLDEN=1 node --test test/guards-golden.test.ts       # Bash guard verdicts (security-sensitive)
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
  cli.ts             Executable entry point (`pr-shepherd`): startup and dispatch
  cli/               One-shot commands, REPL loop (repl/: command groups), --help text, formatters
  config.ts          Barrel for src/config/
  config/            CLI flag table (flags.ts), env/TOML loading, model discovery, starter config, types
  tui.ts             Barrel for src/tui/
  tui/               Full-screen terminal UI
    state.ts         TuiState (UI state) and TuiRuntime (watches, timers)
    handlers/        One key handler per view (table, detail, repos, agents, palette, ...)
    controller/      Render loop, data refresh, watches, navigation, selectors, actions
    views/ widgets/  Pure renderers and shared widgets (search/scroll, diff, findings)
    palette.ts       Ctrl+K command palette: action registry, fuzzy ranking, modal
  shepherd.ts        `PrShepherd` facade (public API, open/close)
  shepherd/          Domain modules behind the facade: PR ops, repo runs, approvals, snapshots,
                     settings, lifecycle, and logic shared by PR and repo runs (shared.ts)
  extension/         Pi Durable extension: prompts/tools, budget, poller
    guards/          Bash guard: shell parser, git/gh rules, option tables, block messages
  git.ts             Barrel for src/git/
  git/               `git` and `gh` adapter: exec helpers, worktrees, CI, comments, guidelines
  sandbox/           Docker Sandboxes (`sbx`): manager, probes, clone/diff validation, names, tools
  skills.ts          `SKILL.md` discovery, precedence filtering, and lazy skill loading
  state.ts           Durable document schemas (`PrStateDoc`, `RepoRunDoc`) and approval/poller signals
  preflight.ts       Startup and `doctor` checks
  update-check.ts    Cached daily GitHub Releases update checker (Homebrew/source hints)
  export.ts          Markdown PR review, repo-run report, finding, and approval formatters
  pi-models.ts       ~/.pi/agent/ loader and pricing fallback
  notify.ts          Desktop notifications, clipboard copy, and editor launcher
test/                Node test suite (unit, golden render/guard tests, real git/SQLite integration tests)
tools/               Screenshot generator, Conventional Commits version bumper, and Homebrew formula renderer
```

</details>
