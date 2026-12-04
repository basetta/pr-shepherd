const GIT_PUSH_BLOCK_MSG =
	"Direct `git push` via `bash` is blocked. Commit or leave your edits in the worktree and call `push_pr_changes` so the human can review and approve before pushing.";

const GIT_AMEND_BLOCK_MSG =
	"Amending commits (`git commit --amend`) via `bash` is blocked by default to avoid rewriting PR history. Create a new commit (or leave your edits uncommitted in the worktree) and call `push_pr_changes`.";

const GIT_RESET_BLOCK_MSG =
	"Destructive `git reset --hard` (or `--merge`) via `bash` is blocked to avoid discarding worktree changes or rewriting PR history. Make targeted file edits or let the human reset the worktree (X).";

const GIT_CLEAN_BLOCK_MSG =
	"Destructive `git clean -f` via `bash` is blocked to prevent deleting untracked files in the worktree.";

const GIT_DISCARD_BLOCK_MSG =
	"Discarding worktree edits via `git checkout` / `git restore` is blocked. Make explicit file edits or ask the human to reset the worktree (X).";

const GIT_REBASE_BLOCK_MSG =
	"Direct `git rebase` via `bash` is blocked to avoid uncoordinated history rewrites. Use the `rebase_pr` tool (which handles conflict reporting and approval-gated `--force-with-lease` pushing).";

const GIT_HISTORY_REWRITE_BLOCK_MSG =
	"Destructive git history rewriting (`git filter-branch` / `git filter-repo`) via `bash` is blocked.";

const GIT_PULL_BLOCK_MSG =
	"Direct `git pull` (including `git pull --rebase`) via `bash` is blocked. It merges or rebases remote history into the worktree. Use `rebase_pr` for an approval-gated rebase.";

const GIT_BRANCH_DELETE_BLOCK_MSG =
	"Deleting branches via `git branch -d` / `-D` / `--delete` through `bash` is blocked.";

const GIT_STASH_DROP_BLOCK_MSG =
	"Destructive stash commands (`git stash drop` / `git stash clear`) via `bash` are blocked.";

const GIT_CONFIG_OVERRIDE_BLOCK_MSG =
	"Overriding git config from `bash` (`git -c` credential/ssh/pager/protocol settings, `--config-env`, or `git config` writes) is blocked so the agent cannot install credential helpers, aliases that escape this guard, or shell overrides. Read-only `git config --get` / `--list` is still allowed.";

const GIT_SHELL_ALIAS_BLOCK_MSG =
	"Git shell aliases (`git -c alias.<name>='!...'`) via `bash` are blocked because they run arbitrary shell commands.";

const GH_WRITE_BLOCK_MSG =
	"Mutating GitHub CLI (`gh`) commands via `bash` are blocked. Use `post_github_review` for PR reviews and `create_github_pr` to open a PR (both respect human approval), or let the human perform merge, close, edit, delete, workflow, and release actions.";

const INTERPRETER_EVAL_BLOCK_MSG =
	"Executing dynamic code via `python -c`, `node -e` / `node --eval`, or similar interpreter eval flags is blocked because it can bypass this guard. Run repository scripts and tests directly (for example `python -m pytest` or `node --test`).";

const MAX_GUARD_DEPTH = 8;

const BLOCKED_GH_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
	pr: new Set(["review", "comment", "merge", "close", "edit", "ready", "reopen", "create"]),
	issue: new Set(["comment", "close", "edit", "reopen", "create", "delete", "pin", "unpin", "transfer", "develop"]),
	release: new Set(["create", "delete", "edit", "upload"]),
	repo: new Set(["delete", "archive", "unarchive", "rename", "edit", "sync", "create", "fork"]),
	workflow: new Set(["run", "enable", "disable"]),
	run: new Set(["rerun", "cancel", "delete"]),
	alias: new Set(["set", "delete", "import"]),
	config: new Set(["set"]),
	secret: new Set(["set", "delete"]),
	variable: new Set(["set", "delete"]),
	gist: new Set(["create", "delete", "edit"]),
	"ssh-key": new Set(["add", "delete"]),
	auth: new Set(["token", "login", "logout", "setup-git", "refresh"]),
};

const GH_FLAGS_WITH_VALUE = new Set(["-R", "--repo", "--hostname", "--jq", "--template"]);

const SHELL_KEYWORDS = new Set([
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"for",
	"while",
	"until",
	"do",
	"done",
	"case",
	"esac",
	"select",
	"coproc",
	"in",
	"function",
	"{",
	"}",
	"!",
	"[[",
	"]]",
]);

const COMMIT_LONG = [
	"--all",
	"--amend",
	"--author",
	"--date",
	"--message",
	"--file",
	"--signoff",
	"--no-verify",
	"--verify",
	"--allow-empty",
	"--allow-empty-message",
	"--cleanup",
	"--edit",
	"--no-edit",
	"--patch",
	"--reset-author",
	"--short",
	"--dry-run",
	"--quiet",
	"--verbose",
	"--untracked-files",
	"--status",
	"--no-status",
	"--trailer",
	"--interactive",
	"--fixup",
	"--squash",
	"--reedit-message",
	"--reuse-message",
	"--gpg-sign",
	"--no-gpg-sign",
	"--pathspec-from-file",
	"--include",
	"--only",
	"--porcelain",
	"--long",
	"--branch",
	"--null",
	"--template",
	"--help",
];

const COMMIT_TAKES_VALUE = new Set([
	"-m",
	"--message",
	"-F",
	"--file",
	"--author",
	"--date",
	"--cleanup",
	"--trailer",
	"--fixup",
	"--squash",
	"--template",
	"--pathspec-from-file",
	"-c",
	"-C",
	"--reedit-message",
	"--reuse-message",
]);

const RESET_LONG = [
	"--hard",
	"--soft",
	"--mixed",
	"--merge",
	"--keep",
	"--quiet",
	"--no-quiet",
	"--pathspec-from-file",
	"--intent-to-add",
	"--patch",
	"--recurse-submodules",
	"--no-recurse-submodules",
	"--help",
];

const CLEAN_LONG = ["--force", "--dry-run", "--quiet", "--interactive", "--exclude", "--help"];

const CHECKOUT_LONG = [
	"--force",
	"--ours",
	"--theirs",
	"--patch",
	"--quiet",
	"--detach",
	"--orphan",
	"--conflict",
	"--ignore-skip-worktree-bits",
	"--merge",
	"--recurse-submodules",
	"--overlay",
	"--no-overlay",
	"--pathspec-from-file",
	"--progress",
	"--no-progress",
	"--no-track",
	"--track",
	"--guess",
	"--no-guess",
	"--help",
];

const CHECKOUT_TAKES_VALUE = new Set(["-b", "-B", "--orphan", "--conflict", "--pathspec-from-file"]);

const RESTORE_LONG = [
	"--staged",
	"--worktree",
	"--source",
	"--patch",
	"--ours",
	"--theirs",
	"--quiet",
	"--ignore-unmerged",
	"--overlay",
	"--no-overlay",
	"--pathspec-from-file",
	"--recurse-submodules",
	"--no-recurse-submodules",
	"--help",
];

const REBASE_LONG = [
	"--show-current-patch",
	"--continue",
	"--abort",
	"--skip",
	"--onto",
	"--interactive",
	"--autosquash",
	"--autostash",
	"--no-autostash",
	"--merge",
	"--strategy",
	"--strategy-option",
	"--quiet",
	"--help",
	"--exec",
	"--rebase-merges",
	"--empty",
	"--root",
	"--keep-base",
	"--update-refs",
	"--no-update-refs",
];

const BRANCH_LONG = [
	"--delete",
	"--create-reflog",
	"--force",
	"--move",
	"--copy",
	"--list",
	"--all",
	"--remotes",
	"--set-upstream-to",
	"--unset-upstream",
	"--track",
	"--no-track",
	"--contains",
	"--no-contains",
	"--merged",
	"--no-merged",
	"--points-at",
	"--format",
	"--sort",
	"--ignore-case",
	"--abbrev",
	"--verbose",
	"--quiet",
	"--edit-description",
	"--show-current",
	"--column",
	"--no-column",
	"--help",
];

const SWITCH_LONG = [
	"--discard-changes",
	"--force",
	"--create",
	"--orphan",
	"--detach",
	"--quiet",
	"--help",
	"--track",
];

const GIT_GLOBAL_TAKES = new Set(["-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix"]);

const GIT_CONFIG_READ_FLAGS = new Set([
	"--get",
	"--get-all",
	"--get-regexp",
	"--get-urlmatch",
	"--list",
	"--show-origin",
	"--show-scope",
	"-l",
	"--get-color",
	"--help",
	"-h",
]);

const GIT_CONFIG_WRITE_FLAGS = new Set([
	"--add",
	"--replace-all",
	"--unset",
	"--unset-all",
	"--rename-section",
	"--remove-section",
	"--edit",
]);

const GIT_CONFIG_TAKES_VALUE = new Set(["--file", "-f", "--blob", "--default", "--type", "--comment"]);

const XARGS_TAKES_VALUE = new Set([
	"-I",
	"-i",
	"-n",
	"-L",
	"-a",
	"-d",
	"-E",
	"-J",
	"-s",
	"-P",
	"--replace",
	"--max-args",
	"--max-lines",
	"--arg-file",
	"--delimiter",
	"--eof",
	"--max-chars",
	"--max-procs",
	"--exit",
]);

const SUDO_TAKES_VALUE = new Set([
	"-u",
	"-g",
	"-h",
	"-p",
	"-C",
	"-D",
	"-T",
	"-R",
	"-U",
	"--user",
	"--group",
	"--host",
	"--prompt",
	"--chdir",
	"--role",
	"--type",
	"--command-timeout",
	"--close-from",
	"--other-user",
]);

function commandBase(token: string): string {
	return token.split("/").pop() ?? token;
}

function tokenizeShellSegment(segment: string): string[] {
	const tokens: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		if (quote === "'") {
			if (ch === "'") quote = null;
			else cur += ch;
		} else if (quote === '"') {
			if (ch === "\\" && i + 1 < segment.length) {
				cur += segment[++i]!;
			} else if (ch === '"') {
				quote = null;
			} else {
				cur += ch;
			}
		} else {
			if (ch === "'" || ch === '"') {
				quote = ch;
			} else if (ch === "\\" && i + 1 < segment.length) {
				cur += segment[++i]!;
			} else if (/\s/.test(ch)) {
				if (cur.length > 0) {
					tokens.push(cur);
					cur = "";
				}
			} else {
				cur += ch;
			}
		}
	}
	if (cur.length > 0) tokens.push(cur);
	return tokens;
}

function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	const push = () => {
		if (cur.trim()) segments.push(cur.trim());
		cur = "";
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote === "'") {
			cur += ch;
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && i + 1 < command.length) {
				cur += ch + command[++i]!;
				continue;
			}
			if (ch === "$" && command[i + 1] === "(") {
				push();
				i++;
				continue;
			}
			cur += ch;
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			cur += ch + command[++i]!;
			continue;
		}
		if (ch === "$" && command[i + 1] === "(") {
			push();
			i++;
			continue;
		}
		if (
			ch === ";" ||
			ch === "\n" ||
			ch === "|" ||
			ch === "&" ||
			ch === "`" ||
			ch === "(" ||
			ch === ")" ||
			ch === "{" ||
			ch === "}"
		) {
			push();
			continue;
		}
		cur += ch;
	}
	push();
	return segments;
}

/** Git accepts a unique prefix of a long option (`--amen` → `--amend`). Ambiguous prefixes are left unresolved. */
function matchLongOption(token: string, known: readonly string[]): string | undefined {
	if (!token.startsWith("--") || token === "--") return undefined;
	const eq = token.indexOf("=");
	const name = eq === -1 ? token : token.slice(0, eq);
	const matches = known.filter((opt) => opt.startsWith(name));
	if (matches.length === 1) return matches[0];
	return matches.find((opt) => opt === name);
}

function shortHas(token: string, letters: string): boolean {
	if (!/^-[^-]/.test(token)) return false;
	const cluster = token.slice(1);
	for (const ch of letters) {
		if (cluster.includes(ch)) return true;
	}
	return false;
}

function flagName(token: string): string {
	const eq = token.indexOf("=");
	return eq === -1 ? token : token.slice(0, eq);
}

function skipValueFlag(tokens: readonly string[], index: number, takesValue: ReadonlySet<string>): number {
	const tok = tokens[index];
	if (!tok) return index;
	const name = flagName(tok);
	if (!tok.includes("=") && takesValue.has(name)) {
		const next = tokens[index + 1];
		if (next && !next.startsWith("-")) return index + 1;
	}
	return index;
}

function skipLeadingRedirection(tokens: readonly string[], index: number): number {
	const tok = tokens[index];
	if (!tok) return index;
	if (/^(?:&>>?|&>|\d*>>?|\d*<)\S/.test(tok) || /^\d*>&\d+$/.test(tok) || /^\d*<&\d+$/.test(tok)) {
		return index + 1;
	}
	if (/^(?:&>>?|&>|\d*>>?|\d*<)$/.test(tok)) {
		return index + 2;
	}
	return index;
}

function xargsFlagAttached(flag: string): boolean {
	return flag.includes("=") || /^-[nLsPdEIJPa]\S/.test(flag) || /^-[iI]\S/.test(flag);
}

type StrippedCommand = {
	readonly tokens: readonly string[];
	readonly nested?: string;
};

function stripCommandWrappers(tokens: readonly string[]): StrippedCommand {
	let i = 0;
	while (i < tokens.length) {
		const redirected = skipLeadingRedirection(tokens, i);
		if (redirected !== i) {
			i = redirected;
			continue;
		}
		const tok = tokens[i];
		if (!tok) break;
		if (/^[A-Za-z_]\w*=/.test(tok)) {
			i++;
			continue;
		}
		if (SHELL_KEYWORDS.has(tok)) {
			i++;
			continue;
		}
		const base = commandBase(tok);
		if (base === "env") {
			i++;
			while (i < tokens.length) {
				const flag = tokens[i]!;
				if (/^[A-Za-z_]\w*=/.test(flag)) {
					i++;
					continue;
				}
				if (!flag.startsWith("-")) break;
				const name = flagName(flag);
				if ((name === "-S" || name === "--split-string") && flag.includes("=")) {
					return { tokens: [], nested: flag.slice(flag.indexOf("=") + 1) };
				}
				if (name === "-S" || name === "--split-string") {
					return { tokens: [], nested: tokens[i + 1] ?? "" };
				}
				i++;
				if (!flag.includes("=") && (name === "-u" || name === "--unset" || name === "-C" || name === "--chdir")) {
					i++;
				}
			}
			continue;
		}
		if (base === "command" || base === "exec" || base === "nohup" || base === "setsid") {
			i++;
			while (i < tokens.length && tokens[i]!.startsWith("-")) i++;
			continue;
		}
		if (base === "timeout") {
			i++;
			while (i < tokens.length && tokens[i]!.startsWith("-")) {
				const flag = tokens[i]!;
				i++;
				const name = flagName(flag);
				if (!flag.includes("=") && (name === "-k" || name === "--kill-after" || name === "-s" || name === "--signal")) {
					i++;
				}
			}
			if (i < tokens.length && /^[\d.]+/.test(tokens[i]!)) i++;
			continue;
		}
		if (base === "time") {
			i++;
			if (tokens[i] === "-p" || tokens[i] === "--portability") i++;
			continue;
		}
		if (base === "nice") {
			i++;
			if (tokens[i] === "-n" || tokens[i] === "--adjustment") i += 2;
			else if (tokens[i]?.startsWith("-n") || tokens[i]?.startsWith("--adjustment=") || /^-\d+$/.test(tokens[i] ?? ""))
				i++;
			continue;
		}
		if (base === "sudo" || base === "doas") {
			i++;
			while (i < tokens.length) {
				const flag = tokens[i]!;
				if (flag === "--") {
					i++;
					break;
				}
				if (!flag.startsWith("-")) break;
				const name = flagName(flag);
				i++;
				if (!flag.includes("=") && SUDO_TAKES_VALUE.has(name)) i++;
			}
			continue;
		}
		if (base === "xargs") {
			i++;
			while (i < tokens.length && tokens[i]!.startsWith("-")) {
				const flag = tokens[i]!;
				const name = flagName(flag);
				const attached = xargsFlagAttached(flag);
				i++;
				if (!attached && XARGS_TAKES_VALUE.has(name)) i++;
			}
			continue;
		}
		break;
	}
	return { tokens: tokens.slice(i) };
}

function interpreterEvalBlock(cmd: string, args: readonly string[]): string | undefined {
	const base = commandBase(cmd);
	if (/^(python\d*(\.\d+)*|pypy\d*)$/.test(base)) {
		if (args.some((arg) => arg === "-c" || /^-c./.test(arg))) return INTERPRETER_EVAL_BLOCK_MSG;
	}
	if (base === "node" || base === "nodejs" || base === "bun") {
		if (
			args.some(
				(arg) =>
					arg === "-e" ||
					arg === "--eval" ||
					arg === "-p" ||
					arg === "--print" ||
					arg.startsWith("--eval=") ||
					arg.startsWith("--print=") ||
					/^-e./.test(arg) ||
					/^-p./.test(arg),
			)
		) {
			return INTERPRETER_EVAL_BLOCK_MSG;
		}
	}
	if (
		base === "deno" &&
		(args[0] === "eval" || args.some((arg) => arg === "-e" || arg === "--eval" || arg.startsWith("--eval=")))
	) {
		return INTERPRETER_EVAL_BLOCK_MSG;
	}
	if ((base === "ruby" || base === "perl") && args.some((arg) => arg === "-e" || /^-e./.test(arg))) {
		return INTERPRETER_EVAL_BLOCK_MSG;
	}
	if (base === "php" && args.some((arg) => arg === "-r" || /^-r./.test(arg))) return INTERPRETER_EVAL_BLOCK_MSG;
	return undefined;
}

function blockedGitConfigValue(value: string): string | undefined {
	const eq = value.indexOf("=");
	const key = (eq === -1 ? value : value.slice(0, eq)).trim().toLowerCase();
	if (
		key.startsWith("credential.") ||
		key === "core.sshcommand" ||
		key === "core.pager" ||
		key === "core.askpass" ||
		key.startsWith("protocol.") ||
		key.startsWith("url.")
	) {
		return GIT_CONFIG_OVERRIDE_BLOCK_MSG;
	}
	return undefined;
}

function parseGitAlias(value: string): { readonly name: string; readonly expansion: string } | undefined {
	const match = /^alias\.([^=]+)=(.*)$/s.exec(value.trim());
	if (!match?.[1]) return undefined;
	return { name: match[1], expansion: match[2] ?? "" };
}

function expandGitAlias(
	name: string,
	aliases: ReadonlyMap<string, string>,
	seen: Set<string>,
): { readonly tokens: readonly string[] } | { readonly blocked: string } {
	const expansion = aliases.get(name);
	if (expansion === undefined) return { tokens: [name] };
	if (seen.has(name)) return { blocked: GIT_CONFIG_OVERRIDE_BLOCK_MSG };
	seen.add(name);
	if (expansion.startsWith("!")) {
		const inner = checkBlockedBashCommand(expansion.slice(1).trim(), 1);
		if (inner) return { blocked: inner };
		return { blocked: GIT_SHELL_ALIAS_BLOCK_MSG };
	}
	const parts = tokenizeShellSegment(expansion);
	if (parts.length === 0) return { tokens: [name] };
	const first = expandGitAlias(parts[0]!, aliases, seen);
	if ("blocked" in first) return first;
	return { tokens: [...first.tokens, ...parts.slice(1)] };
}

function inspectGitConfig(args: readonly string[]): string | undefined {
	let positionals = 0;
	let readFlag = false;
	for (let i = 0; i < args.length; i++) {
		const tok = args[i]!;
		if (tok === "--") {
			positionals += Math.max(0, args.length - i - 1);
			break;
		}
		if (GIT_CONFIG_WRITE_FLAGS.has(tok) || GIT_CONFIG_WRITE_FLAGS.has(flagName(tok))) {
			return GIT_CONFIG_OVERRIDE_BLOCK_MSG;
		}
		if (GIT_CONFIG_READ_FLAGS.has(tok) || GIT_CONFIG_READ_FLAGS.has(flagName(tok))) {
			readFlag = true;
			i = skipValueFlag(args, i, GIT_CONFIG_TAKES_VALUE);
			continue;
		}
		if (tok.startsWith("-")) {
			i = skipValueFlag(args, i, GIT_CONFIG_TAKES_VALUE);
			continue;
		}
		positionals++;
	}
	if (!readFlag && positionals >= 2) return GIT_CONFIG_OVERRIDE_BLOCK_MSG;
	return undefined;
}

function inspectCommit(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const tok = args[i]!;
		if (tok === "--") break;
		if (matchLongOption(tok, COMMIT_LONG) === "--amend") return GIT_AMEND_BLOCK_MSG;
		if (tok.startsWith("-")) i = skipValueFlag(args, i, COMMIT_TAKES_VALUE);
	}
	return undefined;
}

function inspectReset(args: readonly string[]): string | undefined {
	for (const tok of args) {
		if (tok === "--") break;
		const resolved = matchLongOption(tok, RESET_LONG);
		if (resolved === "--hard" || resolved === "--merge") return GIT_RESET_BLOCK_MSG;
	}
	return undefined;
}

function inspectClean(args: readonly string[]): string | undefined {
	for (const tok of args) {
		if (tok === "--") break;
		if (matchLongOption(tok, CLEAN_LONG) === "--force" || shortHas(tok, "f")) return GIT_CLEAN_BLOCK_MSG;
	}
	return undefined;
}

function inspectCheckout(args: readonly string[]): string | undefined {
	const positionals: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const tok = args[i]!;
		if (tok === "--" || tok === ".") return GIT_DISCARD_BLOCK_MSG;
		const resolved = matchLongOption(tok, CHECKOUT_LONG);
		if (resolved === "--force" || resolved === "--ours" || resolved === "--theirs" || shortHas(tok, "f")) {
			return GIT_DISCARD_BLOCK_MSG;
		}
		if (tok.startsWith("-")) {
			i = skipValueFlag(args, i, CHECKOUT_TAKES_VALUE);
			continue;
		}
		positionals.push(tok);
	}
	if (positionals.length >= 2) return GIT_DISCARD_BLOCK_MSG;
	return undefined;
}

function inspectRestore(args: readonly string[]): string | undefined {
	let staged = false;
	let worktree = false;
	for (let i = 0; i < args.length; i++) {
		const tok = args[i]!;
		if (tok === "--") break;
		const resolved = matchLongOption(tok, RESTORE_LONG);
		if (resolved === "--staged" || shortHas(tok, "S")) staged = true;
		if (resolved === "--worktree" || shortHas(tok, "W")) worktree = true;
		if (tok.startsWith("-")) i = skipValueFlag(args, i, new Set(["--source", "--pathspec-from-file"]));
	}
	if (!staged || worktree) return GIT_DISCARD_BLOCK_MSG;
	return undefined;
}

function inspectRebase(args: readonly string[]): string | undefined {
	const readOnly = args.some((tok) => matchLongOption(tok, REBASE_LONG) === "--show-current-patch");
	if (!readOnly) return GIT_REBASE_BLOCK_MSG;
	return undefined;
}

function inspectBranch(args: readonly string[]): string | undefined {
	for (const tok of args) {
		if (tok === "--") break;
		if (matchLongOption(tok, BRANCH_LONG) === "--delete" || shortHas(tok, "dD")) return GIT_BRANCH_DELETE_BLOCK_MSG;
	}
	return undefined;
}

function inspectStash(args: readonly string[]): string | undefined {
	for (const tok of args) {
		if (tok === "--") break;
		if (tok.startsWith("-")) continue;
		if (tok === "drop" || tok === "clear") return GIT_STASH_DROP_BLOCK_MSG;
		break;
	}
	return undefined;
}

function inspectSwitch(args: readonly string[]): string | undefined {
	for (const tok of args) {
		if (tok === "--") break;
		const resolved = matchLongOption(tok, SWITCH_LONG);
		if (resolved === "--discard-changes" || resolved === "--force" || shortHas(tok, "f") || tok === "-C") {
			return GIT_DISCARD_BLOCK_MSG;
		}
	}
	return undefined;
}

function inspectGitSubcommand(
	subcommand: string,
	rest: readonly string[],
	aliases: ReadonlyMap<string, string>,
): string | undefined {
	const expanded = expandGitAlias(subcommand, aliases, new Set());
	if ("blocked" in expanded) return expanded.blocked;
	const tokens = [...expanded.tokens, ...rest];
	const command = tokens[0];
	if (!command) return undefined;
	const args = tokens.slice(1);
	if (command === "push") return GIT_PUSH_BLOCK_MSG;
	if (command === "commit") return inspectCommit(args);
	if (command === "reset") return inspectReset(args);
	if (command === "clean") return inspectClean(args);
	if (command === "checkout") return inspectCheckout(args);
	if (command === "restore") return inspectRestore(args);
	if (command === "switch") return inspectSwitch(args);
	if (command === "rebase") return inspectRebase(args);
	if (command === "filter-branch" || command === "filter-repo") return GIT_HISTORY_REWRITE_BLOCK_MSG;
	if (command === "pull") return GIT_PULL_BLOCK_MSG;
	if (command === "branch") return inspectBranch(args);
	if (command === "stash") return inspectStash(args);
	if (command === "config") return inspectGitConfig(args);
	return undefined;
}

function inspectGit(args: readonly string[]): string | undefined {
	const aliases = new Map<string, string>();
	let i = 0;
	while (i < args.length) {
		const arg = args[i]!;
		if (arg === "--config-env" || arg.startsWith("--config-env=")) return GIT_CONFIG_OVERRIDE_BLOCK_MSG;
		if (arg === "-c") {
			const value = args[i + 1];
			if (value) {
				const blocked = blockedGitConfigValue(value);
				if (blocked) return blocked;
				const alias = parseGitAlias(value);
				if (alias) aliases.set(alias.name, alias.expansion);
			}
			i += 2;
			continue;
		}
		if (arg.startsWith("-c") && !arg.startsWith("--") && arg.includes("=")) {
			const value = arg.slice(2);
			const blocked = blockedGitConfigValue(value);
			if (blocked) return blocked;
			const alias = parseGitAlias(value);
			if (alias) aliases.set(alias.name, alias.expansion);
			i++;
			continue;
		}
		const name = flagName(arg);
		if (GIT_GLOBAL_TAKES.has(name)) {
			i += arg.includes("=") ? 1 : 2;
			continue;
		}
		if (arg.startsWith("-")) {
			i++;
			continue;
		}
		return inspectGitSubcommand(arg, args.slice(i + 1), aliases);
	}
	return undefined;
}

function skipGhFlags(tokens: readonly string[], start: number): number {
	let i = start;
	while (i < tokens.length) {
		const tok = tokens[i]!;
		if (tok === "--") return i + 1;
		if (!tok.startsWith("-")) return i;
		const name = flagName(tok);
		if (!tok.includes("=") && GH_FLAGS_WITH_VALUE.has(name)) i += 2;
		else i += 1;
	}
	return i;
}

function inspectGhApi(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "-f" || arg === "-F" || arg === "--field" || arg === "--raw-field" || arg === "--input") {
			return GH_WRITE_BLOCK_MSG;
		}
		if (
			arg.startsWith("--field=") ||
			arg.startsWith("--raw-field=") ||
			arg.startsWith("--input=") ||
			/^-f.+/.test(arg) ||
			/^-F.+/.test(arg)
		) {
			return GH_WRITE_BLOCK_MSG;
		}
		if (arg === "-X" || arg === "--method") {
			const method = args[i + 1]?.toUpperCase();
			if (method && method !== "GET" && method !== "HEAD") return GH_WRITE_BLOCK_MSG;
			i++;
		} else if (arg.startsWith("--method=") || /^-X.+/.test(arg)) {
			const method = (arg.startsWith("--method=") ? arg.slice("--method=".length) : arg.slice(2)).toUpperCase();
			if (method && method !== "GET" && method !== "HEAD") return GH_WRITE_BLOCK_MSG;
		}
	}
	return undefined;
}

function inspectGh(args: readonly string[]): string | undefined {
	let i = skipGhFlags(args, 0);
	const group = args[i];
	if (!group) return undefined;
	if (group === "api") return inspectGhApi(args.slice(i + 1));
	i = skipGhFlags(args, i + 1);
	const action = args[i];
	if (action && BLOCKED_GH_SUBCOMMANDS[group]?.has(action)) return GH_WRITE_BLOCK_MSG;
	return undefined;
}

function inspectFindExec(tokens: readonly string[], depth: number): string | undefined {
	for (let i = 1; i < tokens.length; i++) {
		if (tokens[i] !== "-exec" && tokens[i] !== "-execdir") continue;
		const rest: string[] = [];
		for (let j = i + 1; j < tokens.length; j++) {
			const tok = tokens[j]!;
			if (tok === ";" || tok === "\\;" || tok === "+") break;
			rest.push(tok);
		}
		const blocked = inspectTokens(rest, depth + 1);
		if (blocked) return blocked;
	}
	return undefined;
}

function inspectTokens(tokens: readonly string[], depth: number): string | undefined {
	if (depth > MAX_GUARD_DEPTH || tokens.length === 0) return undefined;
	const stripped = stripCommandWrappers(tokens);
	if (stripped.nested !== undefined) {
		const nestedBlock = checkBlockedBashCommand(stripped.nested, depth + 1);
		if (nestedBlock) return nestedBlock;
	}
	const clean = stripped.tokens;
	if (clean.length === 0) return undefined;

	const cmd = commandBase(clean[0]!);
	const evalBlock = interpreterEvalBlock(cmd, clean.slice(1));
	if (evalBlock) return evalBlock;

	if (cmd === "sh" || cmd === "bash" || cmd === "zsh" || cmd === "dash" || cmd === "ksh") {
		for (let i = 1; i < clean.length; i++) {
			const arg = clean[i]!;
			if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg) && i + 1 < clean.length) {
				const inner = checkBlockedBashCommand(clean[i + 1]!, depth + 1);
				if (inner) return inner;
			}
		}
		return undefined;
	}
	if (cmd === "eval" && clean.length > 1) {
		return checkBlockedBashCommand(clean.slice(1).join(" "), depth + 1);
	}
	if (cmd === "find") return inspectFindExec(clean, depth);
	if (cmd === "git") return inspectGit(clean.slice(1));
	if (cmd === "gh") return inspectGh(clean.slice(1));
	return undefined;
}

export function checkBlockedBashCommand(command: string, depth = 0): string | undefined {
	if (!command || depth > MAX_GUARD_DEPTH) return undefined;
	for (const segment of splitShellSegments(command)) {
		const tokens = tokenizeShellSegment(segment);
		const blocked = inspectTokens(tokens, depth);
		if (blocked) return blocked;
	}
	return undefined;
}

export function isDirectGitPushCommand(command: string): boolean {
	return checkBlockedBashCommand(command) === GIT_PUSH_BLOCK_MSG;
}
