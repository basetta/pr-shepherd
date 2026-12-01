# Phase 4 — Packaging & Developer Experience

Goal: Make `pr-shepherd` installable as a global CLI command, enforce consistent formatting/linting, clean up repo hygiene, and add automated CI checks.

---

## Task 4.1: Global CLI Binary Packaging & Repo Hygiene

### Problem
Running `pr-shepherd` currently requires `cd`ing into the repo and running `npm start`. There is no `bin` entry, shebang, `engines` declaration, or `.DS_Store` ignore entry.

### Design
1. Add `#!/usr/bin/env node` at the top of `src/cli.ts` and ensure executable mode (`chmod +x src/cli.ts`).
2. Update `package.json`:
   - Add `"bin": { "pr-shepherd": "./src/cli.ts" }`.
   - Add `"engines": { "node": ">=24.0.0" }`.
   - Add `"check": "npm run typecheck && npm test"`.
3. Update `.gitignore` to ignore `.DS_Store` and remove tracked/untracked `.DS_Store` clutter if any.
4. Update `README.md` with global install instructions (`npm link` → `pr-shepherd`).

### Files
- `src/cli.ts`
- `package.json`
- `.gitignore`
- `README.md`

### Acceptance Criteria
- [x] `./src/cli.ts --help` executes directly via shebang on Node >= 24.
- [x] `package.json` declares `bin` and `engines`.
- [x] `npm run check` succeeds.

---

## Task 4.2: Linting, Formatting & GitHub Actions CI

### Problem
There is no automated linter or CI workflow verifying PRs and pushes to `main`.

### Design
1. Add a lightweight linter/formatter setup (Biome via `@biomejs/biome` devDependency + `biome.json` configured to match the repo's tab indentation, double quotes, and TypeScript rules — or zero-config check script).
2. Add `npm run lint` and `npm run format` scripts in `package.json`, and include `lint` in `npm run check`.
3. Add `.github/workflows/ci.yml` running on `push` (`main`) and `pull_request`:
   - Node 24 setup with npm cache
   - `npm ci`
   - `npm run lint`
   - `npm run typecheck`
   - `npm test`

### Files
- `biome.json`
- `package.json`
- `.github/workflows/ci.yml`

### Acceptance Criteria
- [ ] `npm run lint`, `npm run typecheck`, and `npm test` all pass cleanly with zero errors.
- [ ] `.github/workflows/ci.yml` is valid and runs lint + typecheck + test on Node 24.
