export function printCliUsage(): void {
	console.log(`pr-shepherd — stateful local AI pull-request review and fix shepherd

Usage:
  pr-shepherd [options]
  pr-shepherd <command> [args] [options]

Commands (one-shot, non-interactive):
  doctor [--json]            Run startup preflight checks (repos, gh CLI auth, SSH git auth, sandbox, model config)
  status [--json]            Show watched repos, tracked PRs, findings, sandbox state, and pending approvals
  config [--json]            Show effective configuration, value sources, and sandbox status
  approvals [--json]         List parked GitHub review, git push, and PR creation approvals
  gc [--json]                Prune orphaned PR and repo-run worktrees on disk
  export <pr> [file.md]      Export PR findings & Q&A as Markdown (stdout or file)
  skills [repo] [--json]     List discovered SKILL.md skills with source and description
  runs [repo] [--json]       List repo-level agent runs, findings, and status
  export-run <runId> [file]  Export repo run report & findings as Markdown (stdout or file)

Options:
  -h, --help                 Show this help message and exit
  -v, --version              Show version number and exit
  -c, --config <path>        Path to TOML config file (default: $XDG_CONFIG_HOME/pr-shepherd/config.toml)
  --init-config [path]       Write a starter config.toml (add --force to overwrite)
  -r, --repo <path>          Local git repository to watch (repeatable)
  --db <path>                SQLite database path (default: .pr-shepherd/shepherd.sqlite)
  --worktrees <dir>          Directory for isolated PR git worktrees
  --comment / --no-comment   Enable or disable GitHub PR review commenting (default: disabled / local-only)
  --auto-review / --no-auto-review
                             Auto-review newly discovered PRs or track them as queued
  --poll-ms <ms>             GitHub PR polling interval in ms (default: 60000)
  --max-concurrency <n>      Max concurrent active PR reviews (default: 3)
  --include-drafts           Also track and review draft PRs
  --notify                   Enable desktop + bell notifications
  --model <provider>/<id>    Override default model
  --thinking <level>         Set reasoning effort (off|minimal|low|medium|high|xhigh|max)
  --max-cost-per-pr <usd>    Cap cumulative USD spend per PR conversation
  --max-cost-per-run <usd>   Cap cumulative USD spend per repo-level agent run
  --max-daily-cost <usd>     Cap cumulative USD spend per UTC day
  --max-session-cost <usd>   Cap cumulative USD spend across the session
  --auto-investigate-ci      Auto-steer PR agent with failure logs when CI fails (opt-in)
  --sandbox <sbx|off>        Agent code execution: Docker Sandboxes (default) or explicit unsandboxed opt-out
  --sandbox-network <mode>   deny (default) or registries (opt into package-registry egress)
  --sandbox-agent <name>     sbx agent image name (default: shell)
  --sandbox-template <ref>   Optional sbx --template image
  --pi-agent-dir <dir>       Directory containing Pi settings.json/models.json/auth.json
  --skill-dir <dir>          Additional directory to scan for SKILL.md skills (repeatable)
  --skip-preflight           Skip interactive startup preflight prompt on auth/repo errors
  --repl                     Launch in line-based command REPL instead of TUI`);
}
