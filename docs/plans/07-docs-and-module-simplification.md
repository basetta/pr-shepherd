# Phase 7 — Documentation Polish & Module Simplification

Goal: Clean up the remaining user documentation drift and split the largest leftover modules (`src/pi-models.ts`, `src/shepherd.ts`, `src/tui/palette.ts`, `src/tui/views/table.ts`, `src/tui/views/events.ts`).

Line counts at plan time: `shepherd.ts` 997, `pi-models.ts` 946, `tui/palette.ts` 907, `tui/views/table.ts` 842, `tui/views/events.ts` 799, `docs/plans/` 824 (across 7 files).

---

## Rules for every task

- Stack: Node >=24, TypeScript run directly (`node src/cli.ts`), ESM, Biome, `node --test`. No new runtime dependencies.
- **Pure refactor = zero behavior change.** Keep public exports identical. Keep existing module paths as thin barrels when splitting files.
- Before each code task: run `npm run check` and confirm it passes.
- After each code task: run `npm run check` (including golden render tests for TUI changes).
- One task = one Conventional Commit (`docs(...): ...` or `refactor(...): ...`). Do not push unless requested.
- Do not touch `dist/`, `CHANGELOG.md` (release automation owns it), or `.pr-shepherd/`.
- Size target: each new module < 600 lines.
- Update the checkboxes in this file and `docs/plans/ROADMAP.md` as tasks finish.

---

## Order and dependencies

```
7.1 docs/tui.md cleanup            (independent)
7.2 docs/configuration.md update   (independent)
7.3 docs/development.md sync       (independent)
7.4 docs/plans/ archive/prune      (run after 7.1–7.3, or at end of Phase 7)
7.5 Split src/pi-models.ts         (independent; update docs/development.md tree if run after 7.3)
7.6 Thin out src/shepherd.ts       (independent)
7.7 Split large TUI modules        (independent; run golden tests after each sub-split)
```

Recommended sequence: 7.1 → 7.2 → 7.5 → 7.6 → 7.7 → 7.3 → 7.4 (so `docs/development.md` reflects the final module layout).

---

## Task 7.1: Simplify `docs/tui.md`

### Problem
- `screenshots/command-palette.png` is embedded twice on the same page (line 16 and line 85 inside the `<details>` block).
- The opening paragraph is one long sentence packed with parentheticals, which makes the page hard to scan.

### Design
- Remove the duplicate `### Command Palette (Ctrl+K)` entry inside `## More Screenshots` (keep the top-level command-palette screenshot in the palette section).
- Rewrite the opening paragraph into 2–3 short sentences covering the split-pane layout (`z` to zoom) and `Enter` opening the 6-tab inspector.

### Steps
1. Read `docs/tui.md`.
2. Rewrite the opening paragraph into short, clear sentences without dropping details (`z`, Markdown rendering, `/`, `{`/`}`).
3. Remove the duplicate command-palette screenshot from `## More Screenshots` and update the `<details><summary>` label accordingly.
4. Verify all relative image and doc links in `docs/tui.md` resolve to real files.

### Acceptance Criteria
- [x] `screenshots/command-palette.png` appears once in `docs/tui.md`.
- [x] Opening section uses short, scannable sentences.
- [x] All screenshot paths and doc links are valid.

---

## Task 7.2: Update and tighten `docs/configuration.md`

### Problem
- `[providers.*]` documentation predates `v0.14.0`: it does not mention `$NAME`/`${NAME}` expansion in `headers`, fail-fast errors on unset env references, `!command` shell execution, `$$`/`$!` escapes, `auth_header = true`, or overriding built-in providers (`base_url`, `api_key`, `headers`, `compat`, `model_overrides`) without a `models` array.
- `## Budget & Cost Calculation` consists of 3 dense ~100-word paragraphs that are hard to scan.

### Design
- Add a concise **Providers & Pi `models.json`** subsection (or expand `[providers.*]`) documenting:
  - Value resolution in `api_key` and `headers`: `$NAME`, `${NAME}`, embedded templates (`Bearer $TOKEN`), `!command`, and `$$`/`$!` escapes; unset `$NAME` fails fast with the missing variable name in `pr-shepherd doctor`.
  - `auth_header = true` for `Authorization: Bearer <key>`.
  - Built-in provider overrides without a `models` array (including `model_overrides`).
- Replace the 3 dense paragraphs in `## Budget & Cost Calculation` with:
  - A 4-row table for `max_cost_per_pr`, `max_cost_per_run`, `max_daily_cost`, and `max_session_cost`.
  - 3 short bullets for pricing sources, fallback estimates, and enforcement/live override (`r` / `B`).

### Steps
1. Read `docs/configuration.md`, `src/pi-config-value.ts`, and `src/config/models.ts` to verify exact TOML and `models.json` keys.
2. Update the `[providers.*]` example and add concise notes on value resolution and built-in overrides.
3. Restructure `## Budget & Cost Calculation` into a table plus short bullets without losing any pricing or enforcement detail.

### Acceptance Criteria
- [x] All `v0.14.0` provider config features (`$NAME` in headers, `!command`, escapes, `auth_header`, `model_overrides`, unset env errors) are documented accurately.
- [x] `## Budget & Cost Calculation` uses a concise table and short bullets with no lost details.

---

## Task 7.3: Sync `docs/development.md`

### Problem
- The project structure tree in `docs/development.md` does not list `src/pi-config-value.ts` (or any new modules created in Tasks 7.5–7.7).
- `npm run screenshots` comment says `screenshots/*.png` instead of `docs/screenshots/*.png`.

### Design
- Update `docs/development.md` to match the real repository tree and `tools/` scripts.

### Steps
1. Check `package.json` scripts and `tools/` to confirm where `npm run screenshots` writes images.
2. Update the `npm run screenshots` comment in `docs/development.md`.
3. Refresh the `Project structure` block so every top-level file and folder under `src/` matches the codebase.

### Acceptance Criteria
- [ ] `npm run screenshots` path comment matches actual script output.
- [ ] Project structure tree matches `src/` after Tasks 7.5–7.7.

---

## Task 7.4: Prune or archive completed plans in `docs/plans/`

### Problem
`docs/plans/` contains 7 files (~824 lines) — nearly twice the size of all user docs combined (479 lines). Phases 1–6 are already completed and shipped, so keeping full historical task plans alongside active work adds noise for readers and AI agents.

### Design
- Decide whether to:
  - **Option A (Archive)**: Move completed phase docs (`01`–`06`) into `docs/plans/archive/` and keep `docs/plans/ROADMAP.md` as a brief summary pointing to active phases only.
  - **Option B (Prune)**: Remove completed phase docs (`01`–`06`) once git history holds them, keeping only `ROADMAP.md` and active phase files.
- Keep `docs/README.md` clean (no broken links).

### Steps
1. Confirm preference (archive vs. prune) before deleting files.
2. Move or remove completed phase docs (`01`–`06`).
3. Update `docs/plans/ROADMAP.md` links and check for any dangling references across the repo with `rg`.

### Acceptance Criteria
- [ ] Completed phases no longer clutter active `docs/plans/`.
- [ ] Zero broken links to `docs/plans/*` across `README.md` and `docs/`.

---

## Task 7.5: Split `src/pi-models.ts` (946 lines)

### Problem
`src/pi-models.ts` mixes three separate concerns:
1. `~/.pi/agent/` paths, `settings.json`, and `auth.json` credential store (`resolvePiAgentDir`, `PiAuthJsonCredentialStore`, `createPiCredentialStore`, `loadPiCustomProviders`).
2. Custom provider registration, auth/header composition, and built-in provider overrides (`registerCustomProviders`, `composeProviderAuth`, `composeOverriddenProvider`, `buildChatModel`, `applyModelOverride`).
3. Fallback USD token pricing (`ModelPricingRates`, `inferModelPricing` — lines 888–946).

### Design
- Extract fallback pricing into `src/pricing.ts` (or `src/pi-models/pricing.ts`).
- Split `src/pi-models.ts` into a thin barrel re-exporting from `src/pi-models/`:
  - `src/pi-models/types.ts` — `PiModelOverrideConfig`, `PiProviderConfig`, `PiModelConfig`, `LoadedPiConfig`, `RegisterProvidersOptions`.
  - `src/pi-models/credentials.ts` — `resolvePiAgentDir`, `PiAuthJsonCredentialStore`, `createPiCredentialStore`.
  - `src/pi-models/providers.ts` — `envReferenceName`, `registerCustomProviders`, auth/header/override composition.
  - `src/pi-models/loader.ts` — `loadPiCustomProviders`, `VALID_THINKING_LEVELS`.
  - `src/pi-models/pricing.ts` (or `src/pricing.ts`) — `ModelPricingRates`, `inferModelPricing`.
- Keep `src/pi-models.ts` as a thin barrel exporting the exact same public surface (matching `src/config.ts`, `src/git.ts`, `src/tui.ts`).

### Steps
1. Run `npm run check` to confirm a green baseline.
2. Create `src/pi-models/` modules and move code without changing behavior.
3. Convert `src/pi-models.ts` into a barrel re-exporting all public symbols.
4. Run `npm run check` and verify zero behavior change.

### Acceptance Criteria
- [x] Public exports of `src/pi-models.ts` are unchanged.
- [x] Every file under `src/pi-models/` is < 450 lines.
- [x] `npm run check` passes.

---

## Task 7.6: Thin out `src/shepherd.ts` (997 lines)

### Problem
`docs/development.md` describes `src/shepherd.ts` as a facade over `src/shepherd/`, yet it is still the largest file in `src/` (997 lines) because `PrShepherd.open()` (~285 lines of storage, extension, sandbox, and config bootstrap wiring) still lives inline in the class.

### Design
- Move `PrShepherd.open()` bootstrap logic into `src/shepherd/open.ts` (returning the constructed `ShepherdCore` inputs and `openCore()` helper).
- Keep `src/shepherd.ts` as a pure facade: constructor, `static open()` calling `openShepherdCore()`, and one-line delegations to `src/shepherd/*`.

### Steps
1. Run `npm run check` to confirm a green baseline.
2. Extract `PrShepherd.open()` setup into `src/shepherd/open.ts` with no behavior change.
3. Update `PrShepherd.open()` in `src/shepherd.ts` to delegate to `src/shepherd/open.ts`.
4. Run `npm run check` and verify all integration tests pass.

### Acceptance Criteria
- [x] Public API and exports of `src/shepherd.ts` are unchanged.
- [x] `src/shepherd.ts` drops below 700 lines and contains only facade wiring/delegation.
- [x] `src/shepherd/open.ts` is < 400 lines.
- [x] `npm run check` passes.

---

## Task 7.7: Split the largest TUI modules (`palette.ts`, `views/table.ts`, `views/events.ts`)

### Problem
Three TUI files remain 800–900 lines and combine unrelated responsibilities:
- `src/tui/palette.ts` (907 lines): mixes ~690 lines of `PALETTE_ACTIONS` registry data with availability filtering, fuzzy ranking, and modal rendering.
- `src/tui/views/events.ts` (799 lines): contains a 40-line `renderEventsPane` plus ~725 lines of floating modal and help-screen rendering (`FloatingBox`, `renderHelpModal`, `renderTextModal`, `compositeFloatingBox`, `renderHelpPane`, `renderKeyLegend`).
- `src/tui/views/table.ts` (842 lines): mixes pure PR filtering/search-token/sorting logic (`filterPrRows`, `sortPrRows`, `getEffectivePrStatus`, `isBotPr`) with table/sidebar/preview rendering.

### Design
Split each file cleanly while keeping existing exports intact via re-exports:
1. **Palette (`src/tui/palette/`)**:
   - `src/tui/palette/actions.ts` — `PALETTE_ACTIONS`, `PALETTE_VIEWS`, `PALETTE_VIEW_LABEL`, and types.
   - `src/tui/palette/rank.ts` — `availablePaletteActions`, `rankPaletteActions`, `scoreToken`.
   - `src/tui/palette/render.ts` — `renderPaletteModal`.
   - `src/tui/palette.ts` — thin barrel re-exporting all public symbols.
2. **Modals & Help (`src/tui/views/modals.ts` or `src/tui/views/help.ts`)**:
   - Move `FloatingBox`, `HelpCategory`, `HELP_CATEGORIES`, help section tables, `renderHelpModal`, `renderTextModal`, `compositeFloatingBox`, `renderHelpPane`, and `renderKeyLegend` out of `src/tui/views/events.ts`.
   - Re-export them from `src/tui/views/events.ts` (or update callers cleanly) so `events.ts` holds event-log rendering only.
3. **Table filtering/sorting (`src/tui/views/table-filter.ts`)**:
   - Move `isBotPr`, `getEffectivePrStatus`, `filterPrRows`, and `sortPrRows` (and their private helpers) into `src/tui/views/table-filter.ts`.
   - Re-export them from `src/tui/views/table.ts` so `table.ts` focuses on rendering (`renderPrFilterBar`, `renderWorkingAgentsBanner`, `renderPrSidebar`, `renderPrTable`, `renderTablePreviewPane`).

### Steps
1. Run `npm run check` to confirm a green baseline (including `test/tui-render-golden.test.ts` and `test/tui-palette.test.ts`).
2. Extract `src/tui/palette/` behind `src/tui/palette.ts` and run `npm run check`.
3. Extract modals/help out of `src/tui/views/events.ts` and run `npm run check`.
4. Extract filtering/sorting out of `src/tui/views/table.ts` and run `npm run check`.

### Acceptance Criteria
- [x] Public exports of `src/tui/palette.ts`, `src/tui/views/events.ts`, and `src/tui/views/table.ts` are unchanged.
- [x] Every resulting TUI file is < 600 lines (except pure data table `palette/actions.ts` if kept as one registry list).
- [x] `test/tui-render-golden.test.ts` and `test/tui-palette.test.ts` pass with unchanged golden hashes.
- [x] `npm run check` passes.
