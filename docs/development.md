# Development & Releasing

[← Back to the README](../README.md) · [All documentation](README.md)

```bash
npm run check         # Run lint + typecheck + tests
npm run test:sbx      # Real sbx end-to-end test. Skipped in CI. Requires a signed-in local sbx,
                      # ssh.agentForwardingEnabled=false, an empty `sbx secret ls`, and KVM or Apple silicon.
npm run build         # Compile src/ -> dist/cli.js (used by npm pack & Homebrew)
npm run format        # Format code with Biome
npm run screenshots   # Regenerate docs/screenshots/*.png via headless Chrome/Chromium

# Golden tests: regenerate ONLY after an intended change, and review the diff
UPDATE_GOLDEN=1 node --test test/tui-render-golden.test.ts   # Detail / Repo Inspector render hashes
UPDATE_GOLDEN=1 node --test test/guards-golden.test.ts       # Bash guard verdicts (security-sensitive)
```

## Releasing to Homebrew

Releases are automated on every push to `main` via `.github/workflows/release.yml` using Conventional Commits:

- **One-time setup**: create `basetta/homebrew-tap` and save a fine-grained PAT (`Contents: Read and write` on `basetta/homebrew-tap`) as `HOMEBREW_TAP_TOKEN` in `basetta/pr-shepherd`.
- **Automatic versioning** (`tools/compute-next-version.ts`):
  - `BREAKING CHANGE:` or `type!:` → **major** bump
  - `feat:` → **minor** bump
  - `fix:` / `perf:` / `revert:` → **patch** bump
  - `docs:` / `chore:` / `test:` / `ci:` / `refactor:` → skips release
- When releasable commits land on `main`, GitHub Actions runs `npm run check`, bumps `package.json` + `package-lock.json`, tags `vX.Y.Z`, packs & smoke-tests `pr-shepherd-X.Y.Z.tgz`, publishes the GitHub Release, and updates `Formula/pr-shepherd.rb` in `basetta/homebrew-tap`.
- Manual `v*` tag pushes and **Actions → Release → Run workflow** (`auto` / `patch` / `minor` / `major` or re-publish an existing tag) are also supported.

<details>
<summary>Project structure</summary>

```text
src/
  cli.ts             Executable entry point (`pr-shepherd`): startup and dispatch
  cli/               One-shot commands, REPL loop (repl/: command groups), --help text, formatters
  config.ts          Barrel for src/config/
  config/            CLI flag table (flags.ts), env/TOML loading, model discovery, starter config, types
  tui.ts             Barrel for src/tui/
  tui/               Full-screen terminal UI
    state.ts         TuiState (UI state) and TuiRuntime (watches, timers)
    handlers/        One key handler per view (table, detail, repos, agents, palette, ...)
    controller/      Render loop, data refresh, watches, navigation, selectors, actions
    views/ widgets/  Pure renderers (table/filter/preview, modals/help/legend, detail, repos, ...)
                     and shared widgets (search/scroll, diff, findings)
    palette.ts       Barrel for src/tui/palette/
    palette/         Ctrl+K command palette: action registry (actions.ts), ranking (rank.ts), modal (render.ts)
  shepherd.ts        `PrShepherd` facade (public API, open/close)
  shepherd/          Domain modules behind the facade: bootstrap (open.ts), PR ops, repo runs,
                     approvals, snapshots, settings, lifecycle, and shared logic (shared.ts)
  extension.ts       Barrel for src/extension/
  extension/         Pi Durable extension: prompts/tools, budget, poller
    guards/          Bash guard: shell parser, git/gh rules, option tables, block messages
  git.ts             Barrel for src/git/
  git/               `git` and `gh` adapter: exec helpers, worktrees, CI, comments, guidelines
  sandbox/           Docker Sandboxes (`sbx`): manager, probes, clone/diff validation, names, tools
  skills.ts          `SKILL.md` discovery, precedence filtering, and lazy skill loading
  state.ts           Durable document schemas (`PrStateDoc`, `RepoRunDoc`) and approval/poller signals
  untrusted.ts       Prompt-injection framing helpers for untrusted PR/repo content
  preflight.ts       Startup and `doctor` checks
  update-check.ts    Cached daily GitHub Releases update checker (Homebrew/source hints)
  export.ts          Markdown PR review, repo-run report, finding, and approval formatters
  pi-config-value.ts Pi `models.json` value resolution (`$VAR`, `${VAR}`, `!command`, escapes, headers)
  pi-models.ts       Barrel for src/pi-models/
  pi-models/         `~/.pi/agent/` credentials, provider auth/overrides, loader, and pricing fallback
  notify.ts          Desktop notifications, clipboard copy, and editor launcher
test/                Node test suite (unit, golden render/guard tests, real git/SQLite integration tests)
tools/               Screenshot generator, version bumper, changelog updater, and Homebrew formula renderer
```

</details>
