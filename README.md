# PR Shepherd

A local AI assistant that watches your GitHub pull requests, reviews changes in isolated git worktrees, and helps you fix issues from a terminal UI.

Reviews stay local and survive crashes in SQLite. Nothing is posted, pushed, or opened on GitHub until you approve it.

![PR Shepherd — PR Table & Live Activity](docs/screenshots/pr-table.png)

## How it works

- **Durable per-PR reviews**: Each open PR gets its own isolated worktree and persistent conversation thread. New commits trigger incremental reviews without re-raising resolved findings.
- **Human-gated actions**: Reviews stay local by default. Posting comments, pushing fixes, rebasing, or opening a PR always stops at an approval gate where you approve, edit in `$EDITOR`, or reject.
- **Sandboxed agent execution**: Agent commands run inside a [Docker Sandboxes](https://docs.docker.com/ai/sandboxes) microVM (`sbx`) with no credentials and no network by default. The agent never pushes from the VM — PR Shepherd applies a frozen, hash-checked patch and pushes from your host after you approve. See [Security model](docs/security.md).
- **Flexible models & repo runs**: Use standard LLM env vars, `~/.pi/agent/` configs, or custom proxies. Run repo-wide tasks with `SKILL.md` skills and track per-PR token cost.

## Quick start

Requires `git`, authenticated `gh` (`gh auth status`), and an LLM credential (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, or `~/.pi/agent/`).

To let agents run commands and read files from disk, install [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/get-started) (`sbx`), sign in, and disable SSH agent forwarding (`sbx settings set ssh.agentForwardingEnabled false && sbx daemon restart`). Without `sbx`, reviews use the fetched diff only — or pass `--sandbox off` to run tools directly on your host.

```bash
brew install basetta/tap/pr-shepherd

# Verify git, gh auth, sbx settings, and model connectivity
pr-shepherd doctor

# Start the TUI watching a local repository (saved for future runs)
pr-shepherd --repo /path/to/your/repo
```

<details>
<summary>Run from source (Node.js 24+)</summary>

```bash
git clone https://github.com/basetta/pr-shepherd.git
cd pr-shepherd
npm install

# Run directly in dev mode
npm start -- --repo /path/to/your/repo

# Or build and link globally
npm run build
npm link
```

</details>

## Configuration

Run `pr-shepherd --init-config` to generate `~/.config/pr-shepherd/config.toml`. Most setups need only a few lines:

```toml
repos = ["~/code/my-app", "~/code/my-api"]
post_comments = false
model = "anthropic/claude-sonnet-4-6" # optional: auto-detected if omitted
thinking_level = "medium"

[filters]
ignore_authors = ["dependabot[bot]", "renovate[bot]"]
ignore_labels = ["wip", "do-not-review"]
```

See [Configuration](docs/configuration.md) for prompts, per-repo overrides, custom proxy providers, skills, and cost budgets.

## Using the TUI

- Press **`Enter`** on a PR to open the inspector (`Findings`, `Approval`, `Live`, `Changes`, `CI`, `Comments`).
- Press **`Ctrl+K`** in any view to search and run available actions from the command palette.
- Press **`?`** for full keybinding help.

See [Interactive TUI](docs/tui.md) for all keybindings, search filters, and more screenshots.

## Documentation

- [Security model](docs/security.md) — sandbox isolation, credentials, network policy, and trusted publishing
- [Configuration](docs/configuration.md) — `config.toml`, custom prompts, per-repo overrides, proxies, and budgets
- [Interactive TUI](docs/tui.md) — inspector tabs, keybindings, live search syntax, and screenshots
- [Repo runs & skills](docs/repo-runs-and-skills.md) — Repos Hub, `SKILL.md` discovery, and approval-gated PR creation
- [CLI & REPL](docs/cli.md) — one-shot subcommands, flags, environment variables, and REPL commands
- [Development & releasing](docs/development.md) — checks, tests, release workflow, and project layout
