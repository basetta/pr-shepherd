# PR Shepherd Improvement Roadmap

This roadmap tracks sequential phases of reliability, UX, architectural modularity, packaging, and simplification improvements for `pr-shepherd`.

## Phases

| Phase | Plan Document | Focus | Status |
|---|---|---|---|
| **1** | [`01-reliability-and-safety.md`](./01-reliability-and-safety.md) | Pagination/safe polling, subprocess timeouts + abort signals, bash/gh write-gate hardening, orphan worktree GC | Completed |
| **2** | [`02-features-and-ux.md`](./02-features-and-ux.md) | Selective PR watching & filters, TUI/REPL thinking level & config source visibility, new GitHub comment/review detection, native desktop notifications | Completed |
| **3** | [`03-architecture-and-modularity.md`](./03-architecture-and-modularity.md) | Modularize `src/tui/` (+ unit/render tests), modularize `src/extension/`, split `test/` by domain | Completed |
| **4** | [`04-packaging-and-dx.md`](./04-packaging-and-dx.md) | Global `pr-shepherd` CLI binary (`package.json` `bin`, shebang, `engines`), `.gitignore` polish, linting/formatting, GitHub Actions CI | Completed |
| **5** | [`05-repo-views-and-skills.md`](./05-repo-views-and-skills.md) | Repo Views (Repos Hub + 6-tab Repo Inspector), auto-discovered `SKILL.md` skills, isolated worktree repo runs, structured reports & approval-gated PR creation | Completed |
| **6** | [`06-refactors-and-ux-followups.md`](./06-refactors-and-ux-followups.md) | Split `tui/index.ts`, `shepherd.ts`, `git.ts`, `cli.ts`, sandbox/guards; TUI command palette | Completed |
| **7** | [`07-docs-and-module-simplification.md`](./07-docs-and-module-simplification.md) | Clean up user docs (`tui.md`, `configuration.md`, `development.md`, `plans/`), split `pi-models.ts`, thin `shepherd.ts`, split large TUI modules | Planned |

## Execution & Commit Discipline

- Implement tasks sequentially within each phase.
- Every task must include unit/integration tests and pass `npm run typecheck && npm test` before committing.
- Create one focused Conventional Commit per completed task (never push automatically unless requested).
- Update checkboxes in the corresponding phase plan file as tasks are completed.
