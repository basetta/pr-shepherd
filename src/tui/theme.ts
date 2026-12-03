import type { ModelRef } from "@earendil-works/pi-durable";
import {
	BOLD,
	CYAN,
	DIM,
	ESC,
	RESET,
	truncateAnsi,
	truncatePlain,
	visibleLength,
	WHITE,
} from "./ansi.ts";

// Cohesive Tokyo Night / dark-slate truecolor surfaces & accents
export const BG_HEADER = `${ESC}[48;2;24;30;46m`;
export const BG_MODAL = `${ESC}[48;2;23;28;43m`;
export const BG_BRAND = `${ESC}[48;2;61;89;161m`;
export const BG_SELECTED = `${ESC}[48;2;39;50;76m`;
export const BG_PILL_ACTIVE = `${ESC}[48;2;49;66;104m`;
export const BG_PILL_SUBTLE = `${ESC}[48;2;32;39;58m`;
export const BG_KEYCAP = `${ESC}[48;2;35;43;64m`;
export const BG_BANNER = `${ESC}[48;2;24;42;43m`;
export const BG_WARN_TINT = `${ESC}[48;2;48;40;24m`;
export const BG_ERR_TINT = `${ESC}[48;2;52;27;36m`;

export const FG_BORDER = `${ESC}[38;2;68;79;112m`;
export const FG_BORDER_ACTIVE = `${ESC}[38;2;122;162;247m`;
export const FG_MUTED = `${ESC}[38;2;120;132;166m`;
export const FG_ACCENT = `${ESC}[38;2;122;162;247m`;
export const FG_TEXT = `${ESC}[38;2;220;228;248m`;

export function padAnsiRight(text: string, width: number): string {
	if (width <= 0) return "";
	const clipped = truncateAnsi(text, width);
	const rem = Math.max(0, width - visibleLength(clipped));
	return `${clipped}${" ".repeat(rem)}`;
}

/**
 * Applies a soft slate selection highlight background across the full row width
 * while preserving all foreground ANSI colors inside `content` (re-injecting the
 * background after every SGR reset).
 */
export function applySelectedRowBg(content: string, width: number): string {
	const clipped = padAnsiRight(content, Math.max(1, width - 2));
	const withBg = clipped.replace(/\x1b\[0m/g, `${RESET}${BG_SELECTED}`);
	return `${BG_SELECTED}${FG_ACCENT}${BOLD}▎${RESET}${BG_SELECTED} ${withBg}${RESET}`;
}

/**
 * Formats a compact, readable model label for the header bar (drops redundant
 * provider prefix when `modelId` is already descriptive).
 */
export function formatCompactModel(model: ModelRef, maxWidth = 28): string {
	const full = `${model.provider}/${model.modelId}`;
	if (visibleLength(full) <= maxWidth) return full;
	if (visibleLength(model.modelId) <= maxWidth) return model.modelId;
	return truncatePlain(model.modelId, maxWidth);
}

export interface PanelOptions {
	readonly title: string;
	readonly rightTitle?: string;
	readonly lines: readonly string[];
	readonly width: number;
	readonly height: number;
	readonly focused?: boolean;
}

/**
 * Renders a rounded box panel (`╭─ Title ───╮`) with exact `width` × `height`
 * dimensions suitable for both full-width and side-by-side split-pane layouts.
 */
export function renderPanel(options: PanelOptions): string[] {
	const width = Math.max(12, options.width);
	const height = Math.max(3, options.height);
	const innerWidth = Math.max(8, width - 4);
	const borderColor = options.focused ? FG_BORDER_ACTIVE : FG_BORDER;
	const titleColor = options.focused ? `${FG_TEXT}${BOLD}` : `${FG_MUTED}${BOLD}`;

	// Top border: ╭─ Title ─────── rightTitle ─╮
	const rawRight = options.rightTitle ? ` ${options.rightTitle} ` : "";
	const maxRight = rawRight ? Math.min(visibleLength(rawRight), Math.floor(width * 0.42)) : 0;
	const rightPart = maxRight > 0 ? truncateAnsi(rawRight, maxRight) : "";
	const rightCols = rightPart ? visibleLength(rightPart) : 0;

	const maxTitleBudget = Math.max(4, width - 4 - rightCols - (rightCols > 0 ? 1 : 0));
	const leftPart = ` ${titleColor}${truncateAnsi(options.title, maxTitleBudget)}${RESET} `;
	const leftCols = visibleLength(leftPart);

	const fillCols = Math.max(0, width - 3 - leftCols - rightCols - (rightCols > 0 ? 1 : 0));
	const topBorder = rightPart
		? `${borderColor}╭─${RESET}${leftPart}${borderColor}${"─".repeat(fillCols)}${RESET}${rightPart}${borderColor}─╮${RESET}`
		: `${borderColor}╭─${RESET}${leftPart}${borderColor}${"─".repeat(Math.max(0, width - 3 - leftCols))}╮${RESET}`;

	const bottomBorder = `${borderColor}╰${"─".repeat(Math.max(0, width - 2))}╯${RESET}`;

	const bodyHeight = Math.max(1, height - 2);
	const out: string[] = [topBorder];
	for (let i = 0; i < bodyHeight; i++) {
		const raw = options.lines[i] ?? "";
		out.push(`${borderColor}│${RESET} ${padAnsiRight(raw, innerWidth)} ${borderColor}│${RESET}`);
	}
	out.push(bottomBorder);
	return out;
}

/**
 * Joins two rendered column panels side-by-side with exact column widths and a gap.
 */
export function joinColumns(
	leftLines: readonly string[],
	rightLines: readonly string[],
	leftWidth: number,
	rightWidth: number,
	gap = 1,
): string[] {
	const height = Math.max(leftLines.length, rightLines.length);
	const spacer = " ".repeat(Math.max(0, gap));
	const out: string[] = [];
	for (let i = 0; i < height; i++) {
		const l = padAnsiRight(leftLines[i] ?? "", leftWidth);
		const r = padAnsiRight(rightLines[i] ?? "", rightWidth);
		out.push(`${l}${spacer}${r}`);
	}
	return out;
}

export interface KeycapItem {
	readonly key: string;
	readonly label: string;
	readonly accent?: string;
}

/**
 * Renders crisp keycap hints (`Enter inspect  / search  ? help`) that gracefully
 * omit trailing items when space is tight rather than mid-word truncating them.
 */
export function renderKeycaps(items: readonly KeycapItem[], cols: number): string {
	const budget = Math.max(20, cols - 1);
	const parts: string[] = [];
	let used = 1;

	for (const item of items) {
		const keyColor = item.accent ?? CYAN;
		const rendered = `${BG_KEYCAP}${keyColor}${BOLD} ${item.key} ${RESET} ${FG_MUTED}${item.label}${RESET}`;
		const w = visibleLength(rendered);
		const sep = parts.length > 0 ? 2 : 0;
		if (used + sep + w > budget) continue;
		parts.push(rendered);
		used += sep + w;
	}

	if (parts.length === 0) {
		return truncateAnsi(` ${DIM}${WHITE}? help${RESET}`, cols);
	}
	return ` ${parts.join("  ")}`;
}
