# Changelog

All notable changes to **PR Shepherd** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
driven by [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/).

## [Unreleased]

## [0.14.1] - 2026-12-11

### Fixed

- **preflight:** Check sbx SSH forwarding settings in doctor ([`37c70a3`](https://github.com/basetta/pr-shepherd/commit/37c70a30b7c98ca07f761525f065ac0628a41875))

### Changed

- **tui:** Split palette, events/modals, and table view modules ([`15697ed`](https://github.com/basetta/pr-shepherd/commit/15697eddbe32f058cfbe4488600e84f9c8306cc8))
- **shepherd:** Extract PrShepherd.open bootstrap into src/shepherd/open.ts ([`8b7961f`](https://github.com/basetta/pr-shepherd/commit/8b7961f23d7efb0951e083c164cdc49ca7e8a7f1))
- **models:** Split src/pi-models.ts into focused modules behind barrel ([`6758a23`](https://github.com/basetta/pr-shepherd/commit/6758a233cd524716bb7dbc1ce6a6b2489a3e252b))

### Documentation

- **readme:** Clarify sbx setup, host-side push, and --sandbox off ([`bac2fda`](https://github.com/basetta/pr-shepherd/commit/bac2fdab51db71a5b7b3004ba616f8677625a213))
- **plans:** Prune completed Phase 1-6 plans and mark Phase 7 complete ([`1bdca7a`](https://github.com/basetta/pr-shepherd/commit/1bdca7a12fd948e8968ea0bd733706610e533711))
- **development:** Sync project tree and screenshots output path ([`2a3840f`](https://github.com/basetta/pr-shepherd/commit/2a3840f0452674bd14e60574d0e40487eb1c2a4a))
- **config:** Document v0.14 provider resolution/overrides and simplify budget docs ([`ab3442e`](https://github.com/basetta/pr-shepherd/commit/ab3442e9b3e8d9322e2b421153fa1cc219883a85))
- **tui:** Remove duplicate command palette screenshot and tighten intro ([`b0ab426`](https://github.com/basetta/pr-shepherd/commit/b0ab4269e4d465c54cb0628fbcaf5b262320c226))
- **plans:** Add Phase 7 plan for docs polish and module simplification ([`e48ce33`](https://github.com/basetta/pr-shepherd/commit/e48ce33f25553b510d7e229074df5a2994e4f308))
- **readme:** Simplify and restructure README ([`026f1c3`](https://github.com/basetta/pr-shepherd/commit/026f1c30840d2142dcbbf220abef7594992a71af))

## [0.14.0] - 2026-12-10

### Added

- **config:** Match Pi models.json value resolution and provider overrides ([`5592e2e`](https://github.com/basetta/pr-shepherd/commit/5592e2eb085f7202fa7eff3fabf1b59f8aa1fef8))

## [0.13.1] - 2026-12-10

### Fixed

- **config:** Accept $NAME and ${NAME} env references in provider apiKey ([`035ab2b`](https://github.com/basetta/pr-shepherd/commit/035ab2bc5ea03adf0e277189335b5877164ecfc1))

### Documentation

- Split the README into short overview plus focused pages under docs/ ([`79ea730`](https://github.com/basetta/pr-shepherd/commit/79ea7301c7d9ac74c73cea9a2433b45f98703114))

## [0.13.0] - 2026-12-09

### Added

- **tui:** Add a Ctrl+K command palette ([`8333173`](https://github.com/basetta/pr-shepherd/commit/833317318925eb566cca329c9eae916a5f091ad4))

### Changed

- **sandbox:** Extract credential and readiness probes from SandboxManager ([`5933f24`](https://github.com/basetta/pr-shepherd/commit/5933f24cef5330e2ff4497e87cdfbaba409c21a1))
- **extension:** Split the bash guard into parser, option tables, and git/gh rules ([`273358c`](https://github.com/basetta/pr-shepherd/commit/273358ca9f509d5137f20be94315427475d18096))
- **config:** Generate flag sets and --help options from one CLI_FLAG_SPECS table ([`41511b3`](https://github.com/basetta/pr-shepherd/commit/41511b3670ee5199353811bb016934ff46cad0c4))
- **config:** Split config.ts into src/config modules behind a barrel ([`272a2f4`](https://github.com/basetta/pr-shepherd/commit/272a2f488cf5858811a449c0b8a1b05c70ec6d7e))
- **cli:** Split cli.ts into one-shot, REPL command groups, usage, and format modules ([`ff9b209`](https://github.com/basetta/pr-shepherd/commit/ff9b209c191f5d5f5ab9799b28c654b0b830cc92))
- **git:** Split git.ts into src/git modules behind a barrel ([`c56912a`](https://github.com/basetta/pr-shepherd/commit/c56912aaf40a259a14bbb97cec62d16b901a85d4))
- **shepherd:** Share human-input, budget, and finding-answer logic across PR and repo runs ([`eac3b59`](https://github.com/basetta/pr-shepherd/commit/eac3b5911effb6d5c3bb2b94b6b166976251559a))
- **shepherd:** Split PrShepherd into domain modules behind the facade ([`ba2c441`](https://github.com/basetta/pr-shepherd/commit/ba2c441802ec5bea2a7a704249fba17c019ea561))
- **tui:** Share search, diff, and finding widgets between Detail and Repo views ([`1e8c184`](https://github.com/basetta/pr-shepherd/commit/1e8c18424c83d10da57c3cd2c2fabc4338e873ab))
- **tui:** Move controller closures out of runInteractiveTui ([`a110a06`](https://github.com/basetta/pr-shepherd/commit/a110a06e2a64d16041d8e276fc99531b6d2068bd))
- **tui:** Extract UI state store and per-view key handlers ([`aace774`](https://github.com/basetta/pr-shepherd/commit/aace7747f4e5f52016b1a4b30b19326a1b0f8bcb))

### Documentation

- **readme:** Add the command palette screenshot and refresh outdated sections ([`10f35e7`](https://github.com/basetta/pr-shepherd/commit/10f35e714cb209f1d5bea2aad896c1804dd231c2))

### Maintenance

- **tui:** Add golden render hashes for Detail and Repo Inspector panes ([`37450f3`](https://github.com/basetta/pr-shepherd/commit/37450f3a807699133a622ef771e6d69a7b9762fe))

## [0.12.0] - 2026-12-09

### Added

- **skills:** Discover skills from Pi packages/extensions and enabled Claude plugins ([`b73757a`](https://github.com/basetta/pr-shepherd/commit/b73757a0843711fe6ae9f80fb1671d087cd60757))
- **ux:** Surface sandbox status in doctor/status/TUI, tighten CLI flags, and avoid double startup open ([`090a77f`](https://github.com/basetta/pr-shepherd/commit/090a77fb40252d627618632c0bdf578ec01b63d0))

## [0.11.0] - 2026-12-09

### Added

- **sandbox:** Run agent code inside Docker Sandboxes ([`9b46c7a`](https://github.com/basetta/pr-shepherd/commit/9b46c7ad006e9b4f9d3d4b0c6b053bd8c734a27a))

### Fixed

- **sandbox:** Harden diff validation, lifecycle locking, rollback, and credential checks ([`8f37b50`](https://github.com/basetta/pr-shepherd/commit/8f37b50b080df130249001ae05dc51ad063e9291))
- **sandbox:** Pin approved patches and fail closed on sbx credentials ([`ecbfd6d`](https://github.com/basetta/pr-shepherd/commit/ecbfd6dc973c21efabbf53a31fcc0cb15aebfe4e))

### Maintenance

- Leave CHANGELOG.md updates to release automation on main ([`934e143`](https://github.com/basetta/pr-shepherd/commit/934e14385a59412051a571fd2db82d80c2fa0730))

## [0.10.2] - 2026-12-09

### Fixed

- Keep flipped-to-draft PRs and decode split UTF-8 command output ([`81fbadc`](https://github.com/basetta/pr-shepherd/commit/81fbadcc4d853ae900fcfcd5a98b648ca8930771))

## [0.10.1] - 2026-12-04

### Fixed

- **security:** Harden agent bash guard and untrusted PR input ([`abb531e`](https://github.com/basetta/pr-shepherd/commit/abb531e37b922b7217c643edeba059f8b8d8c435))

### Maintenance

- **release:** Push release commit and tag only after build and smoke test ([`636061a`](https://github.com/basetta/pr-shepherd/commit/636061a93f77dead9bb4d52295bc988cd7c89d62))

## [0.10.0] - 2026-12-04

### Added

- **repo-agent:** Add Repo Inspector parity, live run watch, status inference, and CLI/REPL follow-ups ([`2399866`](https://github.com/basetta/pr-shepherd/commit/2399866791119fd7477ad5b0579a5934eca22cb6))

## [0.9.0] - 2026-12-04

### Added

- **cli:** Add repo run and skill CLI/REPL commands and docs ([`c3d0f90`](https://github.com/basetta/pr-shepherd/commit/c3d0f9098152d41268a523ef8bd23677c2b72043))
- **tui:** Add Repos Hub, 6-tab Repo Inspector, and Fuzzy Skill Picker ([`f0ccc7d`](https://github.com/basetta/pr-shepherd/commit/f0ccc7d22ac2a809dc442d6d6323c1faae413a6e))
- **repo-agent:** Add durable repo runs, isolated worktrees, and approval-gated create_github_pr ([`ffc4a76`](https://github.com/basetta/pr-shepherd/commit/ffc4a766d52126b6a57cdaaf71f04b50a997e6ab))
- **skills:** Add SKILL.md discovery, lazy loading, and config options (Task 5.1) ([`7667774`](https://github.com/basetta/pr-shepherd/commit/7667774e285f556d6d3248154cf4516460dbca1f))

### Documentation

- **screenshots:** Add Repos Hub, Skill Picker, Repo Inspector, and PR-creation approval screenshots ([`d30fea2`](https://github.com/basetta/pr-shepherd/commit/d30fea22c3ced8c1e7c3ee21e39763c342b70ac9))
- **plan:** Clarify lazy skill loading and config/per-run skill selection ([`a330ad6`](https://github.com/basetta/pr-shepherd/commit/a330ad650d8fe6a3cd475d18fffa065e26a3ab5f))
- **plan:** Add Phase 5 plan for repo views and skill-driven repo agents ([`1bce97f`](https://github.com/basetta/pr-shepherd/commit/1bce97f215f46ef7a2b7e03b445a97e654a37b1f))

## [0.8.0] - 2026-12-04

### Added

- **budget,ci:** Add max_daily_cost, live budget override, and 5:CI failed job re-run ([`19b5f48`](https://github.com/basetta/pr-shepherd/commit/19b5f48d09508a3f8cc7e320a5f3bd51b79f588b))

### Maintenance

- **lint:** Eliminate all Biome warnings and enforce --error-on-warnings ([`b7b1681`](https://github.com/basetta/pr-shepherd/commit/b7b1681c79fdf46a55164e3802143fc59de8d6ad))

## [0.7.0] - 2026-12-04

### Added

- **poller,tui:** Add draft-to-ready review trigger, auto_investigate_ci, and per-repo spend breakdown ([`16ffc4a`](https://github.com/basetta/pr-shepherd/commit/16ffc4a7641a6886edbae6ebd68571e569d2684c))
- **tui,budget:** Add PR table multi-select batch workflows and [budget] cost guardrails ([`518ba71`](https://github.com/basetta/pr-shepherd/commit/518ba716cf8387a41b91b589ed87db05e355cefa))
- **guards:** Block destructive git reset/clean/checkout/restore/rebase commands via bash ([`7b1fa09`](https://github.com/basetta/pr-shepherd/commit/7b1fa09db6186ad7c7b9369c009e6eecb098eb21))

## [0.6.0] - 2026-12-03

### Added

- **tui:** Add inline push diff preview, side-by-side diff toggle, and worktree shell (!) ([`3a80e21`](https://github.com/basetta/pr-shepherd/commit/3a80e21d7ce97ec7b8b46313626843eb409a05d2))
- **comments,tui:** Make GitHub review threads selectable and actionable in 6:Comments ([`f453f02`](https://github.com/basetta/pr-shepherd/commit/f453f02d4902e9232bf660cb338c527d04ac5494))
- **identity,tui:** Add GitHub viewer awareness (@me, Mine/Req filters, skip_own_prs) ([`8e7b117`](https://github.com/basetta/pr-shepherd/commit/8e7b1171784170f931b5e008e8b96d156a74f3bc))

### Fixed

- **ci:** Quote release workflow if expression containing colon-space ([`f1d3f34`](https://github.com/basetta/pr-shepherd/commit/f1d3f34432dd0d89bdb6af1ad2f7409fd4cce444))

### Maintenance

- **release:** Add CHANGELOG.md and automatic changelog generation on release ([`b725eda`](https://github.com/basetta/pr-shepherd/commit/b725edad03c006afa13076c868e8c1242d3bad4e))

## [0.5.0] - 2026-12-03

### Added

- **tui:** Upgrade Help modal with dark-slate surface, keycaps, category tabs, badge legend, and live filter ([`91783fd`](https://github.com/basetta/pr-shepherd/commit/91783fd3aaba912fd2d5621c01393ef563065303))
- **poller,tui:** Show GitHub peer-approval signs and skip auto-reviewing approved PRs ([`04db68e`](https://github.com/basetta/pr-shepherd/commit/04db68e8ea757a5e7c7cc4ac837fd55b057cf1ce))

## [0.4.0] - 2026-12-03

### Added

- **tui:** Redesign TUI with dark-slate theme, rounded panels, keycaps, and split-pane layout ([`bfc74a4`](https://github.com/basetta/pr-shepherd/commit/bfc74a4a59b3840922a96c3cbbfc154fb4d8509d))

## [0.3.0] - 2026-12-03

### Added

- **tui:** Add Markdown rendering, in-tab search/section jump, fork modal, and cursor-aware prompts ([`d62f896`](https://github.com/basetta/pr-shepherd/commit/d62f89614fe6aff3d33d9ad7bb21de88da4a5db6))

### Documentation

- **readme:** Document update check, TUI Markdown/search/fork modal, and project structure ([`0bf543b`](https://github.com/basetta/pr-shepherd/commit/0bf543b0857f4e7fd3964f1be34ebf7a9175be74))

## [0.2.1] - 2026-12-03

### Fixed

- **release:** Stage Formula/pr-shepherd.rb before checking git diff ([`8e20ee5`](https://github.com/basetta/pr-shepherd/commit/8e20ee5e8921afa328b04fc87bbfd4ad94b982b3))

## [0.2.0] - 2026-12-03

### Added

- **cli,tui:** Check GitHub Releases for newer versions on startup ([`c268c20`](https://github.com/basetta/pr-shepherd/commit/c268c20a14b01d1f2561d6ef535011a4662c7b58))
- **tui:** Require y/N confirmation before destructive K (abort) and X (reset worktree) ([`80603a7`](https://github.com/basetta/pr-shepherd/commit/80603a74b2a90026c8a0642e24cb61ab355221c1))
- **tui:** Add [/] prev/next PR in Detail, Shift+Tab reverse tabs, and Home/End/Ctrl+U/D nav ([`23be1a4`](https://github.com/basetta/pr-shepherd/commit/23be1a4d9210f4a97caaff7beecc8af6d3326cb1))

### Fixed

- **git:** Omit undefined optional fields in parsePrCommentsSnapshot for strict JSON storage ([`1809107`](https://github.com/basetta/pr-shepherd/commit/1809107be1f8371b8a9f8d10714a2a3037bc0558))

### Performance

- **tui,poller:** Add unified TUI snapshot, skip table detail loads, and parallelize repo polling ([`a24ed96`](https://github.com/basetta/pr-shepherd/commit/a24ed96fd8b484755365f4363dc87f4dae70f5d2))

### Documentation

- **readme:** Note [y/N] confirmation for K (abort) and X (reset) ([`5a998b6`](https://github.com/basetta/pr-shepherd/commit/5a998b6a2fdc1c02f6a6729e422cbc4014b10ebe))
- **readme:** Streamline layout, add TOC, simple config example, and collapsible references ([`05ff29d`](https://github.com/basetta/pr-shepherd/commit/05ff29dbb9dd06c3bb36d4309b51a2bc417727cf))

### Maintenance

- **release:** Auto-bump version and release to Homebrew on push to main ([`445c195`](https://github.com/basetta/pr-shepherd/commit/445c195a83a52c69928bbc446271e5f2e39ef696))

## [0.1.0] - 2026-12-02

### Added

- **tui:** Open finding file:line in editor (O) and update help/README ([`70c9079`](https://github.com/basetta/pr-shepherd/commit/70c9079cc8f8bb7b863651d97630ec7e170b911f))
- **tui,shepherd:** Add clipboard copy (y/Y) and on-demand review draft (P) ([`7f7997a`](https://github.com/basetta/pr-shepherd/commit/7f7997a59a25f333b05380f4a933c7159f65734e))
- **tui:** Add full PR diff viewer toggle inside 4:Changes tab ([`07c5e2e`](https://github.com/basetta/pr-shepherd/commit/07c5e2eaee4fceab4e0f82f9eb705bc688b32bcc))
- **config:** Support custom ~/.config/pr-shepherd/prompt.md and per-repo review prompts ([`e276ea3`](https://github.com/basetta/pr-shepherd/commit/e276ea39524c425b3e8507e8e8acc15f4cbc1732))
- **git:** Exclude noisy lockfiles from get_pr_diff and add path filter ([`1a92c89`](https://github.com/basetta/pr-shepherd/commit/1a92c8999fd34e35116e0b1d924b9821ec628812))
- **prompts:** Overhaul PR reviewer rubric and enrich diff/comment context ([`67891e9`](https://github.com/basetta/pr-shepherd/commit/67891e94409b92eea62147e914b5eff63cf51828))
- **config:** Default post_comments to false for local-only reviews ([`a4ac8b6`](https://github.com/basetta/pr-shepherd/commit/a4ac8b69200b3304eabe383937a19089cb4e76e4))
- **tui:** Redesign ? help as a floating modal window and update README ([`f1fcba6`](https://github.com/basetta/pr-shepherd/commit/f1fcba6287cb3aa76a1381c43bbe02513fd26239))
- **tui:** Add interactive filter bar with status/repo filters and live token search ([`1802492`](https://github.com/basetta/pr-shepherd/commit/1802492dd5d19a79badeee2e142d71c26919ab30))
- **tui:** Use Ctrl+C to quit with double-press guard while agents are working ([`1768077`](https://github.com/basetta/pr-shepherd/commit/17680775d8cce1c36cac6f639c00a1d6d48401d0))
- **tui:** Add PR age, sorting, responsive columns, and richer Agents view ([`1d642f6`](https://github.com/basetta/pr-shepherd/commit/1d642f682032a3867f6b5d240d6cea3e7ab72c67))
- **tui:** Start review when pressing Enter on an idle REVIEWING PR ([`30f45d1`](https://github.com/basetta/pr-shepherd/commit/30f45d179d410d6385e8bec302998a651c3c7ec2))
- **preflight:** Verify active AI model credentials and live completion ([`2833fc5`](https://github.com/basetta/pr-shepherd/commit/2833fc5d1105c1d1a094011ceff202cd2e90fd78))
- **preflight:** Probe AI model endpoint reachability on startup ([`b905211`](https://github.com/basetta/pr-shepherd/commit/b9052112544e1e62b050d992a4e5191d3274abec))
- **cli:** Run startup preflight checks and add doctor command ([`2171065`](https://github.com/basetta/pr-shepherd/commit/217106550cc3b4f3a4e14bf1c2996bdfdf2213fc))
- **cli:** Add one-shot status/approvals/gc/export subcommands and Markdown review export ([`5d1ace3`](https://github.com/basetta/pr-shepherd/commit/5d1ace310cff96e077be47decda25b5a675f43d6))
- **config:** Add per-repository overrides in config.toml ([`6339668`](https://github.com/basetta/pr-shepherd/commit/633966871827e820808c51b8e3f3e8d84e53dbb5))
- **tui:** Add GitHub PR comments viewer tab and REPL comments command ([`3b920bf`](https://github.com/basetta/pr-shepherd/commit/3b920bfc817cc72d3e5e42970a3aa1d8c4232df2))
- **notify:** Add native macOS and Linux desktop notifications ([`93110b3`](https://github.com/basetta/pr-shepherd/commit/93110b37063314cbb0163261b2a4ecd26cddc388))
- **poller:** Detect new GitHub comments and reviews without new commits ([`6eade70`](https://github.com/basetta/pr-shepherd/commit/6eade70265f6375bef3b2fe21d356a332a8b7b94))
- **config:** Add runtime thinking_level switching and config source visibility ([`46060a0`](https://github.com/basetta/pr-shepherd/commit/46060a005da0da7d1de7a29db2fd9b8335d1d976))
- **filters:** Add selective PR watching and config.toml filter rules ([`d4d6fad`](https://github.com/basetta/pr-shepherd/commit/d4d6fada3e72b96b2d506115648622b340daf3f7))
- **git:** Add orphaned worktree garbage collection and REPL gc command ([`c3a4b2d`](https://github.com/basetta/pr-shepherd/commit/c3a4b2d5287af03281c12087f21595efc8da99fd))
- **git:** Enforce subprocess timeouts and AbortSignal propagation ([`202e01d`](https://github.com/basetta/pr-shepherd/commit/202e01d232021126f32d29d3bb0a08fbfad91b23))
- **config:** Add model, thinking level, and provider settings ([`150992c`](https://github.com/basetta/pr-shepherd/commit/150992ca6dd93eb1342942839c0eae107c190d9a))

### Fixed

- **tui:** Pin open detail PR key across background refreshes and filter updates ([`871c2a6`](https://github.com/basetta/pr-shepherd/commit/871c2a64589bfcbcee92fa804195308208b4c165))
- **git:** Detach subprocesses from /dev/tty and disable interactive prompts ([`6c9a866`](https://github.com/basetta/pr-shepherd/commit/6c9a866a1f74a7e6876111225ea5215e5e049507))
- **tui:** Prevent PR detail view from stalling on enter, watch races, and Esc delay ([`3ea818c`](https://github.com/basetta/pr-shepherd/commit/3ea818cdea8245cb348b91c9130f885af17a46a4))
- **tui:** Prevent arrow-key lag, selection snap-back, and scroll overscroll ([`e2dbc96`](https://github.com/basetta/pr-shepherd/commit/e2dbc96ff54481339077d908005ee95b0340bffa))
- **safety:** Block mutating gh commands and subshell-wrapped git push ([`77cb893`](https://github.com/basetta/pr-shepherd/commit/77cb893fbb5e62cee015e322159e8721782bf541))
- **poller:** Protect open PRs from false eviction on pagination limit ([`a949417`](https://github.com/basetta/pr-shepherd/commit/a949417a8e6387ffa85d385fdb037d0d8b7f768a))

### Changed

- **tui:** Split src/tui.ts into modular views and add TUI unit tests ([`0604e4c`](https://github.com/basetta/pr-shepherd/commit/0604e4c7c63b7023713404a60a3fd99e7491a060))
- **extension:** Split monolithic src/extension.ts into focused modules ([`db6e9dc`](https://github.com/basetta/pr-shepherd/commit/db6e9dc27980ac740e36e07835ce4fc6f1206262))

### Documentation

- **screenshots:** Regenerate TUI screenshots and add floating help modal preview ([`27e5a1d`](https://github.com/basetta/pr-shepherd/commit/27e5a1d2ade6bd07a9700ff75566d35babe719c3))
- **plans:** Add 4-phase improvement roadmap and detailed task plans ([`3471ac9`](https://github.com/basetta/pr-shepherd/commit/3471ac9c5f196ac90104e673a6baa79c49a25494))
- Add TUI screenshots and screenshot generator script ([`dc3d609`](https://github.com/basetta/pr-shepherd/commit/dc3d6093352e7581afede9f7e12d3204b5627582))

### Maintenance

- **release:** Add dist build, --version flag, and Homebrew tap release workflow ([`32c8cdf`](https://github.com/basetta/pr-shepherd/commit/32c8cdf4d3d981c3beaa178f310e645858027655))
- **ci:** Add Biome linting/formatting and GitHub Actions CI workflow ([`e66d320`](https://github.com/basetta/pr-shepherd/commit/e66d320500fb9cc350f979c621dcf8e23a5f8548))
- **packaging:** Add global pr-shepherd CLI binary, --help, and repo hygiene ([`9e91f74`](https://github.com/basetta/pr-shepherd/commit/9e91f74d84520e5920e57264ddf56cd83e64a129))
- Split monolithic test/shepherd.test.ts into domain-focused test files ([`07611d3`](https://github.com/basetta/pr-shepherd/commit/07611d3ea1bed693054b671aa37cafbcf5c16d30))
- Initial Commit ([`90281de`](https://github.com/basetta/pr-shepherd/commit/90281de4b8f73bf498beb717f8d830bd77d0996d))

[Unreleased]: https://github.com/basetta/pr-shepherd/compare/v0.14.1...HEAD
[0.14.1]: https://github.com/basetta/pr-shepherd/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/basetta/pr-shepherd/compare/v0.13.1...v0.14.0
[0.13.1]: https://github.com/basetta/pr-shepherd/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/basetta/pr-shepherd/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/basetta/pr-shepherd/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/basetta/pr-shepherd/compare/v0.10.2...v0.11.0
[0.10.2]: https://github.com/basetta/pr-shepherd/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/basetta/pr-shepherd/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/basetta/pr-shepherd/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/basetta/pr-shepherd/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/basetta/pr-shepherd/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/basetta/pr-shepherd/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/basetta/pr-shepherd/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/basetta/pr-shepherd/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/basetta/pr-shepherd/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/basetta/pr-shepherd/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/basetta/pr-shepherd/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/basetta/pr-shepherd/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/basetta/pr-shepherd/releases/tag/v0.1.0
