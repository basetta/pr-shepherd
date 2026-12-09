# PR Shepherd

A stateful, local AI pull-request review and fix shepherd built on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) and Node.js SQLite.

Each open pull request gets its own persistent conversation thread and isolated git worktree. Reviews, findings, Q&A, pending approvals, and model selections survive crashes and restarts locally in SQLite.

![PR Shepherd — PR Table & Live Activity](docs/screenshots/pr-table.png)

## Contents

- [Highlights](#highlights)
- [Install & Quick Start](#install--quick-start)
- [Configure](#configure)
- [Using the TUI](#using-the-tui)
- [Documentation](#documentation)

## Highlights

- **Local-only by default, human-gated actions**: reviews stay local. Posting a review, pushing, or opening a PR always parks on a durable approval gate that you approve (`a`), edit (`e`), or reject (`x`). A bash guard blocks direct `git push` and other destructive commands. It is defense in depth, not the security boundary: see [Security model](docs/security.md).
- **Sandboxed agents**: agent code runs in a [Docker Sandboxes](https://docs.docker.com/ai/sandboxes) microVM (`sbx`) with no credentials, no network by default, and a frozen, hash-bound patch for publishing.
- **Durable per-PR conversations and worktrees**: each PR has its own isolated worktree, reviews incremental diffs, and never re-raises resolved findings.
- **Repo agents with `SKILL.md` skills**: press `w` for the Repos Hub, launch repo-wide runs in isolated worktrees, and open approval-gated PRs. See [Repo runs & skills](docs/repo-runs-and-skills.md).
- **Findings, Q&A, and editor jump**: track `critical` / `major` / `minor` / `question` findings with inline replies and jump to `file:line` in your editor.
- **Full PR diff, CI logs, and GitHub comments**: inspect diffs, hand failing CI logs to the agent, and read comment threads with unread detection.
- **Fast filtering and live search**: filter pills (`1`–`7`), status, repo, sort, and token search such as `status:`, `repo:`, `@me`, `ci:`, `is:`.
- **Command palette (`Ctrl+K`)**: forgot a hotkey? Type a few letters and run the action. Only actions that work in the current view are listed.
- **Any model, with cost tracking**: standard provider env vars, `~/.pi/agent/` configs, or custom proxies. Switch models live (`m` / `M`), cycle reasoning effort (`T`), and watch per-PR cost (`g`).

The full text of each feature is in [Features in detail](docs/features.md).

## Install & Quick Start

### Prerequisites

- **Git** and authenticated **GitHub CLI** (`gh auth status`)
- **Node.js 24+** (installed automatically by Homebrew)
- **Docker Sandboxes** (`sbx`) for agent code execution: macOS 14+ on Apple silicon, or Linux with KVM, and a Docker sign-in. Without `sbx`, reviews use the fetched diff only. See [Security model](docs/security.md).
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

## Configure

PR Shepherd loads `~/.config/pr-shepherd/config.toml` (or `--config <path>` / `PR_SHEPHERD_CONFIG`). Precedence is **CLI flags > environment variables > `config.toml` > defaults**. Most setups need only a few lines:

```toml
repos = ["~/code/my-app", "~/code/my-api"]   # local git checkouts to watch
post_comments = false                        # keep reviews local (use `P` to draft a GitHub comment)
model = "anthropic/claude-sonnet-4-6"        # optional: auto-detected if omitted
thinking_level = "medium"                    # off | minimal | low | medium | high | xhigh | max

[filters]
ignore_authors = ["dependabot[bot]", "renovate[bot]"]
ignore_labels = ["wip", "do-not-review"]
```

See [Configuration](docs/configuration.md) for custom review prompts, per-repo overrides, custom proxy providers, skills sources, and budgets.

## Using the TUI

Press **`Ctrl+K`** in any main view for the **command palette**. Type to search every action that works right now, then press `Enter`. Each row shows its hotkey.

![PR Shepherd — Command Palette (Ctrl+K)](docs/screenshots/command-palette.png)

`Enter` opens the 6-tab PR inspector: `1:Findings`, `2:Approval`, `3:Live`, `4:Changes`, `5:CI`, `6:Comments`.

| Key | Action |
|---|---|
| `Ctrl+K` | Command palette |
| `↑` / `↓`, `Enter`, `Esc` | Navigate, inspect, go back |
| `/` | Search PRs or the current tab |
| `a` / `x` / `e` | Approve / reject / edit a parked draft |
| `r` / `s` / `f` | Review / steer the agent / fork a side question |
| `w` / `g` / `L` | Repos Hub / Agents & Cost / event log |
| `m` / `T` | Model picker / thinking level |
| `?` | Full help |

All keybindings, the inspector tabs, and more screenshots are in [Interactive TUI](docs/tui.md).

## Documentation

| Page | What it covers |
|---|---|
| [Security model](docs/security.md) | Sandbox, credentials, network, trusted publishing, limits |
| [Configuration](docs/configuration.md) | `config.toml`, prompts, per-repo overrides, proxies, budgets |
| [Repo runs & skills](docs/repo-runs-and-skills.md) | Repos Hub, `SKILL.md` discovery, isolated worktrees, PR creation |
| [Interactive TUI](docs/tui.md) | Inspector tabs, all keybindings, search syntax, screenshots |
| [CLI & REPL](docs/cli.md) | One-shot commands, flags, environment variables, REPL commands |
| [Features in detail](docs/features.md) | Full text of each highlight |
| [Development & releasing](docs/development.md) | Checks, tests, golden tests, releases, project structure |
| [Plans](docs/plans/ROADMAP.md) | Design plans and roadmap |
