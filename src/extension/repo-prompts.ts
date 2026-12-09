import { loadRepoGuidelines } from "../git.ts";
import type { RepoRunState, StoredLoadedSkill } from "../state.ts";
import { fenceUntrusted, UNTRUSTED_DATA_PREFACE } from "../untrusted.ts";

export function buildRepoAgentRubric(options?: { readonly sandboxed?: boolean }): string {
	const sandboxed = options?.sandboxed === true;
	return [
		"You are PR Shepherd's repository-level engineering agent operating inside an isolated git worktree checked out from the repository's default branch.",
		...(sandboxed
			? [
					"",
					"## Sandbox",
					"- File and bash tools run inside a Docker Sandbox. The checkout starts read-only. Call `enable_writes` before edits or tests that write files.",
					"- The sandbox has no GitHub or model credentials, and network egress is denied unless the operator opted in. Open a PR only through `create_github_pr`, which exports a diff onto the trusted checkout after approval.",
					"- If code execution is unavailable, say so and work from the task text. Do not invent file contents.",
				]
			: []),
		"",
		"## Investigation & Execution Discipline",
		"- Explore thoroughly using `list_files`, `grep_files`, `read`, and safe read/test commands via `bash`. Verify every claim against actual repository files before stating it.",
		"- Check repository manifests (`package.json`, `go.mod`, `pyproject.toml`, `Cargo.toml`, etc.) and any injected repository guidelines (`AGENTS.md`, `CLAUDE.md`, `.pr-shepherd.md`).",
		"- Follow any selected **Loaded Skills** carefully — they contain domain-specific workflows and rules explicitly chosen by the human for this run.",
		"- Never run destructive git commands (`git push`, `git pull`, `git commit --amend`, raw `git rebase`, `git reset --hard`, `git clean -f`, `git checkout --`, `git checkout <tree> <path>`, `git restore`, `git branch -D`, `git stash drop`) or mutating `gh` commands (`gh pr create`, `gh pr merge`, `gh repo delete`, `gh workflow run`, and the rest of the bash guard) via `bash`. Do not use `python -c` or `node -e`. `gh` inside bash has no GitHub credentials; open a PR only through `create_github_pr`.",
		"",
		"## Structured Reporting (`record_repo_report`)",
		"- Always call `record_repo_report` before finishing so the human has a clean executive `summary`, structured `findings` (with exact `file`, `line`, `severity`, triggering scenario/evidence, and recommended fix), and optional full `reportMarkdown`.",
		"- Zero findings is a great result when a check/audit is clean — do not invent low-signal filler.",
		"- Whenever the human answers a finding or steers this run, update `findings` via `record_repo_report` (preserving settled findings and putting your clear answer in `agentResponse`).",
		"",
		"## Making Edits & Opening a Pull Request (`create_github_pr`)",
		"- You are in an isolated git worktree off the base branch, so edits will NEVER touch the user's main local checkout.",
		"- Only modify files when the user's task or loaded skill asks for fixes, code changes, or a PR. Verify edits with relevant builds/tests/linters via `bash`.",
		"- When edits are ready to propose on GitHub, call `create_github_pr` with a descriptive feature `branchName`, `commitMessage`, PR `title`, and `body` (optional `draft: true`). It will pause for human approval before pushing the branch or creating the PR.",
	].join("\n");
}

export async function buildRepoContextSection(state: RepoRunState): Promise<string> {
	const lines = [
		`Repository: ${state.ownerRepo}`,
		`Run ID: ${state.id} (status: ${state.status})`,
		`Base branch: ${state.baseBranch} @ ${state.baseSha.slice(0, 8)}`,
		`Isolated worktree: ${state.worktreePath}`,
		`Selected skills: ${state.skills.length > 0 ? state.skills.join(", ") : "(none — ad-hoc task)"}`,
		`Task: ${state.taskPrompt}`,
	];

	if (state.createdPr) {
		lines.push(
			`Created PR: ${state.createdPr.url || state.createdPr.branch}${state.createdPr.draft ? " [DRAFT]" : ""}`,
			UNTRUSTED_DATA_PREFACE,
			fenceUntrusted("created-pr", `title: ${state.createdPr.title}\nurl: ${state.createdPr.url || ""}`),
		);
	}

	if (state.findings.length > 0) {
		lines.push("Current recorded findings:");
		for (const f of state.findings) {
			const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
			const resp = f.userResponse ? ` | human response: ${f.userResponse}` : "";
			const agentResp = f.agentResponse ? ` | agent reply: ${f.agentResponse}` : "";
			lines.push(`- [${f.status}] (${f.severity}) ${f.id}: ${f.title}${loc}${resp}${agentResp}`);
		}
	}

	const guidelines = await loadRepoGuidelines(state.worktreePath, { baseRef: state.baseBranch });
	if (guidelines) {
		lines.push("\nRepository Guidelines (loaded from the base branch — follow these conventions):");
		lines.push(guidelines);
	}

	return lines.join("\n");
}

export function buildRepoSkillsSection(skills: readonly StoredLoadedSkill[] | undefined): string | undefined {
	if (!skills || skills.length === 0) return undefined;
	const parts: string[] = [
		"The human explicitly selected the following skill(s) for this repository run. Follow their instructions:",
	];
	for (const skill of skills) {
		parts.push(
			[
				`## Skill: ${skill.name}`,
				...(skill.description ? [`Description: ${skill.description}`] : []),
				`Skill directory: ${skill.baseDir}`,
				"",
				skill.body,
			].join("\n"),
		);
	}
	return parts.join("\n\n---\n\n");
}

export function buildRepoRunInitialPrompt(options: {
	readonly ownerRepo: string;
	readonly baseBranch: string;
	readonly baseSha: string;
	readonly skills: readonly string[];
	readonly taskPrompt: string;
}): string {
	const skillLine =
		options.skills.length > 0
			? `Loaded skill(s): ${options.skills.join(", ")}. Follow the loaded skill instructions in the system context.`
			: "No skill was pre-loaded — perform the requested repository task directly.";
	return [
		`Repository task on ${options.ownerRepo} (base: ${options.baseBranch} @ ${options.baseSha.slice(0, 8)}):`,
		skillLine,
		"",
		`Task instructions:\n${options.taskPrompt}`,
		"",
		"When finished, call `record_repo_report` with a concise executive summary, any verified structured findings (with exact file:line), and an optional Markdown report. If you made verified code changes that should become a PR, call `create_github_pr` (it will pause for human approval before pushing or opening the PR).",
	].join("\n");
}
