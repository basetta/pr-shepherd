# Phase 2 — High-Value Features & UX

Goal: Add fine-grained PR filtering & cost control, first-class thinking-level & config-override visibility, GitHub comment activity detection without new commits, and native OS desktop notifications.

---

## Task 2.1: Selective PR Watching & Filter Rules (`config.toml`)

### Problem
Every non-draft open PR in a watched repo automatically triggers a full LLM review. On busy repositories with bots or dozens of unrelated PRs, this burns tokens and adds noise.

### Design
1. Extend `ShepherdConfigFile` / `ShepherdConfig` (`src/config.ts`) with optional filter rules (under `[filters]` or top-level snake_case keys):
   - `auto_review = true` (default `true`; when `false`, PRs are tracked & visible in TUI as `queued` without auto-submitting a review until the user presses `r` / runs `review <pr>`).
   - `ignore_authors = ["dependabot[bot]", "renovate[bot]"]` (case-insensitive exact match).
   - `include_authors = []` (optional allowlist; if non-empty, only matching authors are auto-reviewed).
   - `include_labels = []` / `ignore_labels = []` (matched against PR labels fetched from `gh pr list --json ...,labels`).
2. Fetch `labels` in `listOpenPrs()` (`src/git.ts`) and store `labels?: string[]` on `GitHubPrSummary` and `TrackedPrRef`.
3. Update poller (`src/extension.ts`):
   - Track filtered PRs or skip auto-review cleanly (respecting `auto_review` and filter rules) with a clear `PrState` status (`queued`) and event log message.
   - Add a `reviewPr(identifier, context)` method on `PrShepherd` (and TUI `r` / REPL `review <pr>` already or newly wired) so manually queued PRs can be reviewed on demand.
4. Update `writeStarterConfig()` and `README.md`.

### Files
- `src/state.ts`
- `src/git.ts`
- `src/config.ts`
- `src/extension.ts`
- `src/shepherd.ts`
- `README.md`
- `test/shepherd.test.ts`

### Acceptance Criteria
- [x] `config.toml` parses `[filters]` (`auto_review`, `ignore_authors`, `include_authors`, `include_labels`, `ignore_labels`).
- [x] Poller respects filter rules and skips auto-review for ignored authors/labels or when `auto_review = false`.
- [x] Integration test verifies `ignore_authors`, `ignore_labels`, and `auto_review = false` behavior + on-demand `reviewPr()`.
- [x] `npm run typecheck && npm test` passes.

---

## Task 2.2: Runtime `thinking_level` Switching (TUI + REPL + Persistence) & Config Source Visibility

### Problem
- `thinking_level` can only be set at startup (`config.toml` / `--thinking`), unlike model (`m`) and `post_comments` (`C`).
- Changes made in TUI/REPL persist in SQLite and silently override `config.toml` on restart without clear visibility in `config show` or the TUI.

### Design
1. Persist `thinkingLevel?: ModelThinkingLevel` in `ShepherdRegistryState` (`src/state.ts`).
2. Add `getThinkingLevel()`, `setThinkingLevel(level | undefined, context)`, and `getConfigSources()` on `PrShepherd` (`src/shepherd.ts`), applying updated thinking level to future runs and active conversations via `configure()`.
3. In TUI (`src/tui.ts`):
   - Add `T` keybind (cycle thinking level: `off → minimal → low → medium → high → xhigh → max → (default)`) with status bar badge `[thinking:<level>]`.
4. In REPL (`src/cli.ts`):
   - Add `thinking [off|minimal|low|medium|high|xhigh|max|default]` command.
   - Enhance `config show` to indicate whether `model`, `thinkingLevel`, and `postComments` come from `cli`, `env`, `config.toml`, `sqlite (persisted override)`, or `auto`.

### Files
- `src/state.ts`
- `src/shepherd.ts`
- `src/tui.ts`
- `src/cli.ts`
- `test/shepherd.test.ts`

### Acceptance Criteria
- [x] `setThinkingLevel()` persists to SQLite, restores on restart unless overridden by CLI/env/explicit config, and updates conversations.
- [x] TUI `T` cycles thinking level and displays it in the header/status bar.
- [x] REPL `thinking` and `config show` display effective values and sources.
- [x] Unit/integration test verifies thinking level persistence and override precedence.
- [x] `npm run typecheck && npm test` passes.

---

## Task 2.3: Detect New GitHub Review/Issue Comments Without a New Commit

### Problem
The poller only triggers or flags activity when `headRefOid` changes. If a teammate replies to a review comment or posts new PR discussion comments without pushing a commit, `pr-shepherd` never surfaces it.

### Design
1. Include `comments` and `reviews` counts (or `totalCommentCount` via `gh pr list --json ...,comments,reviews`) in `GitHubPrSummary` and `TrackedPrRef` (`commentCount`, `lastSeenCommentCount`, `hasUnreadComments`).
2. In the poller (`src/extension.ts`), when `headRefOid` is unchanged but `commentCount > (existing.commentCount ?? 0)`:
   - Set `hasUnreadComments = true` on `TrackedPrRef` / `PrState`.
   - Emit an event (`"New GitHub comment(s) on <prKey>"`).
   - Clear `hasUnreadComments` when the user opens/inspects the PR detail or triggers a review/steer.
3. Surface a `[💬 new]` badge in the TUI table (`src/tui.ts`) and include unread-comment PRs in the `attention` filter.

### Files
- `src/state.ts`
- `src/git.ts`
- `src/extension.ts`
- `src/shepherd.ts`
- `src/tui.ts`
- `test/shepherd.test.ts`

### Acceptance Criteria
- [x] Poller detects increased comment/review count on unchanged SHA, marks `hasUnreadComments = true`, and emits an event.
- [x] Opening/reviewing/acknowledging clears `hasUnreadComments`.
- [x] Test verifies comment-count delta detection without SHA change.
- [x] `npm run typecheck && npm test` passes.

---

## Task 2.4: Native Desktop Notifications (macOS / Linux)

### Problem
When `notify = true`, `pr-shepherd` only rings the terminal bell (`\x07`), which is easily missed when working in another window.

### Design
1. Create a small, testable `src/notify.ts` module:
   - `sendDesktopNotification({ title, message, bell })`:
     - Always writes terminal bell when requested.
     - On `darwin`: invokes `osascript -e 'display notification ... with title ...'` (safely passing arguments via `execFile` / `argv`, never string interpolation of untrusted text into shell!).
     - On `linux`: invokes `notify-send` if available.
     - Best-effort, fire-and-forget, never throws or blocks the event loop; rate-limited/deduped if identical notifications fire rapidly.
2. Wire `src/tui.ts` notification triggers (approval parked, CI flipped to fail, critical finding recorded) to use `sendDesktopNotification`.

### Files
- `src/notify.ts`
- `src/tui.ts`
- `test/shepherd.test.ts`

### Acceptance Criteria
- [ ] `src/notify.ts` safely formats/escapes notifications with zero shell injection risk and supports injected runner for unit testing.
- [ ] TUI uses `sendDesktopNotification` when `notifyEnabled` is true.
- [ ] Unit test covers macOS (`osascript`), Linux (`notify-send`), and fallback/error-swallowing behavior.
- [ ] `npm run typecheck && npm test` passes.
