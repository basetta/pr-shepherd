# Phase 5 — Repo Views & Repo-Level Agents with Skills

Goal: Add repository-scoped views (Repos Hub + 6-tab Repo Inspector) and durable repository-level AI agent runs powered by auto-discovered `SKILL.md` skills, isolated git worktrees, structured findings/reports, and approval-gated branch/PR creation.

---

## Key Design Decisions

- **TUI Navigation**: Dedicated **Repos Hub** (`w`) + 6-tab **Repo Inspector** (`1:PRs`, `2:Runs & Report`, `3:Approval`, `4:Live`, `5:Changes`, `6:Skills`) rather than an always-on sidebar rail.
- **Execution Isolation & Write Safety**: Every repo run executes in an isolated git worktree off `origin/<defaultBranch>` (`<worktreesDir>/<safeRepo>-run-<shortId>`), never touching the user's local checkout. Edits can be published only through a durable human approval gate (`CreatePrApproval` → push new branch + `gh pr create`).
- **Skill Discovery vs. Loading**: Standard `SKILL.md` files (YAML frontmatter `name` + `description` + Markdown body) are indexed as lightweight metadata from configurable sources (`repo`, `config`, `user`, `pi`, `claude`) and filtered by optional `skill_sources` / `enabled_skills` / `disabled_skills` rules in `config.toml`. **Zero skill bodies are auto-loaded** — you explicitly choose which 0, 1, or N skills to load for each run in the TUI Skill Picker (or `--skill` in CLI), with optional per-repo `default_skills` pre-checked for convenience.
- **Structured Outputs**: Repo runs reuse `PrFinding[]` (severity, `file:line`, Q&A, status, Markdown export) alongside a summary/report via `record_repo_report`, stored in a sibling durable conversation doc (`RepoRunDoc`).

---

## Task 5.1: Standard `SKILL.md` Discovery Loader & Config Extensions

### Problem
Users maintain reusable domain skills (`SKILL.md` files) across Pi, Claude, repo-local directories, and custom paths, but `pr-shepherd` has no skill loader, precedence model, or config support for skill directories and per-repo defaults.

### Design
1. Create `src/skills.ts`:
   - Define `SkillSource = "repo" | "config" | "user" | "pi" | "claude"`, `DiscoveredSkill` (metadata-only: `name`, `description`, `filePath`, `baseDir`, `source`, `isDefault?`), and `LoadedSkill` (`DiscoveredSkill & { body: string }`).
   - Implement `parseSkillFrontmatter(raw, filePath, source)` (lightweight metadata extraction for discovery) and `loadSkillContent(skill)` (lazy body reader called **only** for skills explicitly chosen for a run). Support single-line, quoted, and folded/multiline descriptions, with fallback to directory name if `name` is omitted.
   - Implement `discoverSkills(options)` scanning recursively (bounded depth, skipping `node_modules`/`.git`) across enabled `skillSources` (default all 5) in precedence order (higher wins on case-insensitive `name` collision):
     1. Repo-local: `<repo>/.agents/skills`, `<repo>/.claude/skills`, `<repo>/.pr-shepherd/skills` (`repo`)
     2. Explicit `skillDirs` from `config.toml` (`config`)
     3. `~/.config/pr-shepherd/skills` (`user`)
     4. `<piAgentDir>/skills` (`~/.pi/agent/skills`) (`pi`)
     5. `~/.claude/skills` (`claude`)
   - Filter discovered catalog with optional `enabledSkills` (allowlist) and `disabledSkills` (denylist) so users can control which discovered skills appear in the catalog globally or per repo.
   - Mark `isDefault: true` for per-repo `default_skills` and sort defaults first, then by source priority and alphabetical name.
   - Implement `loadSelectedSkills(catalog, requestedNames)` to load full `SKILL.md` bodies strictly for the skill(s) selected by the user (failing clearly on unknown skill names).
2. Extend `src/config.ts`:
   - Top-level skill config (or `[skills]` table):
     - `skill_dirs = [...]` (`skillDirs?: readonly string[]`, with `~/` expansion relative to config file dir)
     - `skill_sources = ["repo", "config", "user", "pi", "claude"]` (`skillSources?: readonly SkillSource[]`)
     - `enabled_skills = [...]` (`enabledSkills?: readonly string[]`)
     - `disabled_skills = [...]` (`disabledSkills?: readonly string[]`)
   - Per-repo `[repo."owner/repo"]` overrides:
     - `default_branch` (`defaultBranch?: string`)
     - `enabled_skills = [...]` (`enabledSkills?: readonly string[]` — optional per-repo allowlist)
     - `default_skills = [...]` (`defaultSkills?: readonly string[]` — pre-checked in the Skill Picker, toggleable before launch)
   - Optional `[budget]`: `max_cost_per_run` (`maxCostPerRun?: number`, falling back to `maxCostPerPr` when checking repo runs).
   - Update `writeStarterConfig()` with commented examples.

### Files
- `src/skills.ts` (new)
- `src/config.ts`
- `test/skills.test.ts` (new)

### Acceptance Criteria
- [x] `parseSkillFrontmatter` / `loadSkillContent` parse YAML frontmatter (`name`, `description`) and body cleanly across single-line, quoted, and folded/multiline descriptions; discovery does not load bodies into agent context automatically.
- [x] `discoverSkills` respects `skill_sources`, deduplicates by precedence (`repo > config > user > pi > claude`), applies `enabled_skills` / `disabled_skills` filtering, and marks per-repo `default_skills`.
- [x] `loadSelectedSkills` loads full `SKILL.md` contents only for explicitly chosen skill names and errors cleanly on unknown names.
- [x] `config.toml` parses `skill_dirs`, `skill_sources`, `enabled_skills`, `disabled_skills`, `[repo."owner/repo"].default_branch`, `[repo."owner/repo"].enabled_skills`, `[repo."owner/repo"].default_skills`, and `[budget].max_cost_per_run`.
- [x] `npm run check && npm run build` passes.

---

## Task 5.2: Durable Repo Runs, Isolated Worktrees & Approval-Gated PR Creation

### Problem
`PrStateDoc`, `src/extension/index.ts`, and `PrShepherd` currently assume every durable conversation is bound to an existing GitHub pull request (`PrStateDoc.key`). Running an agent across a whole repository needs first-class durable state, isolated worktrees, repo-specific prompt routing/tools, and an approval gate for opening PRs.

### Design
1. State & signals (`src/state.ts`):
   - Add `RepoRunStatus = "queued" | "running" | "completed" | "failed" | "aborted"`.
   - Add `TrackedRepoRunRef` (`id`, `ownerRepo`, `localRepoPath`, `conversationId`, `baseBranch`, `baseSha`, `worktreePath`, `skills`, `prompt`, `createdAt`, `updatedAt`, `status`, `createdPrUrl?`).
   - Add `repoRuns?: Record<string, TrackedRepoRunRef>` to `ShepherdRegistryState`.
   - Add conversation-scoped durable doc `RepoRunDoc` (`pr-shepherd.repo-run`, `history: "rewindable"`, `fork: "asOf"`) holding metadata, `skills`, `taskPrompt`, `summary`, `reportMarkdown`, `findings: PrFinding[]`, and `createdPr`.
   - Add `CreatePrApproval` signal (`pr-shepherd.create-pr-approval`) with `{ allow, note?, overrideBranch?, overrideTitle?, overrideBody?, overrideDraft? }`.
   - Extend `ApprovalKind` to `"review" | "push" | "create_pr"`.
2. Git & GitHub worktree helpers (`src/git.ts`):
   - Add `resolveDefaultBranch(localRepoPath)` (`origin/HEAD` → `main` → `master`).
   - Add `ensureRepoWorktree({ localRepoPath, ownerRepo, runId, baseBranch, worktreesDir, signal })` creating an isolated detached worktree at `<worktreesDir>/<safeRepo>-run-<shortId>` off `origin/<baseBranch>` without modifying the user's working tree.
   - Add `createPrFromWorktree({ worktreePath, baseBranch, baseSha, branchName, commitMessage, title, body, draft })` refusing to push to default/protected branches, committing dirty changes if needed, pushing `HEAD:refs/heads/<branchName>`, and invoking `gh pr create`.
   - Update `pruneOrphanWorktreesOnDisk` to recognize `-run-*` worktree naming and preserve active `repoRuns` worktree paths.
3. Extension prompt routing & repo tools (`src/extension/repo-prompts.ts`, `src/extension/repo-tools.ts`, `src/extension/index.ts`):
   - `buildRepoAgentRubric()` and `buildRepoContextSection(runState, resolvedSkills)`: inject repo metadata, `AGENTS.md`/`CLAUDE.md`, and selected `SKILL.md` contents (with base directory path).
   - Route `review_rubric` / `pr_context` vs `repo_agent_rubric` / `repo_context` / `repo_skills` based on whether `RepoRunDoc.id` is set on the conversation.
   - Add repo tools:
     - `record_repo_report` — persists `summary`, structured `findings[]`, and optional `reportMarkdown` on `RepoRunDoc` (exempt from budget `beforeTool` blocking so the agent can always save its report).
     - `create_github_pr` — parked in `ToolTask.beforeTool` behind `CreatePrApproval`, then calls `createPrFromWorktree`.
   - Guard PR-only tools from running in repo conversations and repo-only tools from running in PR conversations; continue enforcing `checkBlockedBashCommand` and `[budget]` guardrails.
4. Orchestration (`src/shepherd.ts`):
   - Add `listRepoSkills(ownerRepoOrPath, context)`.
   - Add `startRepoRun({ repo, skills?, prompt, model?, baseBranch?, ignoreBudget? }, context)`.
   - Add `listRepoRuns(ownerRepo?, context)`, `getRepoRunDetails(runId, context)`, `answerRepoFinding(runId, findingId, reply, context)`, `steerRepoRun(runId, message, context)`, `abortRepoRun(runId, context)`, `deleteRepoRun(runId, context)` (aborts + removes worktree), `exportRepoRunMarkdown(runId, context)`.
   - Include `CreatePrApproval` in `listPendingApprovals()` and `decideApproval()`.
   - Include repo runs in `getTuiSnapshot()`, `getAgentsOverview()`, `usageByRepo`, and `pruneOrphanWorktrees()`.

### Files
- `src/state.ts`
- `src/git.ts`
- `src/export.ts`
- `src/extension/repo-prompts.ts` (new)
- `src/extension/repo-tools.ts` (new)
- `src/extension/index.ts`
- `src/extension/tools.ts`
- `src/extension/types.ts`
- `src/shepherd.ts`
- `test/repo-agent.test.ts` (new)

### Acceptance Criteria
- [ ] Starting a repo run creates an isolated worktree off `origin/<baseBranch>`, injects selected `SKILL.md` instructions, and records structured findings/report via `record_repo_report`.
- [ ] Answering a repo finding (`answerRepoFinding`) or steering (`steerRepoRun`) wakes/continues the durable conversation and updates `RepoRunDoc`.
- [ ] `create_github_pr` parks behind `CreatePrApproval`, supports approval/rejection/overrides, and creates a branch + PR without touching the main checkout.
- [ ] Budget caps (`max_cost_per_run` / `max_daily_cost` / `max_session_cost`) and bash safety guards apply to repo runs; `pruneOrphanWorktrees` preserves active repo-run worktrees.
- [ ] End-to-end integration tests in `test/repo-agent.test.ts` pass alongside `npm run check && npm run build`.

---

## Task 5.3: TUI Repos Hub, 6-Tab Repo Inspector & Fuzzy Skill Picker

### Problem
Users currently navigate PRs globally with an `R` repo filter cycle, with no dedicated repo-level hub, no repo-run inspector, and no interactive way to pick skills and launch repo agents.

### Design
1. Extend TUI view types (`src/tui/types.ts`):
   - Add `ViewMode`: `"repos" | "repo-detail" | "skills"` alongside `"table" | "detail" | "models" | "agents" | "events"`.
   - Add `RepoDetailTab = "prs" | "runs" | "approval" | "live" | "changes" | "skills"`.
2. Create `src/tui/views/repos.ts`:
   - `renderReposHub`: table of watched repos (`REPO`, `OPEN PRs`, `CI`, `RUNS`, `SPEND`, `LOCAL PATH`) + wide-terminal split preview showing top open PRs, latest repo runs, and discovered skills.
   - `renderRepoDetailPane`: 6-tab Repo Inspector:
     - `1:PRs` — PRs for this repo (`Enter` jumps to PR Inspector, `Esc` returns to Repo Inspector).
     - `2:Runs & Report` — selectable run list + structured summary/findings board (`Enter`/`w` inline Q&A on finding, `D` jump to file diff, `O` open in editor, `y`/`Y` copy Markdown, `n` new run, `X` delete run).
     - `3:Approval` — parked `create_github_pr` draft with branch/title/body and inline diff preview (`a` approve, `e` edit in `$EDITOR`, `x` reject).
     - `4:Live` — streaming thinking, active tools, and transcript (`s` steer, `K` abort, `M` per-run model).
     - `5:Changes` — worktree diff vs `origin/<baseBranch>` (`w` unified/side-by-side, `!` worktree shell).
     - `6:Skills` — discovered skills for this repo with source pills (`[repo]`, `[config]`, `[user]`, `[pi]`, `[claude]`) and descriptions (`Enter` launches run with skill).
3. Create `src/tui/views/skills.ts`:
   - Fuzzy Skill Picker overlay (modeled after `models.ts`): type to filter `name` + `description` + source, pre-checks any per-repo `default_skills` (toggleable), `Space` toggles individual skills on/off, `c` clears selection, and `Enter` confirms the chosen 0/1/N skills to load for this run before prompting for task instructions.
4. Wire into `src/tui/index.ts`, `src/tui/views/agents.ts`, and `src/tui/views/events.ts`:
   - `w` toggles Repos Hub from PR table / global; `n` in Repos Hub or Repo Inspector opens Skill Picker for the focused repo.
   - Show repo runs in `g` Agents & Cost with `[REPO]` badge + skill tags; `Enter` jumps directly into that run's `Live`/`Runs` tab.
   - Update key legends and `?` Help modal with Repos Hub, Repo Inspector, and Skill Picker bindings.

### Files
- `src/tui/types.ts`
- `src/tui/views/repos.ts` (new)
- `src/tui/views/skills.ts` (new)
- `src/tui/views/agents.ts`
- `src/tui/views/events.ts`
- `src/tui/index.ts`
- `test/tui.test.ts`

### Acceptance Criteria
- [ ] Pressing `w` opens the Repos Hub showing watched repos, PR counts, CI health, active runs, and spend; `Enter` opens the 6-tab Repo Inspector.
- [ ] Fuzzy Skill Picker filters skills by name/description/source, supports `Space` multi-select + `Enter` prompt, and starts a durable repo run.
- [ ] Repo Inspector `2:Runs & Report`, `3:Approval`, `4:Live`, `5:Changes`, and `6:Skills` render accurately and handle interactive actions (including budget override confirmation).
- [ ] Interactive TUI tests in `test/tui.test.ts` cover Repos Hub, Skill Picker, Repo Inspector tabs, and Agents view `[REPO]` rows.
- [ ] `npm run check && npm run build` passes.

---

## Task 5.4: CLI / REPL Commands & Documentation

### Problem
Repo runs and skill discovery should also be scriptable and accessible from the CLI and command REPL, and documented clearly for users.

### Design
1. Add REPL commands (`src/cli.ts`):
   - `skills [repo]` — list discovered skills with source and description.
   - `run <repo> [--skill <name>]... [prompt]` — start a repo-level agent run.
   - `runs [repo]` — list repo runs with status, skills, findings count, and cost.
   - `show-run <runId>` — show summary, findings, pending PR approval, and transcript.
   - `export-run <runId> [file.md]` — export repo run report & findings as Markdown.
   - `delete-run <runId>` — abort and remove a repo run + its worktree.
2. Add one-shot CLI support (`pr-shepherd skills [--json]`, `pr-shepherd runs [--json]`) where helpful.
3. Update `README.md` with a **Repo Views & Skills** section covering `SKILL.md` discovery vs. lazy loading, `config.toml` `skill_dirs` / `skill_sources` / `enabled_skills` / `disabled_skills` / per-repo `default_skills`, TUI `w` Repos Hub workflow, and approval-gated `create_github_pr`.

### Files
- `src/cli.ts`
- `README.md`
- `test/cli-extras.test.ts`

### Acceptance Criteria
- [ ] REPL commands (`skills`, `run`, `runs`, `show-run`, `export-run`, `delete-run`) and CLI `--help` are wired and tested.
- [ ] `README.md` documents skill discovery, Repos Hub, Repo Inspector, and approval-gated PR creation.
- [ ] `npm run check && npm run build` passes with 0 warnings and all tests green.
