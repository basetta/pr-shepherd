import {
	BOLD,
	CYAN,
	DIM,
	ITALIC,
	RESET,
	truncatePlain,
	UNDERLINE,
	visibleLength,
	YELLOW,
} from "./ansi.ts";

export interface MarkdownRenderOptions {
	readonly dimBase?: boolean;
	readonly indent?: string;
}

/**
 * Formats inline Markdown constructs (`code`, **bold**, *italic*, [label](url))
 * into ANSI escape sequences without touching code spans.
 */
export function formatInlineMarkdown(text: string, options?: { readonly dimBase?: boolean }): string {
	const base = options?.dimBase ? DIM : "";
	let out = base;
	let i = 0;

	while (i < text.length) {
		// Inline code: `...`
		if (text[i] === "`") {
			const end = text.indexOf("`", i + 1);
			if (end > i + 1) {
				const code = text.slice(i + 1, end);
				out += `${RESET}${CYAN}${code}${RESET}${base}`;
				i = end + 1;
				continue;
			}
		}

		// Markdown link: [label](url)
		if (text[i] === "[") {
			const closeBracket = text.indexOf("]", i + 1);
			if (closeBracket > i + 1 && text[closeBracket + 1] === "(") {
				const closeParen = text.indexOf(")", closeBracket + 2);
				if (closeParen > closeBracket + 2) {
					const label = text.slice(i + 1, closeBracket);
					const url = text.slice(closeBracket + 2, closeParen).trim();
					const urlSuffix = url && url !== label ? ` ${DIM}(${url})${RESET}${base}` : "";
					out += `${RESET}${CYAN}${UNDERLINE}${label}${RESET}${base}${urlSuffix}`;
					i = closeParen + 1;
					continue;
				}
			}
		}

		// Bold: **...**
		if (text[i] === "*" && text[i + 1] === "*") {
			const end = text.indexOf("**", i + 2);
			if (end > i + 2) {
				const inner = text.slice(i + 2, end);
				out += `${RESET}${BOLD}${inner}${RESET}${base}`;
				i = end + 2;
				continue;
			}
		}

		// Italic: *...* (single asterisk, not preceded/followed by space)
		if (text[i] === "*" && text[i + 1] !== "*" && text[i + 1] !== " ") {
			const end = text.indexOf("*", i + 1);
			if (end > i + 1 && text[end - 1] !== " ") {
				const inner = text.slice(i + 1, end);
				out += `${RESET}${ITALIC}${inner}${RESET}${base}`;
				i = end + 1;
				continue;
			}
		}

		out += text[i];
		i += 1;
	}

	return base ? `${out}${RESET}` : out;
}

function wrapStyledText(
	styledText: string,
	maxWidth: number,
	firstPrefix: string,
	contPrefix: string,
): string[] {
	const safeFirstBudget = Math.max(8, maxWidth - visibleLength(firstPrefix));
	const safeContBudget = Math.max(8, maxWidth - visibleLength(contPrefix));
	const tokens = styledText.split(/(\s+)/).filter((t) => t.length > 0);
	const lines: string[] = [];

	let cur = "";
	let curWidth = 0;
	let activeSgr = "";
	let isFirst = true;

	const updateActiveSgr = (segment: string) => {
		let idx = 0;
		while (idx < segment.length) {
			if (segment[idx] === "\x1b" && segment[idx + 1] === "[") {
				const end = segment.indexOf("m", idx);
				if (end !== -1) {
					const seq = segment.slice(idx, end + 1);
					activeSgr = seq === RESET ? "" : `${activeSgr}${seq}`;
					idx = end + 1;
					continue;
				}
			}
			idx += 1;
		}
	};

	const flush = () => {
		const prefix = isFirst ? firstPrefix : contPrefix;
		lines.push(`${prefix}${cur}${activeSgr ? RESET : ""}`);
		cur = activeSgr;
		curWidth = 0;
		isFirst = false;
	};

	for (const tok of tokens) {
		const isSpace = /^\s+$/.test(tok);
		const tokWidth = visibleLength(tok);
		const budget = isFirst ? safeFirstBudget : safeContBudget;

		if (isSpace) {
			if (curWidth > 0 && curWidth + 1 <= budget) {
				cur += " ";
				curWidth += 1;
			}
			continue;
		}

		if (curWidth > 0 && curWidth + tokWidth > budget) {
			flush();
		}

		cur += tok;
		curWidth += tokWidth;
		updateActiveSgr(tok);
	}

	if (curWidth > 0 || lines.length === 0) {
		const prefix = isFirst ? firstPrefix : contPrefix;
		lines.push(`${prefix}${cur}${activeSgr ? RESET : ""}`);
	}
	return lines;
}

/**
 * Renders lightweight Markdown into ANSI-styled terminal lines wrapped cleanly to `width`.
 */
export function renderMarkdownLines(
	markdown: string,
	width: number,
	options?: MarkdownRenderOptions,
): string[] {
	const safeWidth = Math.max(16, width);
	const indent = options?.indent ?? "";
	const dimBase = Boolean(options?.dimBase);
	const rawLines = markdown.replace(/\r\n/g, "\n").split("\n");
	const out: string[] = [];

	let inCodeBlock = false;
	let codeLang = "";

	for (const rawLine of rawLines) {
		const trimmed = rawLine.trim();

		// Fenced code block boundary: ```lang
		if (trimmed.startsWith("```")) {
			if (!inCodeBlock) {
				inCodeBlock = true;
				codeLang = trimmed.slice(3).trim();
				const label = codeLang ? ` ${codeLang} ` : "";
				const ruleLen = Math.max(4, Math.min(36, safeWidth - visibleLength(indent) - visibleLength(label) - 4));
				out.push(`${indent}${DIM}┌─${label}${"─".repeat(ruleLen)}${RESET}`);
			} else {
				inCodeBlock = false;
				codeLang = "";
				const ruleLen = Math.max(4, Math.min(36, safeWidth - visibleLength(indent) - 3));
				out.push(`${indent}${DIM}└${"─".repeat(ruleLen)}${RESET}`);
			}
			continue;
		}

		if (inCodeBlock) {
			const codeBudget = Math.max(10, safeWidth - visibleLength(indent) - 2);
			const clipped = truncatePlain(rawLine.replace(/\t/g, "  "), codeBudget);
			out.push(`${indent}${DIM}│${RESET} ${CYAN}${clipped}${RESET}`);
			continue;
		}

		if (!trimmed) {
			out.push("");
			continue;
		}

		// Horizontal rule
		if (/^([-*_])\1{2,}$/.test(trimmed)) {
			const ruleLen = Math.max(8, Math.min(48, safeWidth - visibleLength(indent)));
			out.push(`${indent}${DIM}${"─".repeat(ruleLen)}${RESET}`);
			continue;
		}

		// ATX Headings: #, ##, ###
		const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
		if (headingMatch) {
			const level = headingMatch[1]!.length;
			const headingText = headingMatch[2]!.trim();
			const color = level === 1 ? `${YELLOW}${BOLD}` : level === 2 ? `${CYAN}${BOLD}` : BOLD;
			const styled = `${color}${headingText}${RESET}`;
			out.push(...wrapStyledText(styled, safeWidth, indent, indent));
			continue;
		}

		// Blockquote: > ...
		const quoteMatch = rawLine.match(/^\s*>\s?(.*)$/);
		if (quoteMatch) {
			const styled = formatInlineMarkdown(quoteMatch[1]!, { dimBase: true });
			const bar = `${indent}${DIM}│ ${RESET}`;
			out.push(...wrapStyledText(styled, safeWidth, bar, bar));
			continue;
		}

		// Unordered list: - item / * item
		const ulMatch = rawLine.match(/^(\s*)[-*+]\s+(.*)$/);
		if (ulMatch) {
			const leadSpaces = Math.min(6, ulMatch[1]!.length);
			const lead = `${indent}${" ".repeat(leadSpaces)}`;
			const styled = formatInlineMarkdown(ulMatch[2]!, { dimBase });
			out.push(...wrapStyledText(styled, safeWidth, `${lead}${CYAN}•${RESET} `, `${lead}  `));
			continue;
		}

		// Ordered list: 1. item
		const olMatch = rawLine.match(/^(\s*)(\d+)\.\s+(.*)$/);
		if (olMatch) {
			const leadSpaces = Math.min(6, olMatch[1]!.length);
			const lead = `${indent}${" ".repeat(leadSpaces)}`;
			const numPrefix = `${olMatch[2]!}. `;
			const styled = formatInlineMarkdown(olMatch[3]!, { dimBase });
			out.push(
				...wrapStyledText(
					styled,
					safeWidth,
					`${lead}${CYAN}${numPrefix}${RESET}`,
					`${lead}${" ".repeat(numPrefix.length)}`,
				),
			);
			continue;
		}

		// Regular paragraph line
		const styled = formatInlineMarkdown(trimmed, { dimBase });
		out.push(...wrapStyledText(styled, safeWidth, indent, indent));
	}

	if (inCodeBlock) {
		const ruleLen = Math.max(4, Math.min(36, safeWidth - visibleLength(indent) - 3));
		out.push(`${indent}${DIM}└${"─".repeat(ruleLen)}${RESET}`);
	}

	return out;
}
