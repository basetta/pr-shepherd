import { BOLD, CYAN, charDisplayWidth, DIM, RESET, stripAnsi, truncateAnsi, visibleLength, YELLOW } from "../ansi.ts";
import { renderMarkdownLines } from "../markdown.ts";
import { BG_MODAL, FG_BORDER, FG_BORDER_ACTIVE, FG_MUTED, FG_TEXT } from "../theme.ts";

export interface FloatingBox {
	readonly lines: readonly string[];
	readonly width: number;
	readonly height: number;
}

export interface TextModalOptions {
	readonly title: string;
	readonly subtitle?: string;
	readonly markdown: string;
	readonly cols: number;
	readonly rows: number;
	readonly scrollOffset?: number;
	readonly setScrollOffset?: (next: number) => void;
}

export function padModalAnsiRight(text: string, width: number): string {
	const clipped = truncateAnsi(text, width);
	const rem = Math.max(0, width - visibleLength(clipped));
	return `${clipped}${" ".repeat(rem)}`;
}

export function paintModalLine(content: string, innerWidth: number): string {
	const padded = padModalAnsiRight(content, innerWidth).replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`);
	return `${BG_MODAL}${FG_BORDER_ACTIVE}│${RESET}${BG_MODAL} ${padded} ${FG_BORDER_ACTIVE}│${RESET}`;
}

function slicePlainColumns(plain: string, startCol: number, endCol: number, padToWidth: boolean): string {
	const targetWidth = Math.max(0, endCol - startCol);
	if (targetWidth === 0) return "";
	let col = 0;
	let out = "";
	let outWidth = 0;
	for (const ch of plain) {
		const w = charDisplayWidth(ch);
		if (col + w <= startCol) {
			col += w;
			continue;
		}
		if (col < startCol) {
			// Wide character straddles startCol — fill trailing half with space
			out += " ";
			outWidth += 1;
			col += w;
			continue;
		}
		if (col >= endCol) break;
		if (col + w > endCol) {
			// Wide character straddles endCol — fill remaining single column cleanly
			out += " ";
			outWidth += 1;
			break;
		}
		out += ch;
		outWidth += w;
		col += w;
	}
	if (padToWidth && outWidth < targetWidth) {
		out += " ".repeat(targetWidth - outWidth);
	}
	return out;
}

export function renderTextModal(options: TextModalOptions): FloatingBox {
	const { title, subtitle, markdown, cols, rows, setScrollOffset } = options;
	const maxBoxWidth = cols >= 64 ? cols - 6 : Math.max(40, cols - 2);
	const boxWidth = Math.min(110, maxBoxWidth);
	const innerWidth = Math.max(32, boxWidth - 4);

	const contentLines: string[] = [];
	if (subtitle) {
		contentLines.push(`${FG_MUTED}${truncateAnsi(subtitle, innerWidth)}${RESET}`);
		contentLines.push(`${FG_BORDER}${"─".repeat(Math.min(innerWidth, 64))}${RESET}`);
	}
	contentLines.push(...renderMarkdownLines(markdown, innerWidth));

	const maxBoxHeight = Math.max(8, Math.min(rows, contentLines.length + 4));
	const viewport = Math.max(1, maxBoxHeight - 4);
	const maxScroll = Math.max(0, contentLines.length - viewport);
	const offset = Math.max(0, Math.min(options.scrollOffset ?? 0, maxScroll));
	setScrollOffset?.(offset);
	const visibleSlice = contentLines.slice(offset, offset + viewport);

	const rawTopTitle = ` ${FG_TEXT}${BOLD}${title}${RESET} `;
	const topTitle = visibleLength(rawTopTitle) > boxWidth - 3 ? truncateAnsi(rawTopTitle, boxWidth - 3) : rawTopTitle;
	const topFill = Math.max(0, boxWidth - 3 - visibleLength(topTitle));
	const topTitleStyled = topTitle.replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`);
	const topBorder = `${BG_MODAL}${FG_BORDER_ACTIVE}╭─${RESET}${BG_MODAL}${topTitleStyled}${FG_BORDER_ACTIVE}${"─".repeat(topFill)}╮${RESET}`;

	const scrollHint =
		maxScroll > 0
			? `${YELLOW}↑/↓ scroll (${offset + 1}-${Math.min(contentLines.length, offset + viewport)}/${contentLines.length})${RESET} ${FG_BORDER}·${RESET} `
			: "";
	const rawBottomHint = ` ${scrollHint}${CYAN}y: copy${RESET} ${FG_BORDER}·${RESET} ${FG_MUTED}Esc / Enter / q: close${RESET} `;
	const bottomHint =
		visibleLength(rawBottomHint) > boxWidth - 3 ? truncateAnsi(rawBottomHint, boxWidth - 3) : rawBottomHint;
	const bottomFill = Math.max(0, boxWidth - 3 - visibleLength(bottomHint));
	const bottomHintStyled = bottomHint.replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`);
	const bottomBorder = `${BG_MODAL}${FG_BORDER_ACTIVE}╰─${RESET}${BG_MODAL}${bottomHintStyled}${FG_BORDER_ACTIVE}${"─".repeat(bottomFill)}╯${RESET}`;

	const lines: string[] = [topBorder, paintModalLine("", innerWidth)];
	for (const line of visibleSlice) {
		lines.push(paintModalLine(line, innerWidth));
	}
	while (lines.length < maxBoxHeight - 1) {
		lines.push(paintModalLine("", innerWidth));
	}
	lines.push(bottomBorder);

	return {
		lines,
		width: boxWidth,
		height: lines.length,
	};
}

export function compositeFloatingBox(
	backgroundLines: readonly string[],
	box: FloatingBox,
	cols: number,
	options?: { readonly minTop?: number; readonly dimStartRow?: number },
): string[] {
	const totalRows = backgroundLines.length;
	const minTop = Math.max(0, Math.min(options?.minTop ?? 1, Math.max(0, totalRows - box.height)));
	const dimStartRow = options?.dimStartRow ?? 1;
	const top = Math.max(minTop, Math.floor((totalRows - box.height) / 2));
	const left = Math.max(0, Math.floor((cols - box.width) / 2));

	return backgroundLines.map((rawLine, rowIdx) => {
		const boxIdx = rowIdx - top;
		if (boxIdx >= 0 && boxIdx < box.lines.length) {
			const plainBg = stripAnsi(rawLine);
			const leftBg = slicePlainColumns(plainBg, 0, left, true);
			const rightBg = slicePlainColumns(plainBg, left + box.width, cols, false);
			const leftPart = left > 0 ? `${DIM}${leftBg}${RESET}` : "";
			const rightPart = rightBg.length > 0 ? `${DIM}${rightBg}${RESET}` : "";
			return `${leftPart}${box.lines[boxIdx]!}${rightPart}`;
		}
		if (rowIdx < dimStartRow) {
			return rawLine;
		}
		const plainBg = stripAnsi(rawLine);
		return plainBg.length > 0 ? `${DIM}${slicePlainColumns(plainBg, 0, cols, false)}${RESET}` : "";
	});
}
