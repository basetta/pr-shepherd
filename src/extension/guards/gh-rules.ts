import { GH_WRITE_BLOCK_MSG } from "./block-messages.ts";
import { BLOCKED_GH_SUBCOMMANDS, GH_FLAGS_WITH_VALUE } from "./options.ts";
import { flagName } from "./shell-parse.ts";

export function skipGhFlags(tokens: readonly string[], start: number): number {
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

export function inspectGhApi(args: readonly string[]): string | undefined {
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

export function inspectGh(args: readonly string[]): string | undefined {
	let i = skipGhFlags(args, 0);
	const group = args[i];
	if (!group) return undefined;
	if (group === "api") return inspectGhApi(args.slice(i + 1));
	i = skipGhFlags(args, i + 1);
	const action = args[i];
	if (action && BLOCKED_GH_SUBCOMMANDS[group]?.has(action)) return GH_WRITE_BLOCK_MSG;
	return undefined;
}
