# Interactive TUI

[← Back to the README](../README.md) · [All documentation](README.md)

The TUI uses a dark-slate theme with rounded panels, keycap legends, and an automatic **side-by-side split-pane layout** on wide terminals (PR table + live preview, and PR queue sidebar + 6-tab inspector; press **`z`** anytime to zoom full-width). On `Enter`, switch into the 6-tab PR inspector (with styled ANSI Markdown in findings, drafts, transcripts, comments, and Fork modals, plus live in-tab search `/`, section jumping `{`/`}`, and cursor-editable inline prompts):

1. **`1:Findings`** — Structured findings & inline Q&A (`Enter`/`w` reply, `D` jump to file in `4:Changes`, `O` open `file:line` in editor, `y` copy Markdown, `P` draft focused GitHub comment, `d` cycle status)
2. **`2:Approval`** — Parked GitHub review or git push preview with inline push diff preview (`a` approve, `e` edit in `$EDITOR`, `x` reject, `y` copy draft)
3. **`3:Live`** — Streaming agent thinking, active tool calls, and conversation transcript (`{`/`}` jump messages)
4. **`4:Changes`** — Full colorized PR diff (`base..head`, omitting lockfiles) and local agent edits (`v` toggle **PR Diff** / **Agent Edits**, `w` toggle **Unified** / **Side-by-Side** diff, `!` open interactive worktree shell, `{`/`}` jump files)
5. **`5:CI`** — Check statuses and failing GitHub Actions logs (`i` refresh, `R` re-run failed Actions jobs, `w` ask agent to fix CI, `{`/`}` jump checks)
6. **`6:Comments`** — Selectable GitHub issue comments, reviews, and inline threads with resolved/outdated status (`↑`/`↓` select, `w` address with agent, `R` reply on GitHub, `d` resolve/unresolve thread, `D` jump to diff, `O` open in editor, `6` refresh)

Press **`Ctrl+K`** in any main view for the **command palette**. Type to fuzzy-search every action that works in the current view and state (for example `merge`, `agents`, or `re-run`), move with `↑`/`↓`, and press `Enter` to run it. Each row shows its hotkey, and running an action does exactly what pressing that hotkey does.

![PR Shepherd — Command Palette (Ctrl+K)](screenshots/command-palette.png)

- The palette opens in the PR table, PR inspector, Repos Hub, Repo Inspector, Agents view, and event log. It is not available in the Model and Skill pickers, where typing already filters the list.
- Inside an input prompt (search, steer, reply, and so on), `Ctrl+K` stays a text edit (delete to end of line).
- `:` still switches to the REPL. The palette uses only `Ctrl+K`.

Press **`?`** anywhere for the floating Help modal, or **`f`** to ask a forked side-question and read the full Markdown answer in a scrollable modal (`y` to copy).

## Keybindings

| Keys | Action |
|---|---|
| `↑` / `↓` (`j` / `k`), `Enter`, `Esc` | Navigate, inspect PR (or reply to finding), go back / clear filters |
| `Tab` / `Shift+Tab` / `1`–`6` | Switch inspector tabs (in PR table: `1`–`7` filter pills) |
| `[` / `]` | Switch to previous / next PR without leaving the inspector |
| `/` (`n` / `N`) / `{` / `}` | Search PR table or inside any inspector tab (`n`/`N` next/prev) · Jump prev/next file, CI check, or entry |
| `t` / `R` / `S` | Cycle status filter / Cycle repo filter / Cycle sort |
| `O` / `o` | Open finding `file:line` (or worktree) in editor / Open PR in browser |
| `y` / `Y` | Copy finding Markdown, draft, or PR URL / Copy full PR review Markdown |
| `P` | Draft an approval-gated GitHub review (for selected finding or whole PR) |
| `a` / `e` / `x` | Approve review, push, or PR / Edit parked draft in `$EDITOR` / Reject |
| `r` / `s` / `f` | Queue or retry review / Steer agent / Fork isolated side-question |
| `U` / `G` / `c` | Rebase onto base branch / Merge PR / Close PR |
| `w` / `n` | Open Repos Hub (`w`) / Launch Repo Agent via Fuzzy Skill Picker (`n` in Repos Hub & Repo Inspector) |
| `g` / `L` / `z` / `m` / `T` / `?` | Agents & Cost / Event log / Zoom split pane / Model picker / Thinking level / Help modal |
| `Ctrl+K` | Command palette: search and run any action available in the current view |

<details>
<summary>All keybindings & live search syntax</summary>

| Keys | Action |
|---|---|
| `PgUp` / `PgDn` (`Ctrl+U` / `Ctrl+D`, `Home` / `End`, `u` / `Space`) | Fast-scroll lists, finding replies, approval drafts, diffs, CI logs, comments, or logs |
| `Space` / `A` / `Esc` (PR table) | Multi-select PRs (`Space` toggles & advances, `A` selects all visible, `Esc` clears) for batch `r` review, `a` approve, `s` steer, `U` rebase, `K` abort, `y` copy URLs, `o` open |
| `D` / `v` / `i` | Jump to `4:Changes` (jumps directly to finding file from `1:Findings`; `v` toggles PR Diff vs Agent Edits) / Jump to `5:CI` |
| `d` | Cycle finding status (`open` → `dismissed` → `resolved`) |
| `K` / `X` | Abort active agent run or parked approval / Discard uncommitted worktree edits (both confirm `[y/N]`) |
| `M` / `C` / `N` | Pick model for selected PR only / Toggle GitHub comments / Toggle notifications |
| `+` / `-` / `p` | Add watched repo / Remove watched repo / Poll GitHub immediately |
| `:` / `Ctrl+C` | Switch to REPL / Quit cleanly (press twice within 2s while agents are working) |

**Live search tokens (`/`)**: supports plain text, negation (`-renovate`, `-is:bot`), `status:` / `st:` (`working`, `approval`, `reviewing`, `reviewed`, `approved`, `queued`), `repo:`, `author:` / `@username`, `ci:` (`pass`, `fail`, `pending`), `label:`, and `is:` (`draft`, `bot`, `human`, `unread`, `approved`, `stalled`, `open`, `findings`).

</details>

## More Screenshots

<details>
<summary>View Findings Q&A, Approval Gate, Repo Inspector, Skill Picker, Agents Dashboard, Command Palette, and Floating Help screenshots</summary>

### Findings Inspector & Inline Q&A (`1:Findings`)
![PR Shepherd — Findings Inspector & Inline Q&A](screenshots/pr-findings.png)

### Human-Gated Review Approval (`2:Approval`)
![PR Shepherd — Human-Gated GitHub Review Approval](screenshots/pr-approval.png)

### Fuzzy Skill Picker (`n`)
![PR Shepherd — Fuzzy Skill Picker & Multi-Select](screenshots/skill-picker.png)

### Repo Inspector: Runs, Report & Findings (`2:Runs & Report`)
![PR Shepherd — Repo Inspector: Runs, Report & Findings](screenshots/repo-inspector.png)

### Approval-Gated PR Creation (`3:Approval`)
![PR Shepherd — Approval-Gated PR Creation](screenshots/repo-approval.png)

### Agents & Cost Dashboard (`g`)
![PR Shepherd — Agents & Cost Dashboard](screenshots/agents-dashboard.png)

### Command Palette (`Ctrl+K`)
![PR Shepherd — Command Palette](screenshots/command-palette.png)

### Floating Help Window (`?`)
![PR Shepherd — Floating Help Window](screenshots/help-modal.png)

</details>
