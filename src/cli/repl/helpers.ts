import type readline from "node:readline/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationView, LiveState } from "@earendil-works/pi-durable";
import { extractAssistantText, type PrShepherd } from "../../shepherd.ts";
import { BOLD, DIM, RESET } from "../colors.ts";

export async function watchConversationInteractive(
	shepherd: PrShepherd,
	identifier: string,
	rl: readline.Interface,
): Promise<void> {
	const { ref, watch } = await shepherd.watchPr(identifier, BACKGROUND_CONTEXT);
	console.log(`${BOLD}Watching ${ref.key}${RESET} ${DIM}(press Enter to stop watching)${RESET}`);

	let lastSummary = "";
	const renderView = (view: ConversationView) => {
		const live = view.docs["pi.live"] as LiveState | undefined;
		const parts: string[] = [];
		if (live?.run) {
			parts.push(`run(turns=${live.run.turns})`);
		} else {
			parts.push("idle");
		}
		if (live?.tools && live.tools.length > 0) {
			parts.push(`tools=[${live.tools.map((t) => `${t.name}:${t.status}`).join(", ")}]`);
		}
		const partial = live?.generation?.message as AssistantMessage | undefined;
		const partialText = partial ? extractAssistantText(partial) : "";
		if (partialText) {
			parts.push(`streaming=${JSON.stringify(partialText.slice(-120))}`);
		}
		if (live?.runFailure) {
			parts.push(`failure=${live.runFailure.reason}${live.runFailure.detail ? `(${live.runFailure.detail})` : ""}`);
		}
		const line = parts.join(" | ");
		if (line !== lastSummary) {
			lastSummary = line;
			console.log(`  ${DIM}[watch]${RESET} ${line}`);
		}
	};

	renderView(watch.value);
	watch.start(async (call) => {
		if (call.kind === "value") renderView(call.value);
	});

	await rl.question("");
	await watch.stop();
	console.log(`${DIM}Stopped watching ${ref.key}.${RESET}`);
}

export function printHelp(): void {
	console.log(`
${BOLD}Commands:${RESET}
  ui / tui                       Open the interactive PR table, Repos Hub & inspector
  doctor                         Run preflight checks (repos, gh CLI auth, SSH git auth, model config)
  agents / status                Show how many agents are working right now and what they're doing
  repos                          List watched local git repositories
  add-repo <path>                Watch a local git repository and poll its open PRs
  remove-repo <repo|path>        Stop watching a repository
  skills [repo]                  List discovered SKILL.md skills with source and description
  run <repo> [--skill <n>]... [prompt] Start an isolated repo-level agent run
  runs [repo]                    List repo runs with status, skills, findings count, and cost
  show-run <runId>               Show repo run summary, findings, pending PR approval, and transcript
  steer-run <runId> <message>    Steer a running repo agent or send a follow-up instruction
  answer-run <runId> <id> <msg>  Answer a repo-run finding so the agent acts on it immediately
  abort-run <runId>              Abort an active repo run or parked PR creation approval
  export-run <runId> [file.md]   Export repo run report & findings as Markdown
  delete-run <runId>             Abort and remove a repo run + its isolated worktree
  poll                           Wake the sleeping poller task immediately
  events [count]                 Show recent shepherd event log entries
  list                           Show all tracked PRs, working status, findings, and pending approvals
  open <pr>                      Open a pull request on GitHub in your default browser
  rebase <pr> [branch] [--agent-on-conflict] Rebase PR onto base/main/master & force-push with lease
  merge <pr> [--squash|--rebase|--merge] [--auto] [--delete-branch] Merge PR on GitHub
  close <pr> [comment]           Close a pull request on GitHub (add --delete-branch to delete branch)
  abort <pr>                     Abort an active agent run or parked approval on a PR
  reset <pr>                     Discard uncommitted local edits in a PR worktree
  diff / changes <pr>            Show code changes / git diff made by the agent in the PR worktree
  ci / checks <pr>               Show CI status and failing job log excerpts for a PR
  rerun-ci <pr>                  Re-run failed GitHub Actions workflow jobs for a PR
  fix-ci <pr>                    Send failing CI logs to the PR agent to diagnose and fix
  comments <pr>                  Show GitHub PR conversation comments, reviews, and inline threads
  export <pr> [file.md]          Export PR findings, Q&A, and approval draft as Markdown
  review <pr>                    Manually submit a review run for a PR
  show <pr>                      Show findings, summary, pending approval, pushed commits, and transcript
  answer <pr> <id> <reply>       Answer a finding/question so the agent starts working on it immediately
  watch <pr>                     Attach live view stream to a PR conversation
  steer <pr> <message>           Steer a running agent or ask a follow-up question
  fork <pr> <question>           Fork a PR thread for an isolated deep-dive question
  approvals                      List all parked review, git push, or PR creation approvals
  approve <pr|runId|taskId>      Signal approval to publish review, push commits, or create PR
  approve-pr <pr> [comment]      Directly approve a PR on GitHub (even when no draft is parked)
  draft-review <pr> [f-N] [msg]  Draft an approval-gated GitHub review (even with post_comments=false)
  reject <pr|runId|taskId> [fb]  Reject the parked review/push/PR creation and send feedback
  models [filter]                List available models (proxy, OAuth, and env-keyed providers)
  model [pr] <provider>/<id>     Show or switch model globally (persisted) or for a single PR
  thinking [level|default]       Show or set reasoning effort (off|minimal|low|medium|high|xhigh|max|default)
  budget [session=N daily=N pr=N run=N|clear] Show or live-update USD spend caps (persisted in SQLite)
  config [comments on|off|init]  Show config & sources, toggle PR commenting, or write starter config.toml
  gc / prune-worktrees           Remove orphaned PR & repo-run worktrees and run git worktree prune
  tasks                          Inspect live durable tasks (poller, runs, parked approvals)
  usage                          Show session token & cost totals
  quit                           Gracefully close harness (state persists in SQLite)
`);
}
