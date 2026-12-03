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

const GH_WRITE_BLOCK_MSG =
	"Mutating GitHub CLI (`gh`) commands via `bash` are blocked. Use `post_github_review` for PR reviews (which respects human approval and `post_comments`) or let the human perform merge/close/edit actions.";

const BLOCKED_GH_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
	pr: new Set(["review", "comment", "merge", "close", "edit", "ready", "reopen"]),
	issue: new Set(["comment", "close", "edit", "reopen", "create"]),
	release: new Set(["create", "delete", "edit"]),
};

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
			// Handle $(...) inside double quotes by splitting inner command too
			if (ch === "$" && command[i + 1] === "(") {
				if (cur.trim()) segments.push(cur.trim());
				cur = "";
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
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			i++;
			continue;
		}
		if (ch === ";" || ch === "\n" || ch === "|" || ch === "&" || ch === "`" || ch === "(" || ch === ")") {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) segments.push(cur.trim());
	return segments;
}

function stripCommandWrappers(tokens: readonly string[]): string[] {
	let i = 0;
	while (i < tokens.length) {
		const tok = tokens[i]!;
		if (/^[A-Za-z_]\w*=/.test(tok)) {
			i++;
			continue;
		}
		const base = tok.split("/").pop() ?? tok;
		if (base === "env") {
			i++;
			while (i < tokens.length && (tokens[i]!.startsWith("-") || /^[A-Za-z_]\w*=/.test(tokens[i]!))) {
				i++;
			}
			continue;
		}
		if (base === "command" || base === "exec" || base === "nohup") {
			i++;
			while (i < tokens.length && tokens[i]!.startsWith("-")) i++;
			continue;
		}
		if (base === "timeout") {
			i++;
			while (i < tokens.length && tokens[i]!.startsWith("-")) i++;
			if (i < tokens.length && /^\d/.test(tokens[i]!)) i++;
			continue;
		}
		break;
	}
	return tokens.slice(i);
}

function inspectTokens(tokens: readonly string[], depth: number): string | undefined {
	if (depth > 4 || tokens.length === 0) return undefined;
	const clean = stripCommandWrappers(tokens);
	if (clean.length === 0) return undefined;

	const cmd = clean[0]!.split("/").pop() ?? clean[0]!;

	// Check nested shell invocations: sh -c "...", bash -lc '...', zsh -c "...", eval "..."
	if (cmd === "sh" || cmd === "bash" || cmd === "zsh" || cmd === "dash") {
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

	if (cmd === "git") {
		// Skip git global options (including options that consume a following argument)
		const takesArg = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
		let i = 1;
		while (i < clean.length) {
			const arg = clean[i]!;
			if (takesArg.has(arg)) {
				i += 2;
				continue;
			}
			if (arg.startsWith("-")) {
				i++;
				continue;
			}
			if (arg === "push") {
				return GIT_PUSH_BLOCK_MSG;
			}
			if (arg === "commit") {
				for (let j = i + 1; j < clean.length; j++) {
					const flag = clean[j]!;
					if (flag === "--") break;
					if (flag === "--amend") {
						return GIT_AMEND_BLOCK_MSG;
					}
				}
			}
			if (arg === "reset") {
				for (let j = i + 1; j < clean.length; j++) {
					const flag = clean[j]!;
					if (flag === "--") break;
					if (flag === "--hard" || flag === "--merge") {
						return GIT_RESET_BLOCK_MSG;
					}
				}
			}
			if (arg === "clean") {
				for (let j = i + 1; j < clean.length; j++) {
					const flag = clean[j]!;
					if (flag === "--") break;
					if (flag === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(flag)) {
						return GIT_CLEAN_BLOCK_MSG;
					}
				}
			}
			if (arg === "checkout") {
				for (let j = i + 1; j < clean.length; j++) {
					const tok = clean[j]!;
					if (tok === "--" || tok === "." || tok === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(tok)) {
						return GIT_DISCARD_BLOCK_MSG;
					}
				}
			}
			if (arg === "restore") {
				let staged = false;
				let worktree = false;
				for (let j = i + 1; j < clean.length; j++) {
					const tok = clean[j]!;
					if (tok === "--") break;
					if (tok === "--staged" || /^-[a-zA-Z]*S[a-zA-Z]*$/.test(tok)) staged = true;
					if (tok === "--worktree" || /^-[a-zA-Z]*W[a-zA-Z]*$/.test(tok)) worktree = true;
				}
				// `git restore` defaults to --worktree unless --staged is explicitly passed alone
				if (!staged || worktree) {
					return GIT_DISCARD_BLOCK_MSG;
				}
			}
			if (arg === "rebase") {
				const isReadOnlyInspect = clean.slice(i + 1).some((tok) => tok === "--show-current-patch");
				if (!isReadOnlyInspect) {
					return GIT_REBASE_BLOCK_MSG;
				}
			}
			if (arg === "filter-branch" || arg === "filter-repo") {
				return GIT_HISTORY_REWRITE_BLOCK_MSG;
			}
			break;
		}
		return undefined;
	}

	if (cmd === "gh") {
		const sub1 = clean[1];
		const sub2 = clean[2];
		if (sub1 && sub2 && BLOCKED_GH_SUBCOMMANDS[sub1]?.has(sub2)) {
			return GH_WRITE_BLOCK_MSG;
		}
		if (sub1 === "api") {
			for (let i = 2; i < clean.length; i++) {
				const arg = clean[i]!;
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
					const method = clean[i + 1]?.toUpperCase();
					if (method && method !== "GET" && method !== "HEAD") {
						return GH_WRITE_BLOCK_MSG;
					}
					i++;
				} else if (arg.startsWith("--method=") || /^-X.+/.test(arg)) {
					const method = (arg.startsWith("--method=") ? arg.slice("--method=".length) : arg.slice(2)).toUpperCase();
					if (method && method !== "GET" && method !== "HEAD") {
						return GH_WRITE_BLOCK_MSG;
					}
				}
			}
		}
	}

	return undefined;
}

export function checkBlockedBashCommand(command: string, depth = 0): string | undefined {
	if (!command || depth > 4) return undefined;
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
