import { colorizeDiffLine, DIM, GREEN, padRight, RED, RESET, truncatePlain, YELLOW } from "../ansi.ts";
import { FG_BORDER, FG_MUTED, FG_TEXT } from "../theme.ts";
import type { DetailSectionMarker } from "../types.ts";

export function extractDiffFilePath(rawLine: string): string {
	const match = rawLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
	return match?.[2] ?? rawLine.slice("diff --git ".length).trim();
}

export function renderSideBySideDiffLines(
	diffText: string,
	cols: number,
	baseLineOffset = 0,
): { readonly lines: string[]; readonly sectionLines: DetailSectionMarker[] } {
	const lines: string[] = [];
	const sectionLines: DetailSectionMarker[] = [];
	const rawLines = diffText.split("\n");

	// Minimum 80 cols for readable two-column split; fall back gracefully on narrow terminals
	if (cols < 80) {
		lines.push(`${YELLOW}${DIM}(Side-by-side diff requires ≥ 80 cols — showing unified diff)${RESET}`);
		for (const raw of rawLines) {
			if (raw.startsWith("diff --git ")) {
				sectionLines.push({ line: baseLineOffset + lines.length, label: extractDiffFilePath(raw) });
			}
			lines.push(colorizeDiffLine(raw));
		}
		return { lines, sectionLines };
	}

	// Layout: [4-char oldNum] [1sp] [leftCode] │ [4-char newNum] [1sp] [rightCode]
	const divider = ` ${FG_BORDER}│${RESET} `;
	const halfW = Math.max(20, Math.floor((cols - 4) / 2));
	const gutterW = 4;
	const codeW = Math.max(10, halfW - gutterW - 2);

	const formatHalf = (lineNum: number | undefined, marker: string, text: string | undefined, color: string): string => {
		const numStr = lineNum !== undefined ? String(lineNum).padStart(gutterW, " ") : " ".repeat(gutterW);
		if (text === undefined) {
			return `${FG_MUTED}${numStr}${RESET} ${" ".repeat(codeW + 1)}`;
		}
		const clean = text.replace(/\t/g, "  ");
		const clipped = truncatePlain(clean, codeW);
		const padded = padRight(clipped, codeW);
		return `${FG_MUTED}${numStr}${RESET} ${color}${marker}${padded}${RESET}`;
	};

	let oldLine = 0;
	let newLine = 0;
	let inHunk = false;
	let pendingDel: Array<{ num: number; text: string }> = [];
	let pendingAdd: Array<{ num: number; text: string }> = [];

	const flushPair = () => {
		const count = Math.max(pendingDel.length, pendingAdd.length);
		for (let i = 0; i < count; i++) {
			const d = pendingDel[i];
			const a = pendingAdd[i];
			const left = d ? formatHalf(d.num, "-", d.text, RED) : formatHalf(undefined, " ", undefined, "");
			const right = a ? formatHalf(a.num, "+", a.text, GREEN) : formatHalf(undefined, " ", undefined, "");
			lines.push(`${left}${divider}${right}`);
		}
		pendingDel = [];
		pendingAdd = [];
	};

	for (const raw of rawLines) {
		if (raw.startsWith("diff --git ")) {
			flushPair();
			inHunk = false;
			sectionLines.push({ line: baseLineOffset + lines.length, label: extractDiffFilePath(raw) });
			lines.push(colorizeDiffLine(raw));
			continue;
		}
		if (
			raw.startsWith("index ") ||
			raw.startsWith("new file ") ||
			raw.startsWith("deleted file ") ||
			raw.startsWith("similarity ") ||
			raw.startsWith("rename ") ||
			raw.startsWith("Binary files ") ||
			raw.startsWith("--- ") ||
			raw.startsWith("+++ ")
		) {
			flushPair();
			lines.push(colorizeDiffLine(raw));
			continue;
		}
		if (raw.startsWith("@@ ")) {
			flushPair();
			inHunk = true;
			const hunkMatch = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
			if (hunkMatch) {
				oldLine = Number(hunkMatch[1]);
				newLine = Number(hunkMatch[2]);
			}
			lines.push(colorizeDiffLine(raw));
			continue;
		}
		if (!inHunk) {
			lines.push(colorizeDiffLine(raw));
			continue;
		}
		if (raw.startsWith("-")) {
			pendingDel.push({ num: oldLine++, text: raw.slice(1) });
			continue;
		}
		if (raw.startsWith("+")) {
			pendingAdd.push({ num: newLine++, text: raw.slice(1) });
			continue;
		}
		if (raw.startsWith("\\")) {
			flushPair();
			lines.push(`${DIM}${raw}${RESET}`);
			continue;
		}
		flushPair();
		const body = raw.startsWith(" ") ? raw.slice(1) : raw;
		const left = formatHalf(oldLine++, " ", body, FG_TEXT);
		const right = formatHalf(newLine++, " ", body, FG_TEXT);
		lines.push(`${left}${divider}${right}`);
	}
	flushPair();
	return { lines, sectionLines };
}

export interface AppendDiffBlockOptions {
	/** When set, render a two-column diff at `cols` width and prefix each row with `indent`. */
	readonly sideBySide?: { readonly cols: number; readonly indent: string };
	/** Colors (and optionally indents/clips) one raw unified-diff line. */
	readonly formatUnifiedLine: (rawLine: string) => string;
	/** How to split `rawDiff` into lines in unified mode. */
	readonly splitPattern: string | RegExp;
}

/**
 * Appends a diff to `out` in unified or side-by-side layout and records one section marker
 * per `diff --git` header (line index = position in `out`).
 */
export function appendDiffBlock(
	out: string[],
	sectionLines: DetailSectionMarker[] | undefined,
	rawDiff: string,
	options: AppendDiffBlockOptions,
): void {
	if (options.sideBySide) {
		const rendered = renderSideBySideDiffLines(rawDiff, options.sideBySide.cols, out.length);
		sectionLines?.push(...rendered.sectionLines);
		for (const line of rendered.lines) out.push(`${options.sideBySide.indent}${line}`);
		return;
	}
	for (const rawLine of rawDiff.split(options.splitPattern)) {
		if (rawLine.startsWith("diff --git ")) {
			sectionLines?.push({ line: out.length, label: extractDiffFilePath(rawLine) });
		}
		out.push(options.formatUnifiedLine(rawLine));
	}
}
