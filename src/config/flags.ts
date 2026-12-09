/** One CLI option. `names` lists every accepted spelling; `help` (optional) documents it in `--help`. */
export interface CliFlagSpec {
	readonly names: readonly string[];
	/** `value` flags take an argument; `boolean` flags do not. */
	readonly kind: "value" | "boolean";
	readonly help?: { readonly usage: string; readonly description: string };
}

/** Single source of truth for CLI flags: drives argv normalization, parsing, and `--help`. */
export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
	{
		names: ["--help", "-h"],
		kind: "boolean",
		help: { usage: "-h, --help", description: "Show this help message and exit" },
	},
	{
		names: ["--version", "-v"],
		kind: "boolean",
		help: { usage: "-v, --version", description: "Show version number and exit" },
	},
	{
		names: ["--config", "-c"],
		kind: "value",
		help: {
			usage: "-c, --config <path>",
			description: "Path to TOML config file (default: $XDG_CONFIG_HOME/pr-shepherd/config.toml)",
		},
	},
	{
		names: ["--init-config"],
		kind: "boolean",
		help: { usage: "--init-config [path]", description: "Write a starter config.toml (add --force to overwrite)" },
	},
	{
		names: ["--repo", "-r"],
		kind: "value",
		help: { usage: "-r, --repo <path>", description: "Local git repository to watch (repeatable)" },
	},
	{
		names: ["--db"],
		kind: "value",
		help: { usage: "--db <path>", description: "SQLite database path (default: .pr-shepherd/shepherd.sqlite)" },
	},
	{
		names: ["--worktrees"],
		kind: "value",
		help: { usage: "--worktrees <dir>", description: "Directory for isolated PR git worktrees" },
	},
	{
		names: ["--comment", "--comments", "--no-comment", "--no-comments"],
		kind: "boolean",
		help: {
			usage: "--comment / --no-comment",
			description: "Enable or disable GitHub PR review commenting (default: disabled / local-only)",
		},
	},
	{
		names: ["--auto-review", "--no-auto-review"],
		kind: "boolean",
		help: {
			usage: "--auto-review / --no-auto-review",
			description: "Auto-review newly discovered PRs or track them as queued",
		},
	},
	{
		names: ["--poll-ms"],
		kind: "value",
		help: { usage: "--poll-ms <ms>", description: "GitHub PR polling interval in ms (default: 60000)" },
	},
	{
		names: ["--max-concurrency"],
		kind: "value",
		help: { usage: "--max-concurrency <n>", description: "Max concurrent active PR reviews (default: 3)" },
	},
	{
		names: ["--include-drafts"],
		kind: "boolean",
		help: { usage: "--include-drafts", description: "Also track and review draft PRs" },
	},
	{
		names: ["--notify"],
		kind: "boolean",
		help: { usage: "--notify", description: "Enable desktop + bell notifications" },
	},
	{
		names: ["--model"],
		kind: "value",
		help: { usage: "--model <provider>/<id>", description: "Override default model" },
	},
	{
		names: ["--thinking", "--thinking-level"],
		kind: "value",
		help: {
			usage: "--thinking <level>",
			description: "Set reasoning effort (off|minimal|low|medium|high|xhigh|max)",
		},
	},
	{
		names: ["--max-cost-per-pr"],
		kind: "value",
		help: { usage: "--max-cost-per-pr <usd>", description: "Cap cumulative USD spend per PR conversation" },
	},
	{
		names: ["--max-cost-per-run"],
		kind: "value",
		help: { usage: "--max-cost-per-run <usd>", description: "Cap cumulative USD spend per repo-level agent run" },
	},
	{
		names: ["--max-daily-cost"],
		kind: "value",
		help: { usage: "--max-daily-cost <usd>", description: "Cap cumulative USD spend per UTC day" },
	},
	{
		names: ["--max-session-cost"],
		kind: "value",
		help: { usage: "--max-session-cost <usd>", description: "Cap cumulative USD spend across the session" },
	},
	{
		names: ["--auto-investigate-ci", "--no-auto-investigate-ci"],
		kind: "boolean",
		help: {
			usage: "--auto-investigate-ci",
			description: "Auto-steer PR agent with failure logs when CI fails (opt-in)",
		},
	},
	{
		names: ["--sandbox"],
		kind: "value",
		help: {
			usage: "--sandbox <sbx|off>",
			description: "Agent code execution: Docker Sandboxes (default) or explicit unsandboxed opt-out",
		},
	},
	{
		names: ["--sandbox-network"],
		kind: "value",
		help: {
			usage: "--sandbox-network <mode>",
			description: "deny (default) or registries (opt into package-registry egress)",
		},
	},
	{
		names: ["--sandbox-agent"],
		kind: "value",
		help: { usage: "--sandbox-agent <name>", description: "sbx agent image name (default: shell)" },
	},
	{
		names: ["--sandbox-template"],
		kind: "value",
		help: { usage: "--sandbox-template <ref>", description: "Optional sbx --template image" },
	},
	{
		names: ["--pi-agent-dir"],
		kind: "value",
		help: {
			usage: "--pi-agent-dir <dir>",
			description: "Directory containing Pi settings.json/models.json/auth.json",
		},
	},
	{
		names: ["--skill-dir"],
		kind: "value",
		help: {
			usage: "--skill-dir <dir>",
			description: "Additional directory to scan for SKILL.md skills (repeatable)",
		},
	},
	{
		names: ["--skip-preflight"],
		kind: "boolean",
		help: {
			usage: "--skip-preflight",
			description: "Skip interactive startup preflight prompt on auth/repo errors",
		},
	},
	{
		names: ["--repl"],
		kind: "boolean",
		help: { usage: "--repl", description: "Launch in line-based command REPL instead of TUI" },
	},
	// Accepted but not listed in --help.
	{ names: ["--max-open-prs"], kind: "value" },
	{ names: ["--json", "--force"], kind: "boolean" },
];

const flagNames = (kind: CliFlagSpec["kind"]): ReadonlySet<string> =>
	new Set(CLI_FLAG_SPECS.filter((spec) => spec.kind === kind).flatMap((spec) => spec.names));

export const CLI_VALUE_FLAGS: ReadonlySet<string> = flagNames("value");
export const CLI_BOOLEAN_FLAGS: ReadonlySet<string> = flagNames("boolean");

const OPTION_HELP_COLUMN = 29;

/** The `Options:` lines of `--help`, generated from `CLI_FLAG_SPECS`. */
export function renderOptionsHelp(): string {
	const lines: string[] = [];
	for (const spec of CLI_FLAG_SPECS) {
		if (!spec.help) continue;
		const left = `  ${spec.help.usage}`;
		if (left.length < OPTION_HELP_COLUMN) {
			lines.push(`${left.padEnd(OPTION_HELP_COLUMN)}${spec.help.description}`);
		} else {
			lines.push(left, `${" ".repeat(OPTION_HELP_COLUMN)}${spec.help.description}`);
		}
	}
	return lines.join("\n");
}

/** Expand `--flag=value` / `-c=value` tokens into separate `[flag, value]` entries (stopping at `--`). */
export function normalizeCliArgv(argv: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") {
			out.push(...argv.slice(i));
			break;
		}
		if (arg.startsWith("-") && arg.length > 2) {
			const eq = arg.indexOf("=");
			if (eq > 0) {
				const flag = arg.slice(0, eq);
				const value = arg.slice(eq + 1);
				if (CLI_BOOLEAN_FLAGS.has(flag) && flag !== "--init-config") {
					throw new Error(`Option ${flag} does not accept a value. Run 'pr-shepherd --help' to see available options.`);
				}
				out.push(flag, value);
				continue;
			}
		}
		out.push(arg);
	}
	return out;
}

export function extractPositionalArgs(rawArgv: readonly string[]): string[] {
	const argv = normalizeCliArgv(rawArgv);
	const out: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") {
			out.push(...argv.slice(i + 1));
			break;
		}
		if (CLI_VALUE_FLAGS.has(arg)) {
			i++;
			continue;
		}
		if (arg === "--init-config") {
			if (argv[i + 1] && !argv[i + 1]!.startsWith("-")) i++;
			continue;
		}
		if (arg.startsWith("-")) continue;
		out.push(arg);
	}
	return out;
}
