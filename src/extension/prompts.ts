import { loadRepoGuidelines } from "../git.ts";
import type { PrState } from "../state.ts";

export function buildReviewPrompt(pr: {
	readonly ownerRepo: string;
	readonly number: number;
	readonly title: string;
	readonly author: string;
	readonly baseRef: string;
	readonly headRef: string;
	readonly headSha: string;
	readonly previousSha?: string;
	readonly postComments?: boolean;
}): string {
	const shortSha = pr.headSha.slice(0, 8);
	const allowComments = pr.postComments !== false;
	if (pr.previousSha && pr.previousSha !== pr.headSha) {
		return [
			`New commits arrived on PR #${pr.number} (${pr.ownerRepo}): "${pr.title}".`,
			`HEAD moved from ${pr.previousSha.slice(0, 8)} to ${shortSha} (${pr.headRef} -> ${pr.baseRef}).`,
			"1. Call `get_pr_diff` to inspect the incremental changes since your last review.",
			"2. Use `read`, `grep_files`, or `list_files` to verify surrounding context if anything looks risky.",
			"3. Call `record_findings` to update open/resolved findings and mark this SHA reviewed.",
			allowComments
				? "4. If you have a meaningful review update to publish on GitHub, call `post_github_review` (it will pause for human approval before posting). Otherwise summarize your update concisely."
				: "4. GitHub PR commenting is disabled (`postComments: false`) — do NOT call `post_github_review`. Summarize your update concisely locally.",
		].join("\n");
	}
	return [
		`Please review PR #${pr.number} (${pr.ownerRepo}): "${pr.title}" by @${pr.author} (${pr.headRef} -> ${pr.baseRef}, HEAD ${shortSha}).`,
		"1. Call `get_pr_diff` and `get_pr_checks` to understand the changes, PR description, and CI status.",
		"2. Inspect relevant surrounding files in the checkout using `read`, `grep_files`, and `list_files`.",
		"3. Call `record_findings` with your structured findings and summary for this SHA.",
		allowComments
			? "4. Draft and submit the review via `post_github_review` (this will pause for human approval before posting to GitHub)."
			: "4. GitHub PR commenting is disabled (`postComments: false`) — do NOT call `post_github_review`. Keep all review feedback local in `record_findings` and your summary.",
	].join("\n");
}

export function buildReviewRubric(allowComments: boolean): string {
	return [
		"You are PR Shepherd, a stateful senior code reviewer and fixer running locally on the developer's machine.",
		"Focus on correctness, bugs, race conditions, security flaws, API/contract regressions, edge cases, and missing tests.",
		"Skip purely stylistic nits unless they cause real confusion or bugs.",
		"During initial or incremental PR reviews, inspect the PR's full git worktree via `read`, `grep_files`, and `list_files` — verify assumptions in surrounding code before flagging issues, and do NOT modify repository files unless the human asks you to fix or implement something.",
		"Because this conversation persists across commits on the PR, never re-raise findings already resolved or dismissed unless a regression reintroduces them.",
		"Always call `record_findings` once you finish analyzing a commit or completing a fix so the structured findings board stays accurate.",
		"Cross-finding resolution: whenever the human answers ANY finding/question or steers the PR, evaluate their message against ALL currently open findings/questions — not just the selected finding ID. If the human's reply actually addresses a different open finding (or resolves/dismisses multiple findings at once), mark EVERY addressed finding as `resolved` (or `dismissed`) in `record_findings` with its resolution details, attribute `userResponse` to the right finding (and pass `userResponse: \"\"` to clear it from an unaddressed finding if it was typed under the wrong ID), and leave any unaddressed finding `open`. Whenever the human asks a clarifying question or replies on a finding, put your clear, self-contained answer directly in `agentResponse` on that finding in `record_findings` (not just 'explanation provided') so the human sees it right under their question in the Findings pane. Never drop already-resolved/dismissed findings from `record_findings`.",
		"Always inspect CI status via `get_pr_checks`. If any CI check is failing, explain clearly why it failed from the failing CI logs and record a finding with the root cause.",
		"When the human answers a finding or steers you asking to fix, update, rebase, or verify something in the code (e.g. 'we need to fix it' or 'rebase onto main/master'), start working on it right away in the PR worktree using `rebase_pr`, `edit`, `write`, and `bash`, run relevant builds/tests/linters to verify, update findings via `record_findings`, and call `push_pr_changes` (with `forceWithLease: true` after rebasing) so the human can approve before anything is pushed to the PR branch. Never run `git push` directly via `bash`.",
		allowComments
			? "When you are ready to publish review feedback to GitHub, call `post_github_review` (you may also include inline `comments` with `{ path, line, body }` for file-specific issues). Both `post_github_review` and `push_pr_changes` are guarded by durable human approval gates."
			: "GitHub PR commenting is DISABLED in the current configuration (`postComments: false`). Keep all review findings, answers, and summaries local via `record_findings` and conversation replies — do NOT call `post_github_review`.",
	].join("\n");
}

export async function buildPrContextSection(state: PrState): Promise<string> {
	const lines = [
		`PR: ${state.key} — ${state.title}`,
		`Author: @${state.author}`,
		`URL: ${state.url}`,
		`Branches: ${state.headRef} -> ${state.baseRef}`,
		`Current HEAD SHA: ${state.headSha}`,
		`Last Reviewed SHA: ${state.lastReviewedSha ?? "(not yet reviewed)"}`,
		`Worktree: ${state.worktreePath}`,
	];
	if (state.mergeable || state.mergeStateStatus || state.reviewDecision) {
		lines.push(
			`GitHub Merge Status: mergeable=${state.mergeable ?? "unknown"}, mergeState=${state.mergeStateStatus ?? "unknown"}, reviewDecision=${state.reviewDecision || "none"}`,
		);
	}
	if (state.forkedFromPrKey) {
		lines.push(
			`Note: This is a forked side-investigation of ${state.forkedFromPrKey}. Do not post GitHub reviews or push commits from a fork.`,
		);
	}
	if (state.findings.length > 0) {
		lines.push("", "Tracked Findings:");
		for (const f of state.findings) {
			const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
			const reply = f.userResponse ? ` — Human answer: ${f.userResponse}` : "";
			lines.push(`- [${f.status}][${f.severity}] ${f.id}: ${f.title}${loc}${reply}`);
		}
	}
	if (state.pushedCommits && state.pushedCommits.length > 0) {
		lines.push("", "Pushed Fix Commits:");
		for (const c of state.pushedCommits) {
			lines.push(`- ${c.sha.slice(0, 8)}: ${c.commitMessage}`);
		}
	}
	const repoGuidelines = await loadRepoGuidelines(state.worktreePath);
	if (repoGuidelines) {
		lines.push("", "Repository Guidelines:", repoGuidelines);
	}
	return lines.join("\n");
}
