import assert from "node:assert/strict";
import test from "node:test";
import { CLI_BOOLEAN_FLAGS, CLI_FLAG_SPECS, CLI_VALUE_FLAGS, renderOptionsHelp } from "../src/config.ts";

// Frozen copy of the flag lists from before they were generated from CLI_FLAG_SPECS.
const EXPECTED_VALUE_FLAGS = [
	"--config",
	"--db",
	"--max-concurrency",
	"--max-cost-per-pr",
	"--max-cost-per-run",
	"--max-daily-cost",
	"--max-open-prs",
	"--max-session-cost",
	"--model",
	"--pi-agent-dir",
	"--poll-ms",
	"--repo",
	"--sandbox",
	"--sandbox-agent",
	"--sandbox-network",
	"--sandbox-template",
	"--skill-dir",
	"--thinking",
	"--thinking-level",
	"--worktrees",
	"-c",
	"-r",
];
const EXPECTED_BOOLEAN_FLAGS = [
	"--auto-investigate-ci",
	"--auto-review",
	"--comment",
	"--comments",
	"--force",
	"--help",
	"--include-drafts",
	"--init-config",
	"--json",
	"--no-auto-investigate-ci",
	"--no-auto-review",
	"--no-comment",
	"--no-comments",
	"--notify",
	"--repl",
	"--skip-preflight",
	"--version",
	"-h",
	"-v",
];

const EXPECTED_OPTIONS_HELP =
	"  -h, --help                 Show this help message and exit\n  -v, --version              Show version number and exit\n  -c, --config <path>        Path to TOML config file (default: $XDG_CONFIG_HOME/pr-shepherd/config.toml)\n  --init-config [path]       Write a starter config.toml (add --force to overwrite)\n  -r, --repo <path>          Local git repository to watch (repeatable)\n  --db <path>                SQLite database path (default: .pr-shepherd/shepherd.sqlite)\n  --worktrees <dir>          Directory for isolated PR git worktrees\n  --comment / --no-comment   Enable or disable GitHub PR review commenting (default: disabled / local-only)\n  --auto-review / --no-auto-review\n                             Auto-review newly discovered PRs or track them as queued\n  --poll-ms <ms>             GitHub PR polling interval in ms (default: 60000)\n  --max-concurrency <n>      Max concurrent active PR reviews (default: 3)\n  --include-drafts           Also track and review draft PRs\n  --notify                   Enable desktop + bell notifications\n  --model <provider>/<id>    Override default model\n  --thinking <level>         Set reasoning effort (off|minimal|low|medium|high|xhigh|max)\n  --max-cost-per-pr <usd>    Cap cumulative USD spend per PR conversation\n  --max-cost-per-run <usd>   Cap cumulative USD spend per repo-level agent run\n  --max-daily-cost <usd>     Cap cumulative USD spend per UTC day\n  --max-session-cost <usd>   Cap cumulative USD spend across the session\n  --auto-investigate-ci      Auto-steer PR agent with failure logs when CI fails (opt-in)\n  --sandbox <sbx|off>        Agent code execution: Docker Sandboxes (default) or explicit unsandboxed opt-out\n  --sandbox-network <mode>   deny (default) or registries (opt into package-registry egress)\n  --sandbox-agent <name>     sbx agent image name (default: shell)\n  --sandbox-template <ref>   Optional sbx --template image\n  --pi-agent-dir <dir>       Directory containing Pi settings.json/models.json/auth.json\n  --skill-dir <dir>          Additional directory to scan for SKILL.md skills (repeatable)\n  --skip-preflight           Skip interactive startup preflight prompt on auth/repo errors\n  --repl                     Launch in line-based command REPL instead of TUI";

test("CLI flag specs still produce the same value and boolean flag sets", () => {
	assert.deepEqual([...CLI_VALUE_FLAGS].sort(), EXPECTED_VALUE_FLAGS);
	assert.deepEqual([...CLI_BOOLEAN_FLAGS].sort(), EXPECTED_BOOLEAN_FLAGS);
});

test("CLI flag specs: no flag name is declared twice or as both value and boolean", () => {
	const seen = new Set<string>();
	for (const spec of CLI_FLAG_SPECS) {
		for (const name of spec.names) {
			assert.ok(!seen.has(name), `duplicate flag ${name}`);
			seen.add(name);
		}
	}
	for (const name of CLI_VALUE_FLAGS) assert.ok(!CLI_BOOLEAN_FLAGS.has(name), `${name} is both value and boolean`);
});

test("--help Options block is generated from the flag specs and keeps its exact layout", () => {
	assert.equal(renderOptionsHelp(), EXPECTED_OPTIONS_HELP);
});

test("every flag mentioned in --help is a real flag, and every documented spec lists its help flags", () => {
	const known = new Set([...CLI_VALUE_FLAGS, ...CLI_BOOLEAN_FLAGS]);
	for (const spec of CLI_FLAG_SPECS) {
		if (!spec.help) continue;
		for (const flag of spec.help.usage.match(/--?[a-z][a-z-]*/g) ?? []) {
			assert.ok(known.has(flag), `help mentions unknown flag ${flag}`);
			assert.ok(spec.names.includes(flag), `help flag ${flag} is not a name of its own spec`);
		}
	}
});
