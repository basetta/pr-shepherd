export const SHELL_KEYWORDS = new Set([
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

export const XARGS_TAKES_VALUE = new Set([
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

export const SUDO_TAKES_VALUE = new Set([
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

export function commandBase(token: string): string {
	return token.split("/").pop() ?? token;
}

export function tokenizeShellSegment(segment: string): string[] {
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

export function splitShellSegments(command: string): string[] {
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

export /** Git accepts a unique prefix of a long option (`--amen` → `--amend`). Ambiguous prefixes are left unresolved. */
function matchLongOption(token: string, known: readonly string[]): string | undefined {
	if (!token.startsWith("--") || token === "--") return undefined;
	const eq = token.indexOf("=");
	const name = eq === -1 ? token : token.slice(0, eq);
	const matches = known.filter((opt) => opt.startsWith(name));
	if (matches.length === 1) return matches[0];
	return matches.find((opt) => opt === name);
}

export function shortHas(token: string, letters: string): boolean {
	if (!/^-[^-]/.test(token)) return false;
	const cluster = token.slice(1);
	for (const ch of letters) {
		if (cluster.includes(ch)) return true;
	}
	return false;
}

export function flagName(token: string): string {
	const eq = token.indexOf("=");
	return eq === -1 ? token : token.slice(0, eq);
}

export function skipValueFlag(tokens: readonly string[], index: number, takesValue: ReadonlySet<string>): number {
	const tok = tokens[index];
	if (!tok) return index;
	const name = flagName(tok);
	if (!tok.includes("=") && takesValue.has(name)) {
		const next = tokens[index + 1];
		if (next && !next.startsWith("-")) return index + 1;
	}
	return index;
}

export function skipLeadingRedirection(tokens: readonly string[], index: number): number {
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

export function xargsFlagAttached(flag: string): boolean {
	return flag.includes("=") || /^-[nLsPdEIJPa]\S/.test(flag) || /^-[iI]\S/.test(flag);
}

export type StrippedCommand = {
	readonly tokens: readonly string[];
	readonly nested?: string;
};

export function stripCommandWrappers(tokens: readonly string[]): StrippedCommand {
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
