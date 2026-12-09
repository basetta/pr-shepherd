import {
	GIT_AMEND_BLOCK_MSG,
	GIT_BRANCH_DELETE_BLOCK_MSG,
	GIT_CLEAN_BLOCK_MSG,
	GIT_CONFIG_OVERRIDE_BLOCK_MSG,
	GIT_DISCARD_BLOCK_MSG,
	GIT_HISTORY_REWRITE_BLOCK_MSG,
	GIT_PULL_BLOCK_MSG,
	GIT_PUSH_BLOCK_MSG,
	GIT_REBASE_BLOCK_MSG,
	GIT_RESET_BLOCK_MSG,
	GIT_SHELL_ALIAS_BLOCK_MSG,
	GIT_STASH_DROP_BLOCK_MSG,
} from "./block-messages.ts";
import { checkBlockedBashCommand } from "./check.ts";
import {
	BRANCH_LONG,
	CHECKOUT_LONG,
	CHECKOUT_TAKES_VALUE,
	CLEAN_LONG,
	COMMIT_LONG,
	COMMIT_TAKES_VALUE,
	GIT_CONFIG_READ_FLAGS,
	GIT_CONFIG_TAKES_VALUE,
	GIT_CONFIG_WRITE_FLAGS,
	GIT_GLOBAL_TAKES,
	REBASE_LONG,
	RESET_LONG,
	RESTORE_LONG,
	SWITCH_LONG,
} from "./options.ts";
import { flagName, matchLongOption, shortHas, skipValueFlag, tokenizeShellSegment } from "./shell-parse.ts";

export function blockedGitConfigValue(value: string): string | undefined {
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

export function parseGitAlias(value: string): { readonly name: string; readonly expansion: string } | undefined {
	const match = /^alias\.([^=]+)=(.*)$/s.exec(value.trim());
	if (!match?.[1]) return undefined;
	return { name: match[1], expansion: match[2] ?? "" };
}

export function expandGitAlias(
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

export function inspectGitConfig(args: readonly string[]): string | undefined {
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

export function inspectCommit(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const tok = args[i]!;
		if (tok === "--") break;
		if (matchLongOption(tok, COMMIT_LONG) === "--amend") return GIT_AMEND_BLOCK_MSG;
		if (tok.startsWith("-")) i = skipValueFlag(args, i, COMMIT_TAKES_VALUE);
	}
	return undefined;
}

export function inspectReset(args: readonly string[]): string | undefined {
	for (const tok of args) {
		if (tok === "--") break;
		const resolved = matchLongOption(tok, RESET_LONG);
		if (resolved === "--hard" || resolved === "--merge") return GIT_RESET_BLOCK_MSG;
	}
	return undefined;
}

export function inspectClean(args: readonly string[]): string | undefined {
	for (const tok of args) {
		if (tok === "--") break;
		if (matchLongOption(tok, CLEAN_LONG) === "--force" || shortHas(tok, "f")) return GIT_CLEAN_BLOCK_MSG;
	}
	return undefined;
}

export function inspectCheckout(args: readonly string[]): string | undefined {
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

export function inspectRestore(args: readonly string[]): string | undefined {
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

export function inspectRebase(args: readonly string[]): string | undefined {
	const readOnly = args.some((tok) => matchLongOption(tok, REBASE_LONG) === "--show-current-patch");
	if (!readOnly) return GIT_REBASE_BLOCK_MSG;
	return undefined;
}

export function inspectBranch(args: readonly string[]): string | undefined {
	for (const tok of args) {
		if (tok === "--") break;
		if (matchLongOption(tok, BRANCH_LONG) === "--delete" || shortHas(tok, "dD")) return GIT_BRANCH_DELETE_BLOCK_MSG;
	}
	return undefined;
}

export function inspectStash(args: readonly string[]): string | undefined {
	for (const tok of args) {
		if (tok === "--") break;
		if (tok.startsWith("-")) continue;
		if (tok === "drop" || tok === "clear") return GIT_STASH_DROP_BLOCK_MSG;
		break;
	}
	return undefined;
}

export function inspectSwitch(args: readonly string[]): string | undefined {
	for (const tok of args) {
		if (tok === "--") break;
		const resolved = matchLongOption(tok, SWITCH_LONG);
		if (resolved === "--discard-changes" || resolved === "--force" || shortHas(tok, "f") || tok === "-C") {
			return GIT_DISCARD_BLOCK_MSG;
		}
	}
	return undefined;
}

export function inspectGitSubcommand(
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

export function inspectGit(args: readonly string[]): string | undefined {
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
