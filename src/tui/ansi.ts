import type { PrFinding } from "../state.ts";

export const ESC = "\x1b";
export const RESET = `${ESC}[0m`;
export const BOLD = `${ESC}[1m`;
export const DIM = `${ESC}[2m`;
export const ITALIC = `${ESC}[3m`;
export const UNDERLINE = `${ESC}[4m`;
export const INVERSE = `${ESC}[7m`;
export const RED = `${ESC}[31m`;
export const GREEN = `${ESC}[32m`;
export const BRIGHT_GREEN = `${ESC}[92m`;
export const YELLOW = `${ESC}[33m`;
export const BLUE = `${ESC}[34m`;
export const MAGENTA = `${ESC}[35m`;
export const CYAN = `${ESC}[36m`;
export const BG_BLUE = `${ESC}[44m`;
export const WHITE = `${ESC}[37m`;
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function charDisplayWidth(ch: string): number {
	const cp = ch.codePointAt(0);
	if (cp === undefined) return 0;
	// Control chars, combining marks, zero-width joiner, variation selectors
	if (
		cp < 0x20 ||
		cp === 0x7f ||
		cp === 0x200d ||
		(cp >= 0x0300 && cp <= 0x036f) ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0xe0100 && cp <= 0xe01ef)
	) {
		return 0;
	}
	// Emoji blocks, CJK & Fullwidth ranges
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2329 && cp <= 0x232a) ||
		(cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1faff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	) {
		return 2;
	}
	return 1;
}

export function formatElapsed(ms: number): string {
	const secs = Math.max(0, Math.floor(ms / 1000));
	if (secs < 60) return `${secs}s`;
	const mins = Math.floor(secs / 60);
	const rem = secs % 60;
	return `${mins}m${String(rem).padStart(2, "0")}s`;
}

export function parseTimestampMs(value: string | number | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (!value.trim()) return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : undefined;
}

export function formatAge(value: string | number | undefined, now: number): string {
	const ts = parseTimestampMs(value);
	if (ts === undefined) return "-";
	const diffMs = Math.max(0, now - ts);
	const secs = Math.floor(diffMs / 1000);
	if (secs < 60) return secs < 5 ? "now" : `${secs}s`;
	const mins = Math.floor(secs / 60);
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(hours / 24);
	if (days < 14) return `${days}d`;
	const weeks = Math.floor(days / 7);
	if (days < 60) return `${weeks}w`;
	const months = Math.floor(days / 30);
	if (days < 365) return `${months}mo`;
	const years = Math.floor(days / 365);
	return `${years}y`;
}

export function colorizeAge(
	value: string | number | undefined,
	now: number,
	width: number,
	isSelected: boolean,
): string {
	const raw = padRight(formatAge(value, now), width);
	if (isSelected) return raw;
	const ts = parseTimestampMs(value);
	if (ts === undefined) return `${DIM}${raw}${RESET}`;
	const days = Math.max(0, now - ts) / (24 * 60 * 60 * 1000);
	if (days >= 14) return `${RED}${BOLD}${raw}${RESET}`;
	if (days >= 7) return `${YELLOW}${raw}${RESET}`;
	if (days < 1) return `${GREEN}${raw}${RESET}`;
	return `${DIM}${raw}${RESET}`;
}

export function formatCost(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.0000";
	if (cost < 1) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

export function formatTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens < 1000) return String(Math.round(tokens));
	if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
	return `${(tokens / 1_000_000).toFixed(2)}M`;
}

export function formatMergeBadge(
	mergeable: string | undefined,
	mergeStateStatus: string | undefined,
	reviewDecision: string | undefined,
	approvedBy?: readonly string[],
): string {
	const parts: string[] = [];
	if (mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY") {
		parts.push(`${RED}${BOLD}CONFLICTS${RESET}`);
	} else if (mergeStateStatus === "BLOCKED") {
		parts.push(`${YELLOW}BLOCKED${RESET}`);
	} else if (mergeStateStatus === "BEHIND") {
		parts.push(`${YELLOW}BEHIND${RESET}`);
	} else if (mergeStateStatus === "CLEAN") {
		parts.push(`${GREEN}CLEAN${RESET}`);
	}
	const approvers = (approvedBy ?? []).filter(Boolean);
	if (approvers.length > 0) {
		const who = `@${approvers[0]}${approvers.length > 1 ? ` +${approvers.length - 1}` : ""}`;
		parts.push(`${BRIGHT_GREEN}GH:APPR (${who})${RESET}`);
	} else if (reviewDecision === "APPROVED") {
		parts.push(`${BRIGHT_GREEN}GH:APPR${RESET}`);
	} else if (reviewDecision === "CHANGES_REQUESTED") {
		parts.push(`${RED}GH:CHG${RESET}`);
	}
	return parts.length > 0 ? `  [${parts.join(" · ")}]` : "";
}

export function colorizeDiffLine(line: string): string {
	if (line.startsWith("diff --git ") || line.startsWith("index ") || line.startsWith("new file ")) {
		return `${YELLOW}${BOLD}${line}${RESET}`;
	}
	if (line.startsWith("+++ ") || line.startsWith("--- ")) {
		return `${BOLD}${line}${RESET}`;
	}
	if (line.startsWith("@@ ")) {
		return `${CYAN}${line}${RESET}`;
	}
	if (line.startsWith("+")) {
		return `${GREEN}${line}${RESET}`;
	}
	if (line.startsWith("-")) {
		return `${RED}${line}${RESET}`;
	}
	return line;
}

export function colorizeCiLogLine(line: string): string {
	if (/(##\[error\]|\b(FAIL|FAILED|ERROR|Error:|AssertionError|panic:|fatal:|exit code [1-9])\b)/.test(line)) {
		return `${RED}${line}${RESET}`;
	}
	if (/(##\[warning\]|\bWARN(ING)?\b)/i.test(line)) {
		return `${YELLOW}${line}${RESET}`;
	}
	return `${DIM}${line}${RESET}`;
}

export function formatSeverity(sev: PrFinding["severity"]): string {
	switch (sev) {
		case "critical":
			return `${RED}${BOLD}CRITICAL${RESET}`;
		case "major":
			return `${YELLOW}${BOLD}MAJOR   ${RESET}`;
		case "minor":
			return `${CYAN}MINOR   ${RESET}`;
		case "question":
			return `${MAGENTA}QUESTION${RESET}`;
	}
}

export function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

export function visibleLength(text: string): number {
	const plain = stripAnsi(text);
	let width = 0;
	for (const ch of plain) {
		width += charDisplayWidth(ch);
	}
	return width;
}

export function padRight(text: string, width: number): string {
	const len = visibleLength(text);
	if (len >= width) {
		let out = "";
		let col = 0;
		for (const ch of text) {
			const w = charDisplayWidth(ch);
			if (col + w > width) break;
			out += ch;
			col += w;
		}
		return col < width ? out + " ".repeat(width - col) : out;
	}
	return text + " ".repeat(width - len);
}

export function truncatePlain(text: string, max: number): string {
	if (max <= 0) return "";
	if (visibleLength(text) <= max) return text;
	if (max === 1) {
		for (const ch of text) {
			return charDisplayWidth(ch) <= 1 ? ch : "…";
		}
		return "";
	}
	const limit = max - 1;
	let out = "";
	let col = 0;
	for (const ch of text) {
		const w = charDisplayWidth(ch);
		if (col + w > limit) break;
		out += ch;
		col += w;
	}
	return `${out}…`;
}

export function truncateAnsi(text: string, max: number): string {
	if (max <= 0) return "";
	if (visibleLength(text) <= max) return text;
	if (max === 1) return `…${RESET}`;
	const limit = max - 1;
	let out = "";
	let visible = 0;
	let i = 0;
	while (i < text.length) {
		if (text[i] === "\x1b" && text[i + 1] === "[") {
			const end = text.indexOf("m", i);
			if (end !== -1) {
				out += text.slice(i, end + 1);
				i = end + 1;
				continue;
			}
		}
		const cp = text.codePointAt(i)!;
		const ch = String.fromCodePoint(cp);
		const w = charDisplayWidth(ch);
		if (visible + w > limit) break;
		out += ch;
		visible += w;
		i += ch.length;
	}
	return `${out}…${RESET}`;
}

/**
 * Highlights case-insensitive occurrences of `query` inside an ANSI-styled line
 * without breaking existing escape sequences.
 */
export function highlightSearchMatches(line: string, query: string): string {
	const needle = query.trim().toLowerCase();
	if (!needle) return line;
	const plain = stripAnsi(line);
	const lowerPlain = plain.toLowerCase();
	if (!lowerPlain.includes(needle)) return line;

	// Build match intervals on plain string indices
	const ranges: { readonly start: number; readonly end: number }[] = [];
	let pos = 0;
	while (pos < lowerPlain.length) {
		const idx = lowerPlain.indexOf(needle, pos);
		if (idx < 0) break;
		ranges.push({ start: idx, end: idx + needle.length });
		pos = idx + needle.length;
	}
	if (ranges.length === 0) return line;

	let out = "";
	let activeSgr = "";
	let plainIdx = 0;
	let rangeIdx = 0;
	let inHighlight = false;
	let i = 0;

	while (i < line.length) {
		if (line[i] === "\x1b" && line[i + 1] === "[") {
			const end = line.indexOf("m", i);
			if (end !== -1) {
				const seq = line.slice(i, end + 1);
				activeSgr = seq === RESET ? "" : `${activeSgr}${seq}`;
				if (!inHighlight) out += seq;
				i = end + 1;
				continue;
			}
		}

		const curRange = ranges[rangeIdx];
		if (!inHighlight && curRange && plainIdx === curRange.start) {
			out += `${RESET}${INVERSE}${YELLOW}${BOLD}`;
			inHighlight = true;
		}

		const cp = line.codePointAt(i)!;
		const ch = String.fromCodePoint(cp);
		out += ch;
		i += ch.length;
		plainIdx += ch.length;

		if (inHighlight && curRange && plainIdx >= curRange.end) {
			out += `${RESET}${activeSgr}`;
			inHighlight = false;
			rangeIdx += 1;
		}
	}

	if (inHighlight) {
		out += `${RESET}${activeSgr}`;
	}
	return out;
}

export function wrapText(text: string, width: number): string[] {
	const safeWidth = Math.max(10, width);
	const result: string[] = [];
	for (const paragraph of text.split("\n")) {
		if (!paragraph.trim()) {
			result.push("");
			continue;
		}
		let current = "";
		let currentWidth = 0;
		for (const word of paragraph.split(/\s+/)) {
			const wLen = visibleLength(word);
			if (!current) {
				current = word;
				currentWidth = wLen;
			} else if (currentWidth + 1 + wLen <= safeWidth) {
				current += ` ${word}`;
				currentWidth += 1 + wLen;
			} else {
				result.push(current);
				current = word;
				currentWidth = wLen;
			}
		}
		if (current) result.push(current);
	}
	return result;
}
