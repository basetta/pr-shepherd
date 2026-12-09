export const CLI_VALUE_FLAGS: ReadonlySet<string> = new Set([
	"--config",
	"-c",
	"--repo",
	"-r",
	"--db",
	"--worktrees",
	"--poll-ms",
	"--max-concurrency",
	"--max-open-prs",
	"--max-cost-per-pr",
	"--max-cost-per-run",
	"--max-daily-cost",
	"--max-session-cost",
	"--sandbox",
	"--sandbox-network",
	"--sandbox-agent",
	"--sandbox-template",
	"--pi-agent-dir",
	"--skill-dir",
	"--thinking",
	"--thinking-level",
	"--model",
]);

export const CLI_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
	"--help",
	"-h",
	"--version",
	"-v",
	"--repl",
	"--json",
	"--force",
	"--skip-preflight",
	"--init-config",
	"--no-comment",
	"--no-comments",
	"--comment",
	"--comments",
	"--notify",
	"--include-drafts",
	"--auto-investigate-ci",
	"--no-auto-investigate-ci",
	"--no-auto-review",
	"--auto-review",
]);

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
