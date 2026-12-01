# Phase 3 — Architecture & Modularity

Goal: Break up the largest monolithic files (`src/tui.ts`, `src/extension.ts`, `test/shepherd.test.ts`) into cohesive modules with clear boundaries and add automated unit/render tests for the TUI.

---

## Task 3.1: Split `src/extension.ts` into `src/extension/`

### Problem
`src/extension.ts` (~1,150+ lines) mixes bash/tool safety helpers, tool definitions, system prompt assembly, approval hooks, and the background PR poller task in one file.

### Design
Create `src/extension/` with focused modules and keep `src/extension.ts` as a thin barrel re-exporting the exact public API (so zero callers break):
- `src/extension/guards.ts` — `isDirectGitPushCommand`, `checkBlockedBashCommand`
- `src/extension/prompts.ts` — `buildReviewPrompt`, system prompt / repo guidelines builder
- `src/extension/tools.ts` — custom tool definitions (`grep_files`, `list_files`, `get_pr_diff`, `get_pr_checks`, `record_findings`, `post_github_review`, `push_pr_changes`, `rebase_pr`)
- `src/extension/poller.ts` — `createPollerTask` and PR reconciliation/filtering logic
- `src/extension/index.ts` — `createPrShepherdExtension` wiring tools, hooks, and poller
- `src/extension.ts` — re-exports from `./extension/index.ts`

### Acceptance Criteria
- [x] Zero behavioral regressions; public exports of `src/extension.ts` remain identical.
- [x] Each sub-module is focused and <450 lines.
- [x] `npm run typecheck && npm test` passes.

---

## Task 3.2: Split `src/tui.ts` into `src/tui/` + Add TUI Unit/Render Tests

### Problem
`src/tui.ts` (~3,000 lines) combines ANSI utilities, layout helpers, 5 distinct views, keyboard input handling, and terminal raw-mode orchestration in a single file — and has **0** automated tests.

### Design
Refactor into `src/tui/` while keeping `src/tui.ts` as a thin barrel re-exporting `runInteractiveTui` and `EventLogEntry`:
- `src/tui/ansi.ts` — ANSI color constants, `stripAnsi`, `visibleWidth`, `truncateVisible`, `padVisible`, `wrapText`, `formatElapsed`, `formatTokens`, `formatCost`, `renderBox`
- `src/tui/types.ts` — `ViewMode`, `DetailTab`, `FilterMode`, `AgentsFilterMode`, `InputPromptState`, `DetailSnapshot`, `RunTuiOptions`, `TuiState`
- `src/tui/views/table.ts` — pure render function for the PR table + filter/search logic
- `src/tui/views/detail.ts` — pure render functions for the PR detail view & tabs (`findings`, `draft`, `transcript`, `changes`, `ci`)
- `src/tui/views/agents.ts` — pure render function for the live Agents dashboard
- `src/tui/views/models.ts` — pure render function for the model picker view
- `src/tui/views/events.ts` — pure render function for the events log view
- `src/tui/index.ts` — terminal lifecycle, subscriptions, key dispatch, and main loop
- `src/tui.ts` — re-exports from `./tui/index.ts`

Add `test/tui.test.ts` testing:
- ANSI width/truncation/wrapping utilities
- PR table filtering (`all`, `attention`, `active`, `ci-fail`, `ready`, `bots`) & search rendering
- Findings tab rendering (including inline `Agent reply:` and scroll offset)
- Approval draft view & force-with-lease warning banner rendering
- Agents dashboard rendering

### Acceptance Criteria
- [ ] `src/tui.ts` cleanly decomposed into pure view renderers and terminal controller.
- [ ] `test/tui.test.ts` adds fast deterministic unit tests covering ANSI helpers and all primary TUI views.
- [ ] `npm run screenshots` continues to work cleanly.
- [ ] `npm run typecheck && npm test` passes.

---

## Task 3.3: Split `test/shepherd.test.ts` by Domain

### Problem
`test/shepherd.test.ts` is ~3,000+ lines in a single file, making targeted test runs slow and navigation tedious.

### Design
Create shared test fixtures in `test/helpers.ts` (`makeTempRepo`, `waitUntil`, `createMockAdapter`, etc.) and split tests into focused files:
- `test/config.test.ts` — XDG TOML config, `[providers.*]`, `pi_agent_dir`, filters, `thinking_level`
- `test/git.test.ts` — `runCmd` timeouts/aborts, CI rollup/log parsing, `loadRepoGuidelines`, bash guard checks, `notify.ts`
- `test/findings.test.ts` — cross-finding resolution, `agentResponse` fallback, fix requests & `push_pr_changes` gating
- `test/rebase-push.test.ts` — `rebase_pr`, `forceWithLease` push approvals, real git rebase
- `test/poller.test.ts` — poller lifecycle, pagination protection, comment delta detection, concurrency cap, orphan worktree GC
- `test/shepherd.test.ts` — core durable review/crash-restart, approvals, model persistence, local-only mode

### Acceptance Criteria
- [ ] Every existing test is preserved and passes (`node --test test/*.test.ts`).
- [ ] Each test file can be run independently in ~1–4s (`node --test test/config.test.ts`).
- [ ] `npm run typecheck && npm test` passes.
