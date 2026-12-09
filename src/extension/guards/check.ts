import { GIT_PUSH_BLOCK_MSG, INTERPRETER_EVAL_BLOCK_MSG } from "./block-messages.ts";
import { inspectGh } from "./gh-rules.ts";
import { inspectGit } from "./git-rules.ts";
import { commandBase, splitShellSegments, stripCommandWrappers, tokenizeShellSegment } from "./shell-parse.ts";

export const MAX_GUARD_DEPTH = 8;

export function interpreterEvalBlock(cmd: string, args: readonly string[]): string | undefined {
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

export function inspectFindExec(tokens: readonly string[], depth: number): string | undefined {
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

export function inspectTokens(tokens: readonly string[], depth: number): string | undefined {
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
