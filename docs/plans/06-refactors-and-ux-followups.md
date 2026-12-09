# Phase 6 — Structural Refactors & Remaining UX

Goal: Break up the remaining monolithic files (`src/tui/index.ts`, `src/shepherd.ts`, `src/git.ts`, `src/cli.ts`, `src/config.ts`, `src/sandbox/manager.ts`, `src/extension/guards.ts`) and add a TUI command palette. Source: `plan.txt`.

Line counts at plan time: `tui/index.ts` 5102, `shepherd.ts` 3868, `git.ts` 2259, `cli.ts` 2149, `config.ts` 1746, `extension/guards.ts` 989, `tui/views/repos.ts` 957, `tui/views/detail.ts` 956, `sandbox/manager.ts` 885.

---

## Status of `plan.txt` items

| plan.txt item | Status |
|---|---|
| UX: sandbox badge in TUI, `doctor`, `status` | **Done** (commit `090a77f`) |
| UX: strict CLI flags, `--flag=value`, `--init-config` hint | **Done** (`090a77f`, flag table lives in `src/config.ts`) |
| UX: avoid double `PrShepherd.open()` | **Done** (`090a77f`, deferred `PrShepherd.start()`) |
| UX: one-shot `pr-shepherd config [--json]` | **Done** (`090a77f`) |
| UX: command palette | **Open** → Task 6.7 |
| Refactor 1–5 | **Open** → Tasks 6.1–6.6 |

Verify "Done" items at the start of the work. Do not redo them.

---

## Rules for every task (read first)

- Stack: Node >=24, TypeScript run directly (`node src/cli.ts`), ESM, Biome, `node --test`. No new runtime dependencies.
- **Pure refactor = zero behavior change.** Keep public exports identical. Keep old file paths as thin barrels (same pattern as `src/extension.ts`, `src/tui.ts`).
- Before each task: run `npm run check` and confirm it is green. If it is red, stop and report.
- After each task: run `npm run check`. All must pass.
- One task = one Conventional Commit (e.g. `refactor(tui): extract key handlers`). Do not push. Do not merge tasks.
- Move code first, change it second. Do the move in one commit step with no edits. Do dedup in a separate commit step.
- Add tests for each new module that has logic. Do not delete existing tests. Tests may change only their import paths.
- Tick the checkboxes in this file when a task is done. Update `docs/plans/ROADMAP.md` when the phase is done.
- Do not touch `dist/`, `CHANGELOG.md` (release automation owns it), or `.pr-shepherd/`.
- Size target: each new module < 600 lines unless the task says otherwise.
- If a task needs a design choice not written here, record the choice in the commit body. Do not stop.

---

## Order and dependencies

```
6.1 TUI state + handlers ─┬─> 6.2 TUI widget dedup ─> 6.7 Command palette
6.3 PrShepherd split      │
6.4 git.ts split          │   (6.1, 6.3, 6.4, 6.5, 6.6 are independent of each other)
6.5 CLI split             │
6.6 sandbox + guards      ┘
```

Recommended sequence: 6.1 → 6.2 → 6.3 → 6.4 → 6.5 → 6.6 → 6.7.
Parallel work is safe only on different files. 6.1/6.2/6.7 all touch `src/tui/`, so run them in sequence.

---

## Task 6.1: Extract TUI state store and per-view key handlers

### Problem
`src/tui/index.ts` (5.1k lines) holds all state transitions and keybindings in one function. Key flows cannot be tested without a raw TTY.

### Design
- `src/tui/state.ts` — `TuiState` store: creation, typed transition helpers (view change, selection, filters, modal open/close).
- `src/tui/handlers/{table,detail,repos,prompts,modals}.ts` — one handler per view: `(state, key, ctx) => void | Promise<void>`. `ctx` carries `shepherd`, `render()`, `log()`.
- Also add `agents.ts`, `events.ts`, `models.ts`, `skills.ts` handlers if those views have key logic.
- `src/tui/index.ts` keeps only: terminal lifecycle (raw mode, alt screen, resize), render loop, key dispatch by current view. Target ~400–800 lines.
- Reuse existing types in `src/tui/types.ts`.

### Steps
1. Read `src/tui/index.ts` and `test/tui.test.ts`. List all keybindings per view.
2. Create `state.ts`. Move state declarations. Keep behavior the same.
3. Extract one handler file at a time. Run `npm test` after each.
4. Add `test/tui-handlers.test.ts`: drive handlers with fake keys and a fake `ctx`. No TTY. Cover at least: table nav/filter, detail tab switch, modal open/close, prompt submit/cancel.

### Progress
- [x] Step 1 (state store): all 84 UI state variables moved into `TuiState` in `src/tui/state.ts` (`createTuiState`). `src/tui/index.ts` uses `ui.<field>`. Done with a TypeScript-API codemod, so no behavior change. `npm run check` passes.
- [x] Step 2 (key handlers): the `onKeypress` closure is now a ~140-line dispatcher. Handlers live in `src/tui/handlers/` (`prompts`, `modals`, `skills`, `models`, `global`, `events`, `agents`, `repos`, `repo-detail`, `table`, `detail`, `batch`, `pr-actions`). Each handler is `(ctx, str, key[, current]) => boolean`; `true` means the key was consumed. `TuiContext` (`handlers/context.ts`) carries `ui`, `options` and the helper closures. Done with a TypeScript-API codemod (no logic edits).
- [x] Step 3 (tests): `test/tui-handlers.test.ts` drives handlers with a fake context and no TTY.
- [x] Step 4 (size): runtime handles (watches, timers, counters, `closed`) moved into `TuiRuntime` (`rt`) in `state.ts`. All helper closures moved into `src/tui/controller/{selectors,navigation,watches,refresh,render,actions}.ts` and `src/tui/handlers/submit-prompt.ts`. Each is `fn(ctx, ...args)`. `ctx` (`TuiContext`) is built once in `index.ts` with thin wrappers. `src/tui/index.ts` is now ~390 lines (lifecycle, ctx, dispatcher).
- Note for Task 6.7: `:` is already a global key in the closure (`str === ":"`). Check what it does before adding the palette.

### Acceptance Criteria
- [x] Public exports of `src/tui.ts` and `src/tui/index.ts` unchanged.
- [x] `src/tui/index.ts` < 800 lines.
- [x] Each handler file < 800 lines.
- [x] Hotkeys and help text unchanged (diff `?` help output before/after).
- [x] New handler tests pass without a TTY.
- [x] `npm run check` passes.

---

## Task 6.2: Deduplicate shared widgets in `views/detail.ts` and `views/repos.ts`

### Problem
Both files (~956 lines each) implement findings lists, search/section jumping, and diff viewing separately.

### Design
- Create `src/tui/widgets/{findings-list,search-jump,diff-view}.ts` (pure render + pure helpers).
- Both views import them. Handlers from 6.1 import the helpers for search/jump logic.
- Keep render output byte-identical. Add snapshot-style tests from current output before the change.

### Result
- `src/tui/widgets/search-jump.ts`: `collectMatchLines`, `applySearchHighlight`, `renderSearchableWindow` (clamp + search + `onLinesMeta`). Replaces 7 copies of the same block.
- `src/tui/widgets/diff-view.ts`: `renderSideBySideDiffLines`, `extractDiffFilePath`, `appendDiffBlock` (unified/side-by-side + section markers). Used by the Detail changes tab, the push preview, and the Repo changes tab.
- `src/tui/widgets/findings-list.ts`: `findingLocation` only. The findings rows in Detail (table + reply pane) and Repo (flat list) are laid out too differently to share more without changing output.
- To meet the size target, tab builders moved out: `views/detail-tabs.ts` (CI, transcript, comments) and `views/repo-run-tabs.ts` (runs, approval, live, changes).
- Safety net: `test/tui-render-golden.test.ts` hashes 292 render cases (tabs x layouts x search x scroll, incl. push/review approvals). The hashes were made from the code before the refactor and still match.
- Only known difference: scroll offsets below 0 are now clamped to 0 in the Detail view (no caller passes negatives).

### Acceptance Criteria
- [x] Duplicate logic removed from both views.
- [x] `detail.ts` and `repos.ts` each < 700 lines.
- [x] Render tests prove identical output for the same input.
- [x] `npm run check` passes.

---

## Task 6.3: Split `PrShepherd` into domain modules behind the facade

### Problem
`src/shepherd.ts` (3.9k lines) mixes PR operations, repo runs, approvals, snapshots, and settings. PR-review and repo-run paths duplicate logic (finding-answer wake-up, budget checks, approval resolution). Fixes land in only one path (e.g. the `overrideBranch` gap in PR #5).

### Design
- Keep class `PrShepherd` and its public API in `src/shepherd.ts`. It delegates.
- Create `src/shepherd/{pr-ops,repo-run-ops,approvals,snapshots,settings}.ts`.
- Step A (move): move code, no logic change.
- Step B (dedup): add shared helpers in `src/shepherd/shared.ts` for: finding-answer wake-up, budget check, approval resolution. Both PR and repo-run paths call them.
- Add a test that proves each shared helper is used by both paths (e.g. `overrideBranch` is honored in both).

### Result
- Step A (move, commit `e719a4d`): `PrShepherd` is a facade over a `ShepherdCore` object. Method bodies live in `src/shepherd/{lifecycle,settings,snapshots,approvals,pr-ops,pr-github,repo-run-ops}.ts` as `fn(core, ...args)`. Types and pure helpers live in `types.ts`, `activity.ts`, `transcript.ts`, `run-state.ts`. `src/shepherd.ts` re-exports the same names. Calls between public methods go through `core.self`, so overrides and mocks still work.
- Step B (dedup): `src/shepherd/shared.ts` has `deliverHumanInput` (wake parked approval, else steer/follow-up), `assertWithinBudget`, `applyFindingAnswer`, and `buildFindingAnswerPromptHead`. `steerPr`/`steerRepoRun` and `answerFinding`/`answerRepoFinding` now use them. The PR path no longer keeps its own copy of the "wake parked approval" signal code.
- Tests: `test/shepherd-shared.test.ts` (helpers) plus the existing `findings`, `shepherd` and `repo-agent` tests cover both paths.
- Open: `snapshots.ts` (~750 lines) and `pr-ops.ts` (~740 lines) are over the 600-line module target. `getTuiSnapshot` alone is ~330 lines. Split them in a later pass.

### Acceptance Criteria
- [x] `PrShepherd` public API unchanged (method names, signatures, events).
- [x] `src/shepherd.ts` < 1000 lines.
- [x] Shared helpers have tests for the PR path and the repo-run path.
- [x] `test/shepherd.test.ts`, `repo-agent.test.ts`, `rebase-push.test.ts` pass with only import-path edits.
- [x] `npm run check` passes.

---

## Task 6.4: Split `src/git.ts` by responsibility

### Design
- `src/git/{exec,worktree,github-adapter,ci,comments,guidelines}.ts`.
- `src/git.ts` becomes a barrel that re-exports the exact current public API.
- `ci.ts` and `comments.ts` hold the pure parsers (CI rollup, review threads). Export them for direct tests.
- `exec.ts` owns subprocess helpers (timeouts, abort signals from Phase 1). Keep that behavior unchanged.

### Result
- `src/git.ts` is now a 42-line barrel with the same 36 exports.
- Modules in `src/git/`: `exec` (subprocess helpers, timeouts), `types`, `ci` (check rollup/log parsers), `comments` (review threads, reviewers, comment snapshot), `guidelines`, `worktree` (inspect/GC), and the adapter.
- The 950-line `createCliGitHubAdapter` is split by topic: `adapter-prs`, `adapter-worktrees`, `adapter-ci-comments`. `github-adapter.ts` spreads them together. Each group uses `ThisType<GitHubAdapter>`, so `this.x()` calls between adapter methods behave as before.
- New tests: `test/git-parsers.test.ts` (`normalizeCheckBucket`, `parsePaginatedJsonArray`). The other parsers already had tests in `test/git.test.ts`.

### Acceptance Criteria
- [x] Public exports of `src/git.ts` identical.
- [x] Each module < 700 lines.
- [x] Pure parsers have direct unit tests (add to `test/git.test.ts` or a new file).
- [x] `npm run check` passes.

---

## Task 6.5: Split `src/cli.ts` and slim `src/config.ts`

### Status note
The single flag table already exists in `src/config.ts` (commit `090a77f`). First check that `printCliUsage()`, `VALUE_FLAGS`, and `parseCliConfig()` all derive from it. Fix any leftover duplication.

### Design
- `src/cli/repl.ts` — REPL handlers.
- `src/cli/one-shot.ts` — one-shot commands (`doctor`, `status`, `config`, `approvals`, `gc`, `runs`, `skills`, `export`).
- `src/cli.ts` — entry, argument dispatch, startup. Keep the shebang and `bin` path working.
- In `src/config.ts`, split if it is still > 1000 lines: `config/flags.ts` (flag table), `config/sources.ts` (cli/env/toml/sqlite precedence), `config/index.ts` or keep `config.ts` as barrel.

### Result
- Flags: `CLI_FLAG_SPECS` in `src/config/flags.ts` is now the one table for flag names, value/boolean kind, and `--help` text. `CLI_VALUE_FLAGS`, `CLI_BOOLEAN_FLAGS`, and the `Options:` block of `--help` are generated from it. `parseCliConfig()` still holds the per-flag parsing logic (it reads values by flag name). `test/cli-flags.test.ts` freezes the old flag sets and the exact help layout.
- `src/cli.ts` (2149 -> ~260 lines) keeps the shebang, `main`, and entry check. New: `src/cli/{one-shot,repl,usage,format,colors}.ts` and `src/cli/repl/{general,prs,ci-budget,approvals,models,repo-run-commands,repo-runs,helpers,context}.ts`. REPL commands are grouped handlers `(ctx, cmd, rest) => Promise<boolean>`; `ui`/`quit` stay in the loop because they own `rl`/`result`.
- `src/config.ts` (1746 -> 19 lines, barrel with the same 26 exports) is split into `src/config/{types,overrides,models,file,starter,flags,runtime}.ts`.
- Checked: `--help` output is identical before and after (source and `dist/cli.js`), `npm run build` works, and REPL `help`/unknown/`quit` behave as before.

### Acceptance Criteria
- [x] `pr-shepherd --help` output unchanged (diff before/after).
- [x] `dist/cli.js` still builds (`npm run build`) and runs `--help`.
- [x] `src/cli.ts` < 600 lines.
- [x] `npm run check` passes.

---

## Task 6.6: Rebalance `src/sandbox/` and `src/extension/guards.ts`

### Design
- Extract `src/sandbox/probes.ts` (credential/readiness checks) from `manager.ts` (885 lines).
- Fold tiny one-off helpers into one file where they belong: `redact.ts` (14), `git-flags.ts` (27), `target.ts` (38). Only fold if it improves locality. Keep exports re-exported from `src/sandbox/index.ts`.
- Split `src/extension/guards.ts` (989 lines): `shell-parse.ts` (tokenizer/walker) separate from git/gh policy rules. `guards.ts` keeps policy and re-exports its public API.
- **Security-sensitive.** Do not change any allow/deny decision. Do not loosen any rule.

### Result
- Guards: `src/extension/guards.ts` is a barrel. The code is in `src/extension/guards/{shell-parse,options,block-messages,git-rules,gh-rules,check}.ts` (largest 329 lines). `shell-parse.ts` (tokenizer, segment splitter, wrapper stripping) no longer mixes with policy rules.
- Safety net: `test/guards-golden.test.ts` records 3,827 generated commands (git, gh, interpreters, wrappers such as sudo/env/xargs/bash -c/pipes) in `test/fixtures/guards-golden.json`. All verdicts and block messages are identical before and after. `test/shell-parse.test.ts` tests the tokenizer directly.
- Sandbox: `src/sandbox/probes.ts` holds the credential and readiness checks (`assertHostCredentialPolicy`, `assertCleanEnv`, `assertNoForwardedCredentials`, guest git/workdir verification, and their parsers). They take a small `ProbeHost` (bin, env, exec). `types.ts` holds `SandboxUnavailableError` and the target/exec types. `manager.ts` is 885 -> 581 lines and re-exports the same names. Method bodies were moved without logic edits.
- `test/sandbox-probes.test.ts` tests the probes in isolation with a fake host (fail-closed cases for secrets, SSH agents, env, git credential config, Docker helpers).
- Decision: the tiny files `redact.ts`, `git-flags.ts`, and `target.ts` were NOT folded. Each is imported from several places (`clone`, `diff`, `sbx-cli`, `src/git/exec.ts`, tests), so folding would not improve locality.
- `npm run test:sbx` was not run: `sbx` is not installed on this machine.

### Acceptance Criteria
- [x] `sandbox.test.ts` and guard tests pass unchanged except import paths.
- [x] `manager.ts` < 650 lines; `guards.ts` < 600 lines.
- [x] Add tests for the tokenizer in isolation.
- [x] `npm run test:sbx` still works if `sbx` is available (skip otherwise, note in commit).
- [x] `npm run check` passes.

---

## Task 6.7: TUI command palette (`Ctrl+K`)

### Problem
~35 single-letter hotkeys across views. Hard to discover.

### Design
- `src/tui/palette.ts` — fuzzy filter over actions + render of the palette modal.
- One registry of `PaletteAction { id, label, hotkey, send, views, tabs?, needs? }`. `send` is the key the action stands for, and running it dispatches that exact key (so it cannot drift from the hotkey).
- Open with `Ctrl+K` only. `:` already switches to the REPL, so it keeps that job. Type to filter. `Enter` runs. `Esc` closes. Show the hotkey next to each action.
- Only list actions valid in the current view/state.
- Update `?` help and README keybinding tables. Add a CHANGELOG note only if the release tooling does not do it.

### Result
- `src/tui/palette.ts`: action registry (~120 actions), `availablePaletteActions(env)`, `rankPaletteActions` (substring first, then in-order letters; every word must match; label, hotkey text, and keywords are searched), and `renderPaletteModal`.
- `src/tui/handlers/palette.ts`: `handlePaletteKey` (Ctrl+K opens in table, inspector, repos, repo inspector, agents, and event log; Esc/Ctrl+K close; Enter runs via `ctx.dispatchKey`). It runs after prompts and modals, so `Ctrl+K` stays a text edit in input prompts. State lives in `ui.palette`.
- Not in the Model and Skill pickers (typing filters those lists). Documented in the README.
- Discoverability: `^K palette` is the first item of the key legend; the `?` help modal and README list `Ctrl+K`.
- Conflict check: `Ctrl+K` was only used by the prompt editor (delete to end of line). That still works because prompts get the key first. `:` was NOT reused: it still switches to the REPL.
- Tests: `test/tui-palette.test.ts` (registry integrity, ranking, availability, modal render, handler behavior, 8 actions send exactly their hotkey, and a full-TUI run where palette `agents`/`event log`/`repos hub` land on the same views as `g`/`L`/`w`).

### Acceptance Criteria
- [x] Palette opens from every main view.
- [x] Fuzzy filter has unit tests (ranking, empty query, no match).
- [x] Running an action from the palette equals pressing its hotkey (test for 3+ actions).
- [x] No existing hotkey conflicts with `:` / `Ctrl+K`. Document if one does.
- [x] `npm run check` passes.

---

## Definition of Done (phase)

- [x] Tasks 6.1–6.7 complete (6.1, 6.3, and 6.5 took several commits because each had a move step and a dedup or follow-up step).
- [x] `npm run check` and `npm run build` pass.
- [x] No file in the "Problem" lists above exceeds its target size. Exception: `src/shepherd/snapshots.ts` (753) and `src/shepherd/pr-ops.ts` (679) are over the 600-line module target; see Task 6.3.
- [x] `docs/plans/ROADMAP.md` has a Phase 6 row set to Completed.
- [x] README updated for any user-visible change (palette).

## Handoff notes for the next agent

- Start with Task 6.1 unless told otherwise. Read `docs/plans/03-architecture-and-modularity.md` for the barrel pattern used before.
- Record progress by ticking boxes above and committing the plan file with each task.
- If a task is blocked, add a `**Blocked:**` line under that task with the reason. Move to the next independent task.
