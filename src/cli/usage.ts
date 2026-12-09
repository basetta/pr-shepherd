import { renderOptionsHelp } from "../config.ts";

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
${renderOptionsHelp()}`);
}
