import { BOLD, highlightSearchMatches, RESET, stripAnsi, truncateAnsi, YELLOW } from "../ansi.ts";
import type { DetailLinesMeta, DetailSectionMarker } from "../types.ts";

/** Indexes of lines that contain `query` (case-insensitive, ANSI ignored). */
export function collectMatchLines(lines: readonly string[], query: string | undefined): number[] {
	const needle = query?.trim().toLowerCase();
	if (!needle) return [];
	const matches: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (stripAnsi(lines[i]!).toLowerCase().includes(needle)) {
			matches.push(i);
		}
	}
	return matches;
}

/** Highlights search matches and adds the active-match marker (`▶`) or `prefix` in the gutter. */
export function applySearchHighlight(
	line: string,
	lineIdx: number,
	query: string | undefined,
	activeMatchLine: number | undefined,
	cols: number,
	prefix = " ",
): string {
	const styled = query?.trim() ? highlightSearchMatches(line, query) : line;
	const marker = activeMatchLine === lineIdx ? `${YELLOW}${BOLD}▶${RESET}` : prefix;
	return truncateAnsi(`${marker}${styled}`, cols);
}

export interface SearchableWindowOptions {
	readonly lines: readonly string[];
	readonly sectionLines: readonly DetailSectionMarker[];
	/** Number of rows to show. */
	readonly viewportRows: number;
	readonly scrollOffset: number;
	readonly cols: number;
	readonly searchQuery?: string;
	readonly activeMatchLine?: number;
	/** Gutter text for non-active rows. */
	readonly prefix: string;
	/** When true and there is no search query, rows are returned untouched (no gutter, no clipping). */
	readonly bareWithoutQuery?: boolean;
	readonly onLinesMeta?: (meta: DetailLinesMeta) => void;
	/** Receives the clamped scroll offset. */
	readonly setScrollOffset?: (offset: number) => void;
}

/**
 * Shared scrolling body for searchable tabs: reports match/section metadata, clamps the scroll
 * offset, and returns the visible rows with search highlighting.
 */
export function renderSearchableWindow(options: SearchableWindowOptions): { rows: string[]; offset: number } {
	const { lines, viewportRows, cols, searchQuery, activeMatchLine } = options;
	const matchLines = collectMatchLines(lines, searchQuery);
	options.onLinesMeta?.({ matchLines, sectionLines: [...options.sectionLines] });
	const maxOffset = Math.max(0, lines.length - viewportRows);
	const offset = Math.max(0, Math.min(options.scrollOffset, maxOffset));
	options.setScrollOffset?.(offset);
	const rows: string[] = [];
	const hasQuery = Boolean(searchQuery?.trim());
	for (let i = 0; i < viewportRows && offset + i < lines.length; i++) {
		const lineIdx = offset + i;
		const line = lines[lineIdx]!;
		if (options.bareWithoutQuery && !hasQuery) {
			rows.push(line);
			continue;
		}
		rows.push(applySearchHighlight(line, lineIdx, searchQuery, activeMatchLine, cols, options.prefix));
	}
	return { rows, offset };
}
