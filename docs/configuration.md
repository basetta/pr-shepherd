# Configuration

[← Back to the README](../README.md) · [All documentation](README.md)

PR Shepherd loads **`$XDG_CONFIG_HOME/pr-shepherd/config.toml`** (defaulting to `~/.config/pr-shepherd/config.toml`), or a custom path via `--config <path>` / `PR_SHEPHERD_CONFIG`.

Precedence is **CLI flags > Environment variables > `config.toml` > Defaults**.

## Simple Configuration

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

## Custom Review Prompts

- **Global instructions**: Drop Markdown guidelines in **`~/.config/pr-shepherd/prompt.md`** (auto-loaded when present).
- **Per-repo instructions**: Set `review_prompt` or `review_prompt_file` under `[repo."owner/repo"]` in `config.toml`.
- **In-repo guidelines**: `.pr-shepherd.md`, `AGENTS.md`, `CLAUDE.md`, and `.github/AGENTS.md` inside each PR's repo are also loaded automatically.

## Advanced Configuration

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

## Budget & Cost Calculation

When `[budget]` is configured (`max_cost_per_pr` / `max_cost_per_run` / `max_daily_cost` / `max_session_cost`, or `--max-cost-per-pr` / `--max-cost-per-run` / `--max-daily-cost` / `--max-session-cost`):

- **Scope**: `max_cost_per_pr` caps cumulative USD spend on a single PR conversation; `max_cost_per_run` caps spend on a single repo-level agent run (falling back to `max_cost_per_pr` if unset); `max_daily_cost` caps spend in the current UTC day (auto-rolling at UTC midnight); `max_session_cost` caps cumulative USD spend across all conversations stored in the SQLite database.
- **How USD cost is calculated**: Each model turn records input, output, cache-read, and cache-write token counts in SQLite (`UsageDoc`). Cost uses `pi-ai`'s configured provider/model pricing first (including any custom `cost = { input, output, cache_read, cache_write }` per 1M tokens under `[providers.*.models]`). For proxies that report `$0` cost, `pr-shepherd` automatically estimates USD spend from token counts using per-1M-token family defaults (Claude Opus `$15/$75`, Sonnet `$3/$15`, Haiku `$0.80/$4`, GPT `$2.50/$10`, GPT mini/nano `$0.40/$1.60`, Gemini `$1.25/$10`, Flash `$0.30/$2.50`, DeepSeek `$0.27/$1.10`). Unknown custom model names without configured `cost` report `$0`.
- **Enforcement & live override**: Checked before poller auto-reviews (excess PRs stay tracked as `queued`), before manual reviews and repo runs, and before each tool call (`beforeTool`, still allowing `record_findings` / `record_repo_report` so an in-flight agent can save findings and wrap up). In the TUI, pressing **`r`** on an over-budget PR (or starting an over-budget repo run) offers a `[y/N]` one-run override, and pressing **`B`** (or `budget` in the REPL) lets you adjust or clear limits live without restarting. Because checks run between turns/tool calls, spend can slightly overshoot a cap by up to one in-flight turn.
